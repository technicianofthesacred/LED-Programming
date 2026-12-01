import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveCardProjectLink } from './cardProjectLink.js';
import { BENCH_PROJECT_ID } from './benchConfig.js';

const FP_A = 'a'.repeat(32);
const FP_B = 'b'.repeat(32);
const testStrip = { id: 'strip-proj', name: 'Test Strip', fingerprint: FP_A };
const lotusCard = { projectId: 'lotus', projectName: 'Gallery Lotus', projectFingerprint: FP_B };

test('the open project on the card matches, with no action', () => {
  const link = deriveCardProjectLink({ card: { projectId: 'strip-proj', projectName: 'Test Strip', projectFingerprint: FP_A }, openProject: testStrip });
  assert.equal(link.state, 'matches');
  assert.equal(link.line, 'Test Strip is on this card');
  assert.equal(link.primary, null);
  assert.equal(link.editsPending, false);
});

test('same id with a different well-formed fingerprint still matches but has edits pending', () => {
  const link = deriveCardProjectLink({ card: { projectId: 'strip-proj', projectFingerprint: FP_B }, openProject: testStrip });
  assert.equal(link.state, 'matches');
  assert.equal(link.editsPending, true);
});

test('a legacy card with no fingerprint matches on id alone', () => {
  const link = deriveCardProjectLink({ card: { projectId: 'strip-proj', projectFingerprint: '' }, openProject: testStrip });
  assert.equal(link.state, 'matches');
  assert.equal(link.editsPending, false);
});

test('a different project that is in the library offers to open it', () => {
  const link = deriveCardProjectLink({ card: lotusCard, libraryMatch: { cloudId: 'c1', title: 'Gallery Lotus', revision: 3 }, signedIn: true, openProject: testStrip });
  assert.equal(link.state, 'different-in-library');
  assert.equal(link.line, 'This card plays Gallery Lotus');
  assert.deepEqual(link.primary, { id: 'open-library-project', label: 'Open Gallery Lotus' });
  assert.deepEqual(link.secondary, { id: 'keep-and-save', label: 'Keep Test Strip and save to card' });
});

test('a project that is not in the library rebuilds when signed in, signs in otherwise', () => {
  const inn = deriveCardProjectLink({ card: lotusCard, signedIn: true, openProject: testStrip });
  assert.equal(inn.state, 'different-not-in-library');
  assert.equal(inn.line, "This card plays Gallery Lotus, which isn't in your library");
  assert.deepEqual(inn.primary, { id: 'rebuild-from-card', label: 'Rebuild from the card' });
  assert.equal(inn.secondary.id, 'keep-and-save');
  const out = deriveCardProjectLink({ card: lotusCard, signedIn: false, openProject: testStrip });
  assert.deepEqual(out.primary, { id: 'sign-in', label: 'Sign in' });
});

test('nothing open: no secondary', () => {
  const link = deriveCardProjectLink({ card: lotusCard, libraryMatch: { cloudId: 'c1', title: 'Gallery Lotus' }, openProject: { id: 's', name: 'New', starterPending: true } });
  assert.equal(link.primary.id, 'open-library-project');
  assert.equal(link.secondary, null);
});

test('the strip-finding setup with a real project open saves that project', () => {
  const card = { projectId: BENCH_PROJECT_ID, provisionalSetup: true, outputs: [{ pin: 18, pixels: 41 }] };
  const link = deriveCardProjectLink({ card, openProject: testStrip });
  assert.equal(link.state, 'bench-with-project');
  assert.equal(link.line, 'This card has the strip-finding setup: 41 lights on one output');
  assert.deepEqual(link.primary, { id: 'save-open', label: 'Save Test Strip to card' });
  assert.deepEqual(link.secondary, { id: 'make-from-strips', label: 'Make a project from these strips' });
});

test('the strip-finding setup with nothing open makes a project from the strips', () => {
  const card = { projectId: BENCH_PROJECT_ID, provisionalSetup: true, outputs: [{ pin: 18, pixels: 21 }, { pin: 19, pixels: 20 }] };
  const link = deriveCardProjectLink({ card, openProject: null });
  assert.equal(link.state, 'bench-starter');
  assert.equal(link.line, 'This card has the strip-finding setup: 41 lights on 2 outputs');
  assert.equal(link.primary.id, 'make-from-strips');
  assert.equal(link.secondary, null);
});

test('an empty card that Studio remembers offers restore and a fresh start', () => {
  const link = deriveCardProjectLink({ card: { blank: true }, memory: { projectId: 'lotus', name: 'Gallery Lotus' } });
  assert.equal(link.state, 'wiped-remembered');
  assert.equal(link.line, 'This card is empty. It last played Gallery Lotus');
  assert.deepEqual(link.primary, { id: 'restore-remembered', label: 'Restore Gallery Lotus to this card' });
  assert.deepEqual(link.secondary, { id: 'start-fresh', label: 'Start fresh' });
});

test('an empty card with nothing remembered leaves the blank flow alone', () => {
  const link = deriveCardProjectLink({ card: { blank: true } });
  assert.equal(link.state, 'blank');
  assert.equal(link.primary, null);
});

test('no copy contains a dash used as punctuation', () => {
  const link = deriveCardProjectLink({ card: lotusCard, openProject: testStrip });
  assert.doesNotMatch(`${link.line}${link.primary.label}${link.secondary.label}`, /[—–]/);
});
