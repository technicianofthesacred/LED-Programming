// What the owner is told when a Save to card does not finish. A save never
// fails silently: a change the card keeps for its light test opens that test
// with one sentence, and every other failure says what went wrong.
import { classifyCardActionFailure } from './cardAction.js';
import { cardRewireReasonText } from './cardRewireRule.js';

// Reasons that mean "the card needs the light test before it keeps this",
// whether Studio saw it coming (the first two) or the card said so in its
// answer (the last).
const LIGHT_TEST_REASONS = new Set(['layout-mismatch', 'requires-light-test', 'wiring-test-required']);

export function cardSaveNeedsLightTest(error) {
  return LIGHT_TEST_REASONS.has(error?.reason);
}

export function cardSaveLightTestSentence(error) {
  const reasons = Array.isArray(error?.rewireReasons) ? error.rewireReasons : [];
  if (error?.reason === 'requires-light-test') {
    return 'This count is longer than the card has room for now, so it needs a light test. Opening it now.';
  }
  return `This change ${cardRewireReasonText(reasons)}, so the card needs a light test. Opening it now.`;
}

// { needsLightTest, notice } where notice is the object for publishNotice.
export function cardSaveOutcome(error, { key = 'card-save-error', source = 'save-project' } = {}) {
  if (cardSaveNeedsLightTest(error)) {
    return {
      needsLightTest: true,
      notice: { key, testId: key, tone: 'info', title: 'Light test needed', body: cardSaveLightTestSentence(error), source },
    };
  }
  const failure = classifyCardActionFailure(error);
  return {
    needsLightTest: false,
    code: failure.code,
    notice: {
      key,
      testId: key,
      tone: 'error',
      title: 'Could not save to the card',
      body: error?.message || failure.message,
      source,
    },
  };
}
