import test from 'node:test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';

import { compileWiring } from './wiringCompiler.js';
import { makeDefaultWiring } from './wiringModel.js';
import { normalizeOverlay } from './overlays.js';
import { normalizeCardPlaylist } from './cardPlaylist.js';
import { buildCardRuntimePackageFromProject } from './cardRuntimeProject.js';
import { recordedSequenceFreshness } from './recordingFreshness.js';
import { assertRecordedMediaCurrentLayout, installRecordedMediaForRuntimePackage } from './cardRecordedMedia.js';
import { readRecordedMedia } from './recordedSequenceMedia.js';
import {
  CARD_FLASH_MEDIA_TOTAL_BYTES, compNoRecordingsSentence, compOverlayRecordingCurrent, compRecordingAsset,
  compsNeedingRecording, prepareCompOverlaysForCard,
} from './compOverlayCardSave.js';

const row = (id, xs, y = 50) => ({ id, pixels: xs.map(x => ({ x, y })) });
const strips = [row('a', [10, 20, 30, 40]), row('b', [160, 170, 180, 190])];
const wiring = makeDefaultWiring(strips);
const compiledWiring = compileWiring({ wiring, strips, groups: [], symmetry: null });
assert.equal(compiledWiring.ok, true);
const red = normalizeOverlay({
  id: 'o1', name: 'Ember rings',
  picture: { mode: 'sweep', speed: 0, width: 0.9, softness: 0, repeat: 1, colours: [[255, 0, 0], [255, 0, 0]], frame: { x: 25, y: 50, halfWidth: 30, halfHeight: 10 } },
});
const layers = [{ id: 'l1', name: 'All', mirrorOf: null, look: { swatchId: 'ocean' }, children: [{ stripId: 'a' }, { stripId: 'b' }] }];
const groupingsWith = (overlays = [red], extra = {}) => ({
  version: 3, activeId: 'g1', swatches: {},
  groupings: [{ id: 'g1', name: 'Whole tree', stripLooks: {}, layers, overlays, ...extra }],
});
const controllerWith = (more = {}) => ({
  playlist: [{ id: 'comp-g1', type: 'comp', groupingId: 'g1', label: 'Whole tree', enabled: true, dwellSeconds: 30 }],
  ...more,
});
// A card with a microSD that plays recordings (firmware-info).
const sdCard = { sequenceMedia: { version: 2, maxBytes: 16 * 1024 * 1024, chunkBytes: 2048 }, recordedMediaStore: 'sd' };
const renderCalls = [];
const renderBaseFor = grouping => {
  renderCalls.push(grouping.id);
  return t => new Map(strips.map(strip => [strip.id, { leds: strip.pixels.map(() => ({ r: 0, g: 0, b: Math.min(255, Math.round(t * 10)) })) }]));
};
const save = (controller, groupings, more = {}) => prepareCompOverlaysForCard({
  controller, groupings, strips, compiledWiring, capabilities: sdCard, renderBaseFor, seconds: 1, ...more,
});

test('only enabled comps whose arrangement has an overlay showing are recorded', () => {
  assert.equal(compsNeedingRecording(controllerWith(), groupingsWith(), strips).length, 1);
  assert.equal(compsNeedingRecording(controllerWith(), groupingsWith([{ ...red, hidden: true }]), strips).length, 0);
  assert.equal(compsNeedingRecording(controllerWith(), groupingsWith([]), strips).length, 0);
  const off = { playlist: [{ ...controllerWith().playlist[0], enabled: false }] };
  assert.equal(compsNeedingRecording(off, groupingsWith(), strips).length, 0);
});

test('a comp with an overlay goes to the card as its recording; the owner keeps the comp entry', async () => {
  const result = await save(controllerWith({ activeSequenceAssetId: '' }), groupingsWith());
  assert.deepEqual(result.recorded, ['Whole tree']);
  assert.deepEqual(result.sentences, ['Whole tree is saved as a 20 second recording because it has an overlay.'.replace('20', '1')]);
  // The project keeps the comp entry and gains one recording.
  assert.deepEqual(result.storedController.playlist, controllerWith().playlist);
  assert.equal(result.storedController.activeSequenceAssetId, '', 'the recording the owner picked is not changed');
  const asset = compRecordingAsset(result.storedController, 'g1');
  assert.ok(asset, 'the comp has a recording');
  assert.equal(asset.source.kind, 'comp-overlay');
  // The card's copy plays that recording in the comp's place.
  const entry = result.cardController.playlist[0];
  assert.equal(entry.type, 'sequence');
  assert.equal(entry.sequenceAssetId, asset.id);
  assert.equal(entry.id, 'comp-g1');
  assert.equal(entry.groupingId, 'g1');
  const normalized = normalizeCardPlaylist(result.cardController.playlist, { sequenceAssets: result.cardController.sequenceAssets });
  assert.equal(normalized[0].type, 'sequence');
  const runtime = buildCardRuntimePackageFromProject({
    projectId: 'p', projectName: 'Piece', strips, wiring, compiledWiring: { ...compiledWiring, groupings: groupingsWith() },
    standaloneController: result.cardController,
  });
  assert.deepEqual(runtime.mediaAssets.map(item => item.id), [asset.id], 'the card is sent that recording');
  assert.ok(runtime.config.looks.some(look => look.mode === 'sequence' && look.file === asset.file));
  const project = { strips, wiring, compiledWiring, groupings: groupingsWith() };
  assert.equal(await assertRecordedMediaCurrentLayout(asset, project, await readRecordedMedia(asset.mediaRef.sha256)), true);
});

test('the next save reuses the same recording while nothing changed, and records again into it when something did', async () => {
  renderCalls.length = 0;
  const first = await save(controllerWith(), groupingsWith());
  const asset = compRecordingAsset(first.storedController, 'g1');
  assert.deepEqual(renderCalls, ['g1']);

  const again = await save(first.storedController, groupingsWith());
  assert.deepEqual(again.recorded, [], 'nothing was recorded again');
  assert.deepEqual(renderCalls, ['g1'], 'the patterns were not drawn again');
  assert.equal(again.cardController.playlist[0].sequenceAssetId, asset.id);
  assert.equal(again.storedController, first.storedController);
  assert.equal(again.sentences.length, 1, 'the owner is still told the comp plays as a recording');

  // The overlay changed colour: the recording is out of date, and the next save records it again in the same place.
  const moved = groupingsWith([{ ...red, picture: { ...red.picture, colours: [[0, 255, 0], [0, 255, 0]] } }]);
  const project = { strips, wiring, compiledWiring, groupings: moved };
  assert.equal((await compOverlayRecordingCurrent({ sidecar: asset.manifest }, project)).ok, false);
  const freshness = await recordedSequenceFreshness(asset, { ...project, layoutGroupings: moved });
  assert.equal(freshness.state, 'stale');
  assert.equal(freshness.canRebake, false);
  const rebaked = await save(first.storedController, moved);
  assert.deepEqual(rebaked.recorded, ['Whole tree']);
  assert.deepEqual(renderCalls, ['g1', 'g1']);
  const assets = rebaked.storedController.sequenceAssets.filter(item => item.source?.kind === 'comp-overlay');
  assert.equal(assets.length, 1, 'never a second copy');
  assert.equal(assets[0].id, asset.id, 'the same entry, recorded again');
  assert.notEqual(assets[0].manifest.lwseqSha256, asset.manifest.lwseqSha256);
  assert.equal((await compOverlayRecordingCurrent({ sidecar: assets[0].manifest }, project)).ok, true);
});

test('a recording that will not fit stops the save before anything is recorded', async () => {
  renderCalls.length = 0;
  const small = { ...sdCard, sequenceMedia: { ...sdCard.sequenceMedia, maxBytes: 200 } };
  await assert.rejects(save(controllerWith(), groupingsWith(), { capabilities: small }), error => {
    assert.equal(error.code, 'comp-recording-too-big');
    assert.match(error.message, /^Whole tree has an overlay, so it plays from a recording, and that recording would be/);
    return true;
  });
  // Built-in card memory holds 640 KiB of recordings together.
  const flash = { ...sdCard, recordedMediaStore: 'flash', recordedMediaMaxBytes: 654080 };
  const many = Array.from({ length: 8 }, (_, index) => row(`s${index}`, Array.from({ length: 100 }, (__, x) => x * 2), index * 10));
  const manyWired = compileWiring({ wiring: makeDefaultWiring(many), strips: many, groups: [], symmetry: null });
  const bigGroupings = { version: 3, activeId: 'g1', swatches: {}, groupings: [{ id: 'g1', name: 'Whole tree', stripLooks: {}, overlays: [red],
    layers: [{ id: 'l1', name: 'All', mirrorOf: null, look: { swatchId: 'ocean' }, children: many.map(strip => ({ stripId: strip.id })) }] }] };
  await assert.rejects(prepareCompOverlaysForCard({ controller: controllerWith(), groupings: bigGroupings, strips: many, compiledWiring: manyWired,
    capabilities: flash, renderBaseFor }), { code: 'comp-recording-too-big' });
  assert.ok(800 * 3 * 480 > CARD_FLASH_MEDIA_TOTAL_BYTES);
  assert.deepEqual(renderCalls, [], 'nothing was drawn');
});

test('a card that cannot play recordings gets the comp as zones without its overlay, and a sentence', async () => {
  for (const capabilities of [null, {}, { sequenceMedia: { version: 1, maxBytes: 1e7, chunkBytes: 2048 } }, { ...sdCard, recordedMediaStore: 'none' }]) {
    const controller = controllerWith();
    const result = await save(controller, groupingsWith(), { capabilities });
    assert.equal(result.cardController, controller, 'the comp entry is sent as it is');
    assert.equal(result.storedController, controller);
    assert.deepEqual(result.recorded, []);
    assert.deepEqual(result.sentences, [compNoRecordingsSentence('Whole tree')]);
  }
  assert.equal(compNoRecordingsSentence('Whole tree'), 'Whole tree is saved without its overlay, because this card cannot play recordings. Update the card to play it.');
});

test('a project with no comp overlay is passed through untouched', async () => {
  const controller = controllerWith();
  const result = await save(controller, groupingsWith([]));
  assert.equal(result.cardController, controller);
  assert.deepEqual(result.sentences, []);
});

test('the upload connects again once when the connection Studio held is from before the card restarted', async () => {
  const result = await save(controllerWith(), groupingsWith());
  const groupings = groupingsWith();
  const runtime = buildCardRuntimePackageFromProject({
    projectId: 'p', projectName: 'Piece', strips, wiring, compiledWiring: { ...compiledWiring, groupings },
    standaloneController: result.cardController,
  });
  const stale = {
    connected: true, cardId: 'card', bootId: 'old-boot', ownerSessionId: 's', operationGeneration: 1, readiness: { projectHead: 'h' },
    issueOwnerCapability: async () => { throw Object.assign(new Error('restarted'), { reason: 'card-restarted', requestSent: false }); },
  };
  const files = new Map();
  let upload = null;
  const fresh = {
    ...stale, bootId: 'new-boot',
    issueOwnerCapability: async () => 'cap',
    request: async (path, { body }) => {
      const verb = path.split('/').pop();
      if (verb === 'begin' && body.assets) return { batchId: 'b', chunkBytes: 2048 };
      if (verb === 'begin') { upload = { file: body.file, bytes: body.bytes, sha256: body.sha256, data: [] }; return { uploadId: 'u', chunkBytes: 2048 }; }
      if (verb === 'chunk') { upload.data.push(Buffer.from(body.data, 'base64')); return { received: Buffer.concat(upload.data).length }; }
      if (verb === 'commit') {
        const sha256 = createHash('sha256').update(Buffer.concat(upload.data)).digest('hex');
        files.set(upload.file, { bytes: upload.bytes, sha256 });
        return { ok: true, file: upload.file, bytes: upload.bytes, sha256 };
      }
      if (verb === 'read') return { ok: true, file: body.file, ...files.get(body.file) };
      return { ok: true };
    },
  };
  let connects = 0;
  const installed = await installRecordedMediaForRuntimePackage(runtime, {
    host: 'lightweaver.local', transport: 'direct-lna',
    project: { strips, wiring, compiledWiring, groupings },
    readEvidence: async () => ({ cardId: 'card', capabilities: { ownerNoTouch: 1, sequenceMedia: { version: 2, maxBytes: 16 * 1024 * 1024, chunkBytes: 2048 } } }),
    activeAuthority: () => stale,
    authorityFactory: async () => { connects += 1; return fresh; },
  });
  assert.equal(connects, 1);
  assert.equal(installed.installed, 1);
  assert.equal(installed.bootId, 'new-boot');
  assert.equal(files.size, 1);
});
