import test from 'node:test';
import assert from 'node:assert/strict';
import { createDefaultProject } from './projectModel.js';
import { cardProjectFingerprint } from './cardProjectResolver.js';
import { CARD_PROJECT_MAX_BYTES, layoutBackupFromProject, readCardLayoutBackup, writeCardLayoutBackup } from './cardLayoutBackup.js';

function artworkProject() {
  const project = createDefaultProject();
  project.id = 'lwproj-gallery-lotus';
  project.name = 'Gallery Lotus';
  project.layout.svgText = `<svg>${'<path d="M0 0L10 10"/>'.repeat(200)}</svg>`;
  project.layout.layers = [{ layerId: 'art', name: 'Lotus', pathData: 'M0 0L5 5' }];
  project.layout.layerOrder = [{ type: 'layer', id: 'art' }];
  project.layout.logo = 'data:image/png;base64,AAAA';
  return project;
}

test('the backup drops artwork and keeps the layout, with an owner marker', () => {
  const project = artworkProject();
  const backup = layoutBackupFromProject(project, { owner: { accountId: 'adrian', name: 'Adrian' }, at: 1234 });
  assert.equal(backup.layout.svgText, null);
  assert.deepEqual(backup.layout.layers, []);
  assert.equal(backup.layout.logo, '');
  assert.equal(backup.id, project.id);
  assert.equal(backup.name, 'Gallery Lotus');
  assert.deepEqual(backup.layout.strips, project.layout.strips);
  assert.deepEqual(backup.layout.wiring, project.layout.wiring);
  assert.deepEqual(backup.backup, { kind: 'layout-only', owner: { accountId: 'adrian', name: 'Adrian' }, at: 1234 });
  assert.ok(JSON.stringify(backup).length < JSON.stringify(project).length);
  assert.equal(project.layout.svgText.startsWith('<svg>'), true, 'the input is never changed');
});

test('an unsigned backup has no owner', () => {
  assert.equal(layoutBackupFromProject(artworkProject()).backup.owner, null);
  assert.equal(layoutBackupFromProject(artworkProject(), { owner: { accountId: '' } }).backup.owner, null);
});

test('stripping artwork keeps the card fingerprint identical', () => {
  const project = artworkProject();
  const original = cardProjectFingerprint(project);
  assert.ok(original);
  assert.equal(cardProjectFingerprint(layoutBackupFromProject(project)), original);
});

function fakeAuthority({ ownerCapability = 'cap' } = {}) {
  return { cardId: 'c', ownerCapability, request: async () => ({}), issueOwnerCapability: async () => 'cap' };
}

test('a card that needs a touch is skipped, never written', async () => {
  let called = false;
  const result = await writeCardLayoutBackup({
    authority: fakeAuthority(), project: artworkProject(), card: { capabilities: {} },
    saveSource: async () => { called = true; return { ok: true }; },
  });
  assert.deepEqual({ ok: result.ok, reason: result.reason }, { ok: false, reason: 'touch-required' });
  assert.equal(called, false);
});

test('a no-touch card is written once and the result reports the bytes', async () => {
  let seen;
  const result = await writeCardLayoutBackup({
    authority: fakeAuthority(), project: artworkProject(), card: { capabilities: { ownerNoTouch: 1 } },
    owner: { accountId: 'adrian', name: 'Adrian' }, expectedHead: 'abc',
    saveSource: async args => { seen = args; return { ok: true }; },
  });
  assert.equal(result.ok, true);
  assert.ok(result.bytes > 0 && result.bytes < CARD_PROJECT_MAX_BYTES);
  assert.equal(seen.expectedHead, 'abc');
  assert.equal(seen.envelope.project.backup.kind, 'layout-only');
  assert.equal(seen.envelope.project.layout.svgText, null);
});

test('a backup over the card limit says too-big and sends nothing; failures never throw', async () => {
  const big = artworkProject();
  big.name = 'x'.repeat(CARD_PROJECT_MAX_BYTES);
  let called = false;
  const tooBig = await writeCardLayoutBackup({
    authority: fakeAuthority(), project: big, card: { ownerNoTouch: 1 }, saveSource: async () => { called = true; return { ok: true }; },
  });
  assert.equal(tooBig.reason, 'too-big');
  assert.equal(called, false);
  const full = await writeCardLayoutBackup({
    authority: fakeAuthority(), project: artworkProject(), card: { ownerNoTouch: 1 }, saveSource: async () => ({ ok: false, reason: 'quota-exceeded' }),
  });
  assert.equal(full.reason, 'too-big');
  const thrown = await writeCardLayoutBackup({
    authority: fakeAuthority(), project: artworkProject(), card: { ownerNoTouch: 1 }, saveSource: async () => { throw new Error('boom'); },
  });
  assert.deepEqual({ ok: thrown.ok, reason: thrown.reason }, { ok: false, reason: 'failed' });
  assert.equal((await writeCardLayoutBackup({ project: artworkProject() })).ok, false);
});

test('reading returns the stored backup, or null on any failure', async () => {
  const stripped = layoutBackupFromProject(artworkProject(), { owner: { accountId: 'adrian', name: 'Adrian' } });
  const { createProjectEnvelope } = await import('./projectRepository.js');
  const envelope = createProjectEnvelope(stripped);
  const repositoryFactory = () => ({ list: async () => [{ projectId: envelope.projectId, head: envelope.contentHash }], read: async () => envelope });
  const found = await readCardLayoutBackup({ authority: fakeAuthority(), card: { ownerNoTouch: 1 }, repositoryFactory });
  assert.equal(found.projectId, 'lwproj-gallery-lotus');
  assert.equal(found.head, envelope.contentHash);
  assert.deepEqual(found.owner, { accountId: 'adrian', name: 'Adrian' });
  assert.equal(found.project.name, 'Gallery Lotus');
  const empty = await readCardLayoutBackup({ authority: fakeAuthority(), repositoryFactory: () => ({ list: async () => [], read: async () => null }) });
  assert.equal(empty, null);
  const broken = await readCardLayoutBackup({ authority: fakeAuthority(), repositoryFactory: () => ({ list: async () => { throw new Error('x'); } }) });
  assert.equal(broken, null);
  assert.equal(await readCardLayoutBackup({}), null);
  const needsTouch = await readCardLayoutBackup({ authority: fakeAuthority({ ownerCapability: '' }), repositoryFactory });
  assert.equal(needsTouch, null);
});
