// The one answer to "does saving this config make the card stage it for the
// light test?". It mirrors runtimeConfigJsonChangesWiring in
// firmware/lightweaver-controller/src/LightweaverStorage.cpp for the firmware
// the card's capabilities describe. The card's own answer to a save always
// decides what happens next; this only predicts it so Studio can offer the
// light test up front instead of after a refused or staged write.
//
// What the firmware stages, by capability level:
//   all cards      output count, chipset, and per output index: pin, output id,
//                  segment count (cuts and joins), segment ids by position
//                  (reordering). Pixel counts and segment lengths never stage.
//   older cards    also a changed direction (before directionSavesDirectly,
//                  firmware 1.3.3) and a changed power ceiling (before
//                  powerSavesDirectly, firmware 1.3.1).
//   segmentsSaveDirectly >= 1 (future firmware)
//                  only output count, pins by index and chipset stage. Output
//                  ids, segment ids and segment counts save directly, and so
//                  does direction and power.
// A card holding no outputs yet takes its first wiring directly.
//
// Reasons: 'outputs' (output count or output id), 'pin', 'chipset', 'cuts'
// (a different number of runs on an output), 'order' (same runs, different
// order or names), 'direction', 'power'.

const enabled = value => Number(value) >= 1;

function outputList(source) {
  if (!source || typeof source !== 'object') return null;
  const list = source.outputs ?? source.led?.outputs ?? source.config?.led?.outputs;
  return Array.isArray(list) ? list : null;
}

function nextLed(next) {
  const config = next?.config || next;
  return config?.led || {};
}

function directionOf(value) {
  return value === 'reverse' || value === 'reversed' || value === true ? 'reverse' : 'forward';
}

function segmentsOf(output, fallbackId, segmentsKnown) {
  const list = Array.isArray(output?.segments) ? output.segments : [];
  if (list.length) {
    return list.map(segment => ({
      id: segment?.id,
      count: Number(segment?.count),
      direction: directionOf(segment?.direction ?? (segment?.reversed ? 'reverse' : 'forward')),
    }));
  }
  if (segmentsKnown === false) return null;
  return [{
    id: `${output?.id || fallbackId || ''}-full`,
    count: Number(output?.pixels ?? output?.count),
    direction: directionOf(output?.direction),
  }];
}

function pinOf(output) {
  return Number(output?.pin ?? output?.gpio);
}

/**
 * @param {object} current What the card holds: a firmware-info or status
 *   envelope ({ outputs, ledType, maxMilliamps }), or a previous config
 *   ({ led: { outputs, type, maxMilliamps } }). Set `segmentsKnown: false`
 *   when the outputs come from a source that drops segment boundaries
 *   (the readiness summary); segment checks are then skipped, not guessed.
 * @param {object} next The config about to be saved (or its runtime package).
 * @param {object} [capabilities] The card's reported capabilities. None means
 *   the older, conservative rule.
 * @returns {{ staged: boolean, reasons: string[], directionChanged: boolean, powerChanged: boolean }}
 */
export function cardRewire(current, next, capabilities = null) {
  const caps = capabilities && typeof capabilities === 'object' ? capabilities : {};
  const segmentsDirect = enabled(caps.segmentsSaveDirectly);
  const directionDirect = segmentsDirect || enabled(caps.directionSavesDirectly);
  const powerDirect = segmentsDirect || enabled(caps.powerSavesDirectly);
  const none = { staged: false, reasons: [], directionChanged: false, powerChanged: false };

  const led = nextLed(next);
  const target = Array.isArray(led.outputs) ? led.outputs : [];
  if (!target.length) return none;
  const active = outputList(current) || [];
  // A card with no outputs has nothing known-good to protect; the firmware
  // applies its first wiring directly.
  if (Array.isArray(outputList(current)) && active.length === 0) return none;

  const reasons = new Set();
  let directionChanged = false;
  let powerChanged = false;
  const segmentsKnown = current?.segmentsKnown;

  if (active.length !== target.length) reasons.add('outputs');
  const activeType = current?.ledType || current?.led?.type || current?.type;
  if (activeType && activeType !== (led.type || 'WS2812B')) reasons.add('chipset');
  const activeLimit = current?.maxMilliamps ?? current?.led?.maxMilliamps;
  if (activeLimit !== undefined && activeLimit !== null && led.maxMilliamps !== undefined
      && Number(activeLimit) !== Number(led.maxMilliamps)) {
    powerChanged = true;
    if (!powerDirect) reasons.add('power');
  }

  const shared = Math.min(active.length, target.length);
  for (let index = 0; index < shared; index += 1) {
    const prior = active[index] || {};
    const wanted = target[index] || {};
    if (pinOf(prior) !== pinOf(wanted)) reasons.add('pin');
    if (!segmentsDirect && prior.id && wanted.id && prior.id !== wanted.id) reasons.add('outputs');
    const before = segmentsOf(prior, wanted.id, segmentsKnown);
    const after = segmentsOf(wanted, wanted.id, true);
    if (!before) continue;
    if (before.length !== after.length) {
      if (!segmentsDirect) reasons.add('cuts');
      continue;
    }
    before.forEach((previous, position) => {
      const segment = after[position];
      if (previous.id !== segment.id && !segmentsDirect) reasons.add('order');
      if (previous.direction !== segment.direction) {
        directionChanged = true;
        if (!directionDirect) reasons.add('direction');
      }
    });
  }

  const order = ['outputs', 'pin', 'chipset', 'cuts', 'order', 'direction', 'power'];
  const list = order.filter(reason => reasons.has(reason));
  return { staged: list.length > 0, reasons: list, directionChanged, powerChanged };
}

// Words for the reasons, for one plain sentence to the owner.
export function cardRewireReasonText(reasons = []) {
  const list = Array.isArray(reasons) ? reasons : [];
  const parts = [];
  if (list.includes('pin') || list.includes('outputs')) parts.push('moves wiring between pins');
  else if (list.includes('cuts') || list.includes('order')) parts.push('changes how the strips are wired in order');
  else if (list.includes('direction')) parts.push('flips a strip');
  else if (list.includes('chipset')) parts.push('changes the strip type');
  else if (list.includes('power')) parts.push('changes the power limit');
  return parts[0] || 'changes the wiring';
}
