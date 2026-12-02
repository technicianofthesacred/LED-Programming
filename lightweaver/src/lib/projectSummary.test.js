import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { projectSummary, projectSummaryLine, readProjectSummary } from './projectSummary.js';

const realCard = JSON.parse(fs.readFileSync(new URL('../../tests/fixtures/real-card-project-2026-11-24.json', import.meta.url)));
const document = realCard.project || realCard;

test('counts LEDs, GPIO pins and strips and keeps the preview small', () => {
  const summary = projectSummary(document);
  const leds = document.layout.strips.reduce((sum, strip) => sum + strip.pixelCount, 0);
  assert.equal(summary.leds, leds);
  assert.deepEqual(summary.gpios, [18]);
  assert.equal(summary.strips, document.layout.strips.length);
  assert.equal(summary.preview.w, 56);
  assert.equal(summary.preview.groups[0].pin, 18);
  assert.ok(JSON.stringify(summary).length < 2048);
  for (const group of summary.preview.groups) {
    for (const point of group.pts.split(' ')) {
      const [x, y] = point.split(',').map(Number);
      assert.ok(x >= 0 && x <= 56 && y >= 0 && y <= 40, point);
    }
  }
});

test('a huge project still yields a bounded preview', () => {
  const strips = Array.from({ length: 40 }, (_, row) => ({
    id: `s${row}`, pixelCount: 300,
    pixels: Array.from({ length: 300 }, (_, index) => ({ x: index * 2, y: row * 10, index })),
  }));
  const summary = projectSummary({ layout: { strips, viewBox: '0 0 640 400' } });
  assert.equal(summary.leds, 12000);
  const points = summary.preview.groups.reduce((sum, group) => sum + group.pts.split(' ').length, 0);
  assert.ok(points <= 360, String(points));
  assert.ok(JSON.stringify(summary).length < 6000);
});

test('an empty project has counts and no preview', () => {
  const summary = projectSummary({ layout: { strips: [] } });
  assert.deepEqual(summary, { v: 1, leds: 0, gpios: [], strips: 0, preview: null });
  assert.equal(projectSummaryLine(summary), '0 LEDs');
});

test('reads stored JSON back and rejects anything malformed', () => {
  const summary = projectSummary(document);
  assert.deepEqual(readProjectSummary(JSON.stringify(summary)), summary);
  assert.equal(readProjectSummary(null), null);
  assert.equal(readProjectSummary('{oops'), null);
  assert.equal(readProjectSummary({ v: 2, leds: 1 }), null);
  const hostile = readProjectSummary({ ...summary, preview: { w: 56, h: 40, groups: [{ pin: 1, pts: '"><script>' }] } });
  assert.deepEqual(hostile.preview.groups, []);
});

test('names the counts in one short line', () => {
  assert.equal(projectSummaryLine({ leds: 41, gpios: [18] }), '41 LEDs · 1 output');
  assert.equal(projectSummaryLine({ leds: 192, gpios: [15, 16, 17] }), '192 LEDs · 3 outputs');
  assert.equal(projectSummaryLine(null), '');
});
