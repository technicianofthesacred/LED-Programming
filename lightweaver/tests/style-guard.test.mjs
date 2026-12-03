// Style guard: Studio's look lives in one master file, src/v3/v3-styles.css.
//
// What it holds:
//   1. the master owns every colour role, control state and shared scale;
//   2. 44px controls are for touch screens only;
//   3. per file, colours / control sizes / font sizes typed outside the master
//      never go up (ceilings in tests/style-guard.baseline.json);
//   4. the guard is not blind (a planted value is counted).
// After moving a screen onto the tokens, lower the ceilings:
//   node scripts/style-guard.mjs --write
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, MASTER, countAll, countText, totals, readBaseline } from '../scripts/style-guard.mjs';

const ROLE_TOKENS = [
  // grounds and text
  '--bg-app:', '--bg-canvas:', '--bg-panel:', '--bg-elev:', '--bg-elev-2:', '--bg-sel:',
  '--border:', '--border-soft:', '--border-hair:',
  '--text-hi:', '--text-mid:', '--text-lo:', '--text-faint:',
  // one job per colour
  '--accent:', '--accent-hi:', '--accent-soft:', '--accent-line:', '--on-accent:',
  '--action-fill:', '--action-fill-hover:', '--action-edge:', '--action-ink:',
  '--control-fill:', '--control-hover:', '--control-edge:',
  '--control-selected:', '--control-selected-edge:', '--control-selected-ink:',
  '--control-disabled-fill:', '--control-disabled-edge:', '--control-disabled-ink:', '--focus-ring:',
  '--ok:', '--warn:', '--danger:', '--layer-1:', '--layer-2:', '--layer-3:',
  // shared scales
  '--space-1: 4px', '--space-2: 8px', '--space-3: 12px', '--space-4: 16px', '--space-6: 24px', '--space-8: 32px', '--space-12: 48px',
  '--control-h-sm: 28px', '--control-h: 32px', '--control-h-touch: 44px',
  '--text-page-title:', '--text-title:', '--text-section:', '--text-body:', '--text-control:', '--text-small:', '--text-caption:', '--text-micro:',
  '--font-ui:', '--font-mono:', '--r-sm:', '--r-md:', '--r-lg:',
];

const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const baseline = readBaseline();

describe('master style file', () => {
  const master = read(MASTER);

  it('owns every colour role, control state and scale', () => {
    const missing = ROLE_TOKENS.filter((t) => !master.includes(t));
    assert.deepEqual(missing, [], `${MASTER} is missing role tokens`);
  });

  it('scopes 44px controls to touch screens only', () => {
    assert.match(master, /@media \(pointer: coarse\)[\s\S]{0,200}--control-h\s*:\s*var\(--control-h-touch\)/);
  });

  it('control colours are defined only in the master', () => {
    const owned = /^\s*--(control-(fill|hover|edge|selected|disabled)[\w-]*|focus-ring|action-[\w-]+|accent[\w-]*)\s*:/m;
    const offenders = fs.readdirSync(path.join(ROOT, 'src'), { recursive: true })
      .filter((f) => String(f).endsWith('.css')).map((f) => path.join('src', String(f)))
      .filter((f) => f !== MASTER && owned.test(read(f)));
    assert.deepEqual(offenders, [], `only ${MASTER} declares these`);
  });
});

describe('hard-coded values outside the master only go down', () => {
  assert.ok(baseline, 'no baseline: run `node scripts/style-guard.mjs --write` once');
  const now = countAll();

  it('no file goes above its ceiling', () => {
    const over = [];
    for (const [f, c] of Object.entries(now)) {
      const was = baseline.files[f] || {};
      for (const k of Object.keys(c)) if (c[k] > (was[k] || 0)) over.push(`${f}: ${c[k]} ${k} (ceiling ${was[k] || 0})`);
    }
    assert.deepEqual(over, [], `Use a token from ${MASTER} instead of a typed value`);
  });

  it('totals stay at or under the ceiling', () => {
    const t = totals(now);
    for (const k of Object.keys(t)) assert.ok(t[k] <= baseline.totals[k], `${k}: ${t[k]} > ${baseline.totals[k]}`);
  });

  it('is not blind', () => {
    const planted = '.x{color:#123456;padding:13px;min-height:46px;font-size:13px}\n<b className="h-[46px] text-[11px]" />';
    assert.deepEqual(countText(planted), { colors: 1, sizes: 3, fonts: 2 });
    assert.deepEqual(countText('.y{padding:0 var(--space-3);height:var(--control-h);font-size:var(--text-body);color:var(--text-hi)}'),
      { colors: 0, sizes: 0, fonts: 0 });
  });
});
