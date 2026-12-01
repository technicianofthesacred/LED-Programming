import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chainCommands, chainPart } from './run-chain-part.mjs';

const scripts = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).scripts;

test('every command of a chain lands in exactly one part', () => {
  const chain = 'a && b && c && d && e && f && g';
  const parts = [1, 2, 3].map(part => chainPart(chain, part, 3));
  assert.deepEqual(parts, [['a', 'd', 'g'], ['b', 'e'], ['c', 'f']]);
  assert.deepEqual(parts.flat().sort(), chainCommands(chain).sort());
});

test('a single part is the whole chain, and a part out of range is refused', () => {
  assert.deepEqual(chainPart('a && b', 1, 1), ['a', 'b']);
  assert.throws(() => chainPart('a && b', 0, 3), RangeError);
  assert.throws(() => chainPart('a && b', 4, 3), RangeError);
});

test('the browser smoke lane split five ways loses nothing and leaves no part empty', () => {
  // Five matches the matrix in test.yml and branch-tests.yml. The chain is
  // ordered so the slow commands (both halves of find-strips-combined, the
  // LED-count save set, fresh install) are dealt into different parts.
  const chain = scripts['ci:browser-smoke'];
  const parts = [1, 2, 3, 4, 5].map(part => chainPart(chain, part, 5));
  assert.deepEqual(parts.flat().sort(), chainCommands(chain).sort());
  for (const part of parts) assert.ok(part.length > 0);
  assert.equal(scripts['ci:browser-smoke:part'], 'node scripts/run-chain-part.mjs ci:browser-smoke');
});
