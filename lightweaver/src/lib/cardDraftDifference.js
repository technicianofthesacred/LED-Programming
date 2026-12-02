// What the open draft would change on the card, in the words an owner uses.
// Pure and total: it runs inside a render, and compile-shaped code throws on
// drifted wiring (THINKING 2026-08-31), so anything that fails comes back as
// "not known" rather than an exception.
import { deriveSectionTargets } from './sectionLookModel.js';
import { cardSectionDifference } from './cardSectionSync.js';
import { formatGpio } from './cardPinout.js';

export const LAYOUT_PINS_ROUTE = '#screen=layout&mode=draw&panel=specs';

function plural(count, one, many) {
  return `${count} ${count === 1 ? one : many}`;
}

function pinsText(pins) {
  const list = [...new Set((pins || []).filter(pin => Number.isInteger(pin)))].sort((a, b) => a - b);
  return list.length ? list.map(formatGpio).join(', ') : 'no pin yet';
}

// "1 (Whole piece)" / "3 (Ring 1, Ring 2, Ring 3)"
function sectionList(labels) {
  const names = labels.filter(Boolean);
  return names.length ? `${labels.length} (${names.join(', ')})` : String(labels.length);
}

// Wiring problems, grouped by code and said once. A strip with no output
// also "references a missing strip" in the validator's words; that is the same
// fault twice, so the second line is dropped for any run already named.
export function summarizeWiringProblems(errors = [], { stripCount = 0 } = {}) {
  const list = Array.isArray(errors) ? errors.filter(Boolean) : [];
  const unassignedRuns = new Set(list.filter(item => item.code === 'run-unassigned').map(item => item.runId));
  const count = code => new Set(list.filter(item => item.code === code).map(item => item.runId ?? item.pin ?? item.outputId ?? item.message)).size;
  const lines = [];
  const unassigned = unassignedRuns.size;
  if (unassigned) {
    lines.push(unassigned === 1 ? '1 strip has no data pin'
      : stripCount >= unassigned ? `${unassigned} of ${stripCount} strips have no data pin` : `${unassigned} strips have no data pin`);
  }
  const noOutputs = list.some(item => item.code === 'output-count') && !unassigned;
  if (noOutputs) lines.push('No data pin is set yet');
  const missing = new Set(list.filter(item => item.code === 'source-strip-missing' && !unassignedRuns.has(item.runId)).map(item => item.runId)).size;
  if (missing) lines.push(`${plural(missing, 'run points', 'runs point')} at a strip that no longer exists`);
  if (count('run-missing')) lines.push('An output lists a run that is not in the wiring');
  if (count('output-pin-duplicate')) lines.push('Two outputs use the same pin');
  if (count('output-pin-unsupported')) lines.push('A pin is not available on this card');
  const known = new Set(['run-unassigned', 'output-count', 'source-strip-missing', 'run-missing', 'output-pin-duplicate', 'output-pin-unsupported']);
  const other = new Set(list.filter(item => !known.has(item.code)).map(item => `${item.code}:${item.runId ?? item.pin ?? ''}`)).size;
  if (other) lines.push(`${plural(other, 'other wiring problem', 'other wiring problems')}`);
  return lines;
}

function lightsLine({ installedOutputs, draftPixels, draftPins }) {
  const comparable = Array.isArray(installedOutputs) && installedOutputs.length > 0
    && installedOutputs.every(output => Number.isInteger(output?.pin) && Number.isInteger(output?.pixels));
  if (!comparable) {
    return { comparable: false, text: `Not compared yet. Your draft has ${plural(draftPixels, 'light', 'lights')} on ${pinsText(draftPins)}.` };
  }
  const installedPixels = installedOutputs.reduce((sum, output) => sum + output.pixels, 0);
  const installedPins = installedOutputs.map(output => output.pin).sort((a, b) => a - b);
  const sortedDraft = [...draftPins].sort((a, b) => a - b);
  const pinsSame = JSON.stringify(installedPins) === JSON.stringify(sortedDraft);
  const pixelsSame = installedPixels === draftPixels;
  let text;
  if (pinsSame && pixelsSame) text = `${draftPixels} on ${pinsText(sortedDraft)}, unchanged`;
  else if (pinsSame) text = `${installedPixels} → ${draftPixels} on ${pinsText(sortedDraft)}`;
  else text = `${installedPixels} on ${pinsText(installedPins)} → ${draftPixels} on ${pinsText(sortedDraft)}`;
  return { comparable: true, installedPixels, installedPins, pinsSame, pixelsSame, text };
}

/**
 * @param {object} input
 * @param {Array|null} input.zones the card's own zone list (journey evidence), or null when not read
 * @param {Array|null} input.installedOutputs readiness outputs ({pin, pixels})
 */
export function deriveDraftDifference(input) {
  try {
    const {
  strips = [],
  patchBoard = null,
  wiring = null,
  compiledWiring = null,
  symmetry = null,
  installedOutputs = null,
  zones = null,
  mappedStripCount = null,
  dataWireCountNeedsReview = false,
    } = input || {};
    const outputs = Array.isArray(compiledWiring?.outputs) ? compiledWiring.outputs : [];
    const draftPixels = outputs.reduce((sum, output) => sum + Number(output?.count || 0), 0);
    const draftPins = outputs.map(output => output?.pin);
    const lights = lightsLine({ installedOutputs, draftPixels, draftPins });
    const stripCount = Array.isArray(strips) ? strips.length : 0;
    const problems = summarizeWiringProblems(compiledWiring?.errors, { stripCount });
    const unplaced = mappedStripCount != null && stripCount > mappedStripCount ? stripCount - mappedStripCount : 0;
    if (unplaced && !problems.length) problems.push(`${plural(unplaced, 'strip is', 'strips are')} not placed in the wiring order yet`);
    if (dataWireCountNeedsReview && !problems.length) problems.push('Each strip’s data pin needs confirming');
    const saveable = Boolean(compiledWiring?.ok) && !problems.length;

    let sections = { known: false, differs: false, card: '', draft: '' };
    if (saveable && Array.isArray(zones)) {
      const targets = deriveSectionTargets({ strips, patchBoard, wiring, compiledWiring, symmetry });
      const difference = cardSectionDifference(targets, { zones });
      const draftLabels = targets.filter(target => target?.kind === 'section').map(target => String(target.label || target.zoneId || ''));
      const cardLabels = zones.map(zone => String(zone?.label || zone?.id || ''));
      sections = {
        known: difference.known,
        differs: difference.known && (difference.missing.length > 0 || difference.extra.length > 0),
        card: sectionList(cardLabels),
        draft: sectionList(draftLabels),
      };
    }
    return {
      known: true,
      saveable,
      sections,
      lights,
      problems,
      problemSentence: problems.length
        ? `${problems.join('. ')}.${lights.comparable ? ` The card has ${plural(lights.installedPixels, 'light', 'lights')} on ${pinsText(lights.installedPins)}.` : ''}`
        : '',
    };
  } catch {
    return { known: false, saveable: false, sections: { known: false, differs: false, card: '', draft: '' }, lights: { comparable: false, text: '' }, problems: [], problemSentence: '' };
  }
}
