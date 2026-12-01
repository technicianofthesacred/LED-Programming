import test from 'node:test';
import assert from 'node:assert/strict';
import { createDefaultProject, migrateProject, normalizeCardBinding } from './projectModel.js';
import { cardProjectFingerprint } from './cardProjectResolver.js';

test('a card binding is normalized and survives migration', () => {
  const project = { ...createDefaultProject(), cardBinding: { cardId: 'lw-b0fe81f61b44', projectRevision: 4, at: 9, junk: 1 } };
  const migrated = migrateProject(structuredClone(project));
  assert.deepEqual(migrated.cardBinding, { cardId: 'lw-b0fe81f61b44', projectRevision: 4, at: 9 });
});

test('a project with no usable binding carries no binding key at all', () => {
  assert.equal('cardBinding' in migrateProject(structuredClone(createDefaultProject())), false);
  const bad = migrateProject({ ...structuredClone(createDefaultProject()), cardBinding: { cardId: 'nope' } });
  assert.equal('cardBinding' in bad, false);
  assert.equal(normalizeCardBinding(null), null);
});

test('the binding never changes what the card fingerprint says', () => {
  const plain = createDefaultProject();
  const bound = { ...plain, cardBinding: { cardId: 'lw-abc123', projectRevision: 2, at: 5 } };
  assert.equal(cardProjectFingerprint(bound), cardProjectFingerprint(plain));
});
