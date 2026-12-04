// A card that behaves like a card.
//
// Every existing spec stubs the hardware with a frozen JSON blob, which is why
// "click a pattern and it plays" has never been assertable: the stub answered
// the same before and after the click. This is a state machine. Writes mutate
// it, reads reflect the mutation, and the currently-playing pattern is a fact
// about the simulated card rather than a fact about the screen.
//
// It also refuses to model a card that could not exist. Readiness flags are
// DERIVED from the state, never set by hand — several fixtures in this suite
// describe a ready card reporting no installed project, which no real card
// does, and an authorization test written against one passes while the real
// journey fails.
//
// Field-for-field against the firmware: LightweaverStorage.cpp runtimeStatusJson,
// LightweaverWeb.cpp handleControlPost / handleWiringStatus / handlePatterns,
// and the validators in src/lib/cardReadiness.js, cardWiringSafety.js and
// cardLiveControl.js that reject anything less.
//
// See docs/card-state-matrix.md.
import { createHash } from 'node:crypto';
import { expect } from '@playwright/test';
import type { Page, Route } from '@playwright/test';
import { CUSTOMER_CONTROL_WIRE_FIELDS } from '../../src/lib/cardCustomerControlContract.js';
import { CARD_HARDWARE_CONTRACT } from '../../src/lib/cardHardwareContract.js';
import { DEFAULT_CARD_CONTROLS } from '../../src/lib/cardRuntimeContract.js';
import type { CardStateSpec, PatternEntry } from './cardStates.js';
import { BENCH_PROJECT_ID } from '../../src/lib/benchConfig.js';
import { createDefaultProject } from '../../src/lib/projectModel.js';
import { canonicalProjectJson, createProjectEnvelope, sha256Canonical } from '../../src/lib/projectRepository.js';
import { layoutBackupFromProject } from '../../src/lib/cardLayoutBackup.js';
import { MATRIX_CARD_ID, MATRIX_FIRMWARE_VERSION, MATRIX_BUILD_ID, cardState } from './cardStates.js';

/** Every host Studio might reach a card on. */
// ── Real-card timing (all OFF by default; existing tests keep the instant card) ──
// Measured on the gallery card, firmware 1.2.4. See todo/plans/false-failures.md.
//   setRestartSilence(ms) / options.restartAfterSaveMs
//       Every accepted, non-staged /api/config answers requiresReboot:true and
//       the card restarts ~300 ms later (on /api/reboot or by itself). It is
//       silent for `ms` (real: ~14000), then answers under a NEW bootId with the
//       saved project, commandReady false for its first 1.5 s.
//   silenceFor(ms)
//       Every request (HTTP and bridge) arriving in the next `ms` hangs with no
//       answer — a Wi-Fi re-association (real: 4–12 s). No restart.
//   answerAfter(path | null, ms, times = 1)
//       The next `times` answers to `path` (or any path) arrive `ms` late.
//   setReplyDelay(ms)   (existing) every reply `ms` late until set back to 0.
// isRestarting() tells a test whether a planned restart has the card off the air.

export const CARD_HOSTS = ['lightweaver.local', '192.168.4.1', '192.168.18.70'];

// The approved output menu minus the GPIOs the default control assignment
// claims (encoder, buttons, status LED) — see BENCH_RESERVED_CONTROL_PINS in
// src/lib/benchConfig.js. Verified against LightweaverWeb.cpp's compiled pin
// menu the same way tests/strip-discovery.spec.ts's own BEACON_PORTS is.
export const BEACON_PORTS = [15, 16, 17, 18, 21, 38, 40, 41, 42, 47, 48];

export type SimulatedOutput = {
  id: string; pin: number; pixels: number;
  segments: { id: string; count: number; direction: string }[];
};

type SimulatedOutputTopology = {
  maxOutputs: number;
  outputPins: readonly number[];
  sequenceVersion: number;
  experimental: boolean;
};

export const DEMO_OUTPUT_TOPOLOGY = {
  maxOutputs: 8,
  outputPins: CARD_HARDWARE_CONTRACT.outputPins,
  sequenceVersion: 2,
  experimental: true,
} satisfies SimulatedOutputTopology;

export const DEMO_FIVE_OUTPUTS: SimulatedOutput[] = [
  { pin: 15, pixels: 600 },
  { pin: 16, pixels: 101 },
  { pin: 17, pixels: 58 },
  { pin: 18, pixels: 42 },
  { pin: 21, pixels: 24 },
].map(({ pin, pixels }, index) => ({
  id: `out${index + 1}`, pin, pixels,
  segments: [{ id: `run-strip-${index + 1}`, count: pixels, direction: 'forward' }],
}));

function simulatedControlPins(payload: Record<string, unknown> = {}): number[] {
  const controls = (payload.controls || {}) as Record<string, unknown>;
  const encoder = (controls.encoder || {}) as Record<string, unknown>;
  return [
    ...Object.entries(DEFAULT_CARD_CONTROLS.encoder)
      .filter(([key]) => ['a', 'b', 'press', 'alternatePress'].includes(key))
      .map(([key, pin]) => Number(encoder[key] ?? pin)),
    ...(['previous', 'next', 'blackout', 'brightness', 'statusLed'] as const)
      .map(key => Number(controls[key] ?? DEFAULT_CARD_CONTROLS[key])),
  ];
}

function validateOutputTopology(
  topology: SimulatedOutputTopology,
  outputs: SimulatedOutput[],
  totalPixels: number,
  controls = simulatedControlPins(),
): string | null {
  if (!outputs.length) return 'config missing outputs';
  if (outputs.length > topology.maxOutputs) return `more than ${topology.maxOutputs} outputs are not supported`;
  const pins = new Set<number>();
  const ids = new Set<string>();
  let total = 0;
  for (const output of outputs) {
    if (!topology.outputPins.includes(output.pin)) return `unsupported output pin ${output.pin}`;
    if (controls.includes(output.pin)) return `output pin conflicts with controls: ${output.pin}`;
    if (pins.has(output.pin)) return `duplicate output pin ${output.pin}`;
    if (ids.has(output.id)) return `duplicate output id ${output.id}`;
    if (!Number.isInteger(output.pixels) || output.pixels < 1) return 'output pixel count must be positive';
    if (output.segments.length) {
      if (output.segments.length > 32 || output.segments.some(segment => !Number.isInteger(segment.count)
        || segment.count < 1 || !['forward', 'reverse'].includes(segment.direction))) return 'output segment is invalid';
      if (output.segments.reduce((sum, segment) => sum + segment.count, 0) !== output.pixels) {
        return 'output segments must sum to output pixels';
      }
    }
    pins.add(output.pin);
    ids.add(output.id);
    total += output.pixels;
  }
  if (total > CARD_HARDWARE_CONTRACT.maxPixels) return `pixel total exceeds ${CARD_HARDWARE_CONTRACT.maxPixels}`;
  return total === totalPixels ? null : 'output pixels must sum to total pixels';
}

function copyOutputs(outputs: SimulatedOutput[]): SimulatedOutput[] {
  return outputs.map(output => ({ ...output, segments: output.segments.map(segment => ({ ...segment })) }));
}

function configOutputs(value: unknown): SimulatedOutput[] {
  if (!Array.isArray(value)) return [];
  return value.map((output, index) => ({
    id: String(output?.id || `out${index + 1}`),
    pin: Number(output?.pin),
    pixels: Number(output?.pixels ?? output?.count),
    segments: Array.isArray(output?.segments) ? output.segments.map((segment: any) => ({
      id: String(segment?.id || ''), count: Number(segment?.count),
      direction: String(segment?.direction || 'forward'),
    })) : [],
  }));
}

type DirectSaves = { direction?: boolean; segments?: boolean };

function outputWiringKey(outputs: SimulatedOutput[], direct: DirectSaves = {}): string {
  // A card that reports segmentsSaveDirectly stages only a moved data wire:
  // output count and the GPIO of each output. Names, cuts, joins, order and
  // direction save directly there.
  if (direct.segments) return JSON.stringify(outputs.map(output => ({ pin: output.pin })));
  return JSON.stringify(outputs.map(output => ({
    id: output.id, pin: output.pin,
    // Firmware compares segment identity and direction, but deliberately
    // excludes pixel/segment lengths from the wiring-candidate decision.
    // From 1.3.3 (capability directionSavesDirectly) direction saves directly too.
    segments: output.segments.map(segment => (direct.direction
      ? { id: segment.id } : { id: segment.id, direction: segment.direction })),
  })));
}

function directSavesOf(state: unknown): DirectSaves {
  const flags = state as { directionSavesDirectly?: boolean; segmentsSaveDirectly?: boolean };
  return {
    direction: Boolean(flags.directionSavesDirectly || flags.segmentsSaveDirectly),
    segments: Boolean(flags.segmentsSaveDirectly),
  };
}

export type CardRequest = { method: string; path: string; body: unknown; at: number };

export type CardSimulator = {
  /** Live, mutable. Assertions read this to ask the CARD what it is doing. */
  state: CardStateSpec & {
    cardId: string; bootId: string; stateRevision: number;
    syncZones?: boolean;
    /** Opt-in complete output topology; legacy fixtures keep the one-output model. */
    explicitOutputs: SimulatedOutput[] | null;
    outputTopology?: SimulatedOutputTopology;
    /** Simulate an installed build that validates the topology but predates advertising it. */
    omitOutputTopology?: boolean;
    /** Exercise the firmware's acknowledgement-only POST, using GET for candidate facts. */
    minimalWiringCandidateAck?: boolean;
    installedWiringRevision?: number;
    installedWiringDigest?: string;
    stagedOutputs?: SimulatedOutput[];
    activationId?: string;
    stagedConfigPayload?: Record<string, unknown>;
    installedZones: Record<string, unknown>[] | null;
    installedLooks: Record<string, unknown>[] | null;
    installedStartupPatternId: string | null;
    /** True from activate until confirm/rollback/expiry — the probation window. */
    wiringTestActive: boolean;
    wiringProbationRemainingMs: number;
    /** Per-zone brightness/speed/colour/breathe/drift, as `/api/control`
     * writes have actually left it — see `zoneControlsFor`. */
    zoneControls: Map<string, ZoneControlValues>;
    /**
     * The card's editable project store (/api/projects/*): ONE project, up to
     * 768 KB, as firmware's LightweaverProjectRepository holds it. `text` is
     * the canonical envelope JSON the card streams back on read.
     */
    projectStore: { projectId: string; head: string; text: string } | null;
  };
  install(page: Page): Promise<void>;
  /** The pattern the card is actually playing right now. */
  playingId(): string;
  requests: CardRequest[];
  /** Paths Studio asked for that this simulator does not model. */
  unhandled: string[];
  /** Recorded media the card holds (state.recordedMedia), by file. */
  mediaFiles: Map<string, { bytes: number; sha256: string }>;
  /** Raw pixel-array frames received over the frame-stream WebSocket (see `frames` above). */
  frames: string[][];
  lastFrameHost(): string | null;
  waitForPlaying(id: string, timeoutMs?: number): Promise<void>;
  /** Answer one bridge-relayed request from the same state. */
  handleBridge(type: string, payload: unknown): Record<string, unknown>;
  /** The same, as the card page relays it: honours offline, silence and delayed answers. */
  relayBridge(type: string, payload: unknown): Promise<Record<string, unknown>>;

  // ── Things real cards do and a happy-path stub never will ────────────────
  /**
   * Refuse the next `times` requests to `path` with a real firmware refusal.
   * A card that only ever says yes cannot tell you what the owner sees when it
   * says no, which is most of what goes wrong in a room.
   */
  refuse(path: string, refusal: { status: number; body?: unknown; times?: number }): void;
  /** Power-cycle. A demo card reloads its configured startup look. */
  reboot(): void;
  /** Stop answering entirely — a Wi-Fi drop, a pulled plug, a sleeping router. */
  goOffline(): void;
  /** Answer again. Pass a new host to model the card returning on a new address. */
  goOnline(): void;
  /**
   * F30: the card's OWN page or physical button engages/clears its global
   * blackout with NO Studio request involved at all. Real firmware's
   * `blackedOut` (main.cpp) is set by the customer control page and the
   * hardware button the same way it is set by Studio's own `/api/control`
   * POST — `composeOutputBrightness` (LightweaverOutputPolicy.h) returns 0
   * for every zone once it is true, from any source. This mutates the same
   * underlying state `/api/status`, `/api/zones` and `lwOutput` already
   * derive from, but — unlike `applyControl` — records no request, so a
   * test can prove Studio learns about a change it never asked for.
   */
  outOfBandBlackout(on: boolean): void;

  // ── Wiring test lifecycle ─────────────────────────────────────────────────
  /**
   * Put the card straight into the "testing" state, as if Studio had already
   * staged a wiring change and activated it (the card rebooted with the
   * candidate live and probation running). Skips the staged intermediate —
   * use this when a test's subject is what happens DURING the test, not the
   * activation itself.
   */
  beginWiringTest(options?: { pixels?: number; pin?: number }): void;
  /**
   * The card's own probation deadline elapses with nobody confirming or
   * rolling back — exactly what firmware does when nothing calls
   * /api/wiring/confirm before LW_WIRING_PROBATION_MS: it reboots back to the
   * prior known-good wiring on its own.
   */
  expireWiringProbation(): void;

  /**
   * A request that the card genuinely APPLIES — the mutation lands — but
   * whose reply never arrives, modelling a lost reply after a successful
   * write. Different from `refuse`, which never applies the request at all;
   * this is the case that makes a naive retry send a second, real, duplicate
   * command.
   */
  respondThenDrop(path: string, options?: { times?: number }): void;
  /**
   * Hold the next reply to `path`: the write still lands and the fixed
   * write-latency timer still runs, but `route.fulfill` waits for the
   * returned function to be called. Use this to assert an intermediate
   * "sending" UI state deterministically, instead of racing Playwright's
   * click-actionability delay against the fixed mock latency.
   */
  holdNextReply(path: string): () => void;
  /**
   * What a real restart or Wi-Fi drop does to the frame-stream socket: every
   * open socket closes and the card forgets it was streaming. While `gate`
   * returns true a new socket is refused the same way, and frames that still
   * arrive are not recorded. Used by the Real-timing practice card; Fast leaves
   * it unset, so the socket always accepts.
   */
  frameSocketGate: (() => boolean) | null;
  dropFrameSockets(): void;
  /** Stress knobs (all inert when unset): delay every reply by `ms`. */
  setReplyDelay(ms: number): void;
  /** Answer the next `times` requests to `path` with a cut-off JSON body. */
  truncateNext(path: string, times?: number): void;
  /** Answer the next reply normally, then cut the connection on the `after`th following request. */
  cutAfterNextReply(): void;

  // ── A card as slow as the real one (false-failures, 2026-11-21) ──────────
  /**
   * Go silent for `ms`: every request (HTTP and bridge) that arrives in the
   * window hangs with no answer, the way a card whose Wi-Fi is re-associating
   * looks to the page — not refused, just quiet. Measured on the real card:
   * 4–12 s. Requests still hanging when the window ends are dropped, so the
   * page's own timeout is what ends them.
   */
  silenceFor(ms: number): void;
  /** Answer the next `times` requests to `path` (or any path when null) after `ms` extra. */
  answerAfter(path: string | null, ms: number, times?: number): void;
  /** True while a planned post-save restart (`restartAfterSaveMs`) has the card off the air. */
  isRestarting(): boolean;
  /**
   * The real card's save rule at runtime: every accepted save restarts the
   * card, silent for `ms` (real: ~14000). 0 turns it off. Same as
   * `options.restartAfterSaveMs`.
   */
  setRestartSilence(ms: number): void;

  // ── Timed playlist (F2/F26 contract) ─────────────────────────────────────
  /**
   * Advance the playlist's own virtual dwell clock by `ms`, without a real
   * wait. Only moves anything while the card reports the playlist as
   * playing — a no-op on a paused or unconfigured playlist, exactly like the
   * card's own dwell timer would be. Crossing one or more dwell boundaries
   * within a single call advances entryIndex (wrapping) that many times, the
   * same way the real firmware's timer would tick through them.
   */
  advancePlaylistClock(ms: number): void;
};

const ZONE_ID = 'zone-all';
const STAGED_ACTIVATION_ID = 'act-matrix-1';
/** LW_WIRING_PROBATION_MS in firmware/lightweaver-controller/src/LightweaverTypes.h. */
const WIRING_PROBATION_MS = 90000;

function reportedOutputs(state: CardSimulator['state']): SimulatedOutput[] {
  if (state.pixels <= 0) return [];
  return state.explicitOutputs ? copyOutputs(state.explicitOutputs) : [{
    id: 'out1', pin: state.pin, pixels: state.pixels,
    segments: [{ id: 'run-strip-1', count: state.pixels, direction: 'forward' }],
  }];
}

// The current ceiling the card reports. An installed project carries the
// no-power-limit ceiling Studio sends (power is advice, not a limit); a bench
// or provisional card keeps Setup's 2000 mA cap. A save records what it sent.
function reportedMaxMilliamps(state: object): number {
  const saved = (state as { maxMilliamps?: number }).maxMilliamps;
  if (Number.isSafeInteger(saved)) return saved as number;
  const card = state as { provisionalSetup?: boolean; projectId?: string };
  const installed = hasProject(state as Parameters<typeof hasProject>[0])
    && card.projectId !== BENCH_PROJECT_ID && card.provisionalSetup !== true;
  return installed ? 20000 : 2000;
}

function hasProject(state: CardStateSpec) {
  return String(state.projectId || '').trim() !== '';
}

/**
 * Readiness is derived, never authored. cardReadiness.js only reaches
 * state:'connected' when all four of these are true booleans and runtimePhase
 * is 'ready'; a fixture that sets them by hand can describe a card that cannot
 * exist, which is how "ready card with no project" got into this suite.
 */
function outputReadyOf(state: CardStateSpec) {
  const trial = state as CardStateSpec & { wiringTestActive?: boolean; candidateOutputFailure?: boolean };
  if (trial.wiringTestActive && trial.candidateOutputFailure) return false;
  return state.pixels > 0;
}

function derivedReadiness(state: CardStateSpec & { wiringTestActive?: boolean; bootingUntil?: number }) {
  const outputReady = outputReadyOf(state);
  // The first seconds after a planned restart: the card answers, its phase is
  // already 'ready' (firmware provisioningPhaseLabel), but a transition is
  // still pending, so provisioningCommandReady is false.
  if ((state.bootingUntil || 0) > Date.now()) {
    return {
      runtimePhase: 'ready', knownGoodProject: hasProject(state), commandReady: false,
      outputReady, projectOutputReady: outputReady, outputDriverReady: outputReady,
      playbackReady: false, configValid: true, safeMode: false,
    };
  }
  // Explicit only where a real card genuinely varies independently of its
  // configuration; everything else stays derived so an impossible card cannot
  // be described.
  const probation = state.wiringTestActive === true;
  const commandReady = !probation && (state.commandReady ?? true);
  return {
    runtimePhase: probation ? 'recovering' : state.runtimePhase || 'ready',
    // A saved, booted bench project is known-good storage even while Studio
    // still calls it provisional. Probationary candidate boot is the inverse:
    // outputs are live for the light check, but the project is not yet good.
    knownGoodProject: hasProject(state) && !probation,
    commandReady,
    outputReady,
    projectOutputReady: outputReady,
    outputDriverReady: outputReady,
    playbackReady: commandReady && outputReady && state.patterns.length > 0,
    configValid: hasProject(state) ? outputReady : true,
    safeMode: false,
  };
}

type ZoneControlValues = {
  brightness: number; speed: number; hueShift: number;
  customHue: number; customSaturation: number; customBreathe: boolean;
  breatheLowerPct: number; breatheUpperPct: number; breatheCycleSeconds: number;
  customDrift: boolean; driftHueMin: number; driftHueMax: number;
};

/** The values every zone starts at, before any `/api/control` has touched it
 * — the same numbers this simulator always reported, now the DEFAULT rather
 * than the permanent answer. */
function defaultZoneControlValues(): ZoneControlValues {
  return {
    brightness: 0.65,
    speed: 1,
    hueShift: 0,
    customHue: 32,
    customSaturation: 230,
    customBreathe: false,
    breatheLowerPct: 85,
    breatheUpperPct: 100,
    breatheCycleSeconds: 9,
    customDrift: false,
    driftHueMin: 0,
    driftHueMax: 255,
  };
}

/** Every CUSTOMER_CONTROL_WIRE_FIELDS control that is genuinely per-zone
 * state in this model. `patternId` and `blackout` are deliberately excluded —
 * both already come from `state.currentId`, which a real `/api/control` write
 * mutates for real (see `applyControl`); only the fields below were still
 * hardcoded literals that `/api/zones` handed back unchanged. */
const ZONE_CONTROL_FIELDS = CUSTOMER_CONTROL_WIRE_FIELDS.filter(
  field => field.control !== 'patternId' && field.control !== 'blackout',
);

function zoneControlsFor(
  state: { zoneControls: Map<string, ZoneControlValues> },
  id: string,
): ZoneControlValues {
  let controls = state.zoneControls.get(id);
  if (!controls) {
    controls = defaultZoneControlValues();
    state.zoneControls.set(id, controls);
  }
  return controls;
}

function zonesFor(state: CardStateSpec & { zoneIds?: string[]; zoneControls: Map<string, ZoneControlValues> }) {
  if (!state.pixels) return [];
  // One entry per id the card currently answers under — normally just
  // 'zone-all' for the matrix's abstract fixtures, but a real project's
  // /api/config push can declare several (e.g. a default project's own
  // "outer circle" / "inner circle" board), and a save-then-verify install
  // has to read back every one of those ids, not a fixture default. Ranges
  // are computed fresh from the CURRENT pixel count on every call — never
  // snapshotted — so a wiring change that resizes the strip can't leave a
  // stale zone shape behind.
  const ids = state.zoneIds && state.zoneIds.length ? state.zoneIds : [ZONE_ID];
  const configured = (state as CardSimulator['state']).installedZones;
  return ids.map(id => {
    const own = configured?.find(zone => zone.id === id) as Record<string, unknown> | undefined;
    // As firmware's runtimeZonesJson: the arrangement facts appear only when set.
    const shape = {
      ...(own?.continuous === true ? { continuous: true } : {}),
      ...(own?.sourceOnly === true ? { sourceOnly: true } : {}),
      ...(typeof own?.mirrorOf === 'string' && own.mirrorOf ? { mirrorOf: own.mirrorOf, mirrorFlip: own.mirrorFlip === true } : {}),
    };
    return {
    id,
    ...shape,
    label: String(configured?.find(zone => zone.id === id)?.label || 'All lights'),
    patternId: String(configured?.find(zone => zone.id === id)?.patternId || state.currentId),
    ...zoneControlsFor(state, id),
    blackout: state.currentId === 'blackout',
    ranges: configured?.find(zone => zone.id === id)?.ranges || [{ start: 0, count: state.pixels }],
  };
  });
}

// Recorded media (firmware LightweaverMedia.h / LightweaverMediaStorePolicy.h).
const SEQUENCE_MEDIA_MAX_BYTES = 16777216;
const FLASH_MEDIA_MAX_FILE_BYTES = 654080;
const recordedMediaOf = (state: CardSimulator['state']) => (state as { recordedMedia?: 'sd' | 'flash' }).recordedMedia || '';

function statusBody(state: CardSimulator['state']) {
  const project = hasProject(state);
  const blank = !project;
  // Firmware boots the complete candidate config for the probationary light
  // test. Its fresh /api/status wiring identity must agree with the retained
  // /api/wiring/status candidate identity; before activation, the known-good
  // card still reports its original wiring revision and digest.
  const activeCandidate = state.wiringTestActive ? state.stagedConfigPayload : undefined;
  return {
    app: 'Lightweaver',
    provisioningContractVersion: 1,
    configSchemaVersion: 1,
    capabilitiesVersion: 2,
    cardId: state.cardId,
    firmwareVersion: state.firmwareVersion,
    buildId: state.buildId,
    buildNumber: state.buildNumber,
    bootId: state.bootId,
    uptimeMs: (state as { bootedAt?: number }).bootedAt ? Math.max(0, Date.now() - (state as { bootedAt?: number }).bootedAt!) : 60000,
    ...derivedReadiness(state),
    provisionalSetup: state.provisionalSetup,
    // A card holding nothing reports how it got there — cardReadiness.js only
    // classifies 'blank' when one of these says so.
    mode: blank ? 'factory-flash' : 'website-flash',
    source: blank ? 'defaults' : 'internal-flash',
    runtimeSource: blank ? 'defaults' : 'internal-flash',
    ok: true,
    errorCode: 0,
    resetReason: 3,
    // Opt-in (state.lastCrash), like symmetrySides: firmware 1.2.7+ reports
    // the newest crash record here (null = never crashed); fixtures that
    // predate it keep today's shape.
    ...((state as { lastCrash?: unknown }).lastCrash !== undefined ? { lastCrash: (state as { lastCrash?: unknown }).lastCrash } : {}),
    // Firmware 1.2.21+: the card's own name, apart from the project's. Only a
    // card that advertises capabilities.cardName reports it.
    ...(state.cardNameSupported ? { cardName: state.cardName || '' } : {}),
    ...(state.cardMic ? { mic: state.cardMic } : {}),
    projectId: state.projectId,
    projectRevision: state.projectRevision,
    projectFingerprint: state.projectFingerprint,
    projectHead: state.projectStore?.head || state.projectFingerprint || '',
    productionJobId: '',
    productionJobDigest: '',
    capabilities: {
      kaleidoscopeReflectionPoints: 1,
      // Opt-in (state.symmetrySides), like firmwareUpdateReady below: the real
      // card reports it (fixtures/real-card-bench-2026-11-21/status.json), and
      // fixtures that predate it keep today's shape.
      ...((state as { symmetrySides?: boolean }).symmetrySides ? { symmetrySides: 1 } : {}),
      firmwareUpdate: { version: 1, network: true, softwareGrant: true },
      ...(state.ownerNoTouch ? { ownerNoTouch: 1 } : {}),
      ...(state.lookZoneSets ? { lookZoneSets: 1 } : {}),
      ...(state.frameReadback ? { frameReadback: 1 } : {}),
      // Opt-in (state.recordedMedia: 'sd' | 'flash'): where recordings play
      // from, as LightweaverMedia.cpp lightweaverReportRecordedMedia says it.
      ...(recordedMediaOf(state) ? {
        recordedMediaStore: recordedMediaOf(state),
        recordedMediaMaxBytes: recordedMediaOf(state) === 'flash' ? FLASH_MEDIA_MAX_FILE_BYTES : SEQUENCE_MEDIA_MAX_BYTES,
      } : {}),
      ...(state.shapePatterns ? { shapePatterns: 1 } : {}),
      ...(state.soundLevels ? { soundLevels: 1 } : {}),
      ...(state.cardMic ? { cardMic: 1 } : {}),
      ...(state.cardNameSupported ? { cardName: 1 } : {}),
      // Opt-in: firmware 1.3.3 saves a flipped run without staging it.
      ...((state as { directionSavesDirectly?: boolean }).directionSavesDirectly ? { directionSavesDirectly: 1 } : {}),
      // Opt-in: firmware 1.3.4 saves cuts, joins and reordering without staging them.
      ...((state as { segmentsSaveDirectly?: boolean }).segmentsSaveDirectly
        ? { segmentsSaveDirectly: 1, directionSavesDirectly: 1, powerSavesDirectly: 1 } : {}),
      ...(state.cardNameSupported && state.cardNameBridgeSupported ? { cardNameBridge: 1 } : {}),
      ...(state.outputTopology &&!state.omitOutputTopology && {
        outputTopology: {
          version: 1,
          outputPins: [...state.outputTopology.outputPins],
          sequenceVersion: state.outputTopology.sequenceVersion,
          experimental: state.outputTopology.experimental,
        },
      }),
    },
    // F35: real firmware reports this live bit separately from the
    // capability object above — LightweaverProvisioningPolicy.h's
    // `firmwareUpdateReady` answers "is a write safe to start this instant"
    // (gated on `storageReadable`), not "can this card ever take one". The
    // real lw-b0fe81f61b44 card (build 1548) answers this false while
    // otherwise `runtimePhase: 'ready'`, fully commissioned and reachable —
    // no fixture had that shape until F35's own test set it explicitly via
    // an override property on the spec object (not a new named CardStateSpec
    // field, since cardStates.ts is out of this ticket's scope). Every
    // existing test leaves the override unset and keeps getting `true`.
    firmwareUpdateReady: (state as { firmwareUpdateReady?: boolean }).firmwareUpdateReady ?? true,
    firmwareUpdate: {
      phase: 'idle', receivedBytes: 0, expectedBytes: 0, expectedBuildId: '',
      activeSlot: 'app0', pendingSlot: '', lastError: '', rollbackReason: '',
      rebootCorrelation: '', restoredFirmwareVersion: '', restoredBuildId: '',
      restoredBuildNumber: 0,
      // A fixture may describe a card still carrying an old update outcome
      // (the real card reports `rolled-back` long after it recovered).
      ...((state as { firmwareUpdateOverride?: Record<string, unknown> }).firmwareUpdateOverride || {}),
    },
    pixelCapacity: state.outputTopology ? {
      schemaLimit: 65535, allocatedBoot: Math.max(512, state.pixels), candidateRollback: true,
    } : { schemaLimit: 65535, allocatedBoot: 512 },
    outputInitialization: outputReadyOf(state)
      ? { ok: true, code: 'ready', message: 'configured project outputs initialized' }
      : state.wiringTestActive && (state as { candidateOutputFailure?: boolean }).candidateOutputFailure
        ? { ok: false, code: 'initialization-failed', message: 'test candidate outputs did not initialize' }
        : { ok: false, code: 'no-outputs', message: 'no configured project outputs' },
    wiringProbation: {
      active: state.wiringTestActive === true,
      remainingMs: state.wiringTestActive ? state.wiringProbationRemainingMs : 0,
    },
    limits: { pixels: 65535, outputs: state.outputTopology?.maxOutputs ?? 4, looks: 32, zones: 12, rangesPerZone: 6, configStorageBytes: 3968, ...(state.lookZoneSets ? { zoneSets: 3 } : {}) },
    kaleidoscopeMappings: [],
    recipeCapabilities: {
      version: 1,
      firmwareVersion: state.firmwareVersion,
      buildId: state.buildId,
      schemaVersions: [1],
      supportedNodes: [
        'solid', 'palette', 'wave', 'fastled-noise', 'hash-sparkle', 'scale',
        'offset', 'repeat', 'mirror', 'radial-mask', 'linear-mask', 'threshold',
      ],
      supportedBlends: ['add', 'max', 'multiply', 'crossfade'],
      supportedModulators: ['lfo', 'noise-clock'],
      bakeOnlyNodes: ['particles', 'reaction-diffusion', 'graph', 'shader', 'audio'],
      maxLayers: 3,
      maxConfigBytes: 3968,
      maxOperationsPerFrame: 250000,
      maxEstimatedStateBytes: 2048,
      physicalParityVerified: false,
    },
    ...(project ? { piece: { id: state.projectId, name: state.projectName, hostname: 'lightweaver' } } : {}),
    led: {
      pixels: state.pixels,
      type: 'WS2812B',
      // A live colour-order try (/api/control {colorOrder}) changes what the
      // card reports, exactly as firmware's runtimeGetLedColorOrder does.
      colorOrder: (state as { liveColorOrder?: string }).liveColorOrder || 'GRB',
      outputGammaEnabled: false,
      outputGammaValue: 2.2,
      // A scale factor, not a byte. The real card reports 1, and a simulator
      // reporting 255 would let a unit-confusion bug pass unseen.
      calibration: { red: 1, green: 1, blue: 1 },
      maxMilliamps: reportedMaxMilliamps(state),
      estimatedFullWhiteMilliamps: state.pixels * 60,
      limitedFullWhiteMilliamps: Math.min(state.pixels * 60, reportedMaxMilliamps(state)),
    },
    wiringRevision: Number(activeCandidate?.wiringRevision ?? state.installedWiringRevision ?? (state.pixels ? 1 : 0)),
    wiringDigest: String(activeCandidate?.wiringDigest ?? state.installedWiringDigest ?? (state.pixels ? 'd'.repeat(64) : '')),
    // The primary readback for "what is playing" — cardLiveControl.js reads
    // this, not /api/patterns, when confirming a blackout or a reset.
    currentPatternId: state.currentId,
    currentLookId: state.currentId,
    currentLookIndex: state.currentIndex,
    outputs: reportedOutputs(state).map(output => ({ ...output, gpio: output.pin, count: output.pixels })),
    lwOutput: {
      contract: 1,
      sourceClass: 'local',
      requestedBrightnessByte: state.currentId === 'blackout' ? 0 : 166,
      brightnessByte: state.currentId === 'blackout' ? 0 : 166,
      brightnessScale: 1,
      powerLimited: false,
      gammaEnabled: false,
      gammaValue: 2.2,
      calibration: { red: 255, green: 255, blue: 255 },
      measuredFps: 60,
      dithering: false,
    },
    wifi: {
      transport: 'station', hostname: 'lightweaver', ip: '192.168.18.70',
      transition: 'none', phase: 'connected', transitionPending: false,
      apActive: false, stationIp: '192.168.18.70', handoffGeneration: 0,
      phaseStartedMs: 0, lastAttemptMs: 0, attemptCount: 1, lastError: '',
      networkBindingsPending: false, wledListenerReady: true,
      artnetListenerReady: true, lastBindingAttemptMs: 0, configured: true,
    },
    streaming: false,
    frameSource: 'internal',
    maxMilliamps: reportedMaxMilliamps(state),
    maxMilliampsSource: (state as { maxMilliampsSource?: string }).maxMilliampsSource || 'default',
    // Timed playlist (F2/F26 contract) — field-for-field with
    // normalizeCardReadiness's playlist block in src/lib/cardReadiness.js.
    // entryIndex/patternId report -1/'' when nothing is configured, never a
    // stale value from before the last /api/config clear it.
    playlist: {
      configured: state.playlistEntries.length > 0,
      playing: state.playlistPlaying === true,
      entryIndex: state.playlistEntries.length ? state.playlistEntryIndex : -1,
      entryCount: state.playlistEntries.length,
      patternId: state.playlistEntries.length && state.playlistEntryIndex >= 0
        ? state.playlistEntries[state.playlistEntryIndex].patternId
        : '',
      remainingSeconds: state.playlistEntries.length ? Math.max(0, Math.round(state.playlistRemainingSeconds)) : 0,
    },
  };
}

function patternsBody(state: CardSimulator['state']) {
  return {
    currentIndex: state.currentIndex,
    currentId: state.currentId,
    ...(state.installedLooks ? {
      startupPatternId: state.installedStartupPatternId || '',
      playlist: {
        enabled: state.playlistEnabled,
        fadeMs: state.playlistFadeMs,
        entries: state.playlistEntries.map(entry => ({ ...entry })),
      },
    } : {}),
    patterns: (state.installedLooks || state.patterns).map((pattern: any) => ({
      id: String(pattern.id || ''),
      label: String(pattern.label || pattern.id || ''),
      // The real card reports a stock pattern as mode 'procedural' (fixtures/
      // real-card-bench-2026-11-23-patterns.json); owner looks are 'combo'.
      mode: pattern.mode || 'procedural',
      runtimePatternId: String(pattern.preset || pattern.id || ''),
      controls: { customColor: true, breathe: true, drift: true },
      zones: pattern.zones || [{ id: ZONE_ID, label: 'All lights', patternId: pattern.id }],
    })),
  };
}

/**
 * The wiring vocabulary Studio accepts is exactly this set — normalizeCardWiringStatus
 * throws 'invalid-response' on anything else, including the firmware's own
 * "factory". A simulator that answers loosely here fails the journey in a way
 * that looks like a Studio bug.
 */
function wiringStatusBody(state: CardSimulator['state']) {
  const staged = state.wiringTransactionOpen;
  const candidate = (staged || state.wiringTestActive) ? state.stagedConfigPayload : undefined;
  const candidateLed = (candidate?.led || {}) as Record<string, unknown>;
  // Field-for-field against runtimeWiringSafetyStatus() in
  // firmware/lightweaver-controller/src/main.cpp: state is computed from the
  // candidate's lifecycle (WIRING_CANDIDATE_STAGED → 'staged',
  // WIRING_CANDIDATE_BOOTING/AWAITING_CONFIRMATION → 'testing'), and
  // candidateState carries the finer label — 'awaiting-confirmation' is what
  // the card reports once it has rebooted with the candidate live and is
  // waiting for a human to look at the strip. Before this, /api/wiring/status
  // kept answering 'staged' forever after activate, because nothing here read
  // the testing flag activate had already set on the write side.
  const testing = state.wiringTestActive === true;
  return {
    app: 'Lightweaver',
    ok: true,
    state: testing ? 'testing' : staged ? 'staged' : 'known-good',
    candidateState: testing ? 'awaiting-confirmation' : staged ? 'staged' : 'none',
    activationId: (testing || staged) ? state.activationId ?? STAGED_ACTIVATION_ID : '',
    ledType: String(candidateLed.type || 'WS2812B'),
    hasKnownGood: state.pixels > 0,
    hasCandidate: testing || staged,
    bootedCandidate: testing,
    discoveryActive: false,
    probationMs: WIRING_PROBATION_MS,
    remainingProbationMs: testing ? state.wiringProbationRemainingMs : 0,
    testing,
    nextStep: testing ? 'confirm-physical-lights' : staged ? 'activate' : 'none',
    outputsReady: state.pixels > 0,
    cardId: state.cardId,
    firmwareVersion: state.firmwareVersion,
    buildId: state.buildId,
    buildNumber: state.buildNumber,
    projectRevision: Number(candidate?.projectRevision ?? state.projectRevision),
    projectFingerprint: String(candidate?.projectFingerprint ?? state.projectFingerprint),
    productionJobId: String(candidate?.productionJobId || ''),
    productionJobDigest: String(candidate?.productionJobDigest || ''),
    wiringRevision: Number(candidate?.wiringRevision ?? state.installedWiringRevision ?? (state.pixels ? 1 : 0)),
    wiringDigest: String(candidate?.wiringDigest ?? state.installedWiringDigest ?? (state.pixels ? 'd'.repeat(64) : '')),
    currentWiringRevision: state.installedWiringRevision ?? (state.pixels ? 1 : 0),
    currentWiringDigest: state.installedWiringDigest ?? (state.pixels ? 'd'.repeat(64) : ''),
    colorOrder: String(candidateLed.colorOrder || 'GRB'),
    maxMilliamps: Number(candidateLed.maxMilliamps ?? 2000),
    currentMaxMilliamps: reportedMaxMilliamps(state),
    estimatedFullWhiteMilliamps: state.pixels * 60,
    limitedFullWhiteMilliamps: 2000,
    currentOutputs: reportedOutputs(state),
    candidateOutputs: (staged || testing)
      ? copyOutputs(state.stagedOutputs || reportedOutputs(state))
      : [],
  };
}

/**
 * Echo back exactly the controls that were sent, under their acknowledgement
 * names. requireLivePreviewAcknowledgement refuses anything less, so a
 * simulator answering a bare {ok:true} would let a real regression pass.
 */
function controlAcknowledgement(state: CardSimulator['state'], body: Record<string, unknown>) {
  const ack: Record<string, unknown> = {
    ok: true,
    cardId: state.cardId,
    stateRevision: state.stateRevision,
    affectedOutputCount: state.pixels > 0 ? 1 : 0,
    affectedOutputScope: body.zone ? 'selected-zones' : 'all-active-outputs',
    affectedOutputs: state.pixels > 0 ? ['out1'] : [],
  };
  for (const field of CUSTOMER_CONTROL_WIRE_FIELDS) {
    if (body[field.wire] !== undefined) ack[field.acknowledgement] = body[field.wire];
  }
  if (body.patternId !== undefined) {
    ack.patternId = body.patternId;
    ack.confirmedLook = { patternId: body.patternId, zone: body.zone || '', syncZones: body.syncZones === true };
  }
  if (body.revision !== undefined) {
    ack.revision = body.revision;
    ack.confirmedRevision = body.revision;
  }
  return ack;
}

/**
 * How long the card takes to answer.
 *
 * A simulator that replies in zero milliseconds is not a fast card, it is an
 * impossible one — and it hides every ordering bug that only appears when a
 * reply lands after the code that expected it. A real ESP32 on a phone's Wi-Fi
 * answers a status read in tens of milliseconds and a control write in
 * hundreds; a busy one is slower still.
 */
export const CARD_LATENCY_MS = { read: 40, write: 120 };

export function createCardSimulator(
  spec: CardStateSpec,
  options: {
    cardId?: string;
    latencyMs?: { read: number; write: number };
    initialOutputs?: SimulatedOutput[];
    /**
     * Model the real firmware's save rule (LightweaverWeb.cpp handleConfigPost):
     * every accepted, non-staged /api/config answers `requiresReboot: true`
     * and the card restarts within a moment (on Studio's /api/reboot, or on
     * its own 5 s fallback). For this many ms the card is silent; it then
     * answers under a NEW boot id with the saved project. Measured on the
     * real card (firmware 1.2.4): about 14 s. Unset keeps today's instant card.
     */
    restartAfterSaveMs?: number;
    /**
     * The same restart for /api/wiring/activate: the card answers the
     * activation, then reboots into the candidate and is silent for this many
     * ms before it reports `testing` (real: ~14000). Unset keeps the instant card.
     */
    restartAfterActivateMs?: number;
    outputTopology?: SimulatedOutputTopology;
    initialWiring?: { revision: number; digest: string };
    /** Installed look identity can differ from its zones' renderer IDs. */
    previewPlayback?: {
      syncZones: boolean;
      zones: { id: string; patternId: string; brightness?: number }[];
      installedLook?: { id: string; brightness: number };
    };
  } = {},
): CardSimulator {
  const latency = options.latencyMs || CARD_LATENCY_MS;
  const initialOutputs = options.initialOutputs ? configOutputs(options.initialOutputs) : null;
  if (initialOutputs && (!initialOutputs.length
    || initialOutputs.some(output => !Number.isInteger(output.pin) || !Number.isInteger(output.pixels) || output.pixels < 1)
    || initialOutputs.reduce((sum, output) => sum + output.pixels, 0) !== spec.pixels)) {
    throw new Error('initialOutputs must describe every configured pixel on valid GPIOs.');
  }
  if (options.outputTopology && initialOutputs) {
    const error = validateOutputTopology(options.outputTopology, initialOutputs, spec.pixels);
    if (error) throw new Error(error);
  }
  const state = {
    ...spec,
    outputTopology: options.outputTopology,
    installedWiringRevision: options.initialWiring?.revision,
    installedWiringDigest: options.initialWiring?.digest,
    pin: initialOutputs?.[0]?.pin ?? spec.pin,
    explicitOutputs: initialOutputs,
    patterns: spec.patterns.map(pattern => ({ ...pattern })),
    cardId: options.cardId || MATRIX_CARD_ID,
    bootId: 'boot-matrix-1',
    stateRevision: 1,
    // The id(s) /api/zones reports. Defaults to the fixed 'zone-all' every
    // existing fixture already expects; a /api/config apply that carries a
    // real project's own zone topology (e.g. a default project's separate
    // "outer circle" / "inner circle" zones) replaces this list to match, so
    // a save-then-verify flow reads back the zones the card actually holds
    // instead of a fixture default no pushed project ever declared.
    zoneIds: [ZONE_ID] as string[],
    installedZones: null as Record<string, unknown>[] | null,
    installedLooks: null as Record<string, unknown>[] | null,
    installedStartupPatternId: null as string | null,
    // Per-zone brightness/speed/colour/breathe/drift, keyed by zone id — see
    // `zoneControlsFor`. Starts empty; a zone reads its defaults the first
    // time it is asked for, and `/api/control` mutates real entries here so
    // `/api/zones` stops reporting the same fixed numbers forever.
    zoneControls: new Map<string, ZoneControlValues>(),
    projectStore: null as { projectId: string; head: string; text: string } | null,
    // Wiring the card is holding but has not adopted — the candidate slot.
    stagedPixels: undefined as number | undefined,
    stagedPin: undefined as number | undefined,
    stagedOutputs: undefined as SimulatedOutput[] | undefined,
    activationId: undefined as string | undefined,
    // The FULL /api/config payload behind a staged wiring change (F4, for
    // journey-j01.spec.ts [J01]) — firmware's stageRuntimeConfigJson stages the
    // entire submitted runtime config, not just the wiring fields
    // (LightweaverStorage.cpp), and the candidate boot that follows activation
    // runs off that whole config, not a wiring-only patch. Before this the
    // simulator only staged stagedPixels/stagedPin and silently dropped the
    // rest of the payload (projectId, patterns, revision, fingerprint…), so a
    // wiring-changing install could never be proven to leave the card holding
    // the new project after confirm — every field but the wiring itself just
    // vanished. undefined for the bare-wiring-only /api/wiring/candidate path
    // (J07), which genuinely has no project payload to apply.
    stagedConfigPayload: undefined as Record<string, unknown> | undefined,
    // Set on activate/beginWiringTest, cleared on confirm/rollback/expiry.
    wiringTestActive: false,
    wiringProbationRemainingMs: 0,
    // What the card was running before this test began — the rollback target.
    preTestPixels: undefined as number | undefined,
    preTestPin: undefined as number | undefined,
    preTestOutputs: undefined as SimulatedOutput[] | null | undefined,
    // The project identity this test's activation is about to overwrite —
    // captured only when stagedConfigPayload applies, so a rollback (owner
    // "No"/"Cancel change", or the probation clock elapsing) restores project
    // identity exactly as it restores pixels/pin, instead of leaving the new
    // project's id/patterns behind while pretending the wiring alone reverted.
    preTestProjectSnapshot: undefined as {
      projectId: string; projectName: string; projectRevision: number;
      projectFingerprint: string; provisionalSetup: boolean;
      wiringRevision?: number; wiringDigest?: string;
      patterns: PatternEntry[]; zoneIds: string[];
      installedLooks: Record<string, unknown>[] | null;
      installedZones: Record<string, unknown>[] | null;
      installedStartupPatternId: string | null;
      playlistEntries: { patternId: string; dwellSeconds: number }[];
      playlistFadeMs: number; playlistEnabled: boolean;
      playlistPlaying: boolean; playlistEntryIndex: number;
      playlistRemainingSeconds: number;
      currentId: string; currentIndex: number;
    } | undefined,
    // The one GPIO the factory beacon is currently holding lit, or null. Only
    // meaningful before a real project exists (see /api/beacon/port above).
    beaconPinned: null as number | null,
    // ── Timed playlist (F2/F26 contract) ────────────────────────────────
    // What the card was TOLD to hold — set only by a /api/config `playlist`
    // block (applyConfigProjectFields). Empty entries means "not configured",
    // field-for-field with what a card running pre-F2 firmware reports by
    // omitting the block entirely.
    playlistEntries: [] as { patternId: string; dwellSeconds: number }[],
    playlistFadeMs: 1500,
    // Whether an install should start the card playing on its own — the
    // config's own `enabled` flag, distinct from `playlistPlaying` below
    // (the LIVE transport state, which /api/control's play/pause/next/
    // previous verbs move and which — per the contract — survives a
    // power-cycle on its own, unlike currentId/currentIndex).
    playlistEnabled: false,
    playlistPlaying: false,
    playlistEntryIndex: -1,
    playlistRemainingSeconds: 0,
  };
  const requests: CardRequest[] = [];
  const unhandled: string[] = [];
  // Raw pixel arrays received over the frame-stream WebSocket
  // (ws://<host>:81/ws), one entry per frame — see cardFrameStream.js. Strip
  // discovery's probe/decade/end-marker steps push frames this way, not
  // through /api/control, so a simulator with HTTP routes only would leave
  // that whole path unmodelled and every discovery frame silently lost.
  const frames: string[][] = [];
  const openFrameSockets = new Set<{ close(options?: { code?: number; reason?: string }): Promise<void> | void }>();
  let lastFrameHost: string | null = null;
  const previewPlayback = options.previewPlayback && {
    syncZones: options.previewPlayback.syncZones,
    zones: options.previewPlayback.zones.map(zone => ({ ...zone })),
    streaming: false,
  };
  if (previewPlayback) {
    state.zoneIds = previewPlayback.zones.map(zone => zone.id);
    for (const zone of previewPlayback.zones) {
      if (zone.brightness !== undefined) zoneControlsFor(state, zone.id).brightness = zone.brightness;
    }
  }

  // The project store's limits, as firmware's LightweaverProjectRepository sets them.
  const PROJECT_MAX_BYTES = 768 * 1024;
  const PROJECT_QUOTA_BYTES = 3 * 1024 * 1024;
  let projectQuery = new URLSearchParams();
  let projectStaging: { projectId: string; totalBytes: number; contentHash: string; chunks: Buffer[]; received: number; expectedHead: string } | null = null;
  if (spec.storedLayoutBackup) {
    const backup = createDefaultProject();
    backup.id = spec.projectId;
    backup.name = spec.storedLayoutBackup.projectName;
    const envelope = createProjectEnvelope(
      layoutBackupFromProject(backup, { owner: { accountId: 'adrian', name: spec.storedLayoutBackup.ownerName }, at: 1 }),
      { source: { kind: 'card', cardId: state.cardId } },
    );
    state.projectStore = { projectId: envelope.projectId, head: envelope.contentHash, text: canonicalProjectJson(envelope) };
  }
  let dropped = 0;
  let offline = false;
  let stressDelayMs = 0;
  // Silence: a deadline (epoch ms) until which every request hangs unanswered.
  let silentUntil = 0;
  const silenceWaiters = new Set<() => void>();
  // Planned post-save restart (options.restartAfterSaveMs).
  let restartPendingTimer: ReturnType<typeof setTimeout> | null = null;
  let restartAfterSaveMs = Number(options.restartAfterSaveMs) || 0;
  let restartingUntil = 0;
  let restartGeneration = 0;
  const delayedAnswers: { path: string | null; ms: number; times: number }[] = [];
  function quietNow() { return Date.now() < silentUntil || Date.now() < restartingUntil; }
  function quietEndsIn() { return Math.max(silentUntil, restartingUntil) - Date.now(); }
  const restartAfterActivateMs = Number(options.restartAfterActivateMs) || 0;
  function beginPlannedRestart(ms = restartAfterSaveMs) {
    if (restartPendingTimer) { clearTimeout(restartPendingTimer); restartPendingTimer = null; }
    restartGeneration += 1;
    restartingUntil = Date.now() + ms;
    (state as { bootingUntil?: number }).bootingUntil = restartingUntil + 1500;
    (state as { bootedAt?: number }).bootedAt = restartingUntil;
    // The lights go dark for the restart, and the card boots under a new id.
    state.bootId = `boot-matrix-restart-${restartGeneration}`;
    state.stateRevision += 1;
    setTimeout(() => { for (const wake of [...silenceWaiters]) wake(); }, ms + 5);
  }
  function scheduleSaveRestart() {
    if (!restartAfterSaveMs || restartPendingTimer || quietNow()) return;
    // Firmware: delay(250) then ESP.restart() on /api/reboot, or its own 5 s
    // fallback. 300 ms keeps the reply to the save itself deliverable.
    restartPendingTimer = setTimeout(() => { restartPendingTimer = null; beginPlannedRestart(); }, 300);
  }
  /** Hang until the quiet window ends; true when the caller should drop the request. */
  async function waitOutQuiet(): Promise<boolean> {
    if (!quietNow()) return false;
    await new Promise<void>(resolve => {
      const wake = () => { silenceWaiters.delete(wake); resolve(); };
      silenceWaiters.add(wake);
      setTimeout(wake, Math.max(0, quietEndsIn()) + 5);
    });
    return true;
  }
  function takeDelay(path: string) {
    const index = delayedAnswers.findIndex(entry => entry.path === null || entry.path === path);
    if (index < 0) return 0;
    const entry = delayedAnswers[index];
    entry.times -= 1;
    if (entry.times <= 0) delayedAnswers.splice(index, 1);
    return entry.ms;
  }
  const truncations = new Map<string, number>();
  let cutAfterReply = false;
  let cutNextRequest = false;
  const refusals = new Map<string, { status: number; body: unknown; times: number }>();
  // Requests whose mutation is applied for real, but whose HTTP reply is
  // withheld — a lost reply after a successful write, not a refusal.
  const dropRepliesAfterApply = new Map<string, number>();
  // A one-shot gate on the next reply to a path: the mutation still lands
  // and the fixed write-latency timer still runs, but `route.fulfill` waits
  // for the test to call the release function `holdNextReply` returns. This
  // exists so a test asserting an intermediate "sending" UI state does not
  // have to race Playwright's own click-actionability delay against
  // CARD_LATENCY_MS.write — under load the actionability wait can exceed the
  // mock latency, and the pending state has already resolved by the time the
  // test looks for it. Holding the reply makes the pending state observable
  // on every run, fast host or busy one, without touching the real clock.
  const heldReplyGates = new Map<string, Promise<void>>();

  /** `body.zone` names one zone; an absent/empty zone means every zone the
   * card currently answers under — the same rule `controlAcknowledgement`
   * already encodes for `affectedOutputScope` (`body.zone ? 'selected-zones'
   * : 'all-active-outputs'`). `syncZones` is a different flag (whether
   * several zones stay in step with each other) and does not gate this. */
  function targetZoneIds(body: Record<string, unknown>): string[] {
    const explicit = typeof body.zone === 'string' ? body.zone.trim() : '';
    if (explicit) return [explicit];
    return state.zoneIds.length ? state.zoneIds : [ZONE_ID];
  }

  function applyZoneControlFields(body: Record<string, unknown>) {
    const present = ZONE_CONTROL_FIELDS.filter(field => body[field.wire] !== undefined);
    if (!present.length) return;
    for (const id of targetZoneIds(body)) {
      const controls = zoneControlsFor(state, id);
      for (const field of present) {
        const raw = body[field.wire];
        (controls as Record<string, number | boolean>)[field.control] =
          typeof raw === 'boolean' ? raw : Number(raw);
      }
    }
  }

  /** Set currentId/currentIndex to a playlist entry's pattern, the same way a
   * direct /api/control patternId write does — an unknown id (a look the
   * card does not hold) is ignored, not invented. */
  function applyPlaylistPatternById(patternId: string) {
    const index = state.patterns.findIndex(pattern => pattern.id === patternId);
    if (index < 0) return;
    state.currentIndex = index;
    state.currentId = patternId;
  }

  /** POST { playlist: 'play' | 'pause' | 'next' | 'previous' } — the F2/F26
   * transport contract. A verb against an unconfigured playlist (no entries)
   * is a no-op, the same as a real card with nothing to play. */
  function applyPlaylistVerb(verb: string) {
    const entries = state.playlistEntries;
    if (!entries.length) return;
    if (verb === 'play') {
      state.playlistPlaying = true;
      if (state.playlistEntryIndex < 0) state.playlistEntryIndex = 0;
      state.playlistRemainingSeconds = entries[state.playlistEntryIndex].dwellSeconds;
      applyPlaylistPatternById(entries[state.playlistEntryIndex].patternId);
      return;
    }
    if (verb === 'pause') {
      state.playlistPlaying = false;
      return;
    }
    if (verb === 'next' || verb === 'previous') {
      const direction = verb === 'next' ? 1 : -1;
      const from = state.playlistEntryIndex < 0 ? 0 : state.playlistEntryIndex;
      const nextIndex = (from + direction + entries.length) % entries.length;
      state.playlistEntryIndex = nextIndex;
      state.playlistRemainingSeconds = entries[nextIndex].dwellSeconds;
      state.playlistPlaying = true;
      applyPlaylistPatternById(entries[nextIndex].patternId);
    }
  }

  function applyControl(body: Record<string, unknown>) {
    state.stateRevision += 1;
    applyZoneControlFields(body);
    const playlistVerb = typeof body.playlist === 'string' ? body.playlist : '';
    if (playlistVerb) {
      applyPlaylistVerb(playlistVerb);
      return;
    }
    if (body.blackout === true) {
      state.currentIndex = -1;
      state.currentId = 'blackout';
      // Any manual look change — blackout included — pauses the playlist.
      state.playlistPlaying = false;
      return;
    }
    const requested = String(body.patternId || '').trim();
    if (!requested) return;
    if (requested === 'blackout') {
      state.currentIndex = -1;
      state.currentId = 'blackout';
      state.playlistPlaying = false;
      return;
    }
    const zoneTarget = typeof body.zone === 'string' ? body.zone.trim() : '';
    // A pattern selected for one of several sections clears the installed look.
    if (zoneTarget && state.zoneIds.includes(zoneTarget) && state.zoneIds.length > 1) {
      state.currentIndex = -1;
      state.currentId = '';
      state.playlistPlaying = false;
      return;
    }
    const index = state.patterns.findIndex(pattern => pattern.id === requested);
    // A card asked for a pattern it does not hold keeps playing what it had.
    // It does not invent a list entry.
    if (index < 0) return;
    state.currentIndex = index;
    state.currentId = requested;
    // Any manual look change pauses the playlist on the card (F2/F26
    // contract) — a direct pattern write is not a playlist verb.
    state.playlistPlaying = false;
  }

  /**
   * The firmware's strict validation of `zoneSets` and `looks[].zoneSet`
   * (LightweaverStorage.cpp), only on a card that reports lookZoneSets; an
   * older card ignores both keys. Returns an error sentence or null.
   */
  function zoneSetsError(payload: Record<string, unknown>): string | null {
    if (!state.lookZoneSets) return null;
    const sets = payload.zoneSets;
    const looks = (Array.isArray(payload.looks) ? payload.looks : []) as { id?: string; zoneSet?: number; zones?: { id?: string; mirrorOf?: string }[] }[];
    const total = Number(((payload.led || {}) as { pixels?: number }).pixels ?? state.pixels);
    if (sets === undefined) return looks.some(look => Number(look.zoneSet) >= 1) ? 'look names a zone set the config does not have' : null;
    if (!Array.isArray(sets) || sets.length > 3) return 'zoneSets must be an array of at most 3 sets';
    if (payload.provisional === true || (Array.isArray(payload.kaleidoscopeMappings) && payload.kaleidoscopeMappings.length)) {
      return 'zoneSets cannot be combined with kaleidoscopeMappings or provisional';
    }
    for (const [index, set] of sets.entries()) {
      if (!Array.isArray(set) || !set.length || set.length > 12) return `zone set ${index + 1} must hold 1 to 12 zones`;
      const ids = new Set<string>();
      for (const zone of set as { id?: string; r?: number[]; mirrorOf?: string; sourceOnly?: boolean }[]) {
        const id = String(zone?.id || '');
        if (!id || ids.has(id)) return `zone set ${index + 1} ids must be unique`;
        ids.add(id);
        const r = zone.r;
        if (!Array.isArray(r) || r.length < 2 || r.length > 12 || r.length % 2) return `zone set ${index + 1} zone ${id} needs 1 to 6 start,count pairs`;
        for (let i = 0; i < r.length; i += 2) {
          if (!Number.isInteger(r[i]) || !Number.isInteger(r[i + 1]) || r[i] < 0 || r[i + 1] < 1 || r[i] + r[i + 1] > total) return `zone set ${index + 1} zone ${id} range is out of bounds`;
        }
      }
      for (const zone of set as { id: string; mirrorOf?: string; sourceOnly?: boolean }[]) {
        if (!zone.mirrorOf) continue;
        const source = (set as { id: string; mirrorOf?: string }[]).find(item => item.id === zone.mirrorOf);
        if (!source || source.mirrorOf || zone.sourceOnly) return `zone set ${index + 1} zone ${zone.id} mirrors a zone that does not draw`;
      }
    }
    for (const look of looks) {
      const k = Number(look.zoneSet || 0);
      if (!k) continue;
      if (!Number.isInteger(k) || k < 1 || k > sets.length) return `look ${look.id} names a zone set the config does not have`;
      const ids = new Set((sets[k - 1] as { id: string }[]).map(zone => zone.id));
      for (const zone of look.zones || []) {
        if (zone.mirrorOf) return `look ${look.id} mirrors on a zone set`;
        if (!ids.has(String(zone.id))) return `look ${look.id} lists a zone that is not in its zone set`;
      }
    }
    return null;
  }

  /**
   * Apply a full /api/config payload's project fields to the live state —
   * everything a non-wiring-changing save has always applied immediately
   * (pixels/pin/projectId/projectName/projectRevision/projectFingerprint/
   * provisionalSetup/patterns/zoneIds). Shared by that direct-apply path and
   * by `/api/wiring/activate`'s candidate boot below, which — field-for-field
   * against LightweaverStorage.cpp's stageRuntimeConfigJson /
   * activateStagedRuntimeConfig — runs off the ENTIRE staged config once the
   * card reboots into it, not a wiring-only patch of the project it already
   * had.
   */
  function applyConfigProjectFields(payload: Record<string, unknown>) {
    const led = (payload.led || {}) as Record<string, unknown>;
    const nextPixels = Number(led.pixels ?? state.pixels);
    const outputs = configOutputs(led.outputs);
    const nextPin = Number(outputs[0]?.pin ?? state.pin);
    const piece = (payload.piece || {}) as Record<string, unknown>;
    state.pixels = nextPixels;
    state.pin = nextPin;
    // A flipped run is reported back as the real card reports it, so a lone
    // output keeps its saved direction once one of its runs plays reversed.
    const anyReversed = outputs.some(output => output.segments.some(segment => segment.direction === 'reverse'));
    if (outputs.length) state.explicitOutputs = outputs.length > 1 || state.explicitOutputs || anyReversed ? copyOutputs(outputs) : null;
    state.projectId = String(piece.id || payload.projectId || state.projectId);
    state.projectName = String(piece.name || state.projectName);
    state.projectRevision = Number(payload.projectRevision ?? state.projectRevision);
    state.projectFingerprint = String(payload.projectFingerprint ?? state.projectFingerprint);
    state.provisionalSetup = payload.provisional === true;
    if (Number.isSafeInteger(Number(led.maxMilliamps))) (state as { maxMilliamps?: number }).maxMilliamps = Number(led.maxMilliamps);
    // What a card that holds zone sets reports back: the sets it was given.
    (state as { installedZoneSets?: unknown }).installedZoneSets = state.lookZoneSets && Array.isArray(payload.zoneSets) ? payload.zoneSets : null;
    if (state.outputTopology) {
      state.installedWiringRevision = Number(payload.wiringRevision ?? 0);
      state.installedWiringDigest = String(payload.wiringDigest ?? '');
    }
    const looks = (payload.looks || payload.patterns || []) as { id?: string; label?: string }[];
    if (looks.length) {
      state.patterns = looks.map(look => ({
        id: String(look.id || ''),
        label: String(look.label || look.id || ''),
      })).filter(entry => entry.id);
    }
    if (state.explicitOutputs) {
      state.installedLooks = looks.map(look => ({ ...look }));
      state.installedStartupPatternId = String(payload.startupPatternId || '');
    }
    // A save that isn't a wiring change still carries the pushed project's
    // own zone topology — possibly more than one zone (a default project's
    // separate "outer circle" / "inner circle" board, for instance). Adopt
    // every id so a save-then-verify flow (syncRuntimePackageToCard's
    // waitForCardZones) reads back the exact zones the card genuinely holds,
    // not the fixture default.
    const pushedZones = (payload.zones || []) as { id?: string }[];
    const pushedZoneIds = pushedZones.map(zone => String(zone?.id || '').trim()).filter(Boolean);
    if (pushedZoneIds.length) state.zoneIds = pushedZoneIds;
    if (state.explicitOutputs) state.installedZones = pushedZones.map(zone => ({ ...zone }));

    // Timed playlist (F2/F26 contract): absent or disabled means the config
    // carried no `playlist` key at all — field-for-field with
    // buildCardPlaylistConfig, which omits the key rather than sending
    // `enabled: false`. A save that stops sending the block genuinely clears
    // whatever the card was holding, the same way it clears any other field
    // this function applies from a fresh payload.
    const playlistPayload = (payload.playlist || {}) as {
      enabled?: boolean; fadeMs?: number;
      entries?: { patternId?: string; dwellSeconds?: number }[];
    };
    const nextEntries = Array.isArray(playlistPayload.entries)
      ? playlistPayload.entries
          .map(entry => ({
            patternId: String(entry?.patternId || '').trim(),
            dwellSeconds: Math.max(1, Math.min(3600, Math.round(Number(entry?.dwellSeconds) || 30))),
          }))
          .filter(entry => entry.patternId)
      : [];
    state.playlistEntries = nextEntries;
    state.playlistFadeMs = Number.isFinite(Number(playlistPayload.fadeMs)) ? Number(playlistPayload.fadeMs) : 1500;
    state.playlistEnabled = playlistPayload.enabled === true && nextEntries.length > 0;
    // A fresh config write is a new thing to hold, not an instruction to
    // play it — `enabled` alone decides whether THIS install starts playing.
    state.playlistEntryIndex = nextEntries.length ? 0 : -1;
    state.playlistPlaying = state.playlistEnabled;
    state.playlistRemainingSeconds = nextEntries.length ? nextEntries[0].dwellSeconds : 0;
    if (state.playlistPlaying && nextEntries.length) {
      applyPlaylistPatternById(nextEntries[0].patternId);
    }
  }

  /** Restore the project identity a wiring-change activation is about to
   * overwrite — the counterpart to `applyConfigProjectFields`, used on
   * rollback (owner-driven or probation expiry) so a project's id/patterns/
   * revision revert exactly as pixels/pin already did. No-op when the test
   * being rolled back never carried a staged project (e.g. the bare
   * /api/wiring/candidate path [J07], which has no project payload at all). */
  function restorePreTestProjectSnapshot() {
    const snapshot = state.preTestProjectSnapshot;
    if (!snapshot) return;
    state.projectId = snapshot.projectId;
    state.projectName = snapshot.projectName;
    state.projectRevision = snapshot.projectRevision;
    state.projectFingerprint = snapshot.projectFingerprint;
    state.provisionalSetup = snapshot.provisionalSetup;
    state.installedWiringRevision = snapshot.wiringRevision;
    state.installedWiringDigest = snapshot.wiringDigest;
    state.patterns = snapshot.patterns;
    state.zoneIds = snapshot.zoneIds;
    state.installedLooks = snapshot.installedLooks;
    state.installedZones = snapshot.installedZones;
    state.installedStartupPatternId = snapshot.installedStartupPatternId;
    state.playlistEntries = snapshot.playlistEntries;
    state.playlistFadeMs = snapshot.playlistFadeMs;
    state.playlistEnabled = snapshot.playlistEnabled;
    state.playlistPlaying = snapshot.playlistPlaying;
    state.playlistEntryIndex = snapshot.playlistEntryIndex;
    state.playlistRemainingSeconds = snapshot.playlistRemainingSeconds;
    state.currentId = snapshot.currentId;
    state.currentIndex = snapshot.currentIndex;
  }

  let activationGeneration = 0;
  function beginWiringTransaction() {
    state.wiringTransactionOpen = true;
    if (state.outputTopology) state.activationId = `act-demo-${++activationGeneration}`;
  }

  function validWiringOperation(payload: Record<string, unknown>, allowed: boolean) {
    return !state.outputTopology || (allowed && payload.activationId === state.activationId);
  }

  // Opt-in recorded media (state.recordedMedia). Files survive saves.
  const mediaFiles = new Map<string, { bytes: number; sha256: string }>();
  const mediaBatches = new Map<string, Set<string>>();
  const mediaUploads = new Map<string, { file: string; bytes: number; sha256: string; data: Buffer; received: number }>();
  let mediaSerial = 0;
  function mediaRespond(verb: string, payload: Record<string, unknown>): { body: unknown; status: number } {
    const ok = (value: unknown) => ({ body: value, status: 200 });
    const refuse = (error: string, status = 409) => ({ body: { ok: false, error }, status });
    if (!recordedMediaOf(state)) return refuse('no recorded media store', 507);
    if (payload.capability !== 'practice-owner-capability') return refuse('owner capability required', 403);
    const batchId = String(payload.batchId || '');
    if (verb === 'begin' && Array.isArray(payload.assets)) {
      const total = (payload.assets as { bytes?: number }[]).reduce((sum, asset) => sum + (Number(asset.bytes) || 0), 0);
      const limit = recordedMediaOf(state) === 'flash' ? 640 * 1024 : SEQUENCE_MEDIA_MAX_BYTES * 8;
      if (total > limit) return refuse('recordings exceed the card media store', 507);
      const id = `batch-${++mediaSerial}`;
      mediaBatches.set(id, new Set((payload.assets as { file?: string }[]).map(asset => String(asset.file))));
      return ok({ ok: true, batchId: id, chunkBytes: 2048 });
    }
    if (!mediaBatches.has(batchId)) return refuse('unknown batch');
    if (verb === 'begin') {
      const file = String(payload.file || '');
      if (!mediaBatches.get(batchId)!.has(file)) return refuse('file not reserved');
      const uploadId = `upload-${++mediaSerial}`;
      const present = mediaFiles.get(file);
      mediaUploads.set(uploadId, { file, bytes: Number(payload.bytes), sha256: String(payload.sha256), data: Buffer.alloc(Number(payload.bytes) || 0), received: 0 });
      return ok({ ok: true, uploadId, chunkBytes: 2048, alreadyPresent: Boolean(present && present.sha256 === payload.sha256) });
    }
    if (verb === 'abort') {
      if (payload.uploadId) mediaUploads.delete(String(payload.uploadId));
      else mediaBatches.delete(batchId);
      return ok({ ok: true });
    }
    const upload = mediaUploads.get(String(payload.uploadId || ''));
    if (verb === 'chunk') {
      if (!upload || Number(payload.offset) !== upload.received) return refuse('chunk out of order');
      const chunk = Buffer.from(String(payload.data || ''), 'base64');
      chunk.copy(upload.data, upload.received);
      upload.received += chunk.length;
      return ok({ ok: true, received: upload.received });
    }
    if (verb === 'commit') {
      if (!upload) return refuse('unknown upload');
      const present = mediaFiles.get(upload.file);
      if (!(present && present.sha256 === upload.sha256)) {
        const sha256 = createHash('sha256').update(upload.data).digest('hex');
        if (upload.received !== upload.bytes || sha256 !== upload.sha256) return refuse('media hash mismatch', 422);
        mediaFiles.set(upload.file, { bytes: upload.bytes, sha256 });
      }
      const stored = mediaFiles.get(upload.file)!;
      return ok({ ok: true, file: upload.file, bytes: stored.bytes, sha256: stored.sha256 });
    }
    if (verb === 'read') {
      const file = String(payload.file || '');
      const stored = mediaFiles.get(file);
      if (!stored) return refuse('media not found', 404);
      return ok({ ok: true, file, bytes: stored.bytes, sha256: stored.sha256 });
    }
    return refuse('unknown media verb', 404);
  }

  // Direct requests and the bridge relay share this card state.
  function respond(method: string, path: string, body: unknown): { body: unknown; status: number } {
    const ok = (value: unknown) => ({ body: value, status: 200 });
    const payload = (body || {}) as Record<string, unknown>;
    const refusal = refusals.get(path);
    if (refusal && refusal.times > 0) {
      refusal.times -= 1;
      if (refusal.times === 0) refusals.delete(path);
      return { body: refusal.body, status: refusal.status };
    }
    switch (path) {
      case '/api/owner/capability':
        // Firmware 1.2.6+ grants this with no touch; an older card wants a press first.
        if (!state.ownerNoTouch) return { body: { ok: false, error: 'touch a card control to pair' }, status: 403 };
        return ok({ ok: true, capability: 'practice-owner-capability', cardId: state.cardId, bootId: state.bootId, expiresInMs: 60000, projectHead: payload.expectedProjectHead || '' });
      // Recorded media upload (LightweaverMedia.cpp): a batch reserves the
      // files, each is sent in 2048-byte chunks, committed, then read back.
      case '/api/media/begin':
      case '/api/media/chunk':
      case '/api/media/commit':
      case '/api/media/read':
      case '/api/media/abort':
        return mediaRespond(path.slice('/api/media/'.length), payload);
      case '/api/projects/list':
        return ok({
          ok: true, quotaBytes: PROJECT_QUOTA_BYTES, usedBytes: state.projectStore ? state.projectStore.text.length : 0,
          projects: state.projectStore ? [{ projectId: state.projectStore.projectId, head: state.projectStore.head, knownGood: state.projectStore.head }] : [],
        });
      case '/api/projects/read':
        if (!state.projectStore || projectQuery.get('id') !== state.projectStore.projectId) return { body: { ok: false, error: 'project not found' }, status: 404 };
        return ok(JSON.parse(state.projectStore.text));
      case '/api/projects/preflight': {
        const total = Number(payload.totalBytes) || 0;
        if (!total || total > PROJECT_MAX_BYTES) return ok({ ok: false, reason: 'quota-exceeded', message: 'complete project exceeds card capacity' });
        if (state.projectStore && String(payload.expectedHead || '') !== state.projectStore.head) return ok({ ok: false, reason: 'head-conflict', message: 'stale expected head' });
        return ok({ ok: true, chunkSize: 2048 });
      }
      case '/api/projects/begin': {
        const total = Number(payload.totalBytes) || 0;
        if (!total || total > PROJECT_MAX_BYTES) return { body: { ok: false, error: 'complete project exceeds card capacity' }, status: 507 };
        projectStaging = { projectId: String(payload.projectId), totalBytes: total, contentHash: String(payload.contentHash), chunks: [], received: 0, expectedHead: String(payload.expectedHead || '') };
        return ok({ ok: true });
      }
      case '/api/projects/chunk': {
        if (!projectStaging) return { body: { ok: false, error: 'no project staging transaction' }, status: 409 };
        const bytes = Buffer.from(String(payload.data || ''), 'base64');
        projectStaging.chunks.push(bytes);
        projectStaging.received += bytes.length;
        return ok({ ok: true });
      }
      case '/api/projects/commit': {
        const staged = projectStaging;
        if (!staged || staged.received !== staged.totalBytes) return { body: { ok: false, error: 'project upload incomplete' }, status: 409 };
        projectStaging = null;
        const text = Buffer.concat(staged.chunks).toString('utf8');
        const envelope = JSON.parse(text);
        if (envelope.contentHash !== staged.contentHash || sha256Canonical(envelope) !== payload.transferHash) {
          return { body: { ok: false, error: 'project hash mismatch' }, status: 409 };
        }
        state.projectStore = { projectId: staged.projectId, head: envelope.contentHash, text };
        state.stateRevision += 1;
        return ok({ ok: true, head: envelope.contentHash, capabilityHeadAdvanced: true });
      }
      case '/api/projects/delete':
        if (!state.projectStore || state.projectStore.projectId !== String(payload.projectId)) return { body: { ok: false, error: 'project not found' }, status: 404 };
        state.projectStore = null;
        return ok({ ok: true });
      case '/api/status':
        return ok({
          ...statusBody(state),
          ...(previewPlayback ? {
            streaming: previewPlayback.streaming,
            frameSource: previewPlayback.streaming ? 'studio' : 'internal',
            lwOutput: { ...(statusBody(state) as { lwOutput: object }).lwOutput, sourceClass: previewPlayback.streaming ? 'external' : 'local' },
          } : {}),
        });
      case '/api/firmware-info':
        return ok({
          ...statusBody(state),
          // The real card's firmware-info carries these two at top level
          // (fixtures/real-card-bench-2026-11-21/firmware-info.json); the
          // count write compares them with /api/status before it sends.
          ledType: (statusBody(state) as { led?: { type?: string } }).led?.type || 'WS2812B',
          outputColor: {
            contract: 1,
            colorOrder: (statusBody(state) as { led?: { colorOrder?: string } }).led?.colorOrder || 'GRB',
            gammaEnabled: false, gammaValue: 2.2, calibration: { red: 1, green: 1, blue: 1 },
          },
          // The card's button/dial pins, as firmware-info reports them. Opt-in
          // (state.firmwareControls) so fixtures without them keep today's shape.
          ...((state as { firmwareControls?: unknown }).firmwareControls ? { controls: (state as { firmwareControls?: unknown }).firmwareControls } : {}),
          // Firmware-info, not status, carries physicalFrameOrder on the real
          // card (firmware LightweaverWeb.cpp handleFirmwareInfo; trace
          // fixtures/real-card-bench-2026-11-21/firmware-info.json). Without it
          // every physical-order light frame from Studio was refused here.
          capabilities: {
            ...(statusBody(state) as { capabilities?: Record<string, unknown> }).capabilities,
            outputColor: 1,
            physicalFrameOrder: { version: 1 },
            // Firmware-info carries this (LightweaverWeb.cpp handleFirmwareInfo).
            ...(recordedMediaOf(state) ? { sequenceMedia: { version: 2, maxBytes: SEQUENCE_MEDIA_MAX_BYTES, chunkBytes: 2048 } } : {}),
          },
          bridgeVersion: 6,
          build: state.buildId,
          pixels: state.pixels,
          // Opt-out (state.omitLookCount): an older card that does not report it.
          lookCount: (state as { omitLookCount?: boolean }).omitLookCount ? undefined : state.patterns.length,
          freeHeap: 180000,
          rssi: -52,
        });
      case '/api/patterns': {
        // Opt-in (state.patternsReadBackLimit): the card answers only the
        // first N looks, a short read-back (L1).
        const limit = (state as { patternsReadBackLimit?: number }).patternsReadBackLimit;
        const body = patternsBody(state) as { patterns?: unknown[] };
        return ok(Number.isInteger(limit) ? { ...body, patterns: (body.patterns || []).slice(0, limit) } : body);
      }
      case '/api/zones':
        return ok({
          syncZones: previewPlayback?.syncZones ?? state.syncZones ?? true,
          blackout: state.currentId === 'blackout',
          kaleidoscopeMappings: [],
          zones: zonesFor(state).map(zone => ({
            ...zone,
            patternId: previewPlayback?.zones.find(item => item.id === zone.id)?.patternId ?? zone.patternId,
          })),
        });
      case '/api/sound/levels': {
        // Firmware 1.3.0: {"l":[bass,mid,hi]}, whole numbers 0..255. Kept in RAM
        // only on the real card; here it is recorded in the request log.
        const levels = (body as { l?: unknown } | null)?.l;
        const valid = state.soundLevels && Array.isArray(levels) && levels.length === 3
          && levels.every(value => Number.isInteger(value) && value >= 0 && value <= 255);
        return valid ? ok({ ok: true }) : { body: { ok: false, error: 'levels must be {"l":[bass,mid,hi]} with whole numbers 0 to 255' }, status: state.soundLevels ? 400 : 404 };
      }
      case '/api/control':
        if (state.commandReady === false) {
          return {
            body: {
              ok: false, error: 'card is not ready for runtime control',
              cardId: state.cardId, bootId: state.bootId,
              runtimePhase: state.runtimePhase || 'starting', commandReady: false,
            },
            status: 423,
          };
        }
        if (typeof payload.colorOrder === 'string' && /^[RGBW]{3,4}$/.test(payload.colorOrder)) {
          (state as { liveColorOrder?: string }).liveColorOrder = payload.colorOrder;
          state.stateRevision += 1;
        }
        if (previewPlayback) {
          if (payload.cancelStream) previewPlayback.streaming = false;
          if (typeof payload.syncZones === 'boolean') previewPlayback.syncZones = payload.syncZones;
          const id = typeof payload.patternId === 'string' ? payload.patternId : '';
          const installed = options.previewPlayback?.installedLook;
          if (id && (state.patterns.some(pattern => pattern.id === id) || payload.zone)) {
            const targets = targetZoneIds(payload);
            for (const zone of previewPlayback.zones) {
              if (!targets.includes(zone.id)) continue;
              if (!payload.zone && installed?.id === id) {
                zone.patternId = options.previewPlayback?.zones.find(initial => initial.id === zone.id)?.patternId ?? id;
                zoneControlsFor(state, zone.id).brightness = installed.brightness;
              } else {
                zone.patternId = id;
              }
            }
            state.currentId = payload.zone && previewPlayback.zones.length > 1 ? '' : id;
            state.currentIndex = payload.zone ? -1 : state.patterns.findIndex(pattern => pattern.id === id);
            applyZoneControlFields(payload);
            state.playlistPlaying = false;
            state.stateRevision += 1;
            return ok(controlAcknowledgement(state, payload));
          }
        }
        applyControl(payload);
        return ok(controlAcknowledgement(state, payload));
      case '/api/identify':
        return ok({ ok: true, cardId: state.cardId });
      case '/api/recover-lights': {
        // NOT routed through applyControl. Real firmware's runtimeRecoverLights
        // (main.cpp) is not constrained by /api/control's known-pattern-list
        // rule — it unconditionally applies whatever patternId it is given
        // (rendering a fallback warm frame when the id names nothing it
        // recognises) and always clears blackout on every zone. Every recovery
        // call in Studio sends patternId 'warm-white', which is not one of the
        // matrix fixture's three named patterns (aurora/plasma/fire), so
        // reusing applyControl's /api/control-shaped restriction here left a
        // blacked-out simulated card blacked out forever after every recovery
        // (F16: the real card recovered fine; only this fixture was wrong).
        state.stateRevision += 1;
        applyZoneControlFields(payload);
        const requestedId = String(payload.patternId || '').trim() || 'warm-white';
        state.currentIndex = state.patterns.findIndex(pattern => pattern.id === requestedId);
        state.currentId = requestedId;
        return ok({
          ok: true, accepted: true, recovered: true, cardId: state.cardId,
          patternId: state.currentId,
          diagnostics: {
            rendered: true, framePrepared: true, frameSubmitted: true,
            pixels: state.pixels, nonBlackPixels: Math.max(1, state.pixels),
            brightnessByte: 166, brightnessLimit: 255, blackout: false, streaming: false,
          },
        });
      }
      case '/api/clear-project':
        if (payload.confirm !== 'CLEAR') {
          return { body: { ok: false, error: 'missing confirmation' }, status: 400 };
        }
        state.projectId = '';
        state.projectName = '';
        state.projectFingerprint = '';
        state.projectRevision = 0;
        state.provisionalSetup = false;
        state.pixels = 0;
        state.explicitOutputs = null;
        state.patterns = [];
        state.installedLooks = null;
        state.installedZones = null;
        state.installedStartupPatternId = null;
        state.zoneIds = [ZONE_ID];
        state.currentIndex = -1;
        state.currentId = 'blackout';
        state.bootId = `${state.bootId}-cleared`;
        return {
          body: { ok: true, accepted: true, wifiPreserved: true, requiresReboot: true, message: 'cleared' },
          status: 202,
        };
      case '/api/wiring/status':
        return ok(wiringStatusBody(state));
      case '/api/wiring/candidate': {
        // Added for journey-edits.spec.ts [J07]: stageCardWiringCandidate() in
        // src/lib/cardWiringSafety.js posts here directly (a bare stage, no
        // full project save), and nothing in this suite modelled it before —
        // every other wiring-change fixture went through the `/api/config`
        // "wiringChanged" branch below instead. Mirrors that branch's staging
        // behaviour exactly so the real stage -> activate -> confirm cycle can
        // be driven end to end against this simulator.
        const candidate = (payload.candidate || {}) as Record<string, unknown>;
        const led = (candidate.led || {}) as Record<string, unknown>;
        const nextPixels = Number(led.pixels ?? state.pixels);
        const outputs = configOutputs(led.outputs);
        const nextPin = Number(outputs[0]?.pin ?? state.pin);
        if (state.outputTopology) {
          const error = validateOutputTopology(state.outputTopology, outputs, nextPixels, simulatedControlPins(candidate));
          if (error) return { body: { ok: false, error }, status: 400 };
        }
        beginWiringTransaction();
        state.stagedPixels = nextPixels;
        state.stagedPin = nextPin;
        // Bare candidate requests may carry only a pin; legacy cards derive
        // the complete output from stagedPixels/stagedPin after activation.
        state.stagedOutputs = outputs.length
          && outputs.every(output => Number.isFinite(output.pixels) && output.segments.length)
          ? copyOutputs(outputs) : undefined;
        // Production sends the complete prepared runtime config as the
        // candidate. A direct J07 bare-wiring probe has no project identity,
        // so only that narrower shape leaves the active project untouched.
        state.stagedConfigPayload = candidate.projectFingerprint ? candidate : undefined;
        if (state.minimalWiringCandidateAck) {
          return ok({ ok: true, state: 'staged', activationId: state.activationId ?? STAGED_ACTIVATION_ID, nextStep: 'activate' });
        }
        return ok(wiringStatusBody(state));
      }
      case '/api/wiring/activate': {
        if (!validWiringOperation(payload, state.wiringTransactionOpen)) {
          return { body: { ok: false, error: 'activation id does not match a staged candidate' }, status: 400 };
        }
        // The card boots the candidate and enters probation with a new bootId,
        // exactly as the firmware does — which is what makes Studio have to
        // survive a reboot mid-install. Save what was running before, so a
        // rollback (owner-driven or on probation expiry) has something to
        // return to.
        state.preTestPixels = state.pixels;
        state.preTestPin = state.pin;
        state.preTestOutputs = state.explicitOutputs ? copyOutputs(state.explicitOutputs) : null;
        if (Number.isFinite(state.stagedPixels)) state.pixels = Number(state.stagedPixels);
        if (Number.isFinite(state.stagedPin)) state.pin = Number(state.stagedPin);
        if (state.stagedOutputs && !state.stagedConfigPayload) state.explicitOutputs = copyOutputs(state.stagedOutputs);
        // A wiring-changing /api/config staged the ENTIRE project, not just
        // pixels/pin (see applyConfigProjectFields above) — the candidate
        // boot this activation triggers runs off that whole config, exactly
        // as firmware's activateStagedRuntimeConfig does. Snapshot what the
        // card was holding first so a rollback can put it back complete, not
        // just its wiring.
        if (state.stagedConfigPayload) {
          state.preTestProjectSnapshot = {
            projectId: state.projectId,
            projectName: state.projectName,
            projectRevision: state.projectRevision,
            projectFingerprint: state.projectFingerprint,
            provisionalSetup: state.provisionalSetup,
            wiringRevision: state.installedWiringRevision,
            wiringDigest: state.installedWiringDigest,
            patterns: state.patterns.map(pattern => ({ ...pattern })),
            zoneIds: [...state.zoneIds],
            installedLooks: state.installedLooks?.map(look => ({ ...look })) || null,
            installedZones: state.installedZones?.map(zone => ({ ...zone })) || null,
            installedStartupPatternId: state.installedStartupPatternId,
            playlistEntries: state.playlistEntries.map(entry => ({ ...entry })),
            playlistFadeMs: state.playlistFadeMs,
            playlistEnabled: state.playlistEnabled,
            playlistPlaying: state.playlistPlaying,
            playlistEntryIndex: state.playlistEntryIndex,
            playlistRemainingSeconds: state.playlistRemainingSeconds,
            currentId: state.currentId,
            currentIndex: state.currentIndex,
          };
          applyConfigProjectFields(state.stagedConfigPayload);
        }
        state.wiringTransactionOpen = false;
        state.wiringTestActive = true;
        state.wiringProbationRemainingMs = WIRING_PROBATION_MS;
        state.bootId = `${state.bootId}-act`;
        // respond() runs after the in-flight quiet check, so this reply still
        // goes out; everything after it meets the restart.
        if (restartAfterActivateMs) beginPlannedRestart(restartAfterActivateMs);
        return ok({
          ok: true, state: 'testing', activationId: state.activationId ?? STAGED_ACTIVATION_ID,
          rebooting: true, remainingProbationMs: WIRING_PROBATION_MS,
          nextStep: 'confirm-physical-lights',
          currentOutputs: wiringStatusBody(state).currentOutputs,
        });
      }
      case '/api/wiring/confirm':
      case '/api/wiring/rollback': {
        const rollback = path.endsWith('rollback');
        if (!validWiringOperation(payload, state.wiringTestActive || (rollback && state.wiringTransactionOpen))) {
          return { body: { ok: false, error: 'activation id does not match an active candidate' }, status: 400 };
        }
        const activationId = state.activationId ?? STAGED_ACTIVATION_ID;
        state.activationId = undefined;
        // A confirm promotes the candidate that is already running (activate
        // applied it); a rollback returns to what was running before the
        // test, exactly as the firmware's own rollback reboot does.
        if (rollback) {
          if (state.preTestPixels !== undefined) state.pixels = state.preTestPixels;
          if (state.preTestPin !== undefined) state.pin = state.preTestPin;
          if (state.preTestOutputs !== undefined) state.explicitOutputs = state.preTestOutputs ? copyOutputs(state.preTestOutputs) : null;
          restorePreTestProjectSnapshot();
        }
        state.wiringTransactionOpen = false;
        state.wiringTestActive = false;
        state.wiringProbationRemainingMs = 0;
        state.stagedPixels = undefined;
        state.stagedPin = undefined;
        state.stagedOutputs = undefined;
        state.stagedConfigPayload = undefined;
        state.preTestPixels = undefined;
        state.preTestPin = undefined;
        state.preTestOutputs = undefined;
        state.preTestProjectSnapshot = undefined;
        if (rollback) state.bootId = `${state.bootId}-rb`;
        return ok({
          ok: true, state: rollback ? 'rolled-back' : 'known-good',
          activationId, rebooting: rollback,
          remainingProbationMs: 0, nextStep: rollback ? 'find-led-wire' : 'none',
          currentOutputs: wiringStatusBody(state).currentOutputs,
        });
      }
      case '/api/reboot':
        if (restartAfterSaveMs) {
          // Reply first, then go off the air (firmware: delay(250); restart).
          scheduleSaveRestart();
          return ok({ ok: true, message: 'rebooting' });
        }
        state.bootId = `${state.bootId}-r`;
        return ok({ ok: true, message: 'rebooting' });
      case '/api/card-name': {
        // Firmware 1.2.21 handleCardNamePost: a JSON {cardName}, at most 32
        // bytes of printable text, no touch. Kept through project saves.
        if (!state.cardNameSupported || method !== 'POST') return { body: { ok: false, error: 'not found' }, status: 404 };
        const requested = (body as { cardName?: unknown } | null)?.cardName;
        const name = typeof requested === 'string' ? requested.trim() : null;
        if (name === null || Buffer.byteLength(name, 'utf8') > 32 || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(name)) {
          return { body: { ok: false, error: 'card name must be printable text of at most 32 bytes' }, status: 400 };
        }
        state.cardName = name;
        return ok({ ok: true, cardName: name, cardId: state.cardId, bootId: state.bootId });
      }
      case '/api/config': {
        // The firmware's actual rule (LightweaverStorage.cpp
        // runtimeConfigJsonChangesWiring, F14): a REWIRE — output identity/
        // pin, LED type, current ceiling, segment count/id/reversed — is
        // staged, not applied, and waits for a human to confirm the lights
        // still look right through the candidate dance. A changed PIXEL
        // COUNT on the SAME outputs is the length the owner typed: apply it
        // and reboot AT ONCE, no candidate dance. Firmware's own comment:
        // "Pixel count on the same outputs is the length the owner typed —
        // save and reboot, do not send them through the LED-check candidate
        // dance." Legacy one-output fixtures track pin identity. Opt-in
        // explicit outputs also track output and segment identity/direction.
        // Neither mode treats pixel length alone as a wiring change.
        const led = (payload.led || {}) as Record<string, unknown>;
        const nextPixels = Number(led.pixels ?? state.pixels);
        const outputs = configOutputs(led.outputs);
        const nextPin = Number(outputs[0]?.pin ?? state.pin);
        const zoneSetProblem = zoneSetsError(payload);
        if (zoneSetProblem) return { body: { ok: false, error: zoneSetProblem }, status: 400 };
        if (state.outputTopology) {
          const error = validateOutputTopology(state.outputTopology, outputs, nextPixels, simulatedControlPins(payload));
          if (error) return { body: { ok: false, error }, status: 400 };
        }
        const wiringChanged = state.pixels > 0 && (state.explicitOutputs || outputs.length > 1
          ? outputWiringKey(outputs, directSavesOf(state))
            !== outputWiringKey(reportedOutputs(state), directSavesOf(state))
          : nextPin !== state.pin);
        const pixelCountChanged = state.pixels > 0 && nextPixels !== state.pixels;

        if (wiringChanged) {
          beginWiringTransaction();
          state.stagedPixels = nextPixels;
          state.stagedPin = nextPin;
          if (outputs.length) state.stagedOutputs = copyOutputs(outputs);
          // Stage the WHOLE payload, not just the wiring fields — see
          // applyConfigProjectFields's doc comment. Applied (and the pre-test
          // project snapshotted) when /api/wiring/activate boots the
          // candidate, exactly like a real card's confirm-pending reboot.
          state.stagedConfigPayload = payload;
          return {
            body: {
              ok: true, state: 'staged', activationId: state.activationId ?? STAGED_ACTIVATION_ID,
              message: 'wiring change staged', requiresReboot: false,
              requiresConfirmation: true,
            },
            status: 200,
          };
        }

        applyConfigProjectFields(payload);

        if (restartAfterSaveMs) {
          // The real card's rule: every accepted save restarts the card.
          scheduleSaveRestart();
          return ok({ ok: true, message: 'saved', requiresReboot: true });
        }

        if (pixelCountChanged) {
          // The write above already landed for real — state was just
          // mutated. What a real card loses next is the reply itself, mid-
          // restart: it saves and restarts at once (F14). Model the whole
          // thing: drop THIS one reply (the write already landed; a naive
          // "no reply, so retry" would resend a real second command, which
          // is exactly the duplicate write the journey contract forbids),
          // and take the card off the air for a beat under a new boot id —
          // the same shape `reboot()` produces, just delayed so a caller
          // polling status mid-window genuinely finds the card gone before
          // it answers again.
          state.bootId = `${state.bootId}-r`;
          state.stateRevision += 1;
          offline = true;
          setTimeout(() => { offline = false; }, 1500);
          dropRepliesAfterApply.set('/api/config', (dropRepliesAfterApply.get('/api/config') || 0) + 1);
        }

        return ok({ ok: true, message: 'applied', requiresReboot: pixelCountChanged });
      }
      case '/api/beacon/port': {
        // Field-for-field against LightweaverWeb.cpp's factory beacon probe
        // (src/lib/beaconProbe.js): GET lists the ports this card can light
        // right now (only while it is not yet holding a real project — the
        // beacon steps aside for the ordinary frame path the moment a project
        // exists), POST {gpio} pins one, POST {release:true} hands it back.
        // A simulator that answered the same body for every method (the
        // original stub here) could not model strip discovery's port-probe
        // step at all — every pin looked lit and none looked released.
        const controlPins = simulatedControlPins();
        const ports = state.outputTopology
          ? state.outputTopology.outputPins.filter(pin => !controlPins.includes(pin))
          : BEACON_PORTS;
        if (method === 'GET') {
          return ok({
            ok: true,
            available: !hasProject(state) || state.provisionalSetup === true,
            ports,
            pixelsPerPort: 8,
          });
        }
        if (payload.release === true) {
          state.beaconPinned = null;
          return ok({ ok: true, pinned: false });
        }
        const gpio = Number(payload.gpio);
        if (!ports.includes(gpio)) {
          return { body: { ok: false, error: 'this card cannot light that port right now' }, status: 409 };
        }
        state.beaconPinned = gpio;
        return ok({ ok: true, pinned: true, gpio, litPixels: 8, holdMs: 20000 });
      }
      default:
        // Recorded, not silently swallowed. A path that matters to the journey
        // and is missing here fails the matrix loudly rather than 404-ing and
        // letting Studio degrade into a workaround.
        if (!unhandled.includes(path)) unhandled.push(path);
        return { body: { ok: false, error: 'not-modelled-by-simulator', path }, status: 404 };
    }
  }

  /** Exactly the relay table in the card's own page (LightweaverWeb.cpp). */
  const BRIDGE_PATHS: Record<string, { method: string; path: string }> = {
    status: { method: 'GET', path: '/api/status' },
    ping: { method: 'GET', path: '/api/status' },
    zones: { method: 'GET', path: '/api/zones' },
    patterns: { method: 'GET', path: '/api/patterns' },
    'firmware-info': { method: 'GET', path: '/api/firmware-info' },
    control: { method: 'POST', path: '/api/control' },
    'recover-lights': { method: 'POST', path: '/api/recover-lights' },
    'clear-project': { method: 'POST', path: '/api/clear-project' },
    'wiring-status': { method: 'GET', path: '/api/wiring/status' },
    'wiring-candidate': { method: 'POST', path: '/api/wiring/candidate' },
    'wiring-activate': { method: 'POST', path: '/api/wiring/activate' },
    'wiring-confirm': { method: 'POST', path: '/api/wiring/confirm' },
    'wiring-rollback': { method: 'POST', path: '/api/wiring/rollback' },
    'beacon-ports': { method: 'GET', path: '/api/beacon/port' },
    'beacon-port': { method: 'POST', path: '/api/beacon/port' },
    reboot: { method: 'POST', path: '/api/reboot' },
    config: { method: 'POST', path: '/api/config' },
  };

  async function handle(route: Route) {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const method = request.method();

    if (offline) return route.abort('connectionrefused');
    if (method !== 'OPTIONS' && await waitOutQuiet()) {
      return route.abort('timedout').catch(() => {});
    }
    if (cutNextRequest && method !== 'OPTIONS') {
      cutNextRequest = false;
      return route.abort('connectionreset');
    }
    if (dropped < state.dropFirstRequests) {
      dropped += 1;
      return route.abort('connectionrefused');
    }

    if (method === 'OPTIONS') {
      return route.fulfill({
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
          'Access-Control-Allow-Headers': '*',
          'Access-Control-Allow-Private-Network': 'true',
        },
      });
    }

    let body: unknown = null;
    if (method !== 'GET') {
      try { body = JSON.parse(request.postData() || 'null'); } catch { body = request.postData(); }
    }
    requests.push({ method, path, body, at: Date.now() });

    await new Promise(resolve => setTimeout(resolve, (method === 'GET' ? latency.read : latency.write) + stressDelayMs + takeDelay(path)));
    // A restart or silence that began while this request was in flight
    // swallows it too: the card went away before it could answer.
    if (await waitOutQuiet()) return route.abort('timedout').catch(() => {});

    projectQuery = new URL(request.url()).searchParams;
    if (path === '/api/frame' && method === 'GET' && state.frameReadback) {
      // The practice card has no pixel model, so every LED reads black. The
      // header is the real one (see lib/wallCheck.js, parseCardFrame).
      const start = Math.max(0, Number(projectQuery.get('start') || 0) | 0);
      const count = Math.max(0, Math.min(2048, Number(projectQuery.get('count') || 0) | 0, Math.max(0, state.pixels - start)));
      const frame = Buffer.alloc(20 + count * 3);
      frame.write('LWF1', 0, 'ascii');
      frame[4] = (previewPlayback?.streaming ? 1 : 0) | (state.currentId === 'blackout' ? 2 : 0);
      frame[5] = Math.max(0, state.currentIndex || 0) & 0xff;
      frame[6] = 0;
      frame[7] = 255;
      frame.writeUInt16LE(state.pixels, 8);
      frame.writeUInt16LE(start, 10);
      frame.writeUInt16LE(count, 12);
      frame.writeUInt32LE(Date.now() >>> 0, 14);
      frame.writeUInt16LE(state.stateRevision & 0xffff, 18);
      return route.fulfill({ status: 200, contentType: 'application/octet-stream', headers: { 'Access-Control-Allow-Origin': '*' }, body: frame });
    }
    const answer = respond(method, path, body);

    // The write already landed above — respond() mutated state — but the
    // reply the owner would use to know that is withheld, modelling exactly
    // the case that makes a naive "no reply, so retry" turn one real command
    // into two.
    const dropCount = dropRepliesAfterApply.get(path);
    if (dropCount && dropCount > 0) {
      const remaining = dropCount - 1;
      if (remaining > 0) dropRepliesAfterApply.set(path, remaining);
      else dropRepliesAfterApply.delete(path);
      return route.abort('connectionrefused');
    }

    // The write and its fixed latency timer already ran above — a test
    // holding this path is waiting on the UI's pending state, not on the
    // card. Hold the reply itself, one-shot, until released.
    const heldGate = heldReplyGates.get(path);
    if (heldGate) {
      heldReplyGates.delete(path);
      await heldGate;
    }

    const cutLeft = truncations.get(path);
    if (cutLeft && cutLeft > 0) {
      if (cutLeft > 1) truncations.set(path, cutLeft - 1); else truncations.delete(path);
      const full = JSON.stringify(answer.body);
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: { 'Access-Control-Allow-Origin': '*' },
        body: full.slice(0, Math.max(1, Math.floor(full.length / 2))),
      });
    }

    if (cutAfterReply) { cutAfterReply = false; cutNextRequest = true; }
    return route.fulfill({
      status: answer.status,
      contentType: 'application/json',
      headers: { 'Access-Control-Allow-Origin': '*' },
      body: JSON.stringify(answer.body),
    });
  }

  return {
    state,
    requests,
    unhandled,
    mediaFiles,
    frames,
    lastFrameHost: () => lastFrameHost,
    playingId: () => state.currentId,
    refuse(path, refusal) {
      refusals.set(path, {
        status: refusal.status,
        // Default to the firmware's own shape for a not-ready refusal, which is
        // by far the most common one an owner meets: the card is still booting.
        body: refusal.body ?? {
          ok: false,
          error: 'runtime not ready',
          cardId: state.cardId,
          bootId: state.bootId,
          runtimePhase: 'starting',
          commandReady: false,
        },
        times: refusal.times ?? 1,
      });
    },
    reboot() {
      state.bootId = `boot-matrix-${Date.now()}`;
      state.stateRevision = 1;
      state.currentIndex = -1;
      state.currentId = 'blackout';
      if (state.outputTopology && state.installedStartupPatternId) {
        applyPlaylistPatternById(state.installedStartupPatternId);
      }
    },
    setReplyDelay(ms) { stressDelayMs = ms; },
    silenceFor(ms) { silentUntil = Math.max(silentUntil, Date.now() + ms); },
    answerAfter(path, ms, times = 1) { delayedAnswers.push({ path, ms, times }); },
    isRestarting() { return Date.now() < restartingUntil || restartPendingTimer !== null; },
    setRestartSilence(ms) { restartAfterSaveMs = Math.max(0, Number(ms) || 0); },
    truncateNext(path, times = 1) { truncations.set(path, times); },
    cutAfterNextReply() { cutAfterReply = true; },
    goOffline() { offline = true; },
    goOnline() { offline = false; },
    outOfBandBlackout(on) {
      state.stateRevision += 1;
      if (on) {
        state.currentIndex = -1;
        state.currentId = 'blackout';
        return;
      }
      const fallback = state.patterns[0]?.id || 'warm-white';
      state.currentIndex = state.patterns.findIndex(pattern => pattern.id === fallback);
      state.currentId = fallback;
    },
    beginWiringTest(options = {}) {
      state.preTestPixels = state.pixels;
      state.preTestPin = state.pin;
      state.preTestOutputs = state.explicitOutputs ? copyOutputs(state.explicitOutputs) : null;
      if (Number.isFinite(options.pixels)) state.pixels = Number(options.pixels);
      if (Number.isFinite(options.pin)) state.pin = Number(options.pin);
      if (state.explicitOutputs && state.explicitOutputs.length) {
        const outputs = copyOutputs(state.explicitOutputs);
        outputs[0].pin = state.pin;
        outputs[0].pixels += state.pixels - outputs.reduce((sum, output) => sum + output.pixels, 0);
        state.explicitOutputs = outputs;
      }
      state.wiringTransactionOpen = false;
      state.wiringTestActive = true;
      state.wiringProbationRemainingMs = WIRING_PROBATION_MS;
      if (state.outputTopology) state.activationId = `act-demo-${++activationGeneration}`;
      state.bootId = `${state.bootId}-act`;
    },
    expireWiringProbation() {
      if (!state.wiringTestActive) return;
      if (state.preTestPixels !== undefined) state.pixels = state.preTestPixels;
      if (state.preTestPin !== undefined) state.pin = state.preTestPin;
      if (state.preTestOutputs !== undefined) state.explicitOutputs = state.preTestOutputs ? copyOutputs(state.preTestOutputs) : null;
      state.wiringTransactionOpen = false;
      restorePreTestProjectSnapshot();
      state.wiringTestActive = false;
      state.wiringProbationRemainingMs = 0;
      state.stagedPixels = undefined;
      state.stagedPin = undefined;
      state.stagedOutputs = undefined;
      state.stagedConfigPayload = undefined;
      state.preTestPixels = undefined;
      state.preTestPin = undefined;
      state.preTestOutputs = undefined;
      state.preTestProjectSnapshot = undefined;
      state.activationId = undefined;
      state.bootId = `${state.bootId}-exp`;
    },
    respondThenDrop(path, options = {}) {
      const times = options.times ?? 1;
      dropRepliesAfterApply.set(path, (dropRepliesAfterApply.get(path) || 0) + times);
    },
    frameSocketGate: null as (() => boolean) | null,
    dropFrameSockets() {
      if (previewPlayback) previewPlayback.streaming = false;
      for (const socket of [...openFrameSockets]) { try { void socket.close({ code: 1006, reason: 'card restarted' }); } catch { /* already closed */ } }
      openFrameSockets.clear();
    },
    holdNextReply(path) {
      let release: () => void = () => {};
      const gate = new Promise<void>(resolve => { release = resolve; });
      heldReplyGates.set(path, gate);
      return () => release();
    },
    async install(page: Page) {
      const self = this as { frameSocketGate: (() => boolean) | null };
      for (const host of CARD_HOSTS) {
        await page.route(`http://${host}/**`, handle);
        await page.route(`https://${host}/**`, handle);
        // The frame streamer's direct transport (cardFrameStream.js) opens
        // ws://<host>:81/ws itself — a page.route on the HTTP origin above
        // never sees it. Without this the strip-discovery probe/decade/
        // end-marker steps run against a stream that can never open, which
        // reads to Studio as "the card is not reaching us" even though every
        // HTTP fact about the card is fine.
        await page.routeWebSocket(`ws://${host}:81/ws`, socket => {
          if (self.frameSocketGate?.()) { void socket.close({ code: 1006, reason: 'card unreachable' }); return; }
          openFrameSockets.add(socket);
          socket.onClose(() => { openFrameSockets.delete(socket); });
          socket.onMessage(message => {
            if (self.frameSocketGate?.()) return;
            try {
              const payload = JSON.parse(String(message));
              const pixels = payload?.seg?.[0]?.i;
              if (Array.isArray(pixels)) {
                frames.push(pixels);
                lastFrameHost = host;
                if (previewPlayback) previewPlayback.streaming = true;
              }
            } catch { /* not a frame chunk this simulator understands — ignored, not fatal */ }
          });
        });
      }
    },
    // The bridge relay adds a postMessage hop each way on top of the card's own
    // reply time. Callers await this, so the delay is honoured there too.
    async relayBridge(type: string, payload: unknown) {
      // The card page relays to the card itself. While the card is off the air
      // the page's own fetch fails (its error reaches Studio as runtime-rejected
      // / "Failed to fetch", LightweaverWeb.cpp bridge relay); while it is
      // silent, nothing comes back at all and Studio's own timeout ends it.
      if (type !== 'release-bridge' && type !== 'frame') {
        if (offline) return { ok: false, reason: 'runtime-rejected', error: 'Failed to fetch' };
        if (quietNow()) {
          await waitOutQuiet();
          return new Promise(() => {});
        }
        const extra = takeDelay(BRIDGE_PATHS[type]?.path || '');
        if (extra) await new Promise(resolve => setTimeout(resolve, extra));
      }
      return this.handleBridge(type, payload);
    },
    handleBridge(type: string, payload: unknown) {
      if (type === 'release-bridge') return { ok: true, response: { released: true } };
      if (type === 'frame') return { ok: true, response: { ok: true, relayed: true, wsOpen: true } };
      if (type === 'card-name' && state.cardNameSupported && state.cardNameBridgeSupported) {
        // The card page checks the exact identity on the card (the exact-write
        // route), then forwards only the name to POST /api/card-name.
        const asked = (payload || {}) as { cardName?: unknown; expectedCardId?: unknown; expectedBootId?: unknown };
        if (typeof asked.cardName !== 'string' || !asked.expectedCardId || !asked.expectedBootId) {
          return { ok: false, reason: 'invalid-payload', error: 'card name and exact card identity required' };
        }
        if (asked.expectedCardId !== state.cardId) return { ok: false, reason: 'wrong-card', error: 'wrong-card' };
        if (asked.expectedBootId !== state.bootId) return { ok: false, reason: 'card-restarted', error: 'card-restarted' };
        requests.push({ method: 'POST', path: '/api/card-name', body: { cardName: asked.cardName }, at: Date.now() });
        const named = respond('POST', '/api/card-name', { cardName: asked.cardName });
        if (named.status >= 400) return { ok: false, reason: 'http', error: (named.body as { error?: string }).error || `HTTP ${named.status}` };
        return { ok: true, response: named.body };
      }
      const route = BRIDGE_PATHS[type];
      if (!route) {
        if (!unhandled.includes(`bridge:${type}`)) unhandled.push(`bridge:${type}`);
        return { ok: false, reason: 'invalid-payload', error: 'unknown bridge request' };
      }
      requests.push({ method: route.method, path: route.path, body: payload, at: Date.now() });
      const answer = respond(route.method, route.path, payload);
      if (answer.status >= 400) return { ok: false, reason: 'http', error: `HTTP ${answer.status}` };
      return { ok: true, response: answer.body };
    },
    advancePlaylistClock(ms: number) {
      if (!state.playlistPlaying || !state.playlistEntries.length) return;
      let remainingMs = Math.max(0, ms);
      let moved = false;
      while (remainingMs > 0) {
        const remainingCurrentMs = state.playlistRemainingSeconds * 1000;
        if (remainingMs < remainingCurrentMs) {
          state.playlistRemainingSeconds -= remainingMs / 1000;
          remainingMs = 0;
        } else {
          remainingMs -= remainingCurrentMs;
          const nextIndex = (state.playlistEntryIndex + 1) % state.playlistEntries.length;
          state.playlistEntryIndex = nextIndex;
          const nextEntry = state.playlistEntries[nextIndex];
          state.playlistRemainingSeconds = nextEntry.dwellSeconds;
          applyPlaylistPatternById(nextEntry.patternId);
          moved = true;
        }
      }
      if (moved) state.stateRevision += 1;
    },
    async waitForPlaying(id: string, timeoutMs = 5000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (state.currentId === id) return;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      const controls = requests.filter(entry => entry.path === '/api/control').map(entry => entry.body);
      throw new Error(
        `card never started playing "${id}" within ${timeoutMs}ms — it is playing "${state.currentId}". `
        + `Control posts seen: ${JSON.stringify(controls)}`,
      );
    },
  };
}

// ---------------------------------------------------------------------------
// F22 fixture — a browser holding the SAME project id the card reports, but
// with an unsaved wiring edit since install, so the structural fingerprint
// differs. Copied verbatim from tests/journey-edit-intent.spec.ts's F18
// fixture (`readyInstallProject` + `seedWiringDivergedProject`, both local to
// that spec file) per that file's own header convention — spec files in this
// suite copy each other's fixture recipes instead of importing them — and
// exported here instead so journey-continuity.spec.ts's F22 blackout test
// does not have to duplicate the recipe a second time. `seedWiringDivergedProject`
// gained one parameter (`stateId`, default 'installed-match') so a caller can
// diverge against any base card state — F22 needs the 'blackout' fixture,
// which shares 'installed-match''s project id and pixel count and differs
// only in currentIndex/currentId.
// ---------------------------------------------------------------------------
const HARNESS_CONNECT_BUDGET_MS = 15000;
const HARNESS_INSTALL_ROUTE = '/#screen=card&section=setup&task=install-project';

/**
 * Boots Studio's own default project directly on the install screen, marks it
 * verified/locked/color-confirmed, and reloads so the mutated copy —
 * `portRoles` properly derived from the now-verified wiring — is what the app
 * actually runs on.
 */
export async function readyInstallProject(page: Page, edit?: (project: Record<string, any>) => void) {
  await page.goto(HARNESS_INSTALL_ROUTE, { waitUntil: 'domcontentloaded' });
  await expect.poll(() => page.evaluate(() => Boolean(localStorage.getItem('lw_autosave_v3'))), {
    timeout: HARNESS_CONNECT_BUDGET_MS,
  }).toBe(true);
  const project = await page.evaluate(() => JSON.parse(localStorage.getItem('lw_autosave_v3') || '{}'));
  // This fixture represents authored work that is ready for the install
  // control. The stock project's starter flag says the opposite and lets the
  // fresh-worker start screen win until some unrelated async layout mutation
  // happens to clear it. State the fixture truth directly instead of waiting
  // an arbitrary 600 ms for that race to settle.
  project.layout.starterPending = false;
  project.layout.wiring.verified = true;
  project.layout.wiring.locked = true;
  project.layout.wiring.runs.forEach((run: Record<string, any>) => { run.verified = true; });
  const led = project.devices.standaloneController.led;
  led.colorOrder = led.colorOrder || 'GRB';
  led.colorOrderConfirmed = true;
  led.confirmedColorOrder = led.colorOrder;
  edit?.(project);
  await page.addInitScript(value => { if (window === window.top) localStorage.setItem('lw_autosave_v3', value); }, JSON.stringify(project));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('commissioning-step')).toBeVisible({ timeout: HARNESS_CONNECT_BUDGET_MS });
  await expect(page.getByTestId('layout-send-to-card')).toBeVisible({ timeout: HARNESS_CONNECT_BUDGET_MS });
  await expect(page.getByTestId('layout-send-to-card')).toBeEnabled({ timeout: HARNESS_CONNECT_BUDGET_MS });
  return project;
}

/**
 * Studio's own default project, relabelled to the given card state's project
 * id, one output marked `role: 'strip'` so `adoptWiringFromCard` treats the
 * piece as already described, and the second strip's pixel count rebalanced
 * so the TOTAL matches the card's — then the card-identity keys and the
 * ticket's exact lifecycle seed (`dirty: true, installation: null`, a wiring
 * edit that invalidated the installation entirely) layered on top.
 */
export async function seedWiringDivergedProject(page: Page, stateId = 'installed-match') {
  const spec = cardState(stateId);
  await readyInstallProject(page, project => {
    project.id = spec.projectId;
    project.name = 'Test Strip';
    const strips = project.layout.strips;
    const currentTotal = strips.reduce((sum: number, strip: Record<string, any>) => sum + (strip.pixelCount || 0), 0);
    const delta = currentTotal - spec.pixels;
    strips[1].pixelCount = Math.max(1, strips[1].pixelCount - delta);
    project.portRoles = (project.portRoles || []).map((entry: Record<string, any>) => (
      entry.pin === 16 ? { ...entry, role: 'strip', pixelCount: spec.pixels, controlKind: '' } : entry
    ));
  });
  await page.addInitScript(({ id, firmwareVersion, buildId }) => {
    if (window !== window.top) return;
    localStorage.setItem('lw_card_identity_v1', JSON.stringify({ version: 1, id, firmwareVersion, buildId }));
    localStorage.setItem('lw_card_host', 'lightweaver.local');
    localStorage.setItem('lw_chip_card_host', 'lightweaver.local');
    // The install-screen bootstrap above left a resumable commissioning flow
    // behind in sessionStorage (it never clicked Install or Cancel) — and
    // app.jsx's route reconciler forces the URL back to the install route for
    // as long as `installActiveRef` reads one. This owner has already
    // finished setup once and is returning to edit.
    sessionStorage.removeItem('lw_card_commissioning_active_v2');
    localStorage.removeItem('lw_card_commissioning_registry_v2');
    localStorage.removeItem('lw_card_commissioning_registry_v2_backup');
    // The wiring edit invalidated the installation entirely — no verified
    // record survives it.
    localStorage.setItem('lw_project_lifecycle_v1', JSON.stringify({
      generation: 2,
      editedRevision: 2,
      installedRevision: 1,
      dirty: true,
      installation: null,
    }));
  }, { id: MATRIX_CARD_ID, firmwareVersion: MATRIX_FIRMWARE_VERSION, buildId: MATRIX_BUILD_ID });
  return spec;
}
