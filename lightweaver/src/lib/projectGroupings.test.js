// Layer groupings are saved in the project (`layout.groupings`). The key is
// written only when the record carries a choice, so a project that never used
// layers keeps the exact shape (and hash) it always had.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDefaultProject, groupingsLayoutFields, migrateProject } from './projectModel.js';
import { addLayer, groupingsAreEmpty, groupingsForProject, normalizeGroupings, remapGroupingsStripIds, setStripLook, stripRef, updateSwatch } from './groupings.js';
import { createLayoutHistory, createLayoutState, makeLayoutSnapshot, applyLayoutSnapshot, undoLayout, redoLayout } from '../state/layoutReducer.js';

const strip = (id, pixelCount = 4) => ({ id, name: id, pathData: `M0 0 L${pixelCount} 0`, pixelCount });
const savedProject = (layout = {}) => ({
  version: 3,
  id: 'project-1',
  name: 'Tree',
  layout: { strips: [strip('strip-1'), strip('strip-2'), strip('strip-3')], viewBox: '0 0 640 400', ...layout },
});
const look = patternId => ({ patternId, speed: 1, brightness: 1, hueShift: 0 });
const jsonRoundTrip = value => JSON.parse(JSON.stringify(value));

function withLayers(strips) {
  const first = addLayer(normalizeGroupings(null, strips), 'g1', { name: 'Canopy', refs: [stripRef('strip-1'), stripRef('strip-2')] });
  return setStripLook(first.state, 'g1', 'strip-3', look('ocean'));
}

test('a default project has no groupings key and saves in its old shape', () => {
  const project = createDefaultProject();
  assert.equal(Object.hasOwn(project.layout, 'groupings'), false);
  const reloaded = migrateProject(jsonRoundTrip(project));
  assert.equal(Object.hasOwn(reloaded.layout, 'groupings'), false);
  assert.equal(JSON.stringify(reloaded), JSON.stringify(migrateProject(jsonRoundTrip(reloaded))));
  // What serializeProject spreads into the layout for an unset record: nothing.
  assert.deepEqual(groupingsLayoutFields(null), {});
  assert.deepEqual(groupingsLayoutFields(groupingsForProject(null, [])), {});
});

test('an empty record is dropped on load, whatever its name', () => {
  const empty = { version: 2, activeId: 'g1', groupings: [{ id: 'g1', name: 'My tree', seeded: false, layers: [], stripLooks: {} }] };
  assert.equal(groupingsAreEmpty(normalizeGroupings(empty)), true);
  const loaded = migrateProject(savedProject({ groupings: empty }));
  assert.equal(Object.hasOwn(loaded.layout, 'groupings'), false);
  const noise = migrateProject(savedProject({ groupings: 'nonsense' }));
  assert.equal(Object.hasOwn(noise.layout, 'groupings'), false);
});

test('an Empty comp, or one the owner emptied, is a choice and is kept, so it is not filled by GPIO again', () => {
  const chosen = { version: 3, activeId: 'g1', groupings: [{ id: 'g1', name: 'Empty', seeded: true, layers: [], stripLooks: {} }] };
  assert.equal(groupingsAreEmpty(normalizeGroupings(chosen)), false);
  const loaded = migrateProject(savedProject({ groupings: chosen }));
  assert.equal(loaded.layout.groupings.groupings[0].seeded, true);
});

test('a record whose only content is a swatch override is a choice and is kept', () => {
  const strips = [strip('strip-1')];
  const edited = updateSwatch(normalizeGroupings(null, strips), 'fire', { speed: 2 });
  assert.equal(groupingsAreEmpty(edited), false);
  assert.deepEqual(groupingsForProject(edited, strips).swatches, { fire: { patternId: 'fire', speed: 2, brightness: 1, hueShift: 0 } });
  const loaded = migrateProject(savedProject({ strips, groupings: edited }));
  assert.deepEqual(loaded.layout.groupings, edited);
  // Putting the swatch back to its defaults leaves nothing to store again.
  assert.equal(groupingsAreEmpty(updateSwatch(edited, 'fire', { speed: 1 })), true);
});

test('two groupings, or one with a layer or a strip look, count as a choice', () => {
  const strips = [strip('strip-1')];
  assert.equal(groupingsAreEmpty(withLayers([strip('strip-1'), strip('strip-2'), strip('strip-3')])), false);
  const looked = setStripLook(normalizeGroupings(null, strips), 'g1', 'strip-1', look('fire'));
  assert.equal(groupingsAreEmpty(looked), false);
  const two = { version: 2, activeId: 'g1', groupings: [{ id: 'g1', layers: [] }, { id: 'g2', layers: [] }] };
  assert.equal(groupingsAreEmpty(normalizeGroupings(two)), false);
});

test('a project with layers round-trips through save and load', () => {
  const strips = [strip('strip-1'), strip('strip-2'), strip('strip-3')];
  const record = withLayers(strips);
  const loaded = migrateProject(savedProject({ groupings: record }));
  assert.deepEqual(loaded.layout.groupings, record);
  const again = migrateProject(jsonRoundTrip(loaded));
  assert.deepEqual(again.layout.groupings, record);
  assert.equal(JSON.stringify(again), JSON.stringify(loaded));
  assert.deepEqual(groupingsLayoutFields(record), { groupings: record });
});

test('strips that do not exist are dropped from layers and looks on load', () => {
  const record = withLayers([strip('strip-1'), strip('strip-2'), strip('strip-3')]);
  const loaded = migrateProject(savedProject({
    strips: [strip('strip-1')],
    groupings: record,
  }));
  const [grouping] = loaded.layout.groupings.groupings;
  assert.deepEqual(grouping.layers[0].children, [{ stripId: 'strip-1' }]);
  assert.deepEqual(grouping.stripLooks, {});
  // Every strip gone: the layer stays (an empty layer is one the owner is
  // still filling, and it is a choice), but it holds nothing and no looks.
  const bare = migrateProject(savedProject({
    strips: [strip('strip-9')],
    groupings: record,
  }));
  assert.equal(bare.layout.groupings.groupings[0].layers.length, 1);
  assert.deepEqual(bare.layout.groupings.groupings[0].layers[0].children, []);
  assert.deepEqual(bare.layout.groupings.groupings[0].stripLooks, {});
});

test('renumbered strips keep their layers and strip looks', () => {
  const legacy = [strip('art-a'), strip('art-b'), strip('strip-4')];
  const record = {
    version: 2,
    activeId: 'g1',
    groupings: [{
      id: 'g1', name: 'By GPIO', seeded: false,
      layers: [{ id: 'l1', name: 'Canopy', mirrorOf: null, look: null, children: [{ stripId: 'art-a' }, { id: 'l2', name: 'Inner', mirrorOf: null, look: null, children: [{ stripId: 'art-b' }] }] }],
      stripLooks: { 'art-b': look('ocean'), 'strip-4': look('fire') },
    }],
  };
  const loaded = migrateProject(savedProject({ strips: legacy, groupings: record }));
  const ids = loaded.layout.strips.map(item => item.id);
  assert.deepEqual(ids, ['strip-5', 'strip-6', 'strip-4']);
  const [grouping] = loaded.layout.groupings.groupings;
  const canopy = grouping.layers[0];
  assert.equal(canopy.children[0].stripId, 'strip-5');
  assert.equal(canopy.children[1].children[0].stripId, 'strip-6');
  assert.deepEqual(Object.keys(grouping.stripLooks).sort(), ['strip-4', 'strip-6']);
  // The version 2 looks moved onto swatches (default settings: the built-in itself).
  assert.equal(grouping.stripLooks['strip-6'].swatchId, 'ocean');
  assert.equal(loaded.layout.groupings.version, 3);
});

test('groupings join the layout snapshot, so undo and redo step through them', () => {
  const strips = [strip('strip-1'), strip('strip-2'), strip('strip-3')];
  const record = withLayers(strips);
  let state = createLayoutState({ strips });
  let history = createLayoutHistory();
  assert.equal(state.groupings, null);
  // One edit: snapshot first, then change, as the project context does it.
  history = { past: [makeLayoutSnapshot(state)], future: [] };
  state = { ...state, groupings: record };
  ({ history, state } = undoLayout(history, state));
  assert.equal(state.groupings, null);
  ({ history, state } = redoLayout(history, state));
  assert.deepEqual(state.groupings, record);
  assert.deepEqual(applyLayoutSnapshot(state, makeLayoutSnapshot(state)).groupings, record);
});

test('remapping strip ids carries the swatches through untouched', () => {
  const record = { version: 3, activeId: 'g1', swatches: { s1: { patternId: 'fire', name: 'Slow', speed: 0.5, brightness: 1, hueShift: 0 } }, groupings: [{ id: 'g1', layers: [], stripLooks: { a: { swatchId: 's1' } } }] };
  const mapped = remapGroupingsStripIds(record, new Map([['a', 'strip-1']]));
  assert.deepEqual(mapped.swatches, record.swatches);
  assert.deepEqual(Object.keys(mapped.groupings[0].stripLooks), ['strip-1']);
});
