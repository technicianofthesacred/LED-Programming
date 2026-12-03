import { useEffect, useMemo, useRef, useState } from 'react';
import {
  PATTERN_LAB_WORKER_BUDGETS,
  quantizePatternLabWorkerTime,
} from '../lib/patternLabWorkerProtocol.js';
import { playbackSlotsInStripFrame } from '../lib/wiringCompiler.js';
import { resolvePatternLabControls } from '../lib/patternLabControls.js';
import { createPatternLabPreviewSession } from '../lib/patternLabPreviewSession.js';
import { lookFromRecipe } from '../lib/patternLabHandoff.js';
import { recipeUsesNativeCardLook } from '../lib/patternLabFromLook.js';
import { patternLabSelectedTargetId } from '../lib/patternLabSectionEditing.js';
import { useProject } from '../state/ProjectContext.jsx';
import { PatternPreview } from '../v3/PatternPreview.jsx';
import usePatternLabWorker from './usePatternLabWorker.js';
import { patternLabDisplayStrips, patternLabWorkerColorLookup as workerColorLookup } from '../lib/patternLabSampleMapping.js';
import { useCardStatus } from '../hooks/useCardStatus.js';
import {
  applyPatternLabPreviewCalibrationToHex,
  readStudioStripProfile,
  writeStudioStripProfile,
  DEFAULT_STUDIO_STRIP_PROFILE,
} from '../lib/patternLabPreviewCalibration.js';

const INTERACTION_SETTLE_MS = 180;
// Match Patterns' default live-preview debounce (lw-pattern.jsx scheduleLivePreview).
const NATIVE_LOOK_DEBOUNCE_MS = 80;

// Fixed look for the mapped preview. These used to be driven by the Shape and
// Texture macros, which reached nothing else — the sliders are gone and so is
// the pretend destination. The values are exactly what the old formulas produced
// at the default macros of 0.5 (shapeScale 1.5, texture 0.5):
//   glow    = 1.4 - texture * 0.72              = 1.04
//   dotSize = 3.25 - shapeScale * 0.5 + texture * 0.18 = 2.59
const PREVIEW_GLOW = 1.04;
const PREVIEW_DOT_SIZE = 2.59;
// The Lab's stage is the biggest canvas in Studio — roughly 950x720 against
// the ~360px preview panel these dot sizes were tuned for. Every ceiling in
// PatternPreview is in absolute pixels, so at this size they all saturate and
// the piece renders as 4px specks scattered on black: the one thing the Lab
// exists to show, and you cannot read a pattern off it. This lifts the
// ceilings for the big stage only. Thumbnails keep the default, because they
// really are small.
const PREVIEW_DOT_CEILING = 2.4;

const PREVIEW_FAILURES = {
  'no-lights': {
    message: 'This piece has no lights mapped yet. Draw a strip over the artwork, then come back and it will light up here.',
    retryLabel: 'Check again',
  },
  timeout: {
    message: 'The preview is taking too long to draw. It should catch up on its own — start it again if it stays stuck.',
    retryLabel: 'Start preview again',
  },
  'worker-error': {
    message: 'The preview stopped unexpectedly. Nothing you made was lost — start it again.',
    retryLabel: 'Start preview again',
  },
  geometry: {
    message: 'The preview stopped unexpectedly. Nothing you made was lost — start it again.',
    retryLabel: 'Start preview again',
  },
  'pattern-too-heavy': {
    message: 'This pattern is too heavy to draw here — the preview stopped twice trying. Try it once more, or pick a different pattern to keep going.',
    retryLabel: 'Try this pattern once more',
  },
  'pattern-unrenderable': {
    message: 'This pattern cannot be drawn on this piece. It never finished a single frame, so the preview has stopped rather than keep your device busy. Pick a different pattern to keep going.',
    retryLabel: null,
  },
  unsupported: {
    message: 'This browser cannot show the live preview. Open Lightweaver in Chrome, Edge, or Safari to see the piece move.',
    retryLabel: null,
  },
};

// The two failures that mean the pattern has STOPPED, not that it is merely slow.
// Everything else on this screen recovers by itself; these two do not, and while
// the owner is streaming to his piece they are the only states where the wall
// stops changing. They are what the rollback below is keyed on.
const TERMINAL_WORKER_FAILURES = new Set(['pattern-too-heavy', 'pattern-unrenderable']);

// The headline "put this on your lights" action needs one honest sentence for
// every state an owner can land in — never a silently-disabled button. Each
// entry here is plain language: no "physical pixels", "frames", "socket", or
// "endpoint". `disabled` says whether the button itself should be pressable
// in that state (streaming is always stoppable, everything else needs the
// pattern actually ready to send).
function describeLivePreviewState({ physicalPreview, cardConnected, cardChecking, hasRenderedFrame, noLightsMapped, hasPixels, patternGaveUp = false }) {
  if (physicalPreview.active) {
    return {
      key: 'streaming',
      label: 'Stop preview',
      caption: 'Live on your lights · Stop restores what they were doing before.',
      disabled: false,
    };
  }
  if (physicalPreview.state === 'starting') {
    return {
      key: 'starting',
      label: 'Connecting…',
      caption: 'Connecting to your card…',
      disabled: true,
    };
  }
  if (physicalPreview.state === 'stopping') {
    return {
      key: 'stopping',
      label: 'Stopping…',
      caption: 'Stopping · restoring what your lights were doing before.',
      disabled: true,
    };
  }
  // The pattern stopped drawing while it was live on the piece. Silence is the one
  // thing that is not allowed here: the card holds the last frame it was sent (its
  // 2 s watchdog never fires, because the streamer keeps re-sending that frame), so
  // a frozen piece looks exactly like a working one that happens to be still. The
  // session is therefore rolled back to the look the piece had before the preview
  // started — a look the card plays on its own, so the artwork keeps living — and
  // the screen says which of the two actually happened.
  if (patternGaveUp && physicalPreview.state === 'restored') {
    return {
      key: 'pattern-stopped-restored',
      label: 'Preview on Lights',
      caption: 'This pattern stopped drawing, so your lights went back to what they were showing before. Pick another pattern to put it on them again.',
      disabled: !hasPixels || !cardConnected,
    };
  }
  if (patternGaveUp) {
    return {
      key: 'pattern-stopped-frozen',
      label: 'Preview on Lights',
      caption: 'This pattern stopped drawing and your lights may still be holding its last frame — check the piece. Pick another pattern to start it moving again.',
      disabled: !hasPixels || !cardConnected,
    };
  }
  if (physicalPreview.state === 'restored') {
    return {
      key: 'restored',
      label: 'Preview on Lights',
      caption: 'Stopped · previous card look restored.',
      disabled: !hasPixels || !cardConnected,
    };
  }
  if (physicalPreview.state === 'superseded') {
    return {
      key: 'superseded',
      label: 'Preview on Lights',
      caption: 'Control moved to another Lightweaver screen.',
      disabled: !hasPixels || !cardConnected,
    };
  }
  if (physicalPreview.state === 'error') {
    // `restored` is only meaningful once a session actually reached the card.
    // A start that never connected leaves it undefined — nothing was changed,
    // so say that plainly instead of implying a failed restore.
    if (physicalPreview.restored === true) {
      return {
        key: 'dropped-restored',
        label: 'Preview on Lights',
        caption: 'The connection dropped · your lights are back to normal. Try again.',
        disabled: !hasPixels || !cardConnected,
      };
    }
    if (physicalPreview.restored === false) {
      return {
        key: 'dropped-not-restored',
        label: 'Preview on Lights',
        caption: 'The connection dropped and your lights may still be showing the preview. Try again, or check them.',
        disabled: !hasPixels || !cardConnected,
      };
    }
    return {
      key: 'start-failed',
      label: 'Preview on Lights',
      caption: 'Couldn’t reach your lights · nothing changed. Try again.',
      disabled: !hasPixels || !cardConnected,
    };
  }
  if (noLightsMapped) {
    return {
      key: 'no-lights',
      label: 'Preview on Lights',
      caption: 'This piece has no lights mapped yet — map a strip, then you can preview it here.',
      disabled: true,
    };
  }
  if (!hasRenderedFrame) {
    return {
      key: 'preparing',
      label: 'Preview on Lights',
      caption: 'Preparing your pattern…',
      disabled: true,
    };
  }
  if (!cardConnected) {
    return {
      key: 'no-card',
      label: 'Preview on Lights',
      caption: cardChecking
        ? 'Looking for your Lightweaver card…'
        : 'No card connected yet — connect your Lightweaver card to this Wi-Fi to preview here.',
      disabled: true,
    };
  }
  if (!hasPixels) {
    return {
      key: 'no-lights',
      label: 'Preview on Lights',
      caption: 'This piece has no lights mapped yet — map a strip, then you can preview it here.',
      disabled: true,
    };
  }
  return {
    key: 'ready',
    label: 'Preview on Lights',
    caption: 'Put this pattern on your lights — nothing changes until you press play.',
    disabled: false,
  };
}

function useSettledWorkerMode({ playing, recipe, time, renderOptions }) {
  const [settled, setSettled] = useState(() => ({ recipe, time, renderOptions }));
  const changed = settled.recipe !== recipe
    || settled.time !== time
    || settled.renderOptions !== renderOptions;

  useEffect(() => {
    if (playing) return undefined;
    const timeout = setTimeout(() => {
      setSettled({ recipe, time, renderOptions });
    }, INTERACTION_SETTLE_MS);
    return () => clearTimeout(timeout);
  }, [playing, recipe, renderOptions, time]);

  return playing || changed ? 'preview' : 'final';
}

function byteHex(value) {
  return Math.max(0, Math.min(255, Number(value) || 0)).toString(16).padStart(2, '0').toUpperCase();
}

export function patternLabFrameToCardPixels(frame, physicalSlots) {
  const total = Number(frame?.totalSamples);
  const lookup = workerColorLookup(frame);
  if (!lookup || !Number.isSafeInteger(total) || total < 1) return null;
  const pixelAt = index => {
    if (index < 0 || index >= total) return '000000';
    const color = lookup(index);
    return `${byteHex(color.r)}${byteHex(color.g)}${byteHex(color.b)}`;
  };
  return physicalSlots ? physicalSlots.map(pixelAt) : Array.from({ length: total }, (_, index) => pixelAt(index));
}

export default function PatternLabPreview({
  recipe,
  previewTime,
  playing = false,
  geometry,
  displayGeometry: suppliedDisplayGeometry = geometry,
  livePreviewEnabled = false,
  onLivePreviewChange = null,
  thumbnail = false,
  seedPreview = false,
  fallbackLook = {},
  onRenderStatus = null,
  selectedStripIds = null,
  onStripSelect = null,
}) {
  const { projectId, compiledWiring, audioBands: liveAudioBands } = useProject() || {};
  const projectIdRef = useRef(projectId);
  projectIdRef.current = projectId;
  const physicalSessionRef = useRef(null);
  const transitionRef = useRef(Promise.resolve());
  const physicalGenerationRef = useRef(0);
  const latestPixelsRef = useRef(null);
  const [localLiveEnabled, setLocalLiveEnabled] = useState(false);
  const liveEnabled = onLivePreviewChange ? livePreviewEnabled : localLiveEnabled;
  const setLiveEnabled = value => {
    setLocalLiveEnabled(value);
    onLivePreviewChange?.(value);
  };
  const onRenderStatusRef = useRef(onRenderStatus);
  onRenderStatusRef.current = onRenderStatus;
  const [physicalPreview, setPhysicalPreview] = useState({ state: 'idle', active: false, error: null });
  const [patternGaveUpLive, setPatternGaveUpLive] = useState(false);
  const [previewCalibration, setPreviewCalibration] = useState(() => readStudioStripProfile());
  useEffect(() => {
    const onProfile = event => setPreviewCalibration(event.detail || readStudioStripProfile());
    window.addEventListener('lw-studio-strip-profile', onProfile);
    return () => window.removeEventListener('lw-studio-strip-profile', onProfile);
  }, []);
  // Card presence is only relevant to the headline "put this on your lights"
  // action, so thumbnails (which never render that control) skip the network
  // polling entirely.
  const cardStatus = useCardStatus({ enabled: !thumbnail });
  const usesNativeLook = recipeUsesNativeCardLook(recipe);
  const scopedTargetId = patternLabSelectedTargetId(recipe);
  const sectionPreviewUnsupported = Boolean(scopedTargetId && scopedTargetId !== 'all');
  const patternId = recipe.base.patternId;
  const evolutionRecipe = useMemo(() => seedPreview && !recipe.evolution.enabled
    ? { ...recipe, evolution: { ...recipe.evolution, enabled: true } }
    : recipe, [recipe, seedPreview]);
  const timelineTime = seedPreview
    ? evolutionRecipe.evolution.durationSeconds / 2
    : previewTime;
  const controls = useMemo(
    () => resolvePatternLabControls(evolutionRecipe, timelineTime),
    [evolutionRecipe, timelineTime],
  );
  const renderOptions = useMemo(() => ({
    masterSpeed: 1,
    masterBrightness: controls.effectiveBrightness,
    masterSaturation: controls.masterSaturation,
    masterHueShift: controls.masterHueShift,
    motionWeights: controls.motionWeights,
  }), [controls]);
  const settledWorkerMode = useSettledWorkerMode({
    playing,
    recipe: evolutionRecipe,
    time: controls.renderTime,
    renderOptions,
  });
  const workerMode = thumbnail ? 'preview' : settledWorkerMode;
  const renderTime = recipe.base.kind === 'color-journey' ? timelineTime : controls.renderTime;
  const workerTime = quantizePatternLabWorkerTime(renderTime, workerMode);
  const worker = usePatternLabWorker({
    recipe: evolutionRecipe,
    geometry,
    time: workerTime,
    mode: workerMode,
    renderOptions,
    // Live sound travels with each frame request, never inside the geometry,
    // so ~30 band updates a second cannot resend the strips to the worker.
    audioBands: thumbnail ? null : liveAudioBands,
    enabled: true,
  });
  const workerFunction = useMemo(() => workerColorLookup(worker.frame), [worker.frame]);
  const physicalSlots = useMemo(() => compiledWiring?.ok
    ? playbackSlotsInStripFrame(compiledWiring, geometry.strips, geometry.hidden)
    : undefined, [compiledWiring, geometry.strips, geometry.hidden]);
  const physicalPixels = useMemo(() => patternLabFrameToCardPixels(worker.frame, physicalSlots), [worker.frame, physicalSlots]);
  const sampledPixelCount = physicalPixels?.length ?? null;
  const blackPixelCount = physicalPixels
    && physicalPixels.every(color => color === '000000')
    ? physicalPixels.length
    : null;
  latestPixelsRef.current = physicalPixels;
  const displayGeometry = useMemo(() => {
    if (!workerFunction) return suppliedDisplayGeometry;
    return {
      ...suppliedDisplayGeometry,
      strips: patternLabDisplayStrips(suppliedDisplayGeometry.strips),
    };
  }, [suppliedDisplayGeometry, workerFunction]);
  const failure = useMemo(() => {
    if (!worker.failure) return null;
    const copy = PREVIEW_FAILURES[worker.failure] || PREVIEW_FAILURES['worker-error'];
    return { key: worker.failure, ...copy };
  }, [usesNativeLook, worker.failure]);
  // Report the mode actually SERVED, not the one requested. A degraded worker is
  // forced down to the preview budget, and this same frame is what gets pushed to a
  // physical card — claiming 1024 samples for a 384-sample frame would be a lie in
  // the DOM and on the piece.
  const servedWorkerMode = worker.degraded ? 'preview' : workerMode;
  const workerSampleLimit = servedWorkerMode === 'preview'
    ? PATTERN_LAB_WORKER_BUDGETS.previewSamples
    : PATTERN_LAB_WORKER_BUDGETS.finalSamples;

  useEffect(() => {
    if (physicalPreview.active && physicalPixels) {
      physicalSessionRef.current?.push(physicalPixels);
    }
  }, [physicalPixels, physicalPreview.active, previewCalibration]);

  // Tell the screen the moment this pattern has actually drawn something (or has
  // failed), so the tile the owner tapped can stop showing itself as working.
  // Reported through a ref so a caller passing an inline arrow does not re-fire it.
  const hasRenderedFrame = Boolean(workerFunction);
  useEffect(() => {
    onRenderStatusRef.current?.({
      hasFrame: hasRenderedFrame,
      failure: worker.failure ?? null,
      recipeId: recipe.id,
      sampledPixelCount,
      blackPixelCount,
    });
  }, [blackPixelCount, hasRenderedFrame, sampledPixelCount, worker.failure, worker.frameRequestId]);

  const engineKey = usesNativeLook ? 'native' : `${recipe.base.kind}:${patternId || recipe.base.id || ''}`;
  const nativeRecipeKey = usesNativeLook ? JSON.stringify(recipe) : '';
  const readyForPhysical = !sectionPreviewUnsupported && (usesNativeLook || Boolean(physicalPixels));
  const latestRecipeRef = useRef(recipe);
  latestRecipeRef.current = recipe;

  // One serial ownership boundary: wait for the previous stream's cancellation
  // and restoration before a native command or a new stream can take over.
  useEffect(() => {
    const generation = ++physicalGenerationRef.current;
    let cancelled = false;
    const current = () => !cancelled && generation === physicalGenerationRef.current;
    if (thumbnail || !liveEnabled || !cardStatus.connected || !readyForPhysical) return undefined;
    setPatternGaveUpLive(false);
    setPhysicalPreview({ state: 'starting', active: false, error: null });
    const timer = setTimeout(() => {
      transitionRef.current = transitionRef.current.catch(() => {}).then(async previous => {
        if (!current()) return;
        if (previous?.state === 'error' || previous?.state === 'superseded') {
          setPhysicalPreview(previous);
          setLiveEnabled(false);
          return;
        }
        const nativeLook = usesNativeLook ? lookFromRecipe(latestRecipeRef.current)?.defaultLook : null;
        if (usesNativeLook && !nativeLook) {
          setPhysicalPreview({ state: 'error', active: false, error: new Error('This look cannot play natively on the card.') });
          return;
        }
        const session = createPatternLabPreviewSession({
          host: cardStatus.host || '',
          fallbackLook,
          nativeLook,
          validateCurrent: () => projectIdRef.current === projectId,
          onStateChange: next => { if (current()) setPhysicalPreview(next); },
        });
        physicalSessionRef.current = session;
        try {
          await session.start(latestPixelsRef.current);
        } catch (error) {
          if (current()) setPhysicalPreview(previous => ({ ...previous, state: 'error', active: false, error }));
        }
      });
    }, NATIVE_LOOK_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      const session = physicalSessionRef.current;
      physicalSessionRef.current = null;
      // stop() cancels synchronously even if its snapshot read is unfinished.
      const stopping = session?.stop('selection-changed');
      transitionRef.current = transitionRef.current.catch(() => {}).then(async () => {
        await stopping;
        return session?.status();
      }).catch(error => ({ state: 'error', active: false, error }));
    };
  }, [cardStatus.connected, cardStatus.host, engineKey, liveEnabled, nativeRecipeKey, projectId, readyForPhysical, thumbnail, usesNativeLook]);

  useEffect(() => {
    if (usesNativeLook || !worker.failure || !TERMINAL_WORKER_FAILURES.has(worker.failure)) return;
    const session = physicalSessionRef.current;
    if (!session) return;
    physicalSessionRef.current = null;
    setPatternGaveUpLive(true);
    void session.stop('pattern-gave-up')
      .then(() => setPhysicalPreview(session.status()))
      .catch(error => setPhysicalPreview({ ...session.status(), state: 'error', active: false, error }))
      .finally(() => setLiveEnabled(false));
  }, [usesNativeLook, worker.failure]);

  async function togglePhysicalPreview() {
    if (liveEnabled) {
      const session = physicalSessionRef.current;
      physicalSessionRef.current = null;
      if (session) setPhysicalPreview({ state: 'stopping', active: false, error: null });
      setLiveEnabled(false);
      if (session) {
        try {
          const stopping = session.stop('user');
          transitionRef.current = transitionRef.current.catch(() => {}).then(() => stopping).catch(() => {});
          await stopping;
          setPhysicalPreview(session.status());
        } catch (error) {
          setPhysicalPreview({ ...session.status(), state: 'error', error });
        }
      } else {
        setPhysicalPreview({ state: 'stopped', active: false, error: null });
      }
      return;
    }
    transitionRef.current = transitionRef.current.then(() => undefined, () => undefined);
    setLiveEnabled(true);
  }

  return (
    <div
      className={`plab-mapped-preview${thumbnail ? ' plab-mapped-preview-thumbnail' : ''}`}
      data-testid={thumbnail ? 'pattern-lab-variation-preview' : 'pattern-lab-mapped-preview'}
      aria-hidden={thumbnail ? 'true' : undefined}
      data-worker-available={String(worker.available)}
      data-worker-state={worker.status}
      data-worker-request-id={worker.requestId ?? undefined}
      data-worker-frame-id={worker.frameRequestId ?? undefined}
      data-worker-sample-limit={workerSampleLimit}
      data-worker-served-mode={servedWorkerMode}
      data-worker-degraded={worker.degraded ? 'true' : undefined}
      data-worker-error={worker.error?.message ?? undefined}
      data-worker-failure={worker.failure ?? undefined}
    >
      {workerFunction ? (
        <PatternPreview
          patternId={patternId}
          playing={playing}
          controlledTime={renderTime}
          compiledFn={workerFunction}
          palette={recipe.palette}
          strips={displayGeometry.strips}
          viewBox={displayGeometry.viewBox}
          svgText={displayGeometry.svgText}
          hidden={displayGeometry.hidden}
          symmetry={null}
          sidesMirrored={false}
          bpm={displayGeometry.bpm}
          masterSpeed={1}
          masterBrightness={1}
          masterSaturation={1}
          masterHueShift={0}
          gammaEnabled={false}
          gammaValue={displayGeometry.gammaValue}
          symSettings={null}
          audioBands={null}
          motionSmoothing={thumbnail ? 'off' : geometry.motionSmoothing}
          glow={PREVIEW_GLOW}
          dotSize={PREVIEW_DOT_SIZE}
          dotCeiling={thumbnail ? 1 : PREVIEW_DOT_CEILING}
          targetFps={thumbnail ? 8 : PATTERN_LAB_WORKER_BUDGETS.previewFps}
          dimmedStripIds={selectedStripIds
            ? new Set(displayGeometry.strips.filter(strip => !selectedStripIds.has(strip.id)).map(strip => strip.id))
            : null}
          onStripSelect={thumbnail ? null : onStripSelect}
          testId={thumbnail ? undefined : 'pattern-lab-artwork'}
          ariaLabel={selectedStripIds
            ? 'LED pattern preview. Tap a mapped area to edit it.'
            : 'LED pattern preview'}
        />
      ) : null}
      {workerFunction && failure && !thumbnail ? (
        <div
          className="plab-preview-preparing plab-preview-notice"
          data-testid="pattern-lab-preview-notice"
          data-failure={failure.key}
          role="status"
        >
          <p className="plab-preview-preparing-message">{failure.message}</p>
          {failure.retryLabel && (
            <button
              type="button"
              className="plab-preview-retry"
              data-testid="pattern-lab-preview-retry"
              onClick={() => worker.retry()}
            >
              {failure.retryLabel}
            </button>
          )}
        </div>
      ) : null}
      {!workerFunction ? (
        <div
          className="plab-preview-preparing"
          data-testid="pattern-lab-preparing"
          data-failure={failure?.key || undefined}
          role={thumbnail ? undefined : 'status'}
        >
          {!thumbnail && (failure ? (
            <>
              <p className="plab-preview-preparing-message">{failure.message}</p>
              {failure.retryLabel && (
                <button
                  type="button"
                  className="plab-preview-retry"
                  data-testid="pattern-lab-preview-retry"
                  onClick={() => worker.retry()}
                >
                  {failure.retryLabel}
                </button>
              )}
            </>
          ) : 'Warming up the preview…')}
        </div>
      ) : null}
      {!thumbnail && (() => {
        const live = describeLivePreviewState({
          physicalPreview,
          cardConnected: cardStatus.connected,
          cardChecking: cardStatus.checking,
          hasRenderedFrame,
          noLightsMapped: failure?.key === 'no-lights',
          hasPixels: Boolean(physicalPixels),
          patternGaveUp: patternGaveUpLive,
        });
        // Test fixture note: this component's own copy for the "restored"
        // state must keep the literal substring "Previous card look
        // restored" — tests/pattern-lab-live-preview.spec.ts asserts on it
        // verbatim for the frame-stream path.
        const statusText = sectionPreviewUnsupported
          ? 'Section edits are preserved. Preview this section from Patterns; Lab needs a verified card section mapping before controlling it.'
          : physicalPreview.state === 'superseded'
          ? physicalPreview.error?.message || live.caption
          : physicalPreview.error
          ? `Live preview failed: ${physicalPreview.error.message.replace(/\.$/, '')}. ${physicalPreview.restored ? 'Previous card look restored.' : 'Check your lights before retrying.'}`
          : patternGaveUpLive
            ? live.caption
          : physicalPreview.state === 'native-look'
            ? (liveEnabled ? 'Playing on the card · updates follow your selection.' : 'Live preview off · the card keeps its last look.')
            : liveEnabled && !cardStatus.connected
              ? 'Connection lost · reconnect the card to resume Live preview.'
              : liveEnabled && !hasRenderedFrame
                ? 'Preparing the selected pattern before sending it to your lights…'
                : physicalPreview.state === 'stopping'
                  ? live.caption
                : live.key === 'restored'
                  ? 'Previous card look restored'
                  : physicalPreview.active && !physicalPreview.delivered
                    ? 'Sending the first frame · waiting for the card…'
                    : liveEnabled ? live.caption : 'Live preview off · turn on to follow your selections.';
        const label = liveEnabled ? 'Stop preview' : 'Live preview';
        const liveKey = physicalPreview.state === 'native-look' ? 'native-look' : live.key;
        return (
          <div
            className="plab-live-preview plab-live-preview-headline"
            data-state={physicalPreview.state}
            data-live-state={liveKey}
            data-preview-error={physicalPreview.error?.message || undefined}
            style={{
              position: 'absolute',
              left: 0,
              right: 0,
              bottom: 0,
              zIndex: 4,
              display: 'flex',
              flexDirection: 'column',
              gap: '6px',
              padding: '16px',
              background: 'linear-gradient(to top, rgba(0,0,0,0.7), rgba(0,0,0,0))',
            }}
          >
            <div className="plab-strip-calibration" data-testid="pattern-lab-strip-calibration">
              <button
                type="button"
                className="plab-strip-calibration-action"
                onClick={() => writeStudioStripProfile(previewCalibration.green < 1 ? previewCalibration : DEFAULT_STUDIO_STRIP_PROFILE)}
                aria-pressed={previewCalibration.green < 1 || previewCalibration.blue < 1}
              >
                {previewCalibration.green < 1 || previewCalibration.blue < 1 ? 'Strip match on' : 'Match my strip'}
              </button>
              {(previewCalibration.green < 1 || previewCalibration.blue < 1) && (
                <>
                  <label htmlFor="plab-green-gain">Green {Math.round(previewCalibration.green * 100)}%</label>
                  <input
                    id="plab-green-gain"
                    type="range"
                    min="0.5"
                    max="1"
                    step="0.01"
                    value={previewCalibration.green}
                    aria-label="Green strip match"
                    onChange={event => writeStudioStripProfile({ ...previewCalibration, green: Number(event.target.value) })}
                  />
                  <label htmlFor="plab-blue-gain">Blue {Math.round(previewCalibration.blue * 100)}%</label>
                  <input
                    id="plab-blue-gain"
                    type="range"
                    min="0.5"
                    max="1"
                    step="0.01"
                    value={previewCalibration.blue}
                    aria-label="Blue strip match"
                    onChange={event => writeStudioStripProfile({ ...previewCalibration, blue: Number(event.target.value) })}
                  />
                  <button
                    type="button"
                    className="plab-strip-calibration-reset"
                    onClick={() => writeStudioStripProfile({ red: 1, green: 1, blue: 1 })}
                  >Reset</button>
                </>
              )}
            </div>
            <button
              type="button"
              className="plab-live-preview-action"
              aria-pressed={liveEnabled}
              disabled={physicalPreview.state === 'stopping' || (!liveEnabled && (!cardStatus.connected || !readyForPhysical))}
              onClick={togglePhysicalPreview}
              style={{
                width: '100%',
                minHeight: '52px',
                fontSize: '16px',
                fontWeight: 700,
              }}
            >
              {label}
            </button>
            <span role="status" aria-live="polite">
              {statusText}
              {!usesNativeLook && ' Keep Studio open and this phone awake for streamed playback.'}
            </span>
          </div>
        );
      })()}
    </div>
  );
}
