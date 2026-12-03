import test from 'node:test';
import assert from 'node:assert/strict';

import { compileWiring } from './wiringCompiler.js';
import { makeDefaultWiring } from './wiringModel.js';
import { buildPieceModel } from './lookEngine/model.js';
import { startingLooks } from './lookEngine/variations.js';
import { normalizePatternLabSequenceAssets } from './patternLabHandoff.js';
import { createRecordedSequenceAsset } from './recordedSequenceAsset.js';
import { recordingBakeInput, recordedSequenceFreshness } from './recordingFreshness.js';
import { assertRecordedMediaCurrentLayout } from './cardRecordedMedia.js';
import { estimateDesignedLookBake, recordDesignedLook, verifyDesignedLookRecording } from './designedLookRecording.js';

const row = (id, xs, y = 50) => ({ id, pixels: xs.map(x => ({ x, y })) });
const strips = [row('a', [10, 20, 30, 40]), row('b', [60, 70, 80, 90])];
const piece = { stripIds: ['a', 'b'], fold: 0, centre: { x: 50, y: 50 } };
const model = buildPieceModel(strips, piece);
const look = startingLooks(model.derived.areas, { patterns: [] })[0].look;
function wired(list) {
  const compiled = compileWiring({ wiring: makeDefaultWiring(list), strips: list, groups: [], symmetry: null });
  assert.equal(compiled.ok, true, JSON.stringify(compiled.errors));
  return compiled;
}

test('a designed look records a whole number of breaths about 20 seconds long', async () => {
  const compiledWiring = wired(strips);
  const estimate = estimateDesignedLookBake(look, compiledWiring);
  assert.ok(estimate.fits);
  assert.equal(estimate.fps, 24);
  assert.ok(Math.abs(estimate.seconds - estimate.breaths * look.breath) < 0.05);
  const result = await recordDesignedLook({ look, piece, keptId: 'design-1', strips, compiledWiring });
  assert.equal(result.sidecar.format, 'lightweaver-designed-lwseq-sidecar');
  assert.equal(result.sidecar.keptId, 'design-1');
  assert.equal(result.sidecar.pixelCount, 8);
  assert.equal(result.bytes.byteLength, 64 + 8 * 3 * estimate.frameCount);
  assert.ok(result.bytes.subarray(64).some(byte => byte > 0), 'the loop is lit');
  assert.deepEqual(await verifyDesignedLookRecording(result, { strips, compiledWiring }), { ok: true });
});

test('a moved strip makes the recording out of date', async () => {
  const result = await recordDesignedLook({ look, piece, strips, compiledWiring: wired(strips) });
  const moved = [row('a', [10, 20, 30, 41]), strips[1]];
  assert.deepEqual(await verifyDesignedLookRecording(result, { strips: moved, compiledWiring: wired(moved) }),
    { ok: false, reason: 'recording-stale-layout' });
});

test('a saved designed look is a project recording the library, freshness and card install accept', async () => {
  const compiledWiring = wired(strips);
  const bakeResult = await recordDesignedLook({ look, piece, keptId: 'design-1', strips, compiledWiring });
  const saved = await createRecordedSequenceAsset({ kind: 'designed-look', bakeResult, controller: {}, label: 'Evening bloom' });
  assert.equal(saved.asset.source.kind, 'designed-look');
  const [kept] = normalizePatternLabSequenceAssets([saved.asset]);
  assert.ok(kept, 'the recording library accepts it');
  assert.equal(kept.source.kind, 'designed-look');
  assert.equal(kept.manifest.keptId, 'design-1');
  const project = { strips, compiledWiring, wiring: makeDefaultWiring(strips), symmetry: null };
  assert.equal(recordingBakeInput(kept, project).kind, 'designed');
  assert.equal((await recordedSequenceFreshness(kept, project)).state, 'current');
  assert.equal(await assertRecordedMediaCurrentLayout(kept, project, bakeResult.bytes), true);
  const moved = [row('a', [10, 20, 30, 41]), strips[1]];
  assert.equal((await recordedSequenceFreshness(kept, { ...project, strips: moved, compiledWiring: wired(moved) })).state, 'stale');
});
