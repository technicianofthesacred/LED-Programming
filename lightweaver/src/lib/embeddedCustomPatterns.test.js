import test from 'node:test';
import assert from 'node:assert/strict';
import { createDefaultProject, migrateProject } from './projectModel.js';
import { cardProjectFingerprint } from './cardProjectResolver.js';
import { layoutBackupFromProject } from './cardLayoutBackup.js';
import { loadCustomPatterns, saveCustomPattern, updateCustomPattern } from './customPatterns.js';
import {
  EMBEDDED_CUSTOM_PATTERNS_FIELD,
  collectReferencedPatternIds,
  collectUsedCustomPatterns,
  embedCustomPatterns,
  restoreEmbeddedCustomPatterns,
} from './embeddedCustomPatterns.js';

function memoryStorage() {
  const map = new Map();
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: key => { map.delete(key); },
  };
}

const LOTUS = { id: 'custom_lotus_glow', name: 'Lotus glow', code: 'return rgb(0.9, 0.4, 0.6);', palette: ['#ff0088', '#220033'] };
const UNUSED = { id: 'custom_unused', name: 'Unused', code: 'return rgb(0, 0, 0);' };

function projectUsing(...ids) {
  const project = createDefaultProject();
  const controller = project.devices.standaloneController;
  controller.looks = [{ id: 'look-a', label: 'A', defaultLook: { patternId: ids[0] || 'fire', brightness: 0.4 } }];
  controller.playlist = ids.map((patternId, index) => ({ id: `pl-${index}`, type: 'pattern', patternId, label: `E${index}`, enabled: true }));
  return project;
}

test('collects only the pattern ids a project references', () => {
  const project = projectUsing(LOTUS.id, 'ocean');
  project.pattern.activePatternId = 'fire';
  project.devices.standaloneController.controls = { encoder: { patternCycleIds: [LOTUS.id, 'fire'] } };
  const ids = collectReferencedPatternIds(project);
  for (const id of ['fire', LOTUS.id, 'ocean']) assert.ok(ids.has(id), id);
  assert.equal(ids.has(UNUSED.id), false);
});

test('embeds a copy of each used custom pattern and nothing else', () => {
  const storage = memoryStorage();
  saveCustomPattern(LOTUS, { storage, dispatch: false });
  saveCustomPattern(UNUSED, { storage, dispatch: false });
  updateCustomPattern(LOTUS.id, { name: 'Lotus glow' }, { storage, dispatch: false });
  const embedded = embedCustomPatterns(projectUsing(LOTUS.id), { storage });
  const field = embedded[EMBEDDED_CUSTOM_PATTERNS_FIELD];
  assert.equal(field.version, 1);
  assert.equal(field.patterns.length, 1);
  const [copy] = field.patterns;
  assert.equal(copy.id, LOTUS.id);
  assert.equal(copy.name, 'Lotus glow');
  assert.equal(copy.code, LOTUS.code);
  assert.equal('revision' in copy, false);
  assert.deepEqual(collectUsedCustomPatterns(projectUsing(LOTUS.id), { storage }).map(p => p.id), [LOTUS.id]);
});

test('a project that uses no custom pattern gets no field, so old projects save as before', () => {
  const storage = memoryStorage();
  saveCustomPattern(LOTUS, { storage, dispatch: false });
  const project = projectUsing('fire', 'ocean');
  const embedded = embedCustomPatterns(project, { storage });
  assert.equal(EMBEDDED_CUSTOM_PATTERNS_FIELD in embedded, false);
  assert.deepEqual(embedded, project);
});

test('restores a missing pattern from the embedded copy into the local custom patterns', () => {
  const source = memoryStorage();
  saveCustomPattern(LOTUS, { storage: source, dispatch: false });
  const saved = JSON.parse(JSON.stringify(embedCustomPatterns(projectUsing(LOTUS.id), { storage: source })));
  const migrated = migrateProject(saved);

  const fresh = memoryStorage();
  assert.equal(loadCustomPatterns({ storage: fresh }).length, 0);
  const result = restoreEmbeddedCustomPatterns(migrated[EMBEDDED_CUSTOM_PATTERNS_FIELD], { storage: fresh, dispatch: false });
  assert.deepEqual(result.restored, [LOTUS.id]);
  const [restored] = loadCustomPatterns({ storage: fresh });
  assert.equal(restored.id, LOTUS.id);
  assert.equal(restored.name, LOTUS.name);
  assert.equal(restored.code, LOTUS.code);
  assert.deepEqual(restored.palette, LOTUS.palette);
  assert.equal(restored.custom, true);
});

test('an existing pattern with the same id wins, identical or different', () => {
  const embedded = {
    version: 1,
    patterns: [{ id: LOTUS.id, name: 'Older name', code: 'return rgb(1, 1, 1);', revision: 0 }],
  };
  const storage = memoryStorage();
  saveCustomPattern({ ...LOTUS, name: 'Newer work', code: 'return rgb(0.2, 0.2, 0.2);' }, { storage, dispatch: false });
  const result = restoreEmbeddedCustomPatterns(embedded, { storage, dispatch: false });
  assert.deepEqual(result.restored, []);
  assert.deepEqual(result.kept, [LOTUS.id]);
  const patterns = loadCustomPatterns({ storage });
  assert.equal(patterns.length, 1);
  assert.equal(patterns[0].name, 'Newer work');
  assert.equal(patterns[0].code, 'return rgb(0.2, 0.2, 0.2);');
});

test('restoring adds only the missing ones and keeps the rest untouched', () => {
  const storage = memoryStorage();
  saveCustomPattern(UNUSED, { storage, dispatch: false });
  restoreEmbeddedCustomPatterns({ version: 1, patterns: [{ ...LOTUS }, { ...UNUSED, code: 'return rgb(9, 9, 9);' }] }, { storage, dispatch: false });
  const patterns = loadCustomPatterns({ storage });
  assert.deepEqual(patterns.map(p => p.id).sort(), [LOTUS.id, UNUSED.id].sort());
  assert.equal(patterns.find(p => p.id === UNUSED.id).code, UNUSED.code);
});

test('malformed or old input restores nothing and never throws', () => {
  const storage = memoryStorage();
  for (const value of [undefined, null, 'x', {}, { version: 2, patterns: [LOTUS] }, { version: 1, patterns: [{ id: '', name: 'x', code: '' }, { id: 'fire', name: 'Fire', code: 'x' }, 7] }]) {
    const result = restoreEmbeddedCustomPatterns(value, { storage, dispatch: false });
    assert.deepEqual(result.restored, []);
  }
  assert.equal(loadCustomPatterns({ storage }).length, 0);
});

test('an old project with no embedded field opens exactly as today', () => {
  const old = JSON.parse(JSON.stringify(projectUsing('fire')));
  assert.equal(EMBEDDED_CUSTOM_PATTERNS_FIELD in old, false);
  const migrated = migrateProject(old);
  assert.equal(migrated[EMBEDDED_CUSTOM_PATTERNS_FIELD], undefined);
  const storage = memoryStorage();
  assert.deepEqual(restoreEmbeddedCustomPatterns(migrated[EMBEDDED_CUSTOM_PATTERNS_FIELD], { storage, dispatch: false }).restored, []);
});

test('the card project fingerprint is the same with and without the embedded field', () => {
  const storage = memoryStorage();
  saveCustomPattern(LOTUS, { storage, dispatch: false });
  const base = projectUsing(LOTUS.id);
  const plain = migrateProject(structuredClone(base));
  const embedded = migrateProject(embedCustomPatterns(structuredClone(base), { storage }));
  assert.ok(embedded[EMBEDDED_CUSTOM_PATTERNS_FIELD]);
  const withoutField = cardProjectFingerprint(plain);
  assert.ok(withoutField);
  assert.equal(cardProjectFingerprint(embedded), withoutField);
  const capabilities = { lookZoneSets: true, layerArrangements: true };
  assert.equal(cardProjectFingerprint(embedded, capabilities), cardProjectFingerprint(plain, capabilities));
});

test('the card offline backup never carries the embedded source', () => {
  const storage = memoryStorage();
  saveCustomPattern(LOTUS, { storage, dispatch: false });
  const embedded = embedCustomPatterns(projectUsing(LOTUS.id), { storage });
  assert.ok(embedded[EMBEDDED_CUSTOM_PATTERNS_FIELD]);
  const backup = layoutBackupFromProject(embedded, { at: 1 });
  assert.equal(EMBEDDED_CUSTOM_PATTERNS_FIELD in backup, false);
  assert.equal(JSON.stringify(backup).includes(LOTUS.code), false);
});
