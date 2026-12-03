// Test a strip on a new GPIO pin without keeping anything.
//
// The sequence is: stage a wiring candidate that moves ONE output to the chosen
// pin, activate it (the card restarts), light that strip, ask the owner whether
// it is lit, then ALWAYS roll the candidate back (the card restarts again).
//
// What this module never does, on purpose:
//  - call confirm. The card's saved setup is only ever changed by Save to card.
//  - raise brightness or the power limit. The candidate is the project the card
//    already runs with one pin moved, built by prepareStripReplacement, which
//    refuses anything that differs from the installed project.
//
// Every dependency is injectable so the order of calls can be tested without a
// card. The real defaults are the same wrappers Find my strips uses.
import {
  assignCardWiringIdentityForChange,
  pushConfigToCard,
  readCardFirmwareInfoEnvelope,
  readCardStatusEnvelope,
  withCardReadRetry,
} from './cardPushClient.js';
import {
  activateAndWaitForCardWiring,
  getCardWiringStatus,
  rollbackCardWiringCandidate,
} from './cardWiringSafety.js';
import { assertCardDeploymentPreflightIdentity, verifyCardWiringTestOutputs } from './cardDeployment.js';
import { createCardFrameStream, reclaimCardFrameStreams } from './cardFrameStream.js';
import { acquireCardWriteLease } from './cardWriteLease.js';
import { clearDanglingWiringTransaction, waitForCardToAnswer } from './cardSetupDeploy.js';
import { stopCardPlayback } from './cardPlayback.js';
import { buildExpandingProbeFrame } from './stripDiscovery.js';
import {
  prepareStripReplacement, replacementCapabilities, replacementOutputs, sameReplacementOutputs,
} from './stripReplacement.js';

// The card undoes an unconfirmed candidate by itself after 90 seconds. Answer
// before that so the rollback below is Studio's own, not a surprise.
export const PIN_TEST_ANSWER_MS = 75_000;

export const PIN_TEST_COPY = Object.freeze({
  note: 'Test only. The card goes back to its saved setup afterwards. Nothing is kept until Save to card.',
  restarts: 'The card restarts twice, about 15 seconds each time.',
});

export function pinTestWorksText(pin) {
  return `Pin ${pin} works. Press Save to card to keep it.`;
}

export const PIN_TEST_NO_TEXT = 'Check the wire is on that pin, the strip has power, and the data goes in at the start of the strip.';

const pinOf = output => Number(output?.pin ?? output?.gpio);
const countOf = output => Number(output?.pixels ?? output?.count);

// One lit strip, every other pixel dark. Dim on purpose: it reuses the discovery
// probe colour and never changes the card's brightness.
export function buildPinTestFrame(outputs, pin) {
  let start = 0;
  const benchLayout = (outputs || []).map(output => {
    const entry = { pin: pinOf(output), start, count: countOf(output) };
    start += Math.max(0, countOf(output) || 0);
    return entry;
  });
  const target = benchLayout.find(entry => entry.pin === Number(pin));
  return buildExpandingProbeFrame({ benchLayout, pin, litCount: target?.count || 0 });
}

// Which card output a pin test could replace, and why not when there is none.
// A test needs a card that runs the open project and an output that is on a
// different pin from the one chosen. A blank card has nothing to roll back to.
export function pinTestEligibility({ connected, readiness, projectId, outputId, chosenPin } = {}) {
  if (!connected || !readiness) return { ok: false, reason: 'no-card' };
  if (readiness.knownGoodProject !== true || !readiness.projectId) return { ok: false, reason: 'blank' };
  if (!projectId || readiness.projectId !== projectId) return { ok: false, reason: 'other-project' };
  const outputs = Array.isArray(readiness.outputs) ? readiness.outputs : [];
  const slot = outputs.find(output => String(output.id) === String(outputId));
  if (!slot) return { ok: false, reason: 'not-on-card' };
  if (pinOf(slot) === Number(chosenPin)) return { ok: false, reason: 'same-pin' };
  return { ok: true, slot, outputs, fromPin: pinOf(slot) };
}

// Stage the candidate on the card. Returns what the orchestrator needs to
// activate, probe and roll back. Mirrors the strip replacement staging.
export async function stageCardPinTestCandidate({
  host, transport, cardId, project, outputId, targetPin, profile,
  readStatus = readCardStatusEnvelope, readInfo = readCardFirmwareInfoEnvelope,
  readWiring = getCardWiringStatus, push = pushConfigToCard,
  assignIdentity = assignCardWiringIdentityForChange, reclaim = reclaimCardFrameStreams,
  retry = withCardReadRetry,
} = {}) {
  const options = { host, transport };
  try { await reclaim(host); } catch { /* nothing was streaming */ }
  const [before, info, wiringState] = await retry(() => Promise.all([
    readStatus(options), readInfo(options), readWiring(options),
  ]));
  assertCardDeploymentPreflightIdentity(info, before);
  if (before.cardId !== cardId || wiringState.cardId !== cardId || wiringState.buildId !== before.buildId) {
    throw new Error('A different card answered. Reconnect the paired card before testing.');
  }
  if (wiringState.state !== 'known-good' || wiringState.hasCandidate || before.commandReady !== true) {
    throw new Error('The card is not ready to test a pin. Finish or restore the existing test first.');
  }
  const outputs = replacementOutputs(before.outputs, outputId, Number(targetPin), replacementCapabilities(info, profile));
  const prepared = prepareStripReplacement({ project, status: before, outputs });
  if (prepared.runtimePackage.mediaAssets?.length) {
    throw new Error('This setup includes recordings, so a quick pin test is not available. Use Save to card instead.');
  }
  await assignIdentity(prepared.config, before);
  const staged = await push(prepared.runtimePackage, { ...options, allowLayoutChange: true, allowProjectChange: false });
  if (staged?.state !== 'staged' || !staged.activationId) {
    throw new Error('The card did not acknowledge the staged test.');
  }
  return { activationId: staged.activationId, outputs, prepared, before, options };
}

// Put the card back on its saved setup. Safe to call when the card already did
// it itself (the 90 second probation): it only rolls back a candidate that exists.
export async function rollbackCardPinTest({ host, transport, activationId }, {
  waitForCard = waitForCardToAnswer, readWiring = getCardWiringStatus, rollbackCandidate = rollbackCardWiringCandidate,
} = {}) {
  const options = { host, transport };
  await waitForCard(host, { transport });
  const wiring = await readWiring(options);
  const holding = wiring?.hasCandidate || ['staged', 'testing'].includes(wiring?.state);
  if (holding && (!wiring.activationId || !activationId || wiring.activationId === activationId)) {
    await rollbackCandidate(wiring.activationId || activationId, options);
    await waitForCard(host, { transport });
  }
}

function startPinTestProbe({ host, transport, outputs, targetPin, createStream = createCardFrameStream }) {
  const stream = createStream({ host, transport });
  stream.start();
  stream.push(buildPinTestFrame(outputs, targetPin));
  return stream;
}

/**
 * Run one pin test.
 *
 * `askLit()` resolves 'yes', 'no' or 'left' (the owner left the screen). It is
 * raced against PIN_TEST_ANSWER_MS, which counts as 'timeout'. Whatever the
 * answer, or an error at any step after staging, the candidate is rolled back
 * and the lease released. Resolves { answer }.
 */
export async function runCardPinTest(args, {
  askLit,
  onPhase = () => {},
  acquireLease = acquireCardWriteLease,
  clearDangling = clearDanglingWiringTransaction,
  stage = stageCardPinTestCandidate,
  activate = activateAndWaitForCardWiring,
  stopPlayback = stopCardPlayback,
  startProbe = startPinTestProbe,
  rollback = rollbackCardPinTest,
  answerTimeoutMs = PIN_TEST_ANSWER_MS,
  setTimer = setTimeout, clearTimer = clearTimeout,
} = {}) {
  const { host, transport, cardId, targetPin } = args;
  const claim = acquireLease({ cardId, operation: 'activate-wiring' });
  if (!claim.ok) throw new Error(claim.message || 'Another Studio window is writing to this card.');
  let activationId = '';
  let stageAttempted = false;
  let stream = null;
  let failure = null;
  let answer = 'error';
  try {
    onPhase('preparing');
    await clearDangling(host, { transport }).catch(() => false);
    stageAttempted = true;
    const staged = await stage(args);
    activationId = staged.activationId;
    onPhase('restarting');
    await activate(activationId, { host, transport, timeoutMs: 45_000 });
    onPhase('lighting');
    // The saved pattern would repaint over the probe. The rollback restart brings it back.
    await stopPlayback(host);
    stream = await startProbe({ host, transport, outputs: staged.outputs, targetPin });
    onPhase('asking');
    let timer;
    const timeout = new Promise(resolve => { timer = setTimer(() => resolve('timeout'), answerTimeoutMs); });
    try { answer = await Promise.race([askLit(), timeout]); } finally { clearTimer(timer); }
  } catch (error) {
    failure = error;
  }
  // Always leave the card as it was found. Nothing here is skipped on error.
  try { await stream?.stop?.(); } catch { /* the rollback restarts the card anyway */ }
  let rollbackError = null;
  try {
    onPhase('restoring');
    if (activationId) await rollback({ host, transport, activationId });
    else if (stageAttempted) await clearDangling(host, { transport });
  } catch (error) {
    rollbackError = error;
  } finally {
    claim.release?.();
  }
  if (rollbackError) {
    const error = new Error(`Studio could not confirm the card went back to its saved setup. Keep it powered and reconnect, then check the card. ${rollbackError.message || ''}`.trim());
    error.rollbackFailed = true;
    error.cause = failure || rollbackError;
    throw error;
  }
  if (failure) throw failure;
  onPhase('done');
  return { answer };
}
