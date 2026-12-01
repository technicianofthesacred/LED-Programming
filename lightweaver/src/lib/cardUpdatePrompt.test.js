import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import {
  cardUpdatePromptCopy, consumeCardUpdateAutostart, dismissCardUpdate,
  readDismissedCardUpdate, requestCardUpdateAutostart, shouldOfferCardUpdate,
} from './cardUpdatePrompt.js';

const store = new Map();
globalThis.window = { localStorage: {
  getItem: key => (store.has(key) ? store.get(key) : null),
  setItem: (key, value) => { store.set(key, String(value)); },
  clear: () => store.clear(),
} };

const status = (over = {}) => ({ state: 'update-available', installedBuildNumber: 3029, releaseBuildNumber: 3194, actionable: true, ...over });
const base = () => ({ firmwareStatus: status(), transportConnected: true, cardId: 'lw-1', onUpdateScreen: false, dismissedBuild: null });

describe('shouldOfferCardUpdate', () => {
  it('offers for update-available and legacy', () => {
    assert.equal(shouldOfferCardUpdate(base()), true);
    assert.equal(shouldOfferCardUpdate({ ...base(), firmwareStatus: status({ state: 'legacy', installedBuildNumber: null }) }), true);
  });
  it('stays quiet otherwise', () => {
    assert.equal(shouldOfferCardUpdate({ ...base(), transportConnected: false }), false);
    assert.equal(shouldOfferCardUpdate({ ...base(), cardId: '' }), false);
    assert.equal(shouldOfferCardUpdate({ ...base(), onUpdateScreen: true }), false);
    assert.equal(shouldOfferCardUpdate({ ...base(), dismissedBuild: 3194 }), false);
    assert.equal(shouldOfferCardUpdate({ ...base(), dismissedBuild: 3100 }), true);
    assert.equal(shouldOfferCardUpdate({ ...base(), firmwareStatus: status({ actionable: false }) }), false);
    assert.equal(shouldOfferCardUpdate({ ...base(), firmwareStatus: status({ state: 'current' }) }), false);
    assert.equal(shouldOfferCardUpdate({ ...base(), firmwareStatus: status({ releaseBuildNumber: 0 }) }), false);
    assert.equal(shouldOfferCardUpdate({}), false);
  });
});

describe('dismissal storage', () => {
  beforeEach(() => store.clear());
  it('round trips per card', () => {
    assert.equal(readDismissedCardUpdate('lw-1'), null);
    dismissCardUpdate('lw-1', 3194);
    assert.equal(readDismissedCardUpdate('lw-1'), 3194);
    assert.equal(readDismissedCardUpdate('lw-2'), null);
  });
});

describe('autostart flag', () => {
  it('is consumed once, for the same card only', () => {
    requestCardUpdateAutostart('lw-1', 1000);
    assert.equal(consumeCardUpdateAutostart('lw-2', 1001), false);
    assert.equal(consumeCardUpdateAutostart('lw-1', 1002), true);
    assert.equal(consumeCardUpdateAutostart('lw-1', 1003), false);
  });
  it('expires after 60 seconds', () => {
    requestCardUpdateAutostart('lw-1', 1000);
    assert.equal(consumeCardUpdateAutostart('lw-1', 61_001), false);
  });
});

describe('cardUpdatePromptCopy', () => {
  it('names both builds when known', () => {
    const c = cardUpdatePromptCopy({ installedBuildNumber: 3029, releaseBuildNumber: 3194 });
    assert.equal(c.title, 'Card update ready');
    assert.equal(c.body.startsWith('Your card runs build 3029. Build 3194 is ready.'), true);
    assert.equal(c.action, 'Update card');
    assert.equal(c.later, 'Later');
  });
  it('handles a legacy card', () => {
    const c = cardUpdatePromptCopy({ installedBuildNumber: null, releaseBuildNumber: 3194 });
    assert.equal(c.body.startsWith('Build 3194 is ready for this card.'), true);
    assert.ok(!c.body.includes(String.fromCharCode(0x2014)));
  });
});
