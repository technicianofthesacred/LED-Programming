# Patterns workspace inventory

Taken from the running Patterns screen and `lightweaver/src/v3/lw-pattern.jsx` on
30 Nov 2026, before the redesign, and used to check the redesign afterwards.
"Where it is now" names the place in the redesigned screen. Every handler is the
same one as before unless the row says "new".

Layout now, left to right: **the library** (saved looks and patterns), **the piece** (artwork stage with its sections under
it), **tuning** (Tune, Color,
Geometry). On a phone the same parts stack in that order (piece first) with a four-button jump
bar.

## Header

| Control | What it does | Shown when | Where it is now |
|---|---|---|---|
| Artwork name | Names the piece (project name) | Always | New. Leads the header, for example "Tree of Life" |
| "Patterns & Looks" heading | Screen name, focus target after navigation | Always | Same line, after the artwork name |
| Setup journey chip | Next card setup step | No card notice is showing | Header, after the heading |
| Save project to card | Saves the project and current look to the connected card. Label changes: Checking card, Sending, Restarting card, Saved to card, Retry card save, Studio only | Always. Disabled by the install checks | Header right, unchanged |
| Recover lights | Warm white recovery on the card. Becomes the primary button when the card reports lights off | A card is paired | Header right, unchanged |
| Shift colors | Opens the quick color order check | Card ready | Header right, unchanged. On a phone it is inside Card tools, as before |
| Open card page | Opens the card's own page | Always | Header right, unchanged. On a phone inside Card tools, as before |
| Card tools menu | Send split preview, Copy setup, Download setup (plus the two phone items above) | Always. Disabled during a card command or a hardware setup problem | Header right, unchanged |
| Layout changed panel | Lists looks that no longer match the layout, with Update per look and Dismiss | A saved look blocks the card save | Under the header, unchanged |

## The piece

| Control | What it does | Reached by | Where it is now |
|---|---|---|---|
| Studio preview label | Shows what is playing in the preview | Always | Stage toolbar, left |
| On my piece | Switches between the whole artwork and one strip as a ribbon | One press | Stage toolbar |
| Previous / Next LED target | Steps through sections in strip mode | One press | Stage toolbar |
| Preview target select | Whole piece or one named section | One press | Stage toolbar |
| Animated artwork preview | Every section playing its own pattern. The selected section stays bright, the rest dim | Always | The stage. Larger: 260 px or more tall at 1440 by 900 (was 152 px at most) |
| Focus label | Names the focused section | A section is selected in piece mode | Bottom left corner of the stage |
| Preview in Lab | Opens a Lab design that Patterns cannot draw | Color Journey, layered, or Lab-only look | Inside the stage, unchanged |
| Sides: Mirror each other / Play their own | Per-look mirror choice for symmetry sides, with its hint | The layout has symmetry sides | Top of the Sections panel, unchanged |
| All sections row | Selects every section at once. Shows the shared pattern or "Mixed" | One press | First row of Sections |
| Group label | Names a divided strip and counts its sections | The piece has connected sections | New. Left of that group's cells |
| Section cell | Selects that section, flashes it on a ready card, focuses the library. The pattern's colours fill the whole cell, with the section name and pattern name on dark plates over it | One press | Sections panel. One row per group. Ungrouped sections keep the old full-width row with output and LED count |
| Drop a pattern on a section | Applies the dragged pattern to that section only | Drag a pattern card | Any section cell or row, unchanged |
| Reorder grip | Changes display order only. Drag, or Up and Down keys | Drag or keyboard | Right edge of each cell. Numbered on full-width rows, a dotted handle in group cells. Dragging inside a group reorders it. A group sits where its first section sits in the order |
| Selected section line | Group / section, pattern, output, LED count | A section is selected | New. Footer of Sections. It carries the output and LED count that group cells no longer have room for (also in each cell's tooltip) |
| Spans GPIOs note + Open this strip in Layout | Explains a section that crosses outputs and opens Layout | The selected section spans outputs | Under Sections, unchanged |
| Card holds line | What the card currently holds per section | The card differs from the project | Footer of Sections, unchanged |
| Edit layout / Divide in Layout / Back to Layout | Handoff to Layout draw mode. Label depends on section count and on arriving from Layout | One press | Footer of Sections, unchanged |
| Copy to rest of (group) | Copies the selected section's settings to the other sections of its group | A section inside a group is selected | New. Footer of Sections. Uses the same write and the same Undo copy as the next row |
| Copy settings to sections… | Opens a checklist of sections, then Copy settings or Cancel | A section is selected and there is more than one | Footer of Sections, unchanged |
| Card was changed elsewhere | Open the card's version / Save mine anyway | Stale card conflict | Under the piece, compact band |
| Look loss guard | Keep the card's looks / Replace anyway, then the outcome line | A save would remove looks from the card | Under the piece, compact band |
| Tap not sent notice | Says why a tap did not reach the card, with its one recovery action | A pattern tap is refused | Under the piece, compact band |

## The library

| Control | What it does | Reached by | Where it is now |
|---|---|---|---|
| Patterns / Project stacks tabs | Switch between patterns and this project's saved looks, with the look count | One press | Top of the library, unchanged |
| + New look / Resume new draft | Starts or resumes a new look draft and opens the editor | One press | Top right of the library, unchanged |
| Back to look | Returns from Patterns to the open look editor | A look editor is open | Top of Patterns tab, unchanged |
| Search looks | Filters saved looks by name | Project stacks tab | Top of the shelf |
| Saved look card: select | Makes that look the current one | Press the card or its name | Looks shelf. The card now draws the artwork in that look's colours, with the per-section colour ribbon under the name |
| Saved look card: Preview | Shows the look on the whole piece | One press | On the card, unchanged |
| Saved look card: Edit | Opens the look editor | One press | On the card, unchanged |
| Saved look card: Playlist | Adds the look to the playlist, or shows that it is already there | One press | On the card, unchanged |
| Saved look card: Use on (section) | The selected section takes its settings from that look. Every other section keeps its own | A section is selected | New. First button on the card. Nothing is saved until the look is saved |
| Saved look card: warnings and Update | Unsupported pattern warning, and the section repair with Update | The look needs repair | On the card, unchanged |
| Look editor: name | Names the look | Editor open | Top of the library column, above the shelf |
| Look editor: Save look in project / Update look in project / Open in Lab | Saves the look in the project | Editor open | Editor, unchanged |
| Look editor: Close | Closes the editor and keeps the draft | Editor open | Editor, unchanged |
| Look editor: status, Retry project save | Draft in this browser, Unsaved look changes, Saved in project, errors | Editor open | Editor, unchanged |
| Look editor: Save look & add to playlist / Playlist · n entries | Saves and adds, or links to the playlist screen | Editor open | Editor, unchanged |
| Look editor: section summary | Each section and its pattern. Pressing one selects it for editing | Editor open | Editor, unchanged |
| Look editor: Save as new look / Duplicate in Lab, Duplicate, Revert, Rename, Delete look | Look actions | Editing a saved look | Editor, unchanged |
| Undo copy, Undo delete | Undo the last copy or delete | After that action | Editor, unchanged |
| Editing scope line | Says which section a pattern choice will change | Patterns tab | Top of Patterns tab |
| Done choosing | Returns focus to the section you came from. Escape does the same | You came from a section | Scope line, unchanged |
| Apply to all sections | Every section takes the selected section's look | A section is selected | Scope line, unchanged |
| Preview status | Previewing in Studio, Sending, sent, and so on | Patterns tab | Scope line, right |
| Playlist count | How many entries are in the playlist | Patterns tab | Second row |
| Beads / Gradient | Swatch style | One press | Second row, unchanged |
| Horizontal / Square | Tile shape | One press | Second row, unchanged |
| Search patterns | Filters patterns | Patterns tab | Third row, full width |
| Category chips | All, Calm, Water, Warm, Spark, Motion, Electric | One press | Fourth row. They now wrap instead of scrolling sideways |
| Shown count | "24 of 133 shown" | Patterns tab | Right of the chips |
| Pattern card | Applies the pattern to the selected section or to all. Draggable onto a section | One press, or drag | Card grid. Columns follow the column width |
| Saved mix card and its summary | A saved look listed among patterns, with its section summary | The project has saved looks | Card grid, unchanged |
| Playlist star on a card | Adds or removes that pattern from the playlist | One press | On the card, unchanged |
| Show n more / Show all | Loads more patterns. Scrolling also loads more | More patterns exist | Under the grid, unchanged |

## Tuning

| Control | What it does | Where it is now |
|---|---|---|
| Tune header | Names the section and pattern being tuned | Top of the right column |
| Hue slider and hidden colour picker | Custom hue | Tune, unchanged |
| Saturation, Brightness, Speed | Look tuning for the selected target | Tune, unchanged |
| Sculpt in Lab | Opens the look in Pattern Lab | Tune, unchanged |
| Reset | Returns tuning to defaults | Color, unchanged |
| Palette and pattern name | Shows the tuned palette | Color, unchanged |
| Advanced: Breathe, Drift, Lower, Upper, Cycle, Hue shift | Extra colour motion | Color. Still the existing disclosure. See "Not changed" below |
| Geometry: Original, Fold, Mandala, Kaleido | Symmetry for the look | Geometry, unchanged |
| Geometry preview, Petals, Slices, Rotate, Fit to my piece, drag the centre dot | Symmetry settings | Geometry, shown when a geometry is on |
| Colour swatches | One-press hue picks | Geometry panel, unchanged |

## Handoffs to other screens

Layout (Edit layout, Divide in Layout, Back to Layout, Open this strip in
Layout), Pattern Lab (Sculpt in Lab, Preview in Lab, Open in Lab, Duplicate in
Lab), Playlist (Playlist · n entries), the card page (Open card page), and the
card setup flow (setup chip, notice actions). All unchanged.

## What was consolidated, and where each action lives

1. **Flat section list became grouped cells.** Each divided strip is one row of
   cells under its name. Selecting, dropping a pattern, and reordering work on a
   cell exactly as they did on a row.
2. **Output and LED count for grouped sections moved to the selected-section
   line** at the foot of Sections, and to each cell's tooltip. Ungrouped rows
   still show them inline.
3. **Category chips wrap** instead of scrolling sideways.
4. **Card notices are one compact band** under the piece. Same words, same
   single action.
5. **The look editor opens at the top of the library column**, beside the
   artwork, instead of between the sections and the library.

## New, and removable on request

- Use on (section) on saved look cards.
- Copy to rest of (group).
- Artwork name in the header, group labels, selected-section line.
- Phone jump bar: Artwork, Sections, Library, Tune.

## Not changed, on purpose

- The Advanced disclosure in Color is the one fold left on the screen. Opening
  it by default changes what an existing check expects, so it is a question for
  Adrian rather than a silent change.
- Saved look card buttons stay at their existing height on phones.
- The "That tap was not sent to the card" refusal is unchanged for any card
  Studio knows. With no card known at all it no longer appears: the tap stays a
  Studio preview and the status says "Previewing in Studio" (Adrian, 30 Nov 2026).

## Limits found

- The card accepts 12 sections. Tree of Life (16) and Lotus Field (39) can be
  designed in Studio but would be refused at save to card until the piece is
  grouped down or the limit is raised.
