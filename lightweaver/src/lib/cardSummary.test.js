import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { deriveCardSummary } from './cardSummary.js';

const storage = { getItem: () => null };
const ID = 'lw-b0fe81f64f7c';
const current = { state: 'current', installedBuildNumber: 3205, releaseBuildNumber: 3205, actionable: false };
const older = { state: 'update-available', installedBuildNumber: 3100, releaseBuildNumber: 3205, actionable: true };
const matches = { state: 'matches', line: 'Gallery Lotus is on this card', primary: null, secondary: null };
const differs = {
  state: 'different-in-library',
  line: 'This card plays River Window',
  primary: { id: 'open-library-project', label: 'Open River Window' },
  secondary: { id: 'keep-and-save', label: 'Keep Gallery Lotus and save to card' },
};
const base = { cardId: ID, firmwareVersion: '1.2.19', buildId: 'a'.repeat(40), storage };

describe('deriveCardSummary', () => {
  it('names the card, its firmware and its project in that order', () => {
    const summary = deriveCardSummary({ ...base, firmwareStatus: current, link: matches });
    assert.deepEqual(summary.rows.map(row => row.id), ['card', 'firmware', 'project']);
    assert.equal(summary.rows[0].title, 'Card 4f7c');
    assert.equal(summary.rows[0].detail, ID);
    assert.equal(summary.firmware.text, 'Firmware 1.2.19, build 3205');
    assert.equal(summary.firmware.verdict, 'Up to date');
    assert.equal(summary.project.line, 'Gallery Lotus is on this card');
  });

  it('is quiet when everything is fine: no primary, no auto-open, no dot', () => {
    const summary = deriveCardSummary({ ...base, firmwareStatus: current, link: matches, onCardScreen: true });
    assert.equal(summary.primary, null);
    assert.equal(summary.autoOpen, false);
    assert.equal(summary.dot, false);
    assert.equal(summary.showUpdate, false);
  });

  it('offers the update as the primary when the project has no action', () => {
    const summary = deriveCardSummary({ ...base, firmwareStatus: older, link: matches, onCardScreen: true });
    assert.equal(summary.firmware.verdict, 'Update ready: build 3205');
    assert.equal(summary.showUpdate, true);
    assert.equal(summary.showLater, true);
    assert.equal(summary.primary, 'update');
    assert.equal(summary.autoOpen, true);
    assert.equal(summary.dot, true);
  });

  it('gives the project the one primary when it has an action, and the update steps down', () => {
    const summary = deriveCardSummary({ ...base, firmwareStatus: older, link: differs, onCardScreen: true });
    assert.equal(summary.primary, 'project');
    assert.equal(summary.showUpdate, true);
    assert.equal(summary.project.primary.label, 'Open River Window');
  });

  it('opens by itself only on a Card screen, only once, and only when something needs the owner', () => {
    const input = { ...base, firmwareStatus: older, link: differs };
    // Card Home already shows the project line: a differing project alone only raises the dot.
    const projectOnly = deriveCardSummary({ ...base, firmwareStatus: current, link: differs, onCardScreen: true });
    assert.equal(projectOnly.autoOpen, false);
    assert.equal(projectOnly.dot, true);
    assert.equal(deriveCardSummary({ ...input, onCardScreen: true }).autoOpen, true);
    assert.equal(deriveCardSummary({ ...input, onCardScreen: false }).autoOpen, false);
    assert.equal(deriveCardSummary({ ...input, onCardScreen: true, alreadyAutoOpened: true }).autoOpen, false);
    assert.equal(deriveCardSummary({ ...input, onCardScreen: false }).dot, true);
  });

  it('stops nagging after Later but keeps the update button', () => {
    const summary = deriveCardSummary({ ...base, firmwareStatus: older, link: matches, onCardScreen: true, updateDismissed: true });
    assert.equal(summary.showUpdate, true);
    assert.equal(summary.showLater, false);
    assert.equal(summary.autoOpen, false);
    assert.equal(summary.dot, false);
  });

  it('says the existing sentence for a card too old to prove itself', () => {
    const summary = deriveCardSummary({ ...base, firmwareStatus: null, tooOld: true, tooOldText: 'This card needs a firmware update before Studio can verify it.', link: null, onCardScreen: true });
    assert.equal(summary.firmware.verdict, 'This card needs a firmware update before Studio can verify it.');
    assert.equal(summary.primary, 'update');
    assert.equal(summary.autoOpen, true);
    assert.deepEqual(summary.rows.map(row => row.id), ['card', 'firmware']);
  });

  it('treats every non-matching project state as needing the owner', () => {
    for (const state of ['blank', 'bench-starter', 'revision-differs', 'wiped-remembered', 'another-account']) {
      const summary = deriveCardSummary({ ...base, firmwareStatus: current, link: { state, line: 'x', primary: null, secondary: null } });
      assert.equal(summary.needsOwner, true, state);
    }
  });

  it('writes a development build without a build number', () => {
    const summary = deriveCardSummary({ ...base, buildId: 'dev', firmwareStatus: { state: 'current', installedBuildNumber: null, releaseBuildNumber: 3205, actionable: false }, link: matches });
    assert.equal(summary.firmware.text, 'Firmware 1.2.19, development build');
  });

  it('shows nothing for an unknown card', () => {
    const summary = deriveCardSummary({ storage });
    assert.equal(summary.autoOpen, false);
    assert.equal(summary.dot, false);
    assert.equal(summary.name, '');
  });
});
