/* Light Weaver v3 — Show (sound-reactive) screen */
/* The piece listens: nine hand-tuned mandala modes driven by live audio
   (microphone or a song file), previewed on canvas with the simulator's
   radial-halo look, and optionally streamed to the card's LEDs through
   the bridge frame protocol (v1). Compute lives in lib/mandalaEngine.js;
   transport in lib/cardFrameStream.js — this file is UI + wiring only. */
import { cardReportsNoTouch } from '../lib/cardNeedsTouch.js';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useProject } from '../state/ProjectContext.jsx';
import {
  createMandalaEngine,
  frameToHex,
  KNOB_DEFAULTS,
  KNOB_META,
  KNOB_RANGES,
  MODE_KEYS,
  MODE_LIBRARY,
  RINGS,
  TOTAL_PIXELS,
} from '../lib/mandalaEngine.js';
import { createShowAudioFeatures } from '../lib/showAudioFeatures.js';
import { createDemoTrack, DEMO_TRACKS } from '../lib/demoTracks.js';
import { ShowVoices } from './ShowVoices.jsx';
import { exportComposition, importCompositionFile, loadCompositions, persistCompositions } from '../lib/showComposition.js';
import { download } from '../lib/export.js';
import {
  buildStarterComposition,
  characterKeyOf,
  patchGround,
  patchVoice,
  performanceComposition,
  restoreCharacters,
} from '../lib/showEnsembleBench.js';
import {
  createConnectedSpatialTemplate,
  createMandalaSpatialTemplate,
} from '../lib/showSpatialTemplate.js';
import { createCardFrameStream, DEFAULT_FRAME_FPS } from '../lib/cardFrameStream.js';
import { applyBenchStripView, templateStripIds, templateStripLength } from '../lib/benchStripView.js';
import { cardBridgeFeatureGap, hasCardBridge, pingCardBridge } from '../lib/cardBridge.js';
import { canPushDirectlyToCard, readStoredCardHost } from '../lib/cardConnection.js';
import { createLiveControlAuthorityGate } from '../lib/cardLiveControl.js';
import { studioFingerprintForCard } from '../lib/cardCapabilityEvidence.js';
import { handBackToOnlineStudio } from '../lib/runtimeMode.js';
import SceneExpressionEditor from '../scene-expression/SceneExpressionEditor.jsx';
import { verifySceneExpressionFlowBake } from '../lib/sceneExpressionRecording.js';
import { createRecordedSequenceAsset, applyRecordedSequenceAsset } from '../lib/recordedSequenceAsset.js';
import ShowSceneLibrary from './ShowSceneLibrary.jsx';
import { claimCardOutput, releaseCardOutput } from '../lib/cardOutputOwner.js';
import { RoomSlot } from '../components/RoomSlot.jsx';

const SLOW_MODES = MODE_LIBRARY.filter((m) => m.tier === 'slow');
const LIVELY_MODES = MODE_LIBRARY.filter((m) => m.tier === 'lively');

// Per-mode tuning knobs are the user's to set and keep. They live in the browser
// (survives app updates on the same device), can be exported to a file (portable
// to any device or a new piece), and that file is what gets baked into the code
// as the shipped defaults for every future build.
const MODE_PARAMS_KEY = 'lw.show.modeParams.v1';

function loadSavedParams() {
  if (typeof localStorage === 'undefined') return {};
  try {
    const raw = localStorage.getItem(MODE_PARAMS_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch { return {}; }
}

function persistParams(allParams) {
  if (typeof localStorage === 'undefined') return;
  try { localStorage.setItem(MODE_PARAMS_KEY, JSON.stringify(allParams)); } catch { /* storage full/blocked */ }
}

function isTunedAway(knobs) {
  return KNOB_META.some(({ key }) => Math.abs((knobs?.[key] ?? KNOB_DEFAULTS[key]) - KNOB_DEFAULTS[key]) > 1e-6);
}

// ── canvas render (port of the simulator's fused halo render) ─────────────
function rgbaStr(r, g, b, a) {
  return `rgba(${r | 0},${g | 0},${b | 0},${a})`;
}

function frameHash(rgb) {
  let hash = 0x811C9DC5;
  for (let i = 0; i < rgb.length; i += 1) hash = Math.imul(hash ^ rgb[i], 0x01000193);
  return (hash >>> 0).toString(16).padStart(8, '0');
}

// One pre-rendered white radial-glow sprite, tinted per pixel — replaces the
// old per-pixel ctx.createRadialGradient (up to 675 gradient allocations per
// frame). Same soft three-stop falloff and the same additive 'lighter'
// compositing; per-pixel halo brightness rides on globalAlpha at draw time
// (the 0.444 mid stop is the full-brightness 0.4/0.9 stop ratio).
const GLOW_SPRITE_R = 32;
let glowSprite = null;
let glowTintCtx = null;
function ensureGlowSprite() {
  if (glowTintCtx) return true;
  if (typeof document === 'undefined') return false;
  const size = GLOW_SPRITE_R * 2;
  const sprite = document.createElement('canvas');
  sprite.width = sprite.height = size;
  const sctx = sprite.getContext('2d');
  const g = sctx.createRadialGradient(GLOW_SPRITE_R, GLOW_SPRITE_R, 0, GLOW_SPRITE_R, GLOW_SPRITE_R, GLOW_SPRITE_R);
  g.addColorStop(0, 'rgba(255,255,255,1)');
  g.addColorStop(0.4, 'rgba(255,255,255,0.444)');
  g.addColorStop(1, 'rgba(255,255,255,0)');
  sctx.fillStyle = g;
  sctx.fillRect(0, 0, size, size);
  glowSprite = sprite;
  const tint = document.createElement('canvas');
  tint.width = tint.height = size;
  glowTintCtx = tint.getContext('2d');
  return true;
}

// `colors` is the engine's shared colorFrame() buffer (Float32Array TOTAL*3),
// computed once per frame and reused by the LED-frame encode.
function renderSpatial(ctx, engine, geom, colors, samples, templateKind) {
  const { W, cx, cy, maxR } = geom;
  const master = engine.getRenderMaster();
  const haveGlow = ensureGlowSprite();
  const glowSize = GLOW_SPRITE_R * 2;
  ctx.globalCompositeOperation = 'source-over';
  ctx.fillStyle = '#050403';
  if (templateKind === 'mandala') {
    ctx.beginPath(); ctx.arc(cx, cy, maxR * 1.08, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = 'rgba(150,120,80,.04)';
    ctx.lineWidth = Math.max(1, W * 0.002);
    for (let r = 0; r < RINGS.length; r++) {
      ctx.beginPath(); ctx.arc(cx, cy, RINGS[r].rf * maxR, 0, Math.PI * 2); ctx.stroke();
    }
  } else {
    ctx.fillRect(0, 0, geom.W, geom.H);
  }
  // Dot size follows the light COUNT so a sparse piece fills in instead of
  // scattering: total lit area stays roughly constant as pixels thin out.
  // 0.338/sqrt(675) ≈ 0.013 — the Mandala's original dot — so dense layouts are
  // unchanged; sparse ones get proportionally larger, softer dots.
  const activeCount = Math.max(1, engine.getDensity().activeCount);
  const dot = Math.max(0.010 * maxR, Math.min(0.05 * maxR, 0.338 * maxR / Math.sqrt(activeCount)));
  ctx.globalCompositeOperation = 'lighter';
  for (let i = 0; i < samples.length; i++) {
    if (samples[i].stripId === null) continue;
    const v = Math.min(1, engine.getIntensity(i) * master);
    const x = cx + samples[i].x * maxR;
    const y = cy + samples[i].y * maxR;
    const cr = colors[i * 3], cg = colors[i * 3 + 1], cb = colors[i * 3 + 2];
    if (v > 0.03 && haveGlow) {
      const gr = dot * (1.4 + v * 3.0);
      // tint the white sprite with this pixel's color, then draw it additively
      glowTintCtx.globalCompositeOperation = 'copy';
      glowTintCtx.fillStyle = rgbaStr(cr, cg, cb, 1);
      glowTintCtx.fillRect(0, 0, glowSize, glowSize);
      glowTintCtx.globalCompositeOperation = 'destination-in';
      glowTintCtx.drawImage(glowSprite, 0, 0);
      ctx.globalAlpha = Math.min(0.9, 0.22 + v * 0.7);
      ctx.drawImage(glowTintCtx.canvas, x - gr, y - gr, gr * 2, gr * 2);
      ctx.globalAlpha = 1;
    }
    const lit = Math.max(0.05, v);
    ctx.fillStyle = rgbaStr(cr, cg, cb, Math.min(1, 0.12 + lit * 0.85));
    ctx.beginPath(); ctx.arc(x, y, dot, 0, Math.PI * 2); ctx.fill();
  }
  ctx.globalCompositeOperation = 'source-over';
}

// LED-frame encodes (frameRGB → resample → hex) are gated to the stream's
// ~18fps wire cadence instead of every RAF tick; the small epsilon keeps RAF's
// ~16.7ms quantization from landing the cadence a whole tick late.
const STREAM_ENCODE_GAP_MS = 1000 / DEFAULT_FRAME_FPS - 8;

// The canvas repaint (a full palette walk + a tinted glow sprite per lit pixel)
// is the heavy part of the loop. On a 120Hz display RAF fires every ~8ms, so
// painting every tick did that work up to 120×/sec for a slow, warm look the
// eye reads fine at ~48fps. Physics still ticks every RAF (smooth motion); only
// the paint is capped, which is the lag fix.
const PAINT_GAP_MS = 1000 / 48 - 4;

// ── small UI pieces (v3 token styling, inline where no class fits) ─────────
// Every selectable thing on this screen is drawn by this one function —
// sound source, template, bench strip, engine mode, the demo tracks — so it
// is the only place the screen's selected-state vocabulary is decided.
//
// It used to fill the chosen chip with clay. Clay means one thing across the
// Studio now: THIS CONTROL WRITES TO THE CARD. None of these do; they choose
// what the piece listens to and how it answers. So a chosen chip is named in
// amber, the colour reserved for what is happening right now, and the clay
// fill is left to "Play on the lights" alone.
//
// --lw-live-ink, not --layer-1: amber as TEXT is unreadable on the Daylight
// panel, and the token drops to a bronze of the same hue there. The fallback
// keeps the chip legible if this ever renders outside a console scope.
const chipStyle = (on) => ({
  // 10px, not 12: mono is wider than the UI face at the same size, and at
  // 12px of side padding the three Sound chips needed 262.8px inside a 257px
  // column — six pixels over, so "Quiet" wrapped to its own line where it
  // never had before. Measured, not guessed.
  padding: '7px 10px',
  borderRadius: 2,
  fontFamily: 'var(--font-mono)',
  fontSize: 12,
  fontWeight: on ? 500 : 400,
  cursor: 'pointer',
  border: `1px solid ${on ? 'var(--lw-live-ink, var(--accent))' : 'var(--border-hair)'}`,
  background: on ? 'color-mix(in srgb, var(--lw-live-ink, var(--accent)) 8%, transparent)' : 'var(--bg-elev)',
  color: on ? 'var(--lw-live-ink, var(--accent))' : 'var(--text-mid)',
});

function Chip({ on, onClick, children, title }) {
  return (
    <button type="button" title={title} style={chipStyle(on)} onClick={onClick}>{children}</button>
  );
}

function ChipRow({ children }) {
  return <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>{children}</div>;
}

function Slider({ k, v, value, min, max, step, onChange }) {
  return (
    <div className="slider-row">
      <div className="lab"><span className="k">{k}</span><span className="v">{v}</span></div>
      <input className="lw" type="range" min={min} max={max} step={step} value={value} onChange={(e) => onChange(parseFloat(e.target.value))} />
    </div>
  );
}

function BandMeter({ label, value }) {
  return (
    <div style={{ flex: 1 }}>
      <div className="mono" style={{ fontSize: 9, letterSpacing: '0.1em', textTransform: 'uppercase', color: 'var(--text-faint)', textAlign: 'center', marginBottom: 3 }}>{label}</div>
      <div style={{ height: 6, borderRadius: 3, background: 'var(--bg-elev)', overflow: 'hidden' }}>
        <div style={{ height: '100%', width: `${Math.round(Math.min(1, value) * 100)}%`, background: 'var(--accent)' }} />
      </div>
    </div>
  );
}

function ShowScreen({
  connected, cardLink, currentProject, go,
  onSaveProject, onInstallExpressionScene, expressionInstallationReceipt,
  onStartExpressionScenePreview, onStopExpressionScenePreview,
  onExpressionSceneEditorOpenChange, expressionPreviewContextKey,
  active = true, roomTab = '',
}) {
  const project = useProject();
  // Play keeps Show loaded behind its Playlist tab. Hidden and not streaming,
  // the animation loop idles; the sound itself keeps playing.
  const activeRef = useRef(active);
  activeRef.current = active;
  // A hidden stage measures 0x0; measure it again the moment it shows.
  const resizeStageRef = useRef(null);
  useEffect(() => { if (active) resizeStageRef.current?.(); }, [active]);
  const { strips, hidden, patchBoard, layerGroups, expressionScenes, setExpressionScenes } = project;
  const recordFlowInProject = useCallback(async ({ scene, bakeResult, sourceSnapshot }) => {
    const currentSource = {
      ...sourceSnapshot,
      scene,
      strips: project.strips,
      patchBoard: project.patchBoard,
      wiring: project.wiring,
      compiledWiring: project.compiledWiring,
      sectionFamilies: project.sectionFamilies,
      layoutLayerGroups: project.layoutLayerGroups,
      symmetry: project.layoutSymmetry,
      sidesMirrored: project.sidesMirrored,
      palette: project.palette,
      hidden: project.hidden,
    };
    const verified = await verifySceneExpressionFlowBake(bakeResult, currentSource);
    if (!verified.ok) throw new Error(`The Flow recording is stale (${verified.reason}). Record the current layout again.`);
    const result = await createRecordedSequenceAsset({
      kind: 'expression-scene', bakeResult, controller: project.standaloneController,
      label: scene.name, sourceSnapshot: currentSource,
    });
    const nextController = await applyRecordedSequenceAsset(project.standaloneController, result);
    project.setStandaloneController(nextController);
    return { ok: true, message: 'Fixed-motion recording saved in the project. Add it to Playlist, then install it on the card.', asset: result.asset };
  }, [project]);
  const mandalaTemplate = useMemo(() => createMandalaSpatialTemplate(), []);
  const connectedTemplate = useMemo(
    () => createConnectedSpatialTemplate({ strips, hidden, patchBoard }),
    [strips, hidden, patchBoard],
  );
  const connectedUsable = useMemo(
    () => connectedTemplate.some(sample => sample.stripId !== null),
    [connectedTemplate],
  );
  const [requestedTemplate, setRequestedTemplate] = useState('connected');
  // Which one strip of the design goes to the card that is plugged in. Empty is
  // the whole design. This exists so a four-hundred-light piece that has not been
  // built yet can still be seen in real light on one short test strip: pick a
  // strip, its lights land on the front of the attached one. Preview only — it
  // streams frames and writes nothing, so there is no mode to remember to leave.
  const [benchStripId, setBenchStripId] = useState('');
  const activeTemplateKind = requestedTemplate === 'connected' && connectedUsable
    ? 'connected'
    : 'mandala';
  const activeTemplate = activeTemplateKind === 'connected' ? connectedTemplate : mandalaTemplate;
  const activePixels = activeTemplate.length || TOTAL_PIXELS;
  const outputOrder = useMemo(() => {
    const byStrip = new Map();
    return activeTemplate.map((sample) => {
      const pixelIndex = byStrip.get(sample.stripId) || 0;
      byStrip.set(sample.stripId, pixelIndex + 1);
      return `${sample.stripId}:${pixelIndex}`;
    }).join(',');
  }, [activeTemplate]);
  // One entry per strip the active template actually carries lights for. Offered
  // only when there is more than one — with a single strip there is nothing to
  // choose between, and "whole design" already IS that strip.
  const benchStripChoices = useMemo(() => templateStripIds(activeTemplate).map((id) => ({
    id,
    name: strips.find(strip => strip.id === id)?.name || id,
    length: templateStripLength(activeTemplate, id),
  })), [activeTemplate, strips]);
  // A strip that has been deleted or hidden must not stay selected, or the card
  // would quietly go dark with nothing on screen explaining why.
  useEffect(() => {
    setBenchStripId(current => (current && !benchStripChoices.some(choice => choice.id === current) ? '' : current));
  }, [benchStripChoices]);
  const samplePositions = useMemo(() => activeTemplate
    .map((sample) => `${sample.x.toFixed(3)}:${sample.y.toFixed(3)}`)
    .join(','), [activeTemplate]);

  // ── engine + mutable per-frame machinery live in refs ────────────────────
  const engineRef = useRef(null);
  if (!engineRef.current) engineRef.current = createMandalaEngine();
  const canvasRef = useRef(null);
  const stageRef = useRef(null);
  const templateRef = useRef(activeTemplate);
  const templateKindRef = useRef(activeTemplateKind);
  // Read inside the frame loop, so changing the choice does not tear down the
  // running animation.
  const benchStripRef = useRef('');
  benchStripRef.current = benchStripId;
  const audioRef = useRef({ ctx: null, analyser: null, source: null, micStream: null, elSource: null, objectUrl: '', demo: null });
  const featureRef = useRef(null);
  const playerRef = useRef(null);
  const fileInputRef = useRef(null);
  const streamRef = useRef(null);
  const authorityGateRef = useRef(null);
  const rgbBufRef = useRef(null);
  const colorBufRef = useRef(null);
  const hexBufRef = useRef(null);
  const renderFrameRef = useRef(null);
  const healthNoticeShownRef = useRef(false);
  const pausedRef = useRef(false);
  const resetTimingRef = useRef(false);
  const sourceRequestGenerationRef = useRef(0);
  const showProjectFingerprint = studioFingerprintForCard(currentProject || {}, cardLink, cardLink?.readiness?.projectFingerprint);
  const showRenderingContract = `${currentProject?.id || ''}:${showProjectFingerprint}:${activeTemplateKind}:${outputOrder}`;
  const showAuthorityInput = {
    connected: connected || cardLink?.readiness?.playbackReady === true,
    studioProject: {
      ...currentProject,
      projectFingerprint: showProjectFingerprint,
    },
    cardStatus: cardLink?.readiness || {},
  };
  if (!authorityGateRef.current) {
    authorityGateRef.current = createLiveControlAuthorityGate(showAuthorityInput);
  }
  const showTransition = authorityGateRef.current.update(showAuthorityInput, {
    contractKey: showRenderingContract,
    streamActive: Boolean(streamRef.current),
  });

  // ── UI state ──────────────────────────────────────────────────────────────
  const [modeKey, setModeKey] = useState('strata');
  const [preset, setPreset] = useState('Calm');
  const [sensitivity, setSensitivity] = useState(1.0);
  const [master, setMaster] = useState(0.75);
  const [source, setSource] = useState('quiet'); // quiet | mic | file | demo
  const [demoId, setDemoId] = useState('');
  const [fileName, setFileName] = useState('');
  const [songPaused, setSongPaused] = useState(false);
  const [onLights, setOnLights] = useState(false);
  const [lightsBusy, setLightsBusy] = useState(false);
  const [notice, setNotice] = useState(null); // { kind: 'err'|'info', text, action? }
  const [levels, setLevels] = useState({ bass: 0, mid: 0, high: 0, energy: 0 });
  const [knobs, setKnobs] = useState(KNOB_DEFAULTS);
  const [tuneOpen, setTuneOpen] = useState(false);
  const [tuneStatus, setTuneStatus] = useState('');
  const [sceneEditorOpen, setSceneEditorOpen] = useState(false);
  const [sceneEditorBusy, setSceneEditorBusy] = useState(false);
  const [sceneEditorCloseError, setSceneEditorCloseError] = useState('');
  const sceneEditorOpenChangeRef = useRef(onExpressionSceneEditorOpenChange);
  sceneEditorOpenChangeRef.current = onExpressionSceneEditorOpenChange;

  // ── the ensemble ("Voices") ───────────────────────────────────────────────
  // Two ways for the same piece to listen, switchable while the music plays:
  // 'modes' is the nine hand-tuned whole-piece effects, byte-for-byte what
  // shipped before this screen learned about voices; 'voices' hands the paint
  // step to an ensemble composition. Nothing else is torn down when this
  // changes — the audio graph, the analyser, and the card stream all belong to
  // refs that never see it — so the two can be A/B'd against one song.
  const [engineMode, setEngineMode] = useState('modes');   // 'modes' | 'voices'
  const [composition, setComposition] = useState(null);
  const [expandedVoiceId, setExpandedVoiceId] = useState(null);
  const [soloVoiceId, setSoloVoiceId] = useState(null);
  const [audition, setAudition] = useState(null);          // { voiceId, patch } | null
  const projectId = currentProject?.id || '';
  const compositionFileInput = useRef(null);
  const compositionTargetRef = useRef(null);
  useEffect(() => {
    compositionTargetRef.current = {
      projectId,
      stripIds: activeTemplateKind === 'mandala' ? templateStripIds(mandalaTemplate) : strips.map(strip => strip.id),
    };
    return () => { compositionTargetRef.current = null; };
  }, [activeTemplateKind, mandalaTemplate, projectId, strips]);
  const [compositionImporting, setCompositionImporting] = useState(false);
  const [pendingVoicesFile, setPendingVoicesFile] = useState(null);
  const [compositionFileStatus, setCompositionFileStatus] = useState('');

  const modeInfo = MODE_LIBRARY.find((m) => m.key === modeKey) || MODE_LIBRARY[0];

  // Load the user's saved defaults once and push them into the engine for every
  // mode, so tuning persists across app updates on this device.
  useEffect(() => {
    const saved = loadSavedParams();
    for (const key of MODE_KEYS) {
      if (saved[key]) engineRef.current.setModeParams(key, saved[key]);
    }
    setKnobs(engineRef.current.getModeParams(modeKey));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const changeKnob = useCallback((knob, value) => {
    engineRef.current.setModeParam(modeKey, knob, value);
    setKnobs(engineRef.current.getModeParams(modeKey));
    setTuneStatus('');
  }, [modeKey]);

  const saveDefaults = useCallback(() => {
    persistParams(engineRef.current.getAllModeParams());
    setTuneStatus('Saved as default on this device.');
  }, []);

  const resetKnobs = useCallback(() => {
    engineRef.current.resetModeParams(modeKey);
    setKnobs(engineRef.current.getModeParams(modeKey));
    setTuneStatus('');
  }, [modeKey]);

  const exportDefaults = useCallback(() => {
    if (typeof document === 'undefined') return;
    const payload = JSON.stringify(engineRef.current.getAllModeParams(), null, 2);
    const blob = new Blob([payload], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'lightweaver-mode-defaults.json';
    link.click();
    URL.revokeObjectURL(url);
    setTuneStatus('Exported — keep this file to carry your settings anywhere.');
  }, []);

  useEffect(() => {
    templateRef.current = activeTemplate;
    templateKindRef.current = activeTemplateKind;
    engineRef.current.setTemplate(activeTemplate);
    rgbBufRef.current = null;
    colorBufRef.current = null;
    hexBufRef.current = null;
    if (pausedRef.current) renderFrameRef.current?.({ push: true });
  }, [activeTemplate, activeTemplateKind]);

  // ── composition: load, build, play, save ─────────────────────────────────
  // Saved silently under the project id, a sibling of the project file (never
  // inside it — see the header of showComposition.js: a knob turned mid-song
  // would otherwise change the project fingerprint and revoke this tab's live
  // control of the card).
  useEffect(() => {
    setSoloVoiceId(null);
    setAudition(null);
    setExpandedVoiceId(null);
    setCompositionFileStatus('');
    setPendingVoicesFile(null);
    if (!projectId) { setComposition(null); return; }
    const saved = loadCompositions(projectId);
    setComposition(saved.length > 0 ? restoreCharacters(saved[0]) : null);
  }, [projectId]);

  // The starter is built the first time Voices is opened, not on load: a
  // project the owner has not looked at yet should not get a composition
  // written under it.
  const buildStarter = useCallback(
    () => buildStarterComposition({ strips, layerGroups, template: activeTemplate }),
    [activeTemplate, layerGroups, strips],
  );

  const chooseEngineMode = useCallback((next) => {
    if (next === 'voices') setComposition((current) => current || buildStarter());
    setEngineMode(next);
  }, [buildStarter]);

  const rebuildComposition = useCallback(() => {
    setSoloVoiceId(null);
    setAudition(null);
    setComposition(buildStarter());
  }, [buildStarter]);

  const exportVoices = () => {
    if (!composition || !projectId) return;
    download(exportComposition({ ...composition, projectId }), 'lightweaver.voices.json');
  };

  const importVoices = async (event) => {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = '';
    if (!file || !projectId) return;
    setCompositionImporting(true);
    setCompositionFileStatus('');
    try {
      const json = await file.text();
      const target = compositionTargetRef.current;
      if (!target) return;
      if (target.projectId !== projectId) throw new Error('The project changed. Open the source project and try again.');
      const imported = importCompositionFile(json, target);
      setPendingVoicesFile({ json, imported, target });
      setCompositionFileStatus('Replace the current Voices with this file?');
    } catch (error) {
      if (compositionTargetRef.current) setCompositionFileStatus(error.message || 'Could not read the Voices file.');
    } finally {
      if (compositionTargetRef.current) setCompositionImporting(false);
    }
  };

  const replaceVoices = () => {
    if (!pendingVoicesFile || !projectId) return;
    const { json, imported, target } = pendingVoicesFile;
    try {
      const currentTarget = compositionTargetRef.current;
      if (currentTarget?.projectId !== target.projectId) throw new Error('The project changed. Open the source project and try again.');
      const next = currentTarget === target ? imported : importCompositionFile(json, currentTarget);
      const [saved] = persistCompositions(projectId, [next], { strict: true });
      setSoloVoiceId(null);
      setAudition(null);
      setExpandedVoiceId(null);
      setComposition(restoreCharacters(saved));
      setCompositionFileStatus('Voices imported.');
    } catch (error) {
      setCompositionFileStatus(error.message || 'Could not import Voices.');
    } finally {
      setPendingVoicesFile(null);
    }
  };

  // What the ENGINE gets: the authored composition plus the two live overlays
  // (solo dimming, held-chip audition) that are deliberately never saved.
  // Named `livePerformance`, not `performance` — a local called `performance`
  // would shadow the global the animation loop's `performance.now()` needs.
  const livePerformance = useMemo(
    () => (engineMode === 'voices'
      ? performanceComposition(composition, { soloVoiceId, audition })
      : null),
    [audition, composition, engineMode, soloVoiceId],
  );

  // Pushed straight through, not coalesced behind requestAnimationFrame: a
  // hidden or throttled tab never fires RAF, and an edit that waits for a
  // frame that never comes is an edit the owner watched do nothing. React
  // renders at most once per input event, so a Depth drag already arrives here
  // about once a frame anyway.
  useEffect(() => {
    if (livePerformance) engineRef.current.setComposition(livePerformance);
    else engineRef.current.clearComposition();
    // A paused song still has to show the edit — the loop is not painting.
    if (pausedRef.current) renderFrameRef.current?.({ push: true });
  }, [livePerformance]);

  useEffect(() => {
    if (!projectId || !composition) return undefined;
    const timer = setTimeout(() => { persistCompositions(projectId, [composition]); }, 400);
    return () => clearTimeout(timer);
  }, [composition, projectId]);

  // One card per area, in composition order (which buildStarterComposition
  // sorts centre-outwards). `fold` is the authored instance count, which is
  // what decides whether spread/direction are worth showing at all.
  const voiceCards = useMemo(() => {
    if (!composition) return [];
    const areaById = new Map((composition.areas || []).map((area) => [area.id, area]));
    return (composition.voices || []).map((voice) => {
      const area = areaById.get(voice.areaId) || null;
      return {
        id: voice.id,
        areaId: voice.areaId,
        name: area?.name || 'Motif',
        character: characterKeyOf(voice),
        band: typeof voice.band === 'string' ? voice.band : 'mid',
        depth: Number.isFinite(voice.depth) ? voice.depth : 0.5,
        spread: Number.isFinite(voice.spread) ? voice.spread : 0,
        direction: voice.direction === -1 ? -1 : 1,
        fold: area && Array.isArray(area.instances) ? Math.max(1, area.instances.length) : 1,
        unresolved: !area,
      };
    });
  }, [composition]);

  const commitVoice = useCallback((voiceId, patch) => {
    setAudition(null);
    setComposition((current) => patchVoice(current, voiceId, patch));
  }, []);

  const changeGround = useCallback((patch) => {
    setComposition((current) => patchGround(current, patch));
  }, []);

  // ── the one animation loop: analyze → tick → paint → (stream) ───────────
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return undefined;
    const ctx = canvas.getContext('2d');
    const geom = { W: 0, H: 0, cx: 0, cy: 0, maxR: 0 };
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const size = () => {
      const rect = canvas.getBoundingClientRect();
      geom.W = rect.width; geom.H = rect.height;
      canvas.width = rect.width * dpr; canvas.height = rect.height * dpr;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      geom.cx = rect.width / 2; geom.cy = rect.height / 2;
      geom.maxR = Math.min(rect.width, rect.height) * 0.46;
    };
    size();
    let resizeTimer = 0;
    const onResize = () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(size, 150); };
    window.addEventListener('resize', onResize);
    resizeStageRef.current = size;

    let raf = 0;
    let prev = performance.now();
    let meterAt = 0;
    let encodeAt = 0;
    let paintAt = 0;
    let frameVersion = 0;
    const encodeFrame = () => {
      if (!authorityGateRef.current.canSend()) return;
      const stream = streamRef.current;
      if (!stream) return;
      rgbBufRef.current = engineRef.current.frameRGB(rgbBufRef.current, colorBufRef.current);
      hexBufRef.current = frameToHex(rgbBufRef.current, hexBufRef.current);
      if (stageRef.current) stageRef.current.dataset.frameHash = frameHash(rgbBufRef.current);
      // Only what goes to the card is narrowed. The canvas above keeps showing
      // the whole design, which is the point: the piece on screen, one strip of
      // it in real light. Same length either way, so the card is never sent a
      // different number of lights than it is configured for.
      stream.push(applyBenchStripView(
        hexBufRef.current,
        templateRef.current,
        benchStripRef.current ? { mode: 'compact', stripId: benchStripRef.current } : null,
      ));
    };
    const renderFrame = ({ push = false } = {}) => {
      const engine = engineRef.current;
      colorBufRef.current = engine.colorFrame(colorBufRef.current);
      renderSpatial(
        ctx,
        engine,
        geom,
        colorBufRef.current,
        templateRef.current,
        templateKindRef.current,
      );
      frameVersion += 1;
      if (stageRef.current) stageRef.current.dataset.frameVersion = String(frameVersion);
      if (push) encodeFrame();
    };
    renderFrameRef.current = renderFrame;
    const step = (now) => {
      if (resetTimingRef.current) {
        prev = now;
        resetTimingRef.current = false;
      }
      if (pausedRef.current || (!activeRef.current && !streamRef.current)) {
        raf = requestAnimationFrame(step);
        return;
      }
      const dt = Math.min(0.05, (now - prev) / 1000);
      prev = now;
      const engine = engineRef.current;
      const audio = audioRef.current;
      if (audio.analyser && featureRef.current && engine.isListening()) {
        featureRef.current.updateAnalyser(audio.analyser, dt);
        engine.setFeatures(featureRef.current.getFeatures());
      }
      engine.tick(dt);
      // Per-pixel colors are computed once (in renderFrame) and shared by the
      // canvas paint and the wire encode. Paint is capped to ~48fps; force a
      // paint on an encode frame so the wire never sends stale colors.
      const stream = streamRef.current;
      const wantEncode = stream && now - encodeAt >= STREAM_ENCODE_GAP_MS;
      if (now - paintAt >= PAINT_GAP_MS || wantEncode) {
        paintAt = now;
        renderFrame();
      }
      if (wantEncode) {
        encodeAt = now;
        encodeFrame();
      }
      if (now - meterAt > 120) {
        meterAt = now;
        setLevels(engine.getLevels());
      }
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);

    return () => {
      renderFrameRef.current = null;
      cancelAnimationFrame(raf);
      clearTimeout(resizeTimer);
      window.removeEventListener('resize', onResize);
    };
  }, []);

  // ── teardown on unmount: lights released, audio closed ───────────────────
  useEffect(() => () => {
    sourceRequestGenerationRef.current += 1;
    const stream = streamRef.current;
    streamRef.current = null;
    if (stream) void stream.stop();
    const audio = audioRef.current;
    audio.micStream?.getTracks?.().forEach((track) => track.stop());
    audio.micStream = null;
    if (audio.demo) { try { audio.demo.dispose(); } catch { /* already closing */ } }
    audio.demo = null;
    if (audio.objectUrl) URL.revokeObjectURL(audio.objectUrl);
    try { audio.ctx?.close(); } catch { /* already closed */ }
    audio.ctx = null;
    audio.analyser = null;
  }, []);

  // ── returning to a backgrounded tab: revive audio, explain any pause ─────
  // Browsers clamp timers in hidden tabs (Chrome's 5-minute intensive
  // throttling clamps them to once a minute), so the stream's keepalive can
  // gap past the card's 2s watchdog and the lights fall back to their own
  // pattern until we resume. RAF pausing is fine — the pump re-sends the
  // latest frame — but a long gap deserves a friendly word.
  useEffect(() => {
    const onVisibility = () => {
      if (typeof document === 'undefined' || document.visibilityState !== 'visible') return;
      const audio = audioRef.current;
      if (!pausedRef.current && audio.ctx && (audio.ctx.state === 'suspended' || audio.ctx.state === 'interrupted')) {
        audio.ctx.resume().catch(() => { /* resumes on the next user gesture */ });
      }
      const stream = streamRef.current;
      if (stream) {
        const stats = stream.getStats();
        if (stats.lastSentAt && Date.now() - stats.lastSentAt > 2500) {
          setNotice({ kind: 'info', text: 'The stream may have paused in the background. Keep this Studio tab visible during playback.' });
        }
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  // ── audio plumbing (mirrors the simulator's Web Audio pipeline) ──────────
  const ensureAudio = useCallback(() => {
    const audio = audioRef.current;
    if (!audio.ctx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      audio.ctx = new Ctx();
      audio.analyser = audio.ctx.createAnalyser();
      audio.analyser.fftSize = 2048;
      // Feature extraction owns the musical envelope, so the browser analyser
      // only gets a light anti-jitter pass instead of a second heavy smoother.
      audio.analyser.smoothingTimeConstant = 0.15;
      featureRef.current = createShowAudioFeatures({
        sampleRate: audio.ctx.sampleRate,
        fftSize: audio.analyser.fftSize,
      });
    }
    // iOS reports 'interrupted' (phone call, Siri, control center) — treat it
    // exactly like 'suspended' and try to resume.
    if (audio.ctx.state === 'suspended' || audio.ctx.state === 'interrupted') {
      audio.ctx.resume().catch(() => { /* resumes on the next user gesture */ });
    }
    return audio;
  }, []);

  const connectSource = useCallback((node, toSpeakers) => {
    const audio = audioRef.current;
    if (audio.source) { try { audio.source.disconnect(); } catch { /* noop */ } }
    try { audio.analyser.disconnect(); } catch { /* noop */ }
    node.connect(audio.analyser);
    if (toSpeakers) audio.analyser.connect(audio.ctx.destination);
    audio.source = node;
  }, []);

  const stopMicTracks = useCallback(() => {
    const audio = audioRef.current;
    audio.micStream?.getTracks?.().forEach((track) => track.stop());
    audio.micStream = null;
  }, []);

  // A demo track is a third kind of source, alongside the mic and a file: an
  // ordinary AudioNode that connects to the same analyser. Only one is ever
  // alive, and it is disposed rather than parked — its scheduler is a timer.
  const stopDemo = useCallback(() => {
    const audio = audioRef.current;
    const demo = audio.demo;
    audio.demo = null;
    if (demo) { try { demo.dispose(); } catch { /* context closing */ } }
    setDemoId('');
  }, []);

  const goQuiet = useCallback(() => {
    sourceRequestGenerationRef.current += 1;
    stopMicTracks();
    stopDemo();
    try { playerRef.current?.pause(); } catch { /* noop */ }
    pausedRef.current = false;
    resetTimingRef.current = true;
    setSongPaused(false);
    engineRef.current.setListening(false);
    setSource('quiet');
  }, [stopDemo, stopMicTracks]);

  const startMic = useCallback(async () => {
    if (globalThis.__LW_RUNTIME_MODE__?.secureTools === false) {
      handBackToOnlineStudio('microphone');
      return;
    }
    // iOS: the AudioContext must be created/resumed synchronously inside the
    // tap — any await first (like getUserMedia's permission prompt) consumes
    // the user-gesture activation and the context stays suspended forever.
    const requestGeneration = sourceRequestGenerationRef.current + 1;
    sourceRequestGenerationRef.current = requestGeneration;
    const audio = ensureAudio();
    try {
      const mic = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      });
      if (sourceRequestGenerationRef.current !== requestGeneration) {
        mic?.getTracks?.().forEach((track) => track.stop());
        return;
      }
      try { playerRef.current?.pause(); } catch { /* noop */ }
      pausedRef.current = false;
      resetTimingRef.current = true;
      setSongPaused(false);
      stopMicTracks();
      stopDemo();
      audio.micStream = mic;
      connectSource(audio.ctx.createMediaStreamSource(mic), false);
      engineRef.current.setListening(true);
      setSource('mic');
      setNotice(null);
    } catch (error) {
      if (sourceRequestGenerationRef.current !== requestGeneration) return;
      setNotice({ kind: 'err', text: `Couldn't use the microphone: ${error?.message || error}` });
    }
  }, [connectSource, ensureAudio, stopDemo, stopMicTracks]);

  // Built-in music: no microphone, no file to find. Synthesised in the browser
  // (src/lib/demoTracks.js) and looping until something else takes the source.
  const startDemoTrack = useCallback((id) => {
    const requestGeneration = sourceRequestGenerationRef.current + 1;
    sourceRequestGenerationRef.current = requestGeneration;
    const audio = ensureAudio();
    try { playerRef.current?.pause(); } catch { /* noop */ }
    stopMicTracks();
    stopDemo();
    let track;
    try {
      track = createDemoTrack(audio.ctx, id);
    } catch (error) {
      setNotice({ kind: 'err', text: `Couldn't start the demo track: ${error?.message || error}` });
      return;
    }
    audio.demo = track;
    connectSource(track.node, true);
    track.start();
    pausedRef.current = false;
    resetTimingRef.current = true;
    setSongPaused(false);
    engineRef.current.setListening(true);
    setDemoId(id);
    setSource('demo');
    setNotice(null);
  }, [connectSource, ensureAudio, stopDemo, stopMicTracks]);

  const pickFile = useCallback(() => fileInputRef.current?.click(), []);

  const onFile = useCallback((e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const requestGeneration = sourceRequestGenerationRef.current + 1;
    sourceRequestGenerationRef.current = requestGeneration;
    const audio = ensureAudio();
    const player = playerRef.current;
    stopMicTracks();
    stopDemo();
    if (audio.objectUrl) URL.revokeObjectURL(audio.objectUrl);
    audio.objectUrl = URL.createObjectURL(file);
    player.src = audio.objectUrl;
    player.loop = true;
    // A media element can only be wrapped in a source node once — create it the
    // first time, re-route it back through the analyser on every later pick
    // (the mic disconnects it when it takes over).
    if (!audio.elSource) audio.elSource = audio.ctx.createMediaElementSource(player);
    connectSource(audio.elSource, true);
    let playResult;
    try {
      playResult = player.play();
    } catch (error) {
      playResult = Promise.reject(error);
    }
    pausedRef.current = false;
    resetTimingRef.current = true;
    setSongPaused(false);
    engineRef.current.setListening(true);
    setFileName(file.name);
    setSource('file');
    setNotice(null);
    Promise.resolve(playResult).catch((error) => {
      if (sourceRequestGenerationRef.current !== requestGeneration) return;
      pausedRef.current = true;
      setSongPaused(true);
      setNotice({ kind: 'err', text: `Couldn't play the song: ${error?.message || error}` });
    });
  }, [connectSource, ensureAudio, stopDemo, stopMicTracks]);

  const toggleSongPause = useCallback(() => {
    if (source !== 'file' || !fileName) return;
    const requestGeneration = sourceRequestGenerationRef.current;
    const audio = audioRef.current;
    const player = playerRef.current;
    if (pausedRef.current) {
      let resumeResult = Promise.resolve();
      try {
        if (audio.ctx) resumeResult = Promise.resolve(audio.ctx.resume());
      } catch (error) {
        resumeResult = Promise.reject(error);
      }
      let playResult;
      try {
        playResult = player?.play();
      } catch (error) {
        playResult = Promise.reject(error);
      }
      Promise.all([resumeResult, Promise.resolve(playResult)]).then(() => {
        if (sourceRequestGenerationRef.current === requestGeneration && source === 'file') {
          pausedRef.current = false;
          resetTimingRef.current = true;
          setSongPaused(false);
          setNotice(null);
        }
      }).catch((error) => {
        if (sourceRequestGenerationRef.current !== requestGeneration || source !== 'file') return;
        try { player?.pause(); } catch { /* noop */ }
        pausedRef.current = true;
        setSongPaused(true);
        setNotice({ kind: 'err', text: `Couldn't resume the song: ${error?.message || error}` });
      });
      return;
    }
    try { player?.pause(); } catch { /* noop */ }
    renderFrameRef.current?.({ push: true });
    pausedRef.current = true;
    setSongPaused(true);
  }, [fileName, source]);

  // ── control handlers ─────────────────────────────────────────────────────
  const chooseMode = useCallback((key) => {
    engineRef.current.setMode(key);
    setModeKey(key);
    setKnobs(engineRef.current.getModeParams(key));
    setTuneStatus('');
  }, []);
  const choosePreset = useCallback((name) => {
    engineRef.current.setPreset(name);
    setPreset(name);
    setMaster(engineRef.current.getMaster());
  }, []);
  const changeSensitivity = useCallback((value) => {
    engineRef.current.setSensitivity(value);
    setSensitivity(value);
  }, []);
  const changeMaster = useCallback((value) => {
    engineRef.current.setMaster(value);
    setMaster(value);
  }, []);

  // ── the lights: start/stop the card frame stream ─────────────────────────
  const stopLights = useCallback(async (stopNotice) => {
    const stream = streamRef.current;
    if (!stream) return;
    streamRef.current = null;
    releaseCardOutput('show-live-sound');
    healthNoticeShownRef.current = false;
    setOnLights(false);
    if (stopNotice) setNotice(stopNotice);
    try { await stream.stop(); } catch { /* the card reverts on its own after 2s */ }
  }, []);

  useEffect(() => {
    if (!streamRef.current || !showTransition.requiresStop) return;
    void stopLights(showTransition.ok ? undefined : { kind: 'err', text: showTransition.message });
  }, [showTransition.message, showTransition.ok, showTransition.requiresStop, stopLights]);

  // Delivery health from the streamer: warn when frames stop reaching the
  // lights, and auto-stop (button back to its off state) when the path is
  // clearly gone — the card page popup closed, or ~15s of sustained failure.
  const handleStreamHealth = useCallback((health) => {
    if (!streamRef.current) return;
    if (health.delivered) {
      setOnLights(true);
      if (healthNoticeShownRef.current) {
        healthNoticeShownRef.current = false;
        setNotice(null);
      }
      return;
    }
    // Something newer took the card's stream (a test or preview on another
    // screen, or another Studio window). This stream is already over, so say so
    // and let go, instead of waiting out the failure timer and claiming the lights.
    if (health.reason === 'stream-superseded' || health.reason === 'stream-reclaimed') {
      void stopLights({
        kind: 'info',
        text: health.otherWindow === true
          ? 'Live sound stopped: another Studio window took the lights.'
          : 'Live sound stopped: another screen took over the lights.',
      });
      return;
    }
    const bridgeGone = health.reason === 'bridge-missing';
    // A healthy card can go quiet for 4–12 s while its Wi-Fi re-associates
    // (todo/plans/false-failures.md, follow-up F-B4). Before 3 s say nothing;
    // then say Studio is waiting, not that something broke; stop only after
    // 20 s of sustained failure, or at once when the card page itself closed.
    if ((bridgeGone && health.failingForMs >= 1200 && health.consecutiveFailures >= 3) || health.failingForMs >= SHOW_STREAM_GIVE_UP_MS) {
      void stopLights({
        kind: 'err',
        text: bridgeGone
          ? 'The card page closed, so the show stopped reaching the lights. Open the card page again, then press "Play on the lights".'
          : "The lights stopped receiving the show, so it's been paused. Check that your card is on and its page is open, then try again.",
      });
      return;
    }
    if (health.failingForMs >= 3000 && !healthNoticeShownRef.current) {
      healthNoticeShownRef.current = true;
      setNotice({ kind: 'pending', text: 'Waiting for the lights to answer… the show keeps playing here and resumes on the lights by itself.' });
    }
  }, [stopLights]);

  const toggleLights = useCallback(async () => {
    if (lightsBusy) return;
    if (streamRef.current) {
      setLightsBusy(true);
      await stopLights();
      setLightsBusy(false);
      return;
    }
    setLightsBusy(true);
    try {
      const authority = authorityGateRef.current.update(showAuthorityInput, {
        contractKey: showRenderingContract,
        streamActive: false,
      });
      if (!authority.ok) {
        setNotice({ kind: 'err', text: authority.message });
        return;
      }
      if (!canPushDirectlyToCard()) {
        if (!hasCardBridge()) {
          setNotice({
            kind: 'err',
            text: "Studio can't reach your lights from here yet. Open your piece's card page once (tap “Open Lightweaver Studio” on it) so it can carry the show.",
          });
          return;
        }
        // Elicit a versioned reply so a quietly-bootstrapped bridge reports
        // its real protocol version before we gate on it. Retry once — a
        // sleepy card page often misses the first ping.
        // Three tries, 4 s each, a second apart: a quiet but healthy card
        // answers within that, and only then is it worth saying anything.
        let pinged = false;
        for (let attempt = 0; attempt < 3 && !pinged; attempt += 1) {
          if (attempt > 0) await new Promise(resolve => setTimeout(resolve, 1000));
          try {
            await pingCardBridge({ timeoutMs: 4000 });
            pinged = true;
          } catch { /* the card never answered — handled below */ }
        }
        const gap = cardBridgeFeatureGap('frame');
        if (gap) {
          if (!pinged && gap.reported === 0) {
            // The card never replied, so we don't actually know its firmware
            // is old — don't send anyone to reflash over a connection hiccup.
            setNotice({ kind: 'err', text: "Couldn't check your card — make sure the card page is open, then try again." });
          } else {
            // The card really reported a version below what streaming needs.
            setNotice({ kind: 'err', text: gap.message, action: 'flash' });
          }
          return;
        }
      }
      healthNoticeShownRef.current = false;
      // The Play room keeps Playlist loaded beside Live sound. Whoever drives the
      // lights next makes this stream let go first, and the owner is told.
      await claimCardOutput('show-live-sound', () => stopLights({ kind: 'info', text: 'Live sound stopped: the playlist took over the lights.' }));
      const stream = createCardFrameStream({
        host: readStoredCardHost(),
        onHealth: handleStreamHealth,
        canSendFrame: () => authorityGateRef.current.canSend(),
      });
      stream.start();
      streamRef.current = stream;
      setNotice(null);
    } finally {
      setLightsBusy(false);
    }
  }, [handleStreamHealth, lightsBusy, showAuthorityInput, showRenderingContract, stopLights]);

  const listening = source !== 'quiet';
  const demoTrack = useMemo(() => DEMO_TRACKS.find((track) => track.id === demoId) || null, [demoId]);
  const hearing = source === 'mic'
    ? 'the room'
    : (source === 'demo' ? (demoTrack?.name || 'a demo track') : (fileName || 'your song'));

  const soundStatus = songPaused ? `paused · ${hearing}`
    : listening ? `hearing ${hearing} · ${engineMode === 'voices' ? `${voiceCards.length} voices` : modeInfo.name.toLowerCase()}`
      : 'quiet · choose a sound source';

  const selectScene = useCallback((sceneId) => {
    setExpressionScenes(current => ({ ...current, activeSceneId: sceneId }));
  }, [setExpressionScenes]);

  const openSceneEditor = useCallback(async (sceneId) => {
    if (sceneEditorBusy) return;
    if (sceneId) selectScene(sceneId);
    setSceneEditorBusy(true);
    goQuiet();
    await stopLights();
    setSceneEditorCloseError('');
    setSceneEditorOpen(true);
    onExpressionSceneEditorOpenChange?.(true);
    setSceneEditorBusy(false);
  }, [goQuiet, onExpressionSceneEditorOpenChange, sceneEditorBusy, selectScene, stopLights]);

  const closeSceneEditor = useCallback(async () => {
    if (sceneEditorBusy) return;
    setSceneEditorBusy(true);
    let stopped;
    try {
      stopped = onStopExpressionScenePreview
        ? await onStopExpressionScenePreview('show-editor-close')
        : { restored: true };
    } catch (error) {
      stopped = { restored: false, error };
    }
    if (stopped?.restored !== true) {
      setSceneEditorCloseError(stopped?.error?.message || 'The previous card playback could not be restored, so Show is keeping the scene editor open.');
      setSceneEditorBusy(false);
      return;
    }
    setSceneEditorOpen(false);
    onExpressionSceneEditorOpenChange?.(false);
    setSceneEditorBusy(false);
  }, [onExpressionSceneEditorOpenChange, onStopExpressionScenePreview, sceneEditorBusy]);

  useEffect(() => () => sceneEditorOpenChangeRef.current?.(false), []);

  // The scene editor opens inside the Scenes tab. The Live sound stage below
  // stays mounted (only hidden), so its animation loop keeps the same canvas.
  const sceneEditor = sceneEditorOpen ? <div className="show-scene-editor-host">
    {sceneEditorCloseError && <div className="show-scene-close-error" role="alert">{sceneEditorCloseError}</div>}
    <p className="show-scene-execution">
      Compatible scenes run on the card after installation. Flow recordings play fixed motion from Playlist.
    </p>
    <SceneExpressionEditor
      cardNoTouch={cardReportsNoTouch(cardLink?.readiness)}
      hostName="Show"
      project={project}
      onSaveProject={onSaveProject}
      onRecordFlow={recordFlowInProject}
      onInstallScene={onInstallExpressionScene}
      installationReceipt={expressionInstallationReceipt}
      onStartPhysicalPreview={onStartExpressionScenePreview}
      physicalPreviewContextKey={expressionPreviewContextKey}
      onClose={closeSceneEditor}
    />
  </div> : null;
  const scenesTab = roomTab === 'scenes';

  return (
    <>
    {sceneEditor}
    {scenesTab && !sceneEditor && (
      <div className="screen show-scenes-screen" data-testid="show-scenes-tab">
        <div className="show-scenes-body">
          <ShowSceneLibrary
            expressionScenes={expressionScenes}
            onSelectScene={selectScene}
            onOpenScene={openSceneEditor}
            busy={sceneEditorBusy}
          />
        </div>
      </div>
    )}
    <div className="screen" hidden={Boolean(sceneEditor) || scenesTab}>
      <div className="sh">
        {/* top bar */}
        <div className="transport">
          <div className="show-transport-source">
            <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-hi)' }}>Live sound</span>
            <span className="mono" style={{ fontSize: 10, color: 'var(--text-faint)' }}>
              {soundStatus}
            </span>
          </div>
          <div className="tp-spring" />
          <RoomSlot name="primary" active={active && roomTab !== 'scenes' && !sceneEditorOpen}>
          <span className="show-stream-execution">
            {onLights ? 'Streaming from Studio · keep this tab visible' : 'Keep this Studio tab visible during playback'}
          </span>
          <button
            type="button"
            className={'btn' + (onLights ? ' primary' : '')}
            onClick={toggleLights}
            disabled={lightsBusy}
            aria-pressed={onLights}
          >
            {onLights ? 'Stop playing on the lights' : 'Play on the lights'}
          </button>
          </RoomSlot>
        </div>

        {/* body: stage + controls */}
        <div className="sh-body">
          {/*
            `safe center`, not `center`: a centred flex column that overflows
            pushes its FIRST child off the top, behind the sticky transport bar,
            where it cannot be clicked. Adding the on-the-card picker below made
            that happen to the template chips. `safe` falls back to flex-start
            the moment the content is taller than the column, so anything added
            here later stays reachable.
          */}
          <div style={{ minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'safe center', gap: 14, padding: 24, background: 'var(--bg-canvas)', overflow: 'auto' }}>
            <div
              role="group"
              aria-label="Show layout template"
              style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6, flexWrap: 'wrap' }}
            >
              <button
                type="button"
                data-testid="show-template-mandala"
                aria-pressed={activeTemplateKind === 'mandala'}
                onClick={() => setRequestedTemplate('mandala')}
                title="Preview and stream the five-ring Mandala map"
                style={chipStyle(activeTemplateKind === 'mandala')}
              >
                Mandala
              </button>
              <button
                type="button"
                data-testid="show-template-connected"
                aria-pressed={activeTemplateKind === 'connected'}
                disabled={!connectedUsable}
                onClick={() => setRequestedTemplate('connected')}
                title={connectedUsable ? 'Preview and stream your connected layout' : 'No visible connected pixels'}
                style={{ ...chipStyle(activeTemplateKind === 'connected'), opacity: connectedUsable ? 1 : 0.45, cursor: connectedUsable ? 'pointer' : 'not-allowed' }}
              >
                Connected layout
              </button>
            </div>
            {!connectedUsable && (
              <div style={{ maxWidth: 460, fontSize: 11.5, lineHeight: 1.5, color: 'var(--text-faint)', textAlign: 'center' }}>
                Connected layout has no visible pixels, so Show is using the Mandala template.
              </div>
            )}
            <div
              ref={stageRef}
              data-testid="show-stage"
              data-template={activeTemplateKind}
              data-frame-size={activePixels}
              data-output-order={outputOrder}
              data-sample-positions={samplePositions}
              style={{
              position: 'relative',
              width: 'min(100%, 520px)',
              aspectRatio: '1 / 1',
              borderRadius: activeTemplateKind === 'mandala' ? '50%' : 'var(--r-lg)',
              background: 'radial-gradient(circle at 50% 44%, #160f09 0%, #0b0705 78%, #060403 100%)',
              boxShadow: '0 40px 90px rgba(0,0,0,.55), inset 0 0 0 2px rgba(120,90,55,.22), inset 0 0 60px rgba(0,0,0,.7)',
            }}>
              <canvas ref={canvasRef} style={{ width: '100%', height: '100%', display: 'block', borderRadius: activeTemplateKind === 'mandala' ? '50%' : 'var(--r-lg)' }} />
            </div>
            {/* The band meter belongs under the piece, at the width of the
                piece. The board draws it there because it is the answer to
                "is it hearing anything?" — the question you ask while looking
                at the artwork, not while reaching for the Sensitivity slider
                three panels away, where a 6px copy of it was hiding. Same
                three levels off the same analyser; nothing new is measured. */}
            <div className="sh-stage-bands" data-testid="show-stage-bands" aria-hidden="true">
              <i style={{ height: `${Math.round(Math.min(1, levels.bass) * 100)}%` }} />
              <i style={{ height: `${Math.round(Math.min(1, levels.mid) * 100)}%` }} />
              <i style={{ height: `${Math.round(Math.min(1, levels.high) * 100)}%` }} />
              <i style={{ height: `${Math.round(Math.min(1, levels.energy) * 100)}%` }} />
            </div>
            <div className="mono" style={{ fontSize: 10.5, letterSpacing: '0.06em', color: 'var(--text-lo)', textAlign: 'center' }}>
              {engineMode === 'voices'
                ? `${soloVoiceId ? `${voiceCards.find((v) => v.id === soloVoiceId)?.name || 'one voice'} in front` : 'Voices'} · ${preset === 'Calm' ? 'calm' : 'listening closely'}`
                : `${modeInfo.name} · ${preset === 'Calm' ? 'calm' : 'listening closely'}`}
            </div>
            {/*
              Which part of the design goes to the card. The screen above always
              shows the whole piece; this only narrows what is SENT to the
              hardware, so a design bigger than the strip on the desk can still be
              seen in real light. Nothing is installed and nothing is scaled.

              It sits below the canvas on purpose: the template chips above are
              pinned right under the sticky transport bar, and a second row up
              there pushed them underneath it on a short window.
            */}
            {benchStripChoices.length > 1 && (
              <div
                role="group"
                aria-label="What plays on the card"
                data-testid="show-bench-strip"
                style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6, flexWrap: 'wrap' }}
              >
                <span className="mono" style={{ fontSize: 10, color: 'var(--text-faint)' }}>On the card:</span>
                <button
                  type="button"
                  data-testid="show-bench-whole"
                  aria-pressed={benchStripId === ''}
                  onClick={() => setBenchStripId('')}
                  title="Send the whole design to the card."
                  style={chipStyle(benchStripId === '')}
                >
                  Whole design
                </button>
                {benchStripChoices.map(choice => (
                  <button
                    key={choice.id}
                    type="button"
                    data-testid={`show-bench-strip-${choice.id}`}
                    aria-pressed={benchStripId === choice.id}
                    onClick={() => setBenchStripId(choice.id)}
                    title={`Send only ${choice.name} to the card, starting at its first light. The screen still shows the whole piece.`}
                    style={chipStyle(benchStripId === choice.id)}
                  >
                    {choice.name} · {choice.length}
                  </button>
                ))}
              </div>
            )}
            {notice && (
              <div style={{
                maxWidth: 460,
                padding: '10px 14px',
                borderRadius: 'var(--r-md)',
                border: `1px solid ${notice.kind === 'err' ? 'var(--danger)' : 'var(--border)'}`,
                background: 'var(--bg-panel)',
                color: 'var(--text-mid)',
                fontSize: 12.5,
                lineHeight: 1.5,
                display: 'flex',
                alignItems: 'center',
                gap: 10,
              }}>
                {notice.kind === 'pending' && <span className="lw-notice-spinner" aria-hidden="true" />}
                <span style={{ flex: 1 }} data-testid="show-notice">{notice.text}</span>
                {notice.action === 'flash' && (
                  <button type="button" className="btn primary" onClick={() => go?.('flash')}>Open Flash</button>
                )}
                <button type="button" className="btn" onClick={() => setNotice(null)}>Dismiss</button>
              </div>
            )}
          </div>

          {/* controls */}
          <aside className="sh-insp">
            <div className="sh-insp-body">
              {/*
                Each inspector section is its own element, so it can be drawn
                as a bordered module instead of a CSS band. Two of them are the
                arms of the engineMode ternary below, so the wrapper has to be
                opened and closed INSIDE each arm — a single wrapper around the
                ternary would put Voices and Mode in one box with What plays.
              */}
              <section className="sh-mod" data-testid="show-section-sound">
              <div className="sec-h"><span className="t">Sound</span><span className="line" /></div>
              <ChipRow>
                <Chip on={source === 'mic'} onClick={startMic} title="Listen through your device's microphone">Microphone</Chip>
                <Chip on={source === 'file'} onClick={pickFile} title="Play a song from a file">Song file</Chip>
                <Chip on={source === 'quiet'} onClick={goQuiet} title="Stop listening — the piece settles to a dim glow">Quiet</Chip>
              </ChipRow>
              {/*
                Built-in music. No microphone, no hunting for a file: three
                short pieces played straight out of the browser, each one
                shaped to exercise a different part of the listening — deep
                and sustained, a plain pulse, and all air. Held together they
                are the fastest way to see whether an area is really hearing
                the band it was told to hear.
              */}
              <div style={{ marginTop: 10 }} data-testid="show-demo-tracks">
                <div className="mono" style={{ fontSize: 9, letterSpacing: '0.1em', textTransform: 'uppercase', color: 'var(--text-faint)', marginBottom: 6 }}>
                  Built-in music
                </div>
                <div role="group" aria-label="Built-in music" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {DEMO_TRACKS.map((track) => {
                    const on = source === 'demo' && demoId === track.id;
                    return (
                      <button
                        key={track.id}
                        type="button"
                        data-testid={`show-demo-${track.id}`}
                        aria-pressed={on}
                        onClick={() => startDemoTrack(track.id)}
                        style={{
                          ...chipStyle(on),
                          borderRadius: 'var(--r-md)',
                          padding: '8px 12px',
                          textAlign: 'left',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 2,
                        }}
                      >
                        <span style={{ fontWeight: 600 }}>{track.name}</span>
                        <span style={{ fontSize: 10.5, fontWeight: 400, lineHeight: 1.4, opacity: on ? 0.85 : 0.75 }}>
                          {track.description}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
              {source === 'file' && fileName && (
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 8 }}>
                  <button type="button" className="btn" data-testid="show-pause" onClick={toggleSongPause}>
                    {songPaused ? 'Resume song' : 'Pause song'}
                  </button>
                  <span className="mono" data-testid="show-transport-state" style={{ fontSize: 10, color: 'var(--text-faint)' }}>
                    {songPaused ? 'paused' : 'playing'}
                  </span>
                  <span className="mono" style={{ minWidth: 0, fontSize: 10, color: 'var(--text-faint)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{fileName}</span>
                </div>
              )}
              <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
                <BandMeter label="deep" value={levels.bass} />
                <BandMeter label="middle" value={levels.mid} />
                <BandMeter label="sparkle" value={levels.high} />
              </div>
              <Slider k="Sensitivity" v={`${sensitivity.toFixed(1)}×`} value={sensitivity} min={0.3} max={3} step={0.05} onChange={changeSensitivity} />
              </section>

              {/*
                The A/B. Both sides read the same live audio and feed the same
                canvas and the same card stream, so the owner can stand in
                front of the piece with one song playing and flip between the
                nine whole-piece modes and his own named motifs reacting one by
                one. Switching costs one engine call and nothing else.
              */}
              <section className="sh-mod" data-testid="show-section-what-plays">
              <div className="sec-h"><span className="t">What plays</span><span className="line" /></div>
              <div role="group" aria-label="What plays" style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                <button
                  type="button"
                  data-testid="show-engine-modes"
                  aria-pressed={engineMode === 'modes'}
                  onClick={() => chooseEngineMode('modes')}
                  title="The nine hand-tuned effects, painted across the whole piece"
                  style={chipStyle(engineMode === 'modes')}
                >
                  Modes
                </button>
                <button
                  type="button"
                  data-testid="show-engine-voices"
                  aria-pressed={engineMode === 'voices'}
                  onClick={() => chooseEngineMode('voices')}
                  title="Each named part of your piece listening to its own part of the music"
                  style={chipStyle(engineMode === 'voices')}
                >
                  Voices
                </button>
              </div>
              </section>

              {engineMode === 'voices' ? (
                <section className="sh-mod" data-testid="show-section-voices">
                <p className="show-voices-storage">Voices are saved in this browser, separately from project and library backups. Import with the same project and preview open.</p>
                {compositionFileStatus && <p className="show-voices-storage" role="status">{compositionFileStatus}</p>}
                <div className="show-voices-file-actions">
                  {pendingVoicesFile ? (
                    <>
                      <button type="button" className="btn primary" onClick={replaceVoices}>Replace Voices</button>
                      <button type="button" className="btn" onClick={() => {
                        setPendingVoicesFile(null);
                        setCompositionFileStatus('');
                      }}>Cancel</button>
                    </>
                  ) : (
                    <>
                      <button type="button" className="btn" onClick={exportVoices} disabled={!composition || !projectId}>Export Voices</button>
                      <button type="button" className="btn" onClick={() => compositionFileInput.current?.click()} disabled={!projectId || compositionImporting}>Import Voices</button>
                    </>
                  )}
                  <input ref={compositionFileInput} type="file" accept=".json" hidden onChange={importVoices} data-testid="show-voices-file" />
                </div>
                <ShowVoices
                  voices={voiceCards}
                  ground={composition?.ground || null}
                  levels={levels}
                  soloVoiceId={soloVoiceId}
                  expandedId={expandedVoiceId}
                  onExpand={setExpandedVoiceId}
                  onSolo={setSoloVoiceId}
                  onCommit={commitVoice}
                  onAudition={setAudition}
                  onGround={changeGround}
                  onRebuild={rebuildComposition}
                />
                </section>
              ) : (
              <section className="sh-mod" data-testid="show-section-mode">
              <div className="sec-h"><span className="t">Mode</span><span className="line" /></div>
              <div className="mono" style={{ fontSize: 9.5, letterSpacing: '0.14em', textTransform: 'uppercase', color: 'var(--text-faint)', margin: '2px 0 6px' }}>Slow &amp; meditative</div>
              <ChipRow>
                {SLOW_MODES.map((m) => (
                  <Chip key={m.key} on={modeKey === m.key} onClick={() => chooseMode(m.key)} title={m.desc}>{m.name}</Chip>
                ))}
              </ChipRow>
              <div className="mono" style={{ fontSize: 9.5, letterSpacing: '0.14em', textTransform: 'uppercase', color: 'var(--text-faint)', margin: '10px 0 6px' }}>Livelier</div>
              <ChipRow>
                {LIVELY_MODES.map((m) => (
                  <Chip key={m.key} on={modeKey === m.key} onClick={() => chooseMode(m.key)} title={m.desc}>{m.name}</Chip>
                ))}
              </ChipRow>
              <div style={{ fontSize: 12, lineHeight: 1.55, color: 'var(--text-lo)', marginTop: 9, minHeight: '3.1em' }}>{modeInfo.desc}</div>

              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginTop: 10 }}>
                <button
                  type="button"
                  data-testid="show-tune-toggle"
                  onClick={() => setTuneOpen((v) => !v)}
                  style={{ ...chipStyle(tuneOpen), fontSize: 11 }}
                  title="Adjust how this mode responds to the sound, and save it as the default"
                >
                  {tuneOpen ? 'Hide tuning' : `Tune ${modeInfo.name}`}{isTunedAway(knobs) ? ' ·' : ''}
                </button>
                {tuneOpen && (
                  <button type="button" className="btn" style={{ fontSize: 11 }} onClick={resetKnobs} title="Return this mode to its shipped defaults">
                    Reset
                  </button>
                )}
              </div>
              {tuneOpen && (
                <div data-testid="show-tune-panel" style={{ marginTop: 8 }}>
                  {KNOB_META.map(({ key, label, hint }) => (
                    <Slider
                      key={key}
                      k={label}
                      v={key === 'freq'
                        ? (knobs[key] < -0.05 ? 'deep' : knobs[key] > 0.05 ? 'bright' : 'even')
                        : `${knobs[key].toFixed(2)}×`}
                      value={knobs[key]}
                      min={KNOB_RANGES[key].min}
                      max={KNOB_RANGES[key].max}
                      step={KNOB_RANGES[key].step}
                      onChange={(val) => changeKnob(key, val)}
                    />
                  ))}
                  <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
                    <button type="button" className="btn primary" style={{ fontSize: 11 }} data-testid="show-tune-save" onClick={saveDefaults}>
                      Save as default
                    </button>
                    <button type="button" className="btn" style={{ fontSize: 11 }} onClick={exportDefaults} title="Download your settings as a file to keep or bake into a build">
                      Export file
                    </button>
                  </div>
                  <div className="mono" style={{ fontSize: 10, lineHeight: 1.5, color: 'var(--text-faint)', marginTop: 8, minHeight: '1.4em' }}>
                    {tuneStatus || KNOB_META.find(({ key }) => Math.abs(knobs[key] - KNOB_DEFAULTS[key]) > 1e-6)?.hint || 'Move a slider to hear the piece change, then Save as default.'}
                  </div>
                </div>
              )}
              </section>
              )}

              <section className="sh-mod" data-testid="show-section-feel">
              <div className="sec-h"><span className="t">Feel</span><span className="line" /></div>
              <ChipRow>
                <Chip on={preset === 'Calm'} onClick={() => choosePreset('Calm')} title="The piece's true self — gentle, warm">Calm</Chip>
                <Chip on={preset === 'Active'} onClick={() => choosePreset('Active')} title="Listens more closely — deeper swells, never faster">Active</Chip>
              </ChipRow>
              <Slider k="Brightness" v={master.toFixed(2)} value={master} min={0.2} max={0.85} step={0.01} onChange={changeMaster} />
              <div style={{ fontSize: 11, lineHeight: 1.5, color: 'var(--text-faint)', marginTop: 8 }}>
                Warm, never harsh. Nothing spins fast or snaps — mostly-dark is allowed, which makes the gold precious.
              </div>
              </section>
            </div>
          </aside>
        </div>
      </div>

      {/* hidden audio plumbing */}
      <input ref={fileInputRef} data-testid="show-song-input" type="file" accept="audio/*" style={{ display: 'none' }} onChange={onFile} />
      {/* eslint-disable-next-line jsx-a11y/media-has-caption */}
      <audio ref={playerRef} style={{ display: 'none' }} />
    </div>
    </>
  );
}

// How long the show keeps trying before it pauses itself (was 15 s).
const SHOW_STREAM_GIVE_UP_MS = 20000;

export { ShowScreen };
