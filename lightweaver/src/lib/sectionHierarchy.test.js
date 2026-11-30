import test from 'node:test';
import assert from 'node:assert/strict';
import { groupSectionRows, sectionRegisterScale, shortSectionLabel } from './sectionHierarchy.js';

const target = (id, stripId, label) => ({ id, stripId, kind: 'section', label, zoneId: id });
const row = (id, label) => ({ id, label });

test('connected sections sit under their divided strip, in display order', () => {
  const targets = [
    { id: 'all', kind: 'all' },
    target('a1', 's-a1', 'Canopy crown'), target('b', 's-b', 'Trunk'), target('a2', 's-a2', 'Canopy low'),
  ];
  const groups = groupSectionRows({
    rows: [row('all', 'All sections'), row('a2', 'Canopy low'), row('b', 'Trunk'), row('a1', 'Canopy crown')],
    targets,
    sectionFamilies: [{ id: 'fam', parentName: 'Canopy', memberIds: ['s-a1', 's-a2'] }],
  });
  assert.deepEqual(groups.map(group => [group.kind, group.label, group.rows.map(item => item.id)]), [
    ['family', 'Canopy', ['a2', 'a1']],
    ['single', 'Trunk', ['b']],
  ]);
  assert.deepEqual(groups[0].rows.map(item => item.shortLabel), ['low', 'crown']);
});

test('a layer group stays one section and reports how many strips it spans', () => {
  const groups = groupSectionRows({
    rows: [row('g1', 'Halo')],
    targets: [{ id: 'g1', zoneId: 'g1', stripId: 's1', kind: 'section', label: 'Halo' }],
    layerGroups: [{ groupId: 'g1', type: 'strip', members: [{ stripId: 's1' }, { stripId: 's2' }, { stripId: 's3' }] }],
  });
  assert.equal(groups.length, 1);
  assert.equal(groups[0].rows[0].stripCount, 3);
});

test('short labels never go empty and scale follows the piece', () => {
  assert.equal(shortSectionLabel('Canopy', 'Canopy'), 'Canopy');
  assert.equal(shortSectionLabel('Canopy: east', 'canopy'), 'east');
  assert.equal(shortSectionLabel('Roots', 'Canopy'), 'Roots');
  const many = Array.from({ length: 20 }, (_, index) => ({ rows: [{ id: String(index) }] }));
  assert.equal(sectionRegisterScale(many), 'large');
  assert.equal(sectionRegisterScale(many.slice(0, 4)), 'small');
});
