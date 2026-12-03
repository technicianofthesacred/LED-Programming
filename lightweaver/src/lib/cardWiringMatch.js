// Does the wiring the card holds match the wiring this project would send?
//
// Frames that Studio streams to light the wall (Check wiring, a pin test, a
// walk, a live look) are laid out for the project's CURRENT wiring. A card
// that still holds earlier wiring puts them on the wrong LEDs, which makes a
// correct wall look wrong and a wrong wall look right. This is the pure
// comparison; nothing here reads a card.
//
// Both sides are `outputs[{ id, pin | gpio, pixels | count, segments[{ id,
// count, direction }] }]`. Logical order is the outputs in array order, then
// each output's segments in order; a `reverse` segment runs backwards on the
// wire. A card that reports no `segments` (an older shape) is one full
// forward segment per output.
import { sanitizeProjectId } from './projectIdentity.js';
import { formatGpio } from './cardPinout.js';

// Which kinds of difference can move lights, by the order a stream is sent in.
// Physical-order frames (lwPhysical) are already laid out per wire, so only
// which pin a block of LEDs lands on, and how many LEDs each pin has, can move
// them. Logical-order streams and zone checks also depend on how strips are
// cut, ordered and flipped inside a pin.
const MATTERS = Object.freeze({
  physical: ['pin', 'pin-count', 'outputs'],
  logical: ['pin', 'pin-count', 'outputs', 'order', 'cuts', 'count', 'direction'],
});

const whole = value => {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0;
};
const pinNumber = output => {
  const value = output?.pin ?? output?.gpio;
  return value === null || value === undefined || value === '' || !Number.isFinite(Number(value)) ? null : Number(value);
};
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const pinName = formatGpio;

function normalise(outputs) {
  if (!Array.isArray(outputs)) return [];
  return outputs.map(output => {
    const declared = Array.isArray(output?.segments) && output.segments.length
      ? output.segments.map(segment => ({
        id: sanitizeProjectId(segment?.id || ''),
        count: whole(segment?.count),
        direction: segment?.direction === 'reverse' || segment?.reversed === true ? 'reverse' : 'forward',
      }))
      : null;
    const pixels = whole(output?.pixels ?? output?.count ?? output?.pixelCount)
      || (declared ? declared.reduce((sum, segment) => sum + segment.count, 0) : 0);
    const segments = declared || [{ id: '', count: pixels, direction: output?.direction === 'reverse' ? 'reverse' : 'forward' }];
    return { pin: pinNumber(output), pixels, segments, hasIds: Boolean(declared) && declared.every(segment => segment.id) };
  }).filter(output => output.pin !== null || output.pixels > 0);
}

function segmentDifferences(card, project) {
  const pin = project.pin;
  const cardCounts = card.segments.map(segment => segment.count);
  const projectCounts = project.segments.map(segment => segment.count);
  const sortedIds = side => side.segments.map(segment => segment.id).sort().join('|');
  const sameIds = card.hasIds && project.hasIds
    && card.segments.length === project.segments.length && sortedIds(card) === sortedIds(project);
  const idOrderDiffers = sameIds && card.segments.some((segment, i) => segment.id !== project.segments[i].id);
  if (idOrderDiffers) return [{ kind: 'order', pin, detail: `the strips on ${pinName(pin)} are in a different order on the card` }];
  if (cardCounts.length !== projectCounts.length) {
    return [{ kind: 'cuts', pin, detail: `the strips on ${pinName(pin)} are cut differently on the card (${plural(cardCounts.length, 'strip')} there, ${projectCounts.length} here)` }];
  }
  if (cardCounts.join(',') !== projectCounts.join(',')) {
    const sameSet = [...cardCounts].sort((a, b) => a - b).join(',') === [...projectCounts].sort((a, b) => a - b).join(',');
    return [sameSet
      ? { kind: 'order', pin, detail: `the strips on ${pinName(pin)} are in a different order on the card` }
      : { kind: 'count', pin, detail: `the strips on ${pinName(pin)} are cut at different LEDs on the card` }];
  }
  const flipped = card.segments.filter((segment, i) => segment.direction !== project.segments[i].direction).length;
  return flipped
    ? [{ kind: 'direction', pin, detail: `${flipped === 1 ? 'a strip' : `${flipped} strips`} on ${pinName(pin)} run${flipped === 1 ? 's' : ''} the other way on the card` }]
    : [];
}

/**
 * One sentence for a list of differences, naming at most two. An empty list
 * answers with nothing: the match sentence needs the wiring, see
 * `compareCardWiring`.
 */
export function wiringSentence(differences = []) {
  if (!differences.length) return '';
  if (differences.length === 1 && differences[0].detail === NO_WIRING) return 'The card has no wiring saved yet.';
  const named = differences.slice(0, 2).map(item => item.detail);
  const more = differences.length - named.length;
  return `The card still has the earlier wiring: ${named.join('; ')}${more > 0 ? `; and ${more} more` : ''}.`;
}

const NO_WIRING = 'the card has no wiring saved yet';

/**
 * Compare what the card holds with the project's wiring.
 * Returns `{ matches, differences: [{ kind, pin, detail }], sentence }`.
 * `kind` is 'pin' (a pin on one side only), 'pin-count' (LEDs on a pin),
 * 'outputs' (the card has nothing, or the pins are in another order),
 * 'order' (strips on a pin in another order), 'cuts' (another number of
 * strips on a pin), 'count' (a cut at other LEDs) or 'direction'.
 */
export function compareCardWiring(cardOutputs, projectConfigOutputs) {
  const card = normalise(cardOutputs);
  const project = normalise(projectConfigOutputs);
  const differences = [];
  if (!card.length) {
    differences.push({ kind: 'outputs', pin: null, detail: NO_WIRING });
  } else {
    const cardByPin = new Map(card.map(output => [output.pin, output]));
    const projectByPin = new Map(project.map(output => [output.pin, output]));
    for (const output of project) {
      const held = cardByPin.get(output.pin);
      if (!held) {
        differences.push({ kind: 'pin', pin: output.pin, detail: `${pinName(output.pin)} is not set up on the card yet` });
      } else if (held.pixels !== output.pixels) {
        // A physical-order frame is one flat run sliced by the card's own
        // counts, so a different count only moves lights on the pins after it.
        const shifts = card[card.length - 1].pin !== output.pin || project[project.length - 1].pin !== output.pin;
        differences.push({ kind: 'pin-count', pin: output.pin, shifts, detail: `${pinName(output.pin)} has ${plural(held.pixels, 'LED')} on the card and ${output.pixels} here` });
      } else {
        differences.push(...segmentDifferences(held, output));
      }
    }
    for (const output of card) {
      if (!projectByPin.has(output.pin)) differences.push({ kind: 'pin', pin: output.pin, detail: `${pinName(output.pin)} is on the card but not in this project` });
    }
    const shared = project.filter(output => cardByPin.has(output.pin)).map(output => output.pin).join(',');
    const cardShared = card.filter(output => projectByPin.has(output.pin)).map(output => output.pin).join(',');
    if (shared !== cardShared) differences.push({ kind: 'outputs', pin: null, detail: 'the pins are in a different order on the card' });
  }
  if (differences.length) return { matches: false, differences, sentence: wiringSentence(differences) };
  const strips = project.reduce((sum, output) => sum + output.segments.length, 0);
  const leds = project.reduce((sum, output) => sum + output.pixels, 0);
  return { matches: true, differences, sentence: `The card matches this wiring: ${plural(project.length, 'pin')}, ${plural(strips, 'strip')}, ${leds} LEDs.` };
}

/** Only the differences that can move lights for a stream sent in `order` ('physical' or 'logical'). */
export function differencesFor(order, differences = []) {
  const kinds = MATTERS[order] || MATTERS.logical;
  return differences.filter(item => kinds.includes(item.kind)
    && !(order === 'physical' && item.kind === 'pin-count' && item.shifts === false));
}

/**
 * The guard's answer for a stream. A card whose outputs have not been read
 * (not an array) or a project with none is 'unknown' and never blocks.
 * Otherwise `blocks` is true only when a difference that matters for `order`
 * exists, and `sentence` names those.
 */
export function wiringGuardFor(order, cardOutputs, projectConfigOutputs) {
  if (!Array.isArray(cardOutputs) || !Array.isArray(projectConfigOutputs) || !projectConfigOutputs.length) {
    return { state: 'unknown', blocks: false, differences: [], sentence: '' };
  }
  const result = compareCardWiring(cardOutputs, projectConfigOutputs);
  if (result.matches) return { state: 'match', blocks: false, differences: [], sentence: result.sentence };
  // One data wire on each side: a physical-order frame runs down that wire
  // from its first LED whatever the pin is called, so nothing can land wrong.
  const live = list => list.filter(output => Number(output?.pixels ?? output?.count) > 0);
  const oneWire = order === 'physical' && live(cardOutputs).length === 1 && live(projectConfigOutputs).length === 1;
  const matters = oneWire ? [] : differencesFor(order, result.differences);
  return {
    state: 'differs',
    blocks: matters.length > 0,
    differences: result.differences,
    sentence: matters.length ? wiringSentence(matters) : result.sentence,
  };
}
