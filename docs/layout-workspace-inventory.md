# Layout workspace inventory

Taken from the running Layout screen and its source on 30 Nov 2026, before the
redesign, and used to check the redesign afterwards. Sources:
`lightweaver/src/components/LayoutScreen.jsx`,
`layout/modes/DrawModePanel.jsx`, `layout/modes/WirePlanTools.jsx`,
`layout/canvas/LayoutCanvas.jsx`, `layout/hooks/useLayoutCanvasInteraction.js`
and `layout/wire/*`.

Ordered by what matters most: organising sections, then wiring, then drawing.
"Where it is now" says where the control lives in the redesign. "Unchanged"
means the same control in the same place, with the same handler. Every row
marked "new" is an addition; nothing has been removed.

Layout today: a toolbar across the top, the artwork canvas, a Sections board
under the canvas (new), and the inspector on the right. On a phone the
inspector is a bottom sheet.

## 1. Organising sections (grouping, naming, ordering)

| Control | What it does | Reached by | Where it is now |
|---|---|---|---|
| Sections board | Every section of the piece as a cell, gathered under its group, in the same order and with the same names Patterns shows. A cell is tinted with its output's colour and shows its pin and LED count | Always, when the piece has two or more strips | New. Under the canvas |
| Select a section | Selects that strip on the canvas and opens its settings in the inspector. Shift, Cmd or Ctrl click adds to the selection | One press on a cell | New, on the board. Clicking a strip on the canvas or a row in the inspector still does the same |
| Reorder a section | Changes the order sections are shown in, here and in Patterns. Does not change wiring | Drag a cell, or Alt + arrow keys | New, on the board. Patterns keeps its own drag and arrow keys, now writing the same order |
| Reorder a group | Moves a whole group | Drag the group name, or Alt + arrow keys on it | New |
| New group | Gathers standalone sections under one name. A group only labels and collects; each section keeps its own pattern | Select sections, press New group. Or drag a section onto New group | New |
| Add to a group / take out of a group | Moves a standalone section into a named group, or back out | Drag a cell onto a group name or between its cells. Drag it beside a section that stands alone to take it out | New |
| Ungroup | Lets a named group's sections stand alone again | Select a section in the group, press Ungroup | New |
| Rename a section | Renames the strip. The section's name in Patterns, the playlist and on the card now follows (before, Patterns kept the old name) | Double-click a cell, or F2. In the inspector: double-click the name, or the pencil on the selected row | Board is new. Inspector rename unchanged |
| Rename a group | Renames a group you made, or a divided strip's name | Double-click the group name, or F2 | New. A divided strip could not be renamed after dividing before |
| Divided strip rule | The sections of one divided strip stay together. They reorder among themselves and cannot be traded with other groups, because they are one physical strip | Automatic | New rule on the board. Matches Patterns |
| "N strips selected" tray | Lists the selected strips with a name field | Select two or more strips | Inspector top, unchanged |
| Group (G) | Joins the selected strips into one strip group, which then plays as ONE section with one pattern | Tray button, or G | Unchanged. Its name now collides with the board's groups; proposed relabel "Play as one section" (label only) |
| Combine into one strip (M) | Merges the selected strips into a single composite strip | Tray button, or M | Unchanged |
| Hide / show a strip | Hides the strip on the canvas | Eye on its inspector row, or H | Unchanged. A hidden strip's cell is dimmed on the board |
| Symmetry: Off, 2 sides, 4 sides | Says the piece is symmetrical and which strips form each side | Inspector, Symmetry row | Unchanged |
| Symmetry guess and problems | "Looks like N sides" note and a list of what stops a symmetry from holding | Automatic | Unchanged |
| Side groups | With symmetry on, the inspector lists strips by side in flow order, plus "On its own" | Automatic | Unchanged |
| Move a strip between sides, or within a side | Sets which side it plays with and its place in the flow | Drag the row, "Plays with" select or buttons, Move up, Move down | Unchanged |
| Flip (sides) | Turns the mirrored sides over: mirror image or same direction | Side heading | Unchanged |
| Divide into sections | Splits one strip into N connected sections, with an editable LED count per section | Selected strip panel | Unchanged |
| Add split / Merge with next | Adds one more split inside a connected part, or rejoins it with the next part | Connected part actions | Unchanged |
| Detach sections | Releases a divided strip's sections from each other | Shown when a connected strip's geometry no longer lines up | Unchanged |
| Separate at existing run boundaries | Turns a strip already split across wiring runs into named sections | Selected strip panel, when split across runs | Unchanged |
| Duplicate strip, Remove strip | As named. Remove is disabled for a connected part until merged | More actions, or Delete key | Unchanged |

## 2. Wiring and channel assignment

| Control | What it does | Reached by | Where it is now |
|---|---|---|---|
| GPIO group heading | Names the output pin and its inventory ("16 sections · Wiring needs review") | Automatic, per output | Inspector, unchanged |
| Change pin | Moves one strip to another output. Ready pins are listed first, unavailable ones marked with the reason | Pin button on the row, then the select in the strip panel | Unchanged |
| All parts GPIO | Moves every part of a divided strip to one output | Divided strip header | Unchanged |
| Reel density (divided strip) | Sets LEDs per metre for the whole divided strip | Divided strip header | Unchanged |
| Wire order | The physical order strips sit on the data line | Drag an inspector row. Or More actions: Move up the wire, Move down the wire | Unchanged. This is separate from the board's display order |
| Data route readout | "Data wiring needs review", or the run and pin for the selected strip | Selected strip panel | Unchanged |
| Reverse data | Swaps which end of the strip is fed | Selected strip panel | Unchanged |
| Flip IN and OUT (SVG strips) | Same swap, on strips made from artwork | Row icon | Unchanged |
| Set first light | Pick the first LED on the canvas | Selected strip panel, then click an LED. Escape cancels | Unchanged |
| Seam handle | Drag the first-light marker along the strip | Canvas | Unchanged |
| Count LEDs | Opens strip discovery to count on the real strip | Selected strip panel | Unchanged |
| Legacy GPIO confirm | Asks before keeping an older pin choice | Shown when a project carries one | Unchanged |
| "Shared by N SVG layers" notice | Warns that one pin drives several artwork layers | Automatic | Unchanged |
| Specs | Opens the specs panel in place of the inspector. Shows a dot when something needs attention | Inspector header | Unchanged |
| Selected strip specs | Pitch, emission, first light, chipset | Specs panel | Unchanged |
| Change project chipset | Jumps to the chipset setting | Specs panel | Unchanged |
| Wiring evidence, Scan pins | What the card has confirmed, and a rescan | Specs panel | Unchanged |
| Unlock wiring | Reopens a verified plan for editing | Specs panel, when locked | Unchanged |
| Output, Planned pin | Moves a whole output to another pin | Specs panel | Unchanged |
| Advanced installation tools | Pin map, assembly map | Specs panel | Unchanged |
| Advanced mapping | Split a strip on the canvas, add a cable jump, add skipped LEDs, move or merge or delete a split, custom source range, run direction policy | Specs panel | Unchanged |
| Hardware and power | Physical control pins, power supply amps, milliamps per LED | Specs panel | Unchanged |
| Build summary | Runs, totals, current draw, supply, and the per-strip table | Specs panel | Unchanged |
| Wiring sheet | Printable wiring sheet | Installer setup | Unchanged |
| Find my LED wire, Check colors, LED check | Guided tests on a connected card | Specs panel and Save flow | Unchanged. They write to a card only when you start them |
| Save to card | Opens the check and install flow for the connected card | Inspector header | Unchanged |
| Installation info (i) | Says whether this change needs a light test or only a restart | Beside Save to card | Unchanged |
| Refresh rate warning | Warns under 30 fps and says how to fix it | Automatic | Unchanged |
| Total LEDs | Sets the project total and distributes it by path length | Inspector footer | Unchanged |
| Mapping details | The compiled address map per output | Inspector footer | Unchanged |

## 3. Drawing strips

| Control | What it does | Reached by | Where it is now |
|---|---|---|---|
| Import SVG | Loads artwork to map strips onto. Also accepts a dropped file | Toolbar, or drag a file onto the canvas | Unchanged |
| Draw (D) | Draw a strip path point by point. Enter finishes, Backspace removes the last point, Escape cancels | Toolbar | Unchanged |
| Drawing mode panel | Name, LED count, live length readout for the path being drawn | While drawing | Unchanged |
| Shapes | New strip from a shape: line, ring and others, or free draw, with LEDs, size, pin and density | Toolbar | Unchanged |
| Starter shapes | The same chooser on an empty project, with a ghost preview on the canvas | Empty project | Unchanged |
| Mapper | Opens the standalone path mapper | Toolbar | Unchanged |
| Artwork layers | Lists the imported artwork's layers and paths: show, hide, expand, rename, delete, select strip | Inspector, after an import | Unchanged |
| + All (A) | Creates strips from every layer | Artwork layers | Unchanged |
| Path selection tray | From selected paths: one composite strip, separate strips, separate strips in a group, or group the artwork paths only | Select paths on the canvas | Unchanged |
| Create strip from artwork | Makes a strip from the selected layer with a chosen LED count | Select a layer | Unchanged |
| LEDs | The selected strip's LED count, with steppers | Selected strip panel | Unchanged |
| Length | The strip's length in metres, with shrink and grow by 10 percent | Selected strip panel | Unchanged |
| LEDs per metre | 30, 60, 96 or 144 | Selected strip panel | Unchanged |
| Flip path | Reverses the drawn path | More actions | Unchanged |
| Reflection points (Kaleidoscope) | Point count, start, fine-tune per point, remove point, live preview on a card, save and close | More actions | Unchanged |
| Move a strip | Drag it on the canvas, or arrow keys (Shift for bigger steps) | Canvas | Unchanged |
| Lasso and multi-select | Rubber band on the canvas, or Shift click | Canvas | Unchanged |
| Emission compass | Sets which way a strip emits, or omni | Canvas overlay | Unchanged |
| Symmetry by eye, placed looks, look designer | Canvas overlays for placing a look on the piece | Canvas | Unchanged |

## Toolbar, view and preview

| Control | What it does | Where it is now |
|---|---|---|
| Undo, Redo (Cmd Z, Cmd Shift Z) | Layout history | Toolbar, unchanged. Note: the board's order and groups are not on this history yet |
| Zoom out, zoom readout, zoom in, Fit (F, Cmd 0) | View | Toolbar, unchanged |
| Pan | Space and drag, or scroll | Canvas, unchanged |
| Play / Pause | Plays each section's pattern on the artwork | Toolbar, unchanged (inside Preview on a phone) |
| Light, glow options | Ambient light preview, directed glow, glow mode | Toolbar, unchanged |
| LEDs | Shows LED dots | Toolbar, unchanged |
| Heat | Coverage heatmap | Toolbar, unchanged |
| Inspector handle | Collapses the inspector (bottom sheet on a phone) | Unchanged |

## Handoffs

| Control | Goes to | Where it is now |
|---|---|---|
| Pattern name on a row | Opens the pattern picker for that section; a pick plays on a connected card's matching section | Inspector row, unchanged |
| Edit in Patterns / Edit pattern details | Patterns, with that section selected and a way back | Selected strip panel, unchanged |
| Open Patterns | Patterns | After separating runs, and in installer setup, unchanged |
| Save to card | Card install flow | Unchanged |
| Count LEDs, Scan pins | Strip discovery | Unchanged |
| From Patterns: Edit layout | Arrives here with the strip selected | Unchanged |
| From Card Home: new LED total | Arrives here, applies the total, continues to Save | Unchanged |

## Keyboard

D draw, S select, X split, G group, M combine, H hide, A all layers, F fit,
1 draw mode, Delete or Backspace remove, arrows move, Escape cancel,
Cmd Z and Cmd Shift Z undo and redo. All unchanged. New on the board:
Alt + arrows to move a section or group, F2 to rename.

## Gaps found, reported plainly

- The Sections board's order and groups are saved in this browser beside the
  project (where Patterns already kept its order), not in the project file and
  not on the undo history.
- On a phone the board's cells drag with a mouse or pen; touch dragging on a
  cell is not finished.
- `layout-workspace.spec.ts` "keeps creation and view controls visible" (phone
  toolbar height) already fails on main without these changes.
- The canvas overlay rows (emission compass, symmetry by eye, placed looks,
  look designer) and the card tests are listed from source. They still need to
  be walked in the browser before the redesign is called verified.
