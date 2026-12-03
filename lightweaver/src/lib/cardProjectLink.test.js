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
  // A fingerprint difference alone claims nothing: an adopted project can
  // never recompute the card's fingerprint.
  assert.equal(link.line, 'Test Strip is on this card');
  assert.equal(link.changesNotOnCard, undefined);
});

test('a draft that moved on since its recorded install says the card does not have the changes', () => {
  const link = deriveCardProjectLink({ card: { projectId: 'strip-proj', projectFingerprint: FP_B }, openProject: { ...testStrip, draftMoved: true } });
  assert.equal(link.state, 'matches');
  assert.equal(link.changesNotOnCard, true);
  assert.equal(link.line, 'Test Strip is on this card, but your latest changes are not');
  assert.deepEqual(link.primary, { id: 'save-changes', label: 'Save changes to card' });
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

test('a project that is not in the library offers a copy when signed in, signs in otherwise', () => {
  const inn = deriveCardProjectLink({ card: lotusCard, signedIn: true, openProject: testStrip });
  assert.equal(inn.state, 'different-not-in-library');
  assert.equal(inn.line, "This card plays Gallery Lotus, which isn't in your library");
  assert.deepEqual(inn.primary, { id: 'take-a-copy', label: 'Make my own copy' });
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

const backup = { projectId: 'lotus', revision: 4, owner: { accountId: 'acct-adrian', name: 'Adrian' } };

test('signed out with a backup: the offline copy is primary, sign in is secondary', () => {
  const link = deriveCardProjectLink({ card: lotusCard, signedIn: false, openProject: testStrip, backup });
  assert.equal(link.state, 'different-not-in-library');
  assert.deepEqual(link.primary, { id: 'open-offline-backup', label: 'Open the offline copy' });
  assert.deepEqual(link.secondary, { id: 'sign-in', label: 'Sign in' });
});

test('signed in as the backup owner, with the project gone from the library, says it was removed', () => {
  const link = deriveCardProjectLink({ card: lotusCard, signedIn: true, account: { id: 'acct-adrian' }, openProject: testStrip, backup });
  assert.equal(link.state, 'removed-from-library');
  assert.equal(link.line, 'Gallery Lotus was removed from your library. The card still has its strips and wiring, without the artwork.');
  assert.deepEqual(link.primary, { id: 'open-offline-backup', label: "Open the card's copy" });
  assert.deepEqual(link.secondary, { id: 'keep-and-save', label: 'Keep Test Strip and save to card' });
  const none = deriveCardProjectLink({ card: lotusCard, signedIn: true, account: { id: 'acct-adrian' }, openProject: { id: 's', name: 'New', starterPending: true }, backup });
  assert.equal(none.secondary, null);
});

test('the owner is matched by username when ids are not both known', () => {
  const named = { projectId: 'lotus', owner: { name: 'Adrian', username: 'Adrian' } };
  const mine = deriveCardProjectLink({ card: lotusCard, signedIn: true, account: { username: 'adrian' }, openProject: testStrip, backup: named });
  assert.equal(mine.state, 'removed-from-library');
  const theirs = deriveCardProjectLink({ card: lotusCard, signedIn: true, account: { username: 'guest' }, openProject: testStrip, backup: named });
  assert.equal(theirs.state, 'another-account');
});

test('a library match with a newer library revision does not silently load', () => {
  const link = deriveCardProjectLink({
    card: { ...lotusCard, projectRevision: 3 },
    libraryMatch: { cloudId: 'c1', title: 'Gallery Lotus', cardRevision: 5 },
    signedIn: true, openProject: testStrip, backup,
  });
  assert.equal(link.state, 'revision-differs');
  assert.equal(link.direction, 'card-behind');
  assert.equal(link.line, 'This card plays an older Gallery Lotus. Your library has newer changes.');
  assert.deepEqual(link.primary, { id: 'open-library-project', label: 'Open Gallery Lotus' });
  assert.deepEqual(link.secondary, { id: 'keep-card-version', label: "Keep the card's version" });
});

test('a card behind the library keeps the date when the card has one', () => {
  const link = deriveCardProjectLink({
    card: { ...lotusCard, projectRevision: 3, savedAt: Date.UTC(2026, 11, 1) },
    libraryMatch: { cloudId: 'c1', title: 'Gallery Lotus', cardRevision: 5 },
    signedIn: true, openProject: testStrip,
  });
  assert.equal(link.line, 'This card plays an older Gallery Lotus from Dec 1. Your library has newer changes.');
});

test('a card ahead of the library offers the card version first', () => {
  const link = deriveCardProjectLink({
    card: { ...lotusCard, projectRevision: 7, savedAt: Date.UTC(2026, 10, 4) },
    libraryMatch: { cloudId: 'c1', title: 'Gallery Lotus', cardRevision: 5 },
    signedIn: true, openProject: testStrip,
  });
  assert.equal(link.state, 'revision-differs');
  assert.equal(link.direction, 'card-ahead');
  assert.equal(link.line, 'This card has a newer Gallery Lotus than your library.');
  assert.deepEqual(link.primary, { id: 'keep-card-version', label: "Open the card's version" });
  assert.deepEqual(link.secondary, { id: 'open-library-project', label: 'Open library version' });
});

test('direction falls back to saved times when revisions are unknown', () => {
  const behind = deriveCardProjectLink({
    card: { ...lotusCard, savedAt: 1000 },
    libraryMatch: { cloudId: 'c1', title: 'Gallery Lotus', fingerprint: FP_A, updatedAt: 2000 },
    signedIn: true, openProject: testStrip,
  });
  assert.equal(behind.direction, 'card-behind');
  const ahead = deriveCardProjectLink({
    card: { ...lotusCard, savedAt: 3000 },
    libraryMatch: { cloudId: 'c1', title: 'Gallery Lotus', fingerprint: FP_A, updatedAt: 2000 },
    signedIn: true, openProject: testStrip,
  });
  assert.equal(ahead.direction, 'card-ahead');
});

test('differing fingerprints with no ordering say both changed', () => {
  const link = deriveCardProjectLink({
    card: lotusCard,
    libraryMatch: { cloudId: 'c1', title: 'Gallery Lotus', fingerprint: FP_A },
    signedIn: true, openProject: testStrip,
  });
  assert.equal(link.state, 'revision-differs');
  assert.equal(link.direction, 'both-changed');
  assert.equal(link.line, 'This card and your library have different versions of Gallery Lotus.');
  assert.deepEqual(link.primary, { id: 'open-library-project', label: 'Open library version' });
  assert.deepEqual(link.secondary, { id: 'keep-card-version', label: "Open the card's version" });
});

test('no version evidence keeps the plain library state', () => {
  const link = deriveCardProjectLink({ card: { ...lotusCard, projectRevision: 3 }, libraryMatch: { cloudId: 'c1', title: 'Gallery Lotus' }, signedIn: true, openProject: testStrip });
  assert.equal(link.state, 'different-in-library');
});

test('another account owns the backup: say whose library it came from and offer a copy', () => {
  const link = deriveCardProjectLink({ card: lotusCard, signedIn: true, account: { id: 'acct-guest' }, openProject: testStrip, backup });
  assert.equal(link.state, 'another-account');
  assert.equal(link.line, "This card plays Gallery Lotus from Adrian's library. A copy here is yours, and theirs stays as it is.");
  assert.deepEqual(link.primary, { id: 'take-a-copy', label: 'Make my own copy' });
  assert.deepEqual(link.secondary, { id: 'keep-and-save', label: 'Keep Test Strip and save to card' });
});

test('signed in with no backup offers a copy instead of a rebuild', () => {
  const none = deriveCardProjectLink({ card: lotusCard, signedIn: true, account: { id: 'acct-guest' }, openProject: testStrip });
  assert.equal(none.state, 'different-not-in-library');
  assert.deepEqual(none.primary, { id: 'take-a-copy', label: 'Make my own copy' });
});

test('an unknown owner keeps the not-in-library line and offers a copy', () => {
  const link = deriveCardProjectLink({ card: lotusCard, signedIn: true, account: { id: 'acct-guest' }, openProject: testStrip, backup: { projectId: 'lotus', owner: null } });
  assert.equal(link.state, 'different-not-in-library');
  assert.equal(link.line, "This card plays Gallery Lotus, which isn't in your library");
  assert.equal(link.primary.id, 'take-a-copy');
});

test('signed out stays as it was', () => {
  const link = deriveCardProjectLink({ card: lotusCard, signedIn: false, account: null, openProject: testStrip, backup });
  assert.equal(link.state, 'different-not-in-library');
  assert.equal(link.primary.id, 'open-offline-backup');
});

const archived = { cloudId: 'c9', title: 'Gallery Lotus' };

test('a project in the archive offers to restore it', () => {
  const link = deriveCardProjectLink({ card: lotusCard, archivedMatch: archived, signedIn: true, openProject: testStrip });
  assert.equal(link.state, 'in-archive');
  assert.equal(link.line, 'This card plays Gallery Lotus, which is in your archive');
  assert.deepEqual(link.primary, { id: 'restore-archived', label: 'Restore Gallery Lotus' });
  assert.deepEqual(link.secondary, { id: 'keep-and-save', label: 'Keep Test Strip and save to card' });
  const none = deriveCardProjectLink({ card: lotusCard, archivedMatch: archived, signedIn: true, openProject: { id: 's', name: 'New', starterPending: true } });
  assert.equal(none.secondary, null);
});

test('an active match beats an archived match, and a matching open project beats both', () => {
  const active = deriveCardProjectLink({ card: lotusCard, libraryMatch: { cloudId: 'c1', title: 'Gallery Lotus' }, archivedMatch: archived, signedIn: true, openProject: testStrip });
  assert.equal(active.state, 'different-in-library');
  const open = deriveCardProjectLink({ card: lotusCard, archivedMatch: archived, signedIn: true, openProject: { id: 'lotus', name: 'Gallery Lotus' } });
  assert.equal(open.state, 'matches');
});

test('an archive match beats another-account and removed-from-library', () => {
  const link = deriveCardProjectLink({ card: lotusCard, archivedMatch: archived, signedIn: true, account: { id: 'acct-adrian' }, openProject: testStrip, backup });
  assert.equal(link.state, 'in-archive');
});

const copyOrigin = { kind: 'card-copy', sourceProjectId: 'lotus', cardId: 'lw-abc123' };
const myCopy = { id: 'copy-1', name: 'My Lotus', origin: copyOrigin };

test('an open copy of the card project waits to be saved to the card', () => {
  const link = deriveCardProjectLink({ card: { ...lotusCard, cardId: 'lw-abc123' }, signedIn: true, account: { id: 'acct-guest' }, openProject: myCopy, backup });
  assert.equal(link.state, 'copy-pending');
  assert.equal(link.line, "My Lotus is your copy of this card's project. Save it to the card to link them.");
  assert.deepEqual(link.primary, { id: 'save-open', label: 'Save My Lotus to card' });
  assert.equal(link.secondary, null);
});

test('copy-pending beats the library and archive branches, but needs the same card and project', () => {
  const beats = deriveCardProjectLink({ card: lotusCard, libraryMatch: { cloudId: 'c1', title: 'Gallery Lotus' }, archivedMatch: archived, signedIn: true, openProject: myCopy });
  assert.equal(beats.state, 'copy-pending');
  const otherCard = deriveCardProjectLink({ card: { ...lotusCard, cardId: 'lw-other' }, signedIn: true, openProject: myCopy });
  assert.equal(otherCard.state, 'different-not-in-library');
  const otherProject = deriveCardProjectLink({ card: { ...lotusCard, projectId: 'rose' }, signedIn: true, openProject: myCopy });
  assert.notEqual(otherProject.state, 'copy-pending');
});

test('new copy has no dash punctuation', () => {
  const links = [
    deriveCardProjectLink({ card: lotusCard, signedIn: true, account: { id: 'x' }, openProject: testStrip, backup }),
    deriveCardProjectLink({ card: lotusCard, signedIn: true, account: { id: 'acct-adrian' }, openProject: testStrip, backup }),
    deriveCardProjectLink({ card: lotusCard, archivedMatch: archived, signedIn: true, openProject: testStrip }),
    deriveCardProjectLink({ card: lotusCard, signedIn: true, openProject: myCopy }),
    deriveCardProjectLink({ card: lotusCard, libraryMatch: { cloudId: 'c1', title: 'Gallery Lotus', fingerprint: FP_A }, signedIn: true, openProject: testStrip }),
  ];
  for (const link of links) {
    assert.doesNotMatch(`${link.line}${link.primary.label}${link.secondary?.label || ''}`, /[—–]/);
  }
});

const onCard = { projectId: 'strip-proj', projectName: 'Test Strip', projectFingerprint: FP_A };

test('signed in, library listed, project not in it: offers to save it online', () => {
  const link = deriveCardProjectLink({ card: onCard, openProject: testStrip, signedIn: true, libraryReady: true, role: 'owner' });
  assert.equal(link.state, 'matches');
  assert.equal(link.notInLibrary, true);
  assert.deepEqual(link.primary, { id: 'save-online', label: 'Save this project online' });
  assert.equal(link.secondary, null);
  assert.equal(link.line, 'Test Strip is on this card');
});

test('signed out and not in any library: offers to sign in to save it online', () => {
  const link = deriveCardProjectLink({ card: onCard, openProject: testStrip, signedIn: false, libraryReady: true });
  assert.equal(link.notInLibrary, true);
  assert.deepEqual(link.primary, { id: 'sign-in-to-save', label: 'Sign in to save this project online' });
});

test('a library or archive match, or a list still loading, offers nothing new', () => {
  const base = { card: onCard, openProject: testStrip, signedIn: true, role: 'owner' };
  const inLibrary = deriveCardProjectLink({ ...base, libraryReady: true, libraryMatch: { cloudId: 'c1', title: 'Test Strip' } });
  assert.equal(inLibrary.notInLibrary, undefined);
  assert.equal(inLibrary.primary, null);
  const archived = deriveCardProjectLink({ ...base, libraryReady: true, archivedMatch: { cloudId: 'c2', title: 'Test Strip' } });
  assert.equal(archived.primary, null);
  const loading = deriveCardProjectLink({ ...base, libraryReady: false });
  assert.equal(loading.notInLibrary, undefined);
  assert.equal(loading.primary, null);
});

test('a customer is never offered the online save', () => {
  const link = deriveCardProjectLink({ card: onCard, openProject: testStrip, signedIn: true, libraryReady: true, role: 'customer' });
  assert.equal(link.primary, null);
  assert.equal(link.notInLibrary, undefined);
});
