// A pure JS port of the card's logical-to-physical LED mapping, plus what the
// Wire screen promises for the same wall. Comparing the two answers "will the
// strips light up where the wiring says?" without a card on the bench.
//
// Firmware reference: copyCanvasToPhysicalOutputs in
// firmware/lightweaver-controller/src/LightweaverSequencePlayback.h and the
// output/segment parsing in LightweaverStorage.cpp. Logical order is the
// outputs in array order, each output's segments in order; a `reverse`
// segment maps logical offset o to physical segmentStart + count - 1 - o.

const count = value => Math.max(0, Math.trunc(Number(value) || 0));

function configSegments(output) {
  const pixels = count(output?.pixels);
  const listed = Array.isArray(output?.segments) ? output.segments : [];
  // LightweaverStorage.cpp: no segments means one full-length segment that
  // takes its direction from the output.
  if (!listed.length) return [{ count: pixels, reversed: String(output?.direction || 'forward') === 'reverse' }];
  return listed.map(segment => ({ count: count(segment?.count), reversed: String(segment?.direction || 'forward') === 'reverse' }));
}

// Per output pin, the logical index that drives each physical LED (null where
// nothing writes it).
export function simulateWall(config) {
  const outputs = Array.isArray(config?.led?.outputs) ? config.led.outputs : [];
  const starts = [];
  let total = 0;
  for (const output of outputs) { starts.push(total); total += count(output?.pixels); }
  const physical = new Array(total).fill(null);
  outputs.forEach((output, outputIndex) => {
    let segmentStart = starts[outputIndex];
    for (const segment of configSegments(output)) {
      for (let offset = 0; offset < segment.count && segmentStart + offset < total; offset += 1) {
        const logicalIndex = segmentStart + offset;
        const physicalIndex = segment.reversed ? segmentStart + segment.count - 1 - offset : logicalIndex;
        if (physicalIndex < total) physical[physicalIndex] = logicalIndex;
      }
      segmentStart += segment.count;
    }
  });
  return outputs.map((output, index) => ({
    pin: output.pin,
    leds: physical.slice(starts[index], starts[index] + count(output.pixels)),
  }));
}

function sourceOrder(run) {
  let values = Array.from({ length: run.source.to - run.source.from + 1 }, (_, index) => run.source.from + index);
  if (run.seamLed != null) {
    const seamIndex = values.indexOf(run.seamLed);
    if (seamIndex >= 0) values = [...values.slice(seamIndex), ...values.slice(0, seamIndex)];
  }
  return values;
}

// What the Wire screen promises, per pin, first LED on the wire to last:
// which strip LED sits there. A run's LEDs run in source order (rotated to
// start at its seam); a source-reverse run is wired the other way round. A
// strip drawn flipped (pathPlaybackFlipped) has its Studio coordinates already
// reordered, and the compiler hands the card the opposite direction to
// compensate, so the two flips cancel the same way here.
export function expectedWall(compiledWiring, strips = []) {
  const stripById = new Map(strips.map(strip => [strip.id, strip]));
  return (compiledWiring?.outputs || []).map(output => {
    const leds = [];
    for (const run of compiledWiring.runs || []) {
      if (run.outputId !== output.id || run.type === 'cable') continue;
      if (run.type === 'inactive') {
        for (let index = 0; index < run.count; index += 1) leds.push({ stripId: null, sourceLed: null });
        continue;
      }
      const stripId = run.source.stripId;
      const flipped = stripById.get(stripId)?.pathPlaybackFlipped === true;
      const reversed = (run.physicalDirection === 'source-reverse') !== flipped;
      const order = sourceOrder(run);
      for (const sourceLed of reversed ? order.reverse() : order) leds.push({ stripId, sourceLed });
    }
    return { pin: output.pin, leds };
  // A pin with nothing on it is left out of the card package.
  }).filter(output => output.leds.length > 0);
}

export function wallMatches(config, compiledWiring, strips = []) {
  const actual = simulateWall(config);
  const expected = expectedWall(compiledWiring, strips);
  const mismatches = [];
  const length = Math.max(actual.length, expected.length);
  for (let outputIndex = 0; outputIndex < length; outputIndex += 1) {
    const got = actual[outputIndex];
    const want = expected[outputIndex];
    const pin = want?.pin ?? got?.pin;
    const leds = Math.max(got?.leds.length ?? 0, want?.leds.length ?? 0);
    for (let led = 0; led < leds; led += 1) {
      const logical = got?.leds[led];
      const pixel = logical == null ? null : compiledWiring?.pixels?.[logical];
      const seen = pixel ? { stripId: pixel.stripId ?? null, sourceLed: pixel.sourceLed ?? null } : null;
      const promised = want?.leds[led] ?? null;
      if (!seen || !promised || seen.stripId !== promised.stripId || seen.sourceLed !== promised.sourceLed) {
        mismatches.push({ pin, led, expected: promised, actual: seen });
      }
    }
    if (got && want && got.pin !== want.pin) mismatches.push({ pin: want.pin, led: -1, expected: want.pin, actual: got.pin });
  }
  return { ok: mismatches.length === 0, mismatches };
}
