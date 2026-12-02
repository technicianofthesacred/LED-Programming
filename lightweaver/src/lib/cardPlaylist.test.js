import test from 'node:test';
import assert from 'node:assert/strict';

import { defaultStandaloneController } from './projectModel.js';
import {
  CARD_PLAYLIST_ENTRY_LIMIT,
  buildCardPlaylistConfig,
  deriveLegacyPatternCycleIds,
  makeComboPlaylistItem,
  makePatternPlaylistItem,
  makeSequencePlaylistItem,
  normalizeCardPlaylist,
  normalizePlaylistTiming,
  normalizePlaylistTuning,
  playlistContainsCombo,
  playlistContainsPattern,
} from './cardPlaylist.js';

test('defaultStandaloneController migrates old knob cycle order into a card playlist', () => {
  const controller = defaultStandaloneController({
    defaultLook: { patternId: 'fire' },
    controls: { encoder: { patternCycleIds: ['ocean', 'aurora', 'ocean'] } },
  });

  assert.deepEqual(controller.playlist.map(item => item.type), ['pattern', 'pattern', 'pattern']);
  assert.deepEqual(controller.playlist.map(item => item.patternId), ['fire', 'ocean', 'aurora']);
  assert.equal(controller.playlist[0].id, 'fire');
  assert.equal(playlistContainsPattern(controller.playlist, 'fire'), true);
  assert.equal(playlistContainsPattern(controller.playlist, 'sparkle'), false);
  assert.deepEqual(deriveLegacyPatternCycleIds(controller.playlist), ['fire', 'ocean', 'aurora']);
});

test('normalizeCardPlaylist preserves pattern and combo playlist items in card order', () => {
  const savedLooks = [{
    id: 'split-glow',
    label: 'Split glow',
    defaultLook: { patternId: 'aurora' },
    sectionLooks: {
      outer: { patternId: 'fire' },
      inner: { patternId: 'ocean' },
    },
  }];

  const playlist = normalizeCardPlaylist([
    { type: 'pattern', patternId: 'plasma' },
    { type: 'combo', lookId: 'split-glow' },
    { type: 'combo', lookId: 'missing' },
    { type: 'pattern', patternId: 'missing' },
  ], { savedLooks });

  assert.deepEqual(playlist.map(item => item.id), ['plasma', 'combo-split-glow']);
  assert.deepEqual(playlist.map(item => item.label), ['Plasma', 'Split glow']);
  assert.equal(playlist[1].type, 'combo');
  assert.equal(playlist[1].lookId, 'split-glow');
  assert.equal(playlistContainsCombo(playlist, 'split-glow'), true);
  assert.equal(playlistContainsCombo(playlist, 'missing'), false);
  assert.deepEqual(deriveLegacyPatternCycleIds(playlist), ['plasma']);
});

// ── timed playlist: dwellSeconds default + clamp ─────────────────────────

test('normalizeCardPlaylist defaults dwellSeconds to 30 and clamps to 1..3600', () => {
  const playlist = normalizeCardPlaylist([
    { type: 'pattern', patternId: 'plasma' },
    { type: 'pattern', patternId: 'aurora', dwellSeconds: 90 },
    { type: 'pattern', patternId: 'ember', dwellSeconds: 0 },
    { type: 'pattern', patternId: 'ocean', dwellSeconds: 4000 },
    { type: 'pattern', patternId: 'fire', dwellSeconds: 'not-a-number' },
    { type: 'pattern', patternId: 'scanner', dwellSeconds: -5 },
  ]);
  assert.deepEqual(playlist.map(item => item.dwellSeconds), [30, 90, 1, 3600, 30, 1]);

  // Old entries saved before dwellSeconds existed tolerate the missing field.
  const legacy = normalizeCardPlaylist([{ type: 'pattern', patternId: 'plasma' }]);
  assert.equal(legacy[0].dwellSeconds, 30);
});

// ── timed playlist: playlist-wide fadeMs + enabled default + clamp ───────

test('normalizePlaylistTiming defaults enabled false and fadeMs 1500, and clamps fadeMs 0..10000', () => {
  assert.deepEqual(normalizePlaylistTiming(), { enabled: false, fadeMs: 1500 });
  assert.deepEqual(normalizePlaylistTiming({}), { enabled: false, fadeMs: 1500 });
  assert.deepEqual(normalizePlaylistTiming({ enabled: true, fadeMs: 2200 }), { enabled: true, fadeMs: 2200 });
  assert.deepEqual(normalizePlaylistTiming({ enabled: 'true', fadeMs: -50 }), { enabled: false, fadeMs: 0 });
  assert.deepEqual(normalizePlaylistTiming({ enabled: true, fadeMs: 99999 }), { enabled: true, fadeMs: 10000 });
  assert.deepEqual(normalizePlaylistTiming({ enabled: true, fadeMs: 'nope' }), { enabled: true, fadeMs: 1500 });
});

// ── buildCardPlaylistConfig: the exact /api/config "playlist" block ──────

test('buildCardPlaylistConfig derives entries the same way the dial derives patternCycleIds', () => {
  const savedLooks = [{
    id: 'split-glow',
    label: 'Split glow',
    defaultLook: { patternId: 'aurora' },
    sectionLooks: { outer: { patternId: 'fire' }, inner: { patternId: 'ocean' } },
  }];
  const playlist = [
    { type: 'pattern', patternId: 'plasma', dwellSeconds: 45 },
    { type: 'combo', lookId: 'split-glow', dwellSeconds: 12 },
    { type: 'pattern', patternId: 'aurora', enabled: false, dwellSeconds: 5 },
  ];
  const config = buildCardPlaylistConfig(playlist, savedLooks, { enabled: true, fadeMs: 800 });
  assert.deepEqual(config, {
    enabled: true,
    fadeMs: 800,
    entries: [
      { patternId: 'plasma', dwellSeconds: 45 },
      { patternId: 'combo-split-glow', dwellSeconds: 12 },
    ],
  });
});

test('buildCardPlaylistConfig refuses excess enabled entries without silently dropping them', () => {
  assert.equal(CARD_PLAYLIST_ENTRY_LIMIT, 16);
  const overflowing = Array.from({ length: 20 }, (_, index) => ({
    type: 'pattern',
    patternId: 'plasma',
    id: `entry-${index + 1}`,
    dwellSeconds: 30,
  }));
  assert.throws(() => buildCardPlaylistConfig(overflowing, [], { enabled: true }), /16 entries/);
  assert.equal(overflowing.length, 20);
});

test('buildCardPlaylistConfig defaults to disabled with no entries when no timing is given', () => {
  const config = buildCardPlaylistConfig([{ type: 'pattern', patternId: 'plasma' }]);
  assert.equal(config.enabled, false);
  assert.equal(config.fadeMs, 1500);
  assert.deepEqual(config.entries, [{ patternId: 'plasma', dwellSeconds: 30 }]);
});

test('manual bank retains 19 looks while enabled timed playback refuses overflow',()=>{
 const bank=Array.from({length:19},(_,i)=>({id:`manual-${i}`,type:'pattern',patternId:'fire'}));
 assert.equal(buildCardPlaylistConfig(bank,[],{enabled:false}).entries.length,19);
 assert.throws(()=>buildCardPlaylistConfig(bank,[],{enabled:true}),/16 entries/);
 const overflow=Array.from({length:33},(_,i)=>({...bank[0],id:`manual-${i}`}));
 assert.throws(()=>buildCardPlaylistConfig(overflow,[],{enabled:false}),/32 installed/);
});

// ── per-entry arrangement ────────────────────────────────────────────────

test('groupingId survives normalisation on pattern, combo and sequence entries', () => {
  const savedLooks = [{ id: 'split-glow', label: 'Split glow', defaultLook: { patternId: 'aurora' }, sectionLooks: {} }];
  const sha = 'a'.repeat(64);
  const sequenceAssets = [{ id: 'wave', label: 'Wave', mediaRef: { sha256: sha }, manifest: { lwseqSha256: sha } }];
  const playlist = normalizeCardPlaylist([
    { type: 'pattern', patternId: 'plasma', groupingId: 'g2' },
    { type: 'combo', lookId: 'split-glow', groupingId: 'g_3-x' },
    { type: 'sequence', sequenceAssetId: 'wave', groupingId: 'g2' },
  ], { savedLooks, sequenceAssets });
  assert.deepEqual(playlist.map(item => item.groupingId), ['g2', 'g_3-x', 'g2']);
});

test('groupingId is absent when unset and dropped when invalid', () => {
  const playlist = normalizeCardPlaylist([
    { type: 'pattern', patternId: 'plasma' },
    { type: 'pattern', patternId: 'fire', groupingId: '' },
    { type: 'pattern', patternId: 'ocean', groupingId: 'has space' },
    { type: 'pattern', patternId: 'aurora', groupingId: 'x'.repeat(41) },
    { type: 'pattern', patternId: 'sparkle', groupingId: 7 },
  ]);
  assert.equal(playlist.length, 5);
  for (const item of playlist) assert.equal(Object.hasOwn(item, 'groupingId'), false);
  assert.equal(normalizeCardPlaylist([{ type: 'pattern', patternId: 'plasma', groupingId: 'x'.repeat(40) }])[0].groupingId.length, 40);
});

test('makers pass groupingId through and omit it otherwise', () => {
  const sha = 'b'.repeat(64);
  const asset = { id: 'wave', label: 'Wave', mediaRef: { sha256: sha }, manifest: { lwseqSha256: sha } };
  assert.equal(makePatternPlaylistItem('plasma', { groupingId: 'g2' }).groupingId, 'g2');
  assert.equal(makeComboPlaylistItem({ id: 'split-glow' }, { groupingId: 'g2' }).groupingId, 'g2');
  assert.equal(makeSequencePlaylistItem(asset, { groupingId: 'g2' }).groupingId, 'g2');
  assert.equal(Object.hasOwn(makePatternPlaylistItem('plasma'), 'groupingId'), false);
  assert.equal(Object.hasOwn(makeComboPlaylistItem({ id: 'split-glow' }), 'groupingId'), false);
  assert.equal(Object.hasOwn(makeSequencePlaylistItem(asset), 'groupingId'), false);
  assert.equal(Object.hasOwn(makePatternPlaylistItem('plasma', { groupingId: 'bad id' }), 'groupingId'), false);
});

// ── per-entry tuning ─────────────────────────────────────────────────────

test('tuning survives normalisation on every entry type, clamped and rounded', () => {
  const savedLooks = [{ id: 'split-glow', label: 'Split glow', defaultLook: { patternId: 'aurora' }, sectionLooks: {} }];
  const sha = 'a'.repeat(64);
  const sequenceAssets = [{ id: 'wave', label: 'Wave', mediaRef: { sha256: sha }, manifest: { lwseqSha256: sha } }];
  const playlist = normalizeCardPlaylist([
    { type: 'pattern', patternId: 'plasma', tuning: { speed: 2.456, hueShift: 30.4, brightness: 0.555 } },
    { type: 'combo', lookId: 'split-glow', tuning: { speed: 100, hueShift: -999, brightness: 5 } },
    { type: 'sequence', sequenceAssetId: 'wave', tuning: { speed: 0 } },
  ], { savedLooks, sequenceAssets });
  assert.deepEqual(playlist[0].tuning, { speed: 2.46, hueShift: 30, brightness: 0.56 });
  assert.deepEqual(playlist[1].tuning, { speed: 4, hueShift: -180, brightness: 1 });
  assert.deepEqual(playlist[2].tuning, { speed: 0.25, hueShift: 0, brightness: 1 });
});

test('tuning is absent when unset, neutral or malformed, so old playlists serialise unchanged', () => {
  const playlist = normalizeCardPlaylist([
    { type: 'pattern', patternId: 'plasma' },
    { type: 'pattern', patternId: 'fire', tuning: { speed: 1, hueShift: 0, brightness: 1 } },
    { type: 'pattern', patternId: 'ocean', tuning: 'fast' },
    { type: 'pattern', patternId: 'aurora', tuning: [1, 2] },
    { type: 'pattern', patternId: 'sparkle', tuning: { speed: 'x', hueShift: null } },
  ]);
  for (const item of playlist) assert.equal(Object.hasOwn(item, 'tuning'), false);
  assert.equal(normalizePlaylistTuning(null), null);
});

test('tuning round-trips through the project model', () => {
  const controller = defaultStandaloneController({
    playlist: [{ type: 'pattern', patternId: 'plasma', tuning: { speed: 0.5 } }],
  });
  assert.deepEqual(controller.playlist[0].tuning, { speed: 0.5, hueShift: 0, brightness: 1 });
  const again = defaultStandaloneController(JSON.parse(JSON.stringify(controller)));
  assert.deepEqual(again.playlist[0].tuning, controller.playlist[0].tuning);
});
