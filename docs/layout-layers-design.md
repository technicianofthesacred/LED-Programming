# Layout layers: the model and the panels

Adrian's design, 30 Nov 2026. This is the contract for the Studio Layers panel,
the Studio preview, and later the card. Code: `lightweaver/src/lib/groupings.js`.

## What the owner sees

Layout's right side works like Adobe Illustrator: a **Layers** panel with real
nesting, and above it a **Pattern** panel whose swatches are patterns.

- **Strips are the physical truth.** Each layer of the imported vector file is
  on its own GPIO, and each GPIO has its own colour. A strip has a pixel count,
  a flip (the wiring runs the other way) and can be split in two. These are
  facts about the strip. They are the same in every grouping and are NOT stored
  in the model below.
- **Layers hold strips and other layers**, to any depth, like Illustrator. A
  layer opens and closes with its arrow, hides with its eye, and can be
  selected, renamed, dragged anywhere, and deleted.
- **The order listed is the order it plays.** A layer plays as one line through
  everything inside it, top to bottom, sublayers included.
- **A piece has several groupings** (like Photoshop layer comps). One is shown
  and played at a time. Each has a name the owner types.
- **Mirror is a group layer.** A layer carrying the Mirror effect holds the
  sides of a symmetrical piece: the first layer inside plays the pattern and
  every later layer copies it, on whatever pins its strips use. Underneath, a
  copy still stores a plain link (`mirrorOf`), which is what the card and the
  preview read. See "Mirror group" below.
- **Any layer can take its own pattern.** A layer with no pattern of its own
  plays as part of its parent.
- All arranging happens in Studio. The card only plays what it is given.

## The record

```js
{ version: 2, activeId: 'g1',
  groupings: [{ id: 'g1', name: 'Whole tree', seeded: true,
    layers: [Layer] }] }

Layer = { id: 'l1', name: 'Canopy',
          mirrorOf: null | 'l3',          // another layer's id in this grouping
          look: null | { patternId, speed, brightness, hueShift },
          children: [Layer | StripRef] }
StripRef = { stripId: 'strip-4' }
```

- The root of a grouping holds layers only. A strip is always inside a layer or
  it is **unsorted**: every project strip that appears nowhere in the grouping.
  Unsorted strips play on their own, exactly as they do without groupings, and
  are listed in wire order. They are not stored.
- A strip appears at most once in a grouping. Layer ids are unique across the
  whole record.
- `seeded` records that the grouping was once filled from the artwork, so
  emptying it by hand does not refill it.
- Which layers are open in the panel is not part of the record.
- Hidden is not part of the record: the eye uses Layout's existing per-strip
  hidden flag.

## How it plays

1. **Players.** Walk each root layer. A root layer is a player. A nested layer
   is a player if it has its own `look`. A layer that mirrors another is never
   a player.
2. **A player's line** is every strip inside it, depth first in listed order,
   skipping strips that belong to a nested player or to a nested mirror layer.
   The pattern runs along the line from its first pixel to its last, crossing
   from one strip into the next.
3. **A player's pattern** is its `look`. A root layer with no look plays the
   pattern its first strip already has.
4. **A mirror layer's line** is every strip inside it, depth first. Position
   `k` of that line shows what position `mirrorSource(k, length, sourceLength)`
   of the source layer's line shows, where the source layer's line is every
   strip inside the source, depth first: first with first, last with last, in
   step between. `mirrorSource(k, n, m) = round(k * (m - 1) / (n - 1))`, and 0
   when either length is 1.
5. **Mirror rules.** The source must be in the same grouping, must not be the
   layer itself, an ancestor or a descendant of it, and must not be (or be
   inside) a mirror layer. A link that breaks these is dropped on read.
6. **An empty player or mirror** plays nothing.

## The compiled map (what a card would be given)

`compileGroupingMap(grouping, strips)` returns:

```js
{ groupingId,
  players: [{ layerId, name, look, runs: [{ stripId, count }], length }],
  mirrors: [{ layerId, name, ofLayerId, runs, length, sourceRuns, sourceLength }],
  unsorted: [stripId] }
```

`runs` is the line as strips with their pixel counts, in play order. That is
the whole lookup table: position k is found by walking the runs.

## Not in this build

- Choosing a different arrangement per playlist entry. The card plays the
  ACTIVE arrangement for every look (see "How it plays on the card").
- The Mapper way of playing (patterns by pixel position on the artwork). It
  stays as it is and gets its own build.

## Added 30 Nov 2026, after the first review

- **Effect on/off.** A layer keeps its `look` but can carry `lookOn: false`
  (the key exists only when off). Off, the layer is not a player: its parent
  plays it again. On brings its own pattern back, settings intact. Like hiding
  a layer effect in Photoshop. `setLayerLookOn`, `playsOwnLook`.
- **Duplicate layer.** `duplicateLayer(state, gid, layerId, { mirror })` copies
  a layer's structure (sublayers, names, patterns) right after it, with no
  strips, because a strip is a real piece of LED and sits in one layer only.
  With `mirror`, the copy mirrors the original. Duplicating a whole stack with
  its strips is a new grouping (`addGrouping`).
- **Layer Options** (double-click a row, not its name): name, colour (the GPIO),
  show, mirrors, pattern with speed, brightness and hue; for a strip also
  pixels, flip and split. A pattern change applies to this layer only unless
  the owner picks "All N" layers using that pattern.

## Added: a strip can take its own pattern

- A grouping also holds `stripLooks: { [stripId]: look }`, always present (empty when none). It works for a strip in a layer and for one in no layer.
- `setStripLook(state, gid, stripId, look | null)` sets or clears; an invalid look returns the same state. `stripLookOf(grouping, stripId)` reads it.
- A strip inside a layer with its own look is its own player. It is left out of every enclosing player's line, like a nested layer with its own look.
- Inside a mirror layer (directly or deeper) a strip's own look is ignored: the mirror shows its source.
- A mirror's source line is unchanged: every strip inside the source, so the mirror copies whatever those pixels show, including a strip playing its own look.
- `groupingLines` gains `strips: [{ stripId, look, placed }]`; `placed` is false for a strip in `stripLooks` that sits in no layer.
- `compileGroupingMap` gains `stripPlayers: [{ stripId, look, count }]`. A strip with a look and no layer is in both `unsorted` and `stripPlayers`.
- The preview draws each such strip as its own `strip:<id>` segment with the look applied like a layer's, and mirror echoes can point into it.
- Splitting a strip gives the new half the same look. A new grouping copies `stripLooks`.

## Added: patterns are global swatches (record version 3)

- A pattern's speed, brightness and hue belong to a SWATCH, like a global swatch in Illustrator. A layer or strip look is only `{ swatchId }`.
- Record: `{ version: 3, activeId, swatches: { [id]: { patternId, name?, speed, brightness, hueShift } }, groupings }`. Defaults are speed 1, brightness 1, hue 0.
- Built-in swatches are implicit: every pattern id is a swatch id. `swatches[patternId]` exists only while the owner has changed that built-in, and it is removed when the settings return to the defaults.
- Custom swatches have ids `s1`, `s2`, ... and a name. Each is a named variant of one `patternId`.
- The rule: edit a swatch and every layer and strip using it changes, in every grouping. Duplicate a swatch to make an independent variant, then point layers at the copy.
- API: `swatchOf`, `customSwatches`, `updateSwatch`, `duplicateSwatch`, `removeSwatch` (users fall back to the built-in), `swatchUsage`, `resolveLook`, `resolveGrouping`, `resolvedActiveGrouping`.
- `compileGroupingMap`, `groupingLines` and the preview read full values, so they are given a RESOLVED grouping. An unresolved look is read as its swatch id with default settings.
- Version 2 records move over on load: default settings point at the built-in; the first different settings become its override; further different settings become custom swatches named "<pattern> 2", "<pattern> 3". A pattern whose defaults are also in use never gets an override, so no layer changes how it plays.
- A look that names a custom swatch that does not exist is dropped. A record holding only a swatch override still counts as a choice and is saved.

## Added: a mirror has a direction

- A mirror layer may carry `mirrorFlip: true` (the key exists only when true, and only on a layer with a valid `mirrorOf`). `setLayerMirror(..., { flip })` and `setLayerMirrorFlip` set it.
- Index rule: with the flag, position `k` of the mirror's line shows what position `mirrorSource(n - 1 - k, n, m)` of the source line shows. Without it, the rule above is unchanged. `compileGroupingMap` and `groupingLines` give each mirror a `flip` boolean, and the preview echoes follow it.
- Why: two strips drawn left to right on opposite sides of a wall, linked first with first, run the same way across the wall. That is a copy. A reflection runs outward from the middle on both sides, or inward on both.
- Automatic rule (`lib/mirrorDirection.js`): take the axis halfway between the two lines' centres, reflect the source's first-to-last direction across it, and flip the mirror when its own first-to-last direction runs against that reflection. Anything that cannot be judged (a line under 2 pixels, equal centres, perpendicular lines) is not flipped.
- Studio applies the rule when the owner links two layers in the panel (the Mirror button, or Layer Options), in the same undo step as the link. Layer Options also has a Reverse checkbox to change it by hand.
- A strip's own Reverse (its flip) stays a wiring fact about the strip. The mirror flag only changes how the mirror layer reads its source line.

## Added: mirror halves

- Right-click a layer, or select one layer and press the footer button (it then reads Mirror halves). One press, one undo step.
- The layer's strips are split by the middle of their bounding box: left and right of a vertical line, else top and bottom of a horizontal one. A strip on the line stays where it is.
- Two new sublayers (Left and Right, or Top and Bottom) take the place of the first strip moved. The second mirrors the first.
- The direction is set by the same rule as the Mirror button (`lib/mirrorDirection.js`), so a reflection runs outward or inward on both sides.
- Not offered for a layer that is a mirror, sits inside one, is locked, or whose strips do not fall into two sides.
- Code: `lib/mirrorHalves.js` (`splitHalves`) and `mirrorLayerHalves` in `lib/groupings.js`.

## Mirror group

A Mirror group is a layer with `effect: 'mirror'` (the key exists only then).
It is a structural layer that keeps the stored links in step. Nothing that
plays (`groupingLines`, `compileGroupingMap`, the preview, the card compile)
reads the group: they still read `mirrorOf` and `mirrorFlip` on the copies.

- **Sides.** Its child layers are its sides. The first child layer is the
  source and plays the pattern; each later child layer is a copy
  (`mirrorOf` = the source's id). 2-way is two sides, 4-way is four. Each side
  holds its own strips, so the sides can be on any GPIOs. Strips never sit
  directly in the group; a new side layer holds them.
- **Pairing by order.** When the source and a copy side each hold only layers,
  the same number of them (two or more), the copy pairs layer by layer in
  listed order: its first layer copies the source's first layer, and so on,
  each with its own direction. The copy side itself then carries no link. Any
  other copy side copies the whole source as one line, stretched. So for a
  symmetric piece: put the left layers in one side and the right layers in the
  other, in the same order, and Mirror the two sides. A layer moved out of its
  Mirror group stops copying.
- **`syncMirrorGroups(layers)`** keeps the links right after every change
  (`withGrouping`) and on read (`normalizeGroupings`): the source loses any link
  of its own, every other side is linked to the source, a look on the group
  moves to the source, and a copy already linked to the source keeps its
  direction. It returns the same array when nothing changes. Reordering the
  sides therefore changes which one plays.
- **Direction.** A side that is newly linked has no direction yet. The panel
  works it out with `lib/mirrorDirection.js` through `refreshMirrorFlips`, in the
  same undo step, and each copy has an arrow to reverse it by hand.
- **Patterns.** `setLayerLook` on a Mirror group, or on a copy inside one,
  stores the look on the source side.
- **Making one.** `addMirrorGroup` wraps layers (as they are) and strips (each
  as its own side) where the first one was; with nothing it adds an empty group.
  `mirrorLayerHalves` makes the layer itself the group when the two halves are
  all it holds, else wraps them in a group named after the layer.
  `removeMirrorEffect` takes the effect off; the sides stay as ordinary layers.
- **Old records.** A link made before groups existed (a layer and its copies
  side by side) is wrapped in a group when the record is read, keeping its
  direction. A source with no pattern of its own hands its id to the group, so
  the card's zone ids do not change. A link between layers that are not siblings
  stays as a plain link and still works; Layer Options shows its Mirrors choice
  only for those.

## How it plays on the card

Added 30 Nov 2026; zone sets 1 Dec 2026. Code: `lightweaver/src/lib/cardArrangement.js` (Studio),
`firmware/lightweaver-controller/src/LightweaverZoneSymmetry.h` (card). The card
holds one live set of zones (set 0) and, on firmware with `lookZoneSets`, up to
three more. Set 0 is the arrangement the first enabled playlist entry plays on
(what shows at power-on); otherwise the one open in Layout. When enabled entries
name more than one arrangement and the card reports `lookZoneSets`, every other
arrangement becomes a zone set and each look names the set it plays on (see
"Zone sets" below). On an older card, entries naming a different arrangement play
on set 0's. Studio works out every line and mirror; the card only plays card zones.

- **A player is one card zone.** Its ranges are its line's strips, in listed
  order, each strip in the order it already played, neighbouring ranges joined.
  More than one range makes it `continuous`, so the pattern runs from one strip
  into the next. The card's pixel space runs through every GPIO in turn, so a
  line can cross GPIOs. A strip with its own look is its own zone too.
- **A player's look** is its own swatch (pattern, speed, brightness, hue; the
  hue 0..255 becomes the card's -128..128). A root layer with no look plays the
  section look of its first strip, as the preview does.
- **A mirror is a zone with `mirrorOf`.** The card copies its source's pixels
  stretched to the mirror's length with the same rule as `mirrorSource`
  (`lwMirrorSourceIndex`). A layer's `mirrorFlip` becomes the zone's `mirrorFlip`, and the card reads position `k` from stretched index `n - 1 - k`, which is the preview's flipped rule. When one player zone draws the whole
  source line, `mirrorOf` names it, and any card with `symmetrySides`
  (firmware 1.2.0+) plays it. When several zones draw it (the source has a
  sublayer or a strip with its own look), Studio adds one more zone with
  `sourceOnly: true`: it draws nothing, and its ranges only name the source
  line's pixels for the mirror to read. That needs `layerArrangements`
  (firmware 1.2.16+); Studio refuses to install it on an older card, before
  anything is written ("Update this card to play this arrangement ...").
- **Order.** Players, then strips in no layer, then mirrors (a mirror whose
  source contains another mirror's strips comes after it, because the card
  copies in zone order), then source-only lines.
- **Strips in no layer** keep the zone they had, less any strip that moved into
  a layer.
- **Looks.** A plain playlist look still sets one pattern on every part and
  keeps the arrangement's mirrors. A saved stack (one look per section) is laid
  over the arrangement: a layer with its own look keeps it, every other part
  takes the stack's look for the section of its first strip. A project with
  layer looks and no autoplay playlist starts on a combined startup look, so
  the layer looks are what the card shows after a power cycle.
- **Limits.** A card plays 12 zones of up to 6 ranges each. An arrangement
  that needs more stops the save with a sentence saying which, and nothing is
  written.
- **Where it travels.** The record rides on the compiled wiring
  (`compileWiring({ ..., groupings })`), so every install path, and every path
  that recognises an installed project by rebuilding its config, builds the
  same zones.
- **Not on the card:** the record itself. Adopting a card's project into a
  blank Studio brings back its strips, not its layers.

### Zone sets (a playlist over several arrangements)

- **Wire shape.** Top-level `zoneSets`: up to 3 arrays of zones, each with `id`,
  `r` (flat start,count pairs, 1 to 6 pairs), and only when set: `continuous`,
  `mirrorOf`, `mirrorFlip` (present only when true), `sourceOnly`, `label` (the id
  when absent). `looks[].zoneSet` is absent or 0 for `zones[]`, k for
  `zoneSets[k - 1]`. Studio's in-memory config keeps `ranges` objects; the storage
  payload (`cardStoragePayload.js`) writes `r`.
- **Looks on a set carry appearance only.** No `mirrorOf`; mirror and source-only
  zones are not listed, the set holds them. A plain (one-pattern) look on a set
  carries just `zoneSet`.
- **When Studio emits them.** `cardCapabilities.lookZoneSets >= 1` AND enabled,
  non-recording entries name more than one arrangement. Anything else builds the
  config byte for byte as before. Entries sharing an arrangement share a set, and
  so do arrangements whose zones come out identical. A fifth arrangement stops the
  save (`arrangement-set-limit`): "use fewer arrangements across the playlist
  entries". Never combined with Kaleidoscope points or a provisional project.
  Studio learns the capability from the card's evidence (`prepareCardDeployment`
  takes `cardEvidence.capabilities`); an older card is refused a config that has
  sets (`assertCardSymmetrySupport`).
- **The wall check** (`lib/wallCheck.js`) reads `/api/status`, `/api/zones`,
  `GET /api/frame` (capability `frameReadback`): the card's zones must equal
  Studio's compile for the zone set the frame header reports (exact), every mirror
  zone's pixels must equal its source's under the `mirrorSource` rule with flip
  (exact), and, for a static look, a zone's mean colour within a tolerance. A
  frame read mid-fade, while streaming, while a recording plays, or after the look
  changed is read again (three tries). The result is one sentence. The frame is
  the logical pixels after mirrors and before brightness, gamma, colour order and
  power limit. Header (20 bytes, little-endian): `LWF1`, flags (1 streaming,
  2 blackout, 4 sequence, 8 mid-fade), look index, zone set, fade scale, uint16
  total pixels, uint16 start, uint16 count, uint32 millis, uint16 frame counter;
  then count*3 RGB. No button in Studio runs it yet.


## Comps (an arrangement played from the playlist, by reference)

Added 3 Dec 2026. Owner: "the two sections need to reflect each other, the
pattern and the pattern in the playout. When one is tuned, can it be saved in
Layout as a comp and show in Patterns?"

A **comp** is an arrangement, not a copy of one. The one source of truth is the
arrangement record (`layout.groupings`: layers' `look: { swatchId }`,
`stripLooks`, the global `swatches`). Layout, Patterns and the card save all
read it, so tuning in either screen is tuning in both.

- **Playlist entry.** `{ id: 'comp-<groupingId>', type: 'comp', groupingId,
  label, enabled, dwellSeconds, createdAt }`. No `lookId`, no `sectionLooks`.
  `standaloneController.looks` is untouched. `normalizeCardPlaylist` takes the
  known arrangement ids and drops a comp whose arrangement is gone; deleting an
  arrangement also removes its comps (`repointPlaylistArrangement`), and a
  rename relabels them (`renamePlaylistComps`).
- **Card compile, no firmware change.** `buildRuntimeLooksFromPlaylist` turns a
  comp into an ordinary card look, `mode: 'combo'`, whose `zones` are the
  arrangement's own zone looks (`compLookZones`, the same zones the "Current
  sections" startup look uses). A comp on another geometry than set 0 takes a
  zone set through `arrangementCardZoneSets` (`groupingId` on the entry is what
  that planner already reads). Two comps of one arrangement share its geometry.
  Without `lookZoneSets` on the card, a comp on a different geometry stops the
  save with a sentence. The existing limits (16 timed entries, 32 looks, 12
  parts, 3 sets) and their sentences apply unchanged.
- **Layout.** One icon at the end of the arrangement tabs opens two items:
  "Add to playlist" (ticked when present; pressing it again removes the comp)
  and "Save a copy as..." (a name, then `addGrouping`: a separate arrangement
  that starts as a copy).
- **Patterns.** In the Project stacks tab, a chip per arrangement that asks for
  something on the card. Selecting one previews it with
  `applyGroupingToPreviewSegments`, the function Layout uses. Under the open
  chip, a row per layer or strip that plays its own pattern: a pattern picker
  (`setLayerLook` / `setStripLook`) and Tune sliders (`updateSwatch`, shared by
  everything that plays that pattern, as in Layout).
- **Playlist.** A comp row shows the arrangement's name and a Comp tag, and has
  no arrangement dropdown. "Live" opens the arrangement in Layout.
- **No migration.** A project without comps posts a byte-identical config
  (`tests/fixtures/no-comp-config-golden.json`, `src/lib/cardComp.test.js`).
  One deliberate fix rode along: when the playlist names the arrangement, its
  swatches are now resolved, so a swatch's own speed, brightness and hue reach
  the card (before, only the defaults did).

Known limits. Zone ids come from layer ids, so two arrangements made by "Save a
copy as..." are two geometries even when they look alike, and each takes a card
zone set (a card holds three beyond the live one). Merging copies with equal
structure into one set needs the look zone ids remapped by position; not done.
An older Studio build that opens a project with comps drops the `type: 'comp'`
entries when it normalises the playlist, because it does not know the type.
