// Representative local artworks for Patterns workspace checks. They are real
// project documents (strips, patch board, wiring, connected-section families)
// built from the same model helpers Studio uses, so the screen is exercised on
// the real section hierarchy rather than a mock of it.
import { createDefaultProject } from '../../src/lib/projectModel.js';
import { createDefaultPatchBoard } from '../../src/lib/patchBoard.js';
import { makeDefaultWiring } from '../../src/lib/wiringModel.js';
import { createSectionFamily } from '../../src/lib/connectedSections.js';

const PATTERNS = ['fire', 'ocean', 'plasma', 'aurora', 'ember', 'forest', 'sunset', 'candle'];
const COLORS = ['oklch(80% 0.130 72)', 'oklch(78% 0.140 40)', 'oklch(74% 0.075 168)', 'oklch(80% 0.110 95)', 'oklch(78% 0.150 30)', 'oklch(72% 0.090 150)'];

function arcStrip({ id, name, cx, cy, r, from, to, pixels, color }) {
  const point = t => {
    const angle = from + (to - from) * t;
    return { x: Number((cx + Math.cos(angle) * r).toFixed(3)), y: Number((cy + Math.sin(angle) * r).toFixed(3)) };
  };
  const a = point(0);
  const b = point(1);
  const large = Math.abs(to - from) > Math.PI ? 1 : 0;
  const sweep = to > from ? 1 : 0;
  return {
    id,
    name,
    pathData: `M ${a.x},${a.y} A ${r},${r} 0 ${large} ${sweep} ${b.x},${b.y}`,
    closed: false,
    svgLength: Math.abs(to - from) * r,
    pixelCount: pixels,
    pixels: Array.from({ length: pixels }, (_, index) => ({ ...point(pixels === 1 ? 0 : index / (pixels - 1)), index })),
    color,
    x: 0,
    y: 0,
    visible: true,
    reversed: false,
  };
}

function finish(project, groups) {
  // Studio's own strip id form, numbered in wiring order, so a loaded project
  // keeps the ids this file hands out.
  const strips = groups.flatMap(group => group.members);
  strips.forEach((strip, index) => { strip.id = `strip-${index + 1}`; });
  project.layout.starterPending = false;
  project.layout.viewBox = '0 0 640 400';
  project.layout.strips = strips;
  project.layout.sectionFamilies = groups
    .filter(group => group.members.length > 1)
    // Dividing a strip keeps the parent's id on its first section, exactly as
    // Layout's Divide does; the family remembers the undivided path.
    .map(group => createSectionFamily({
      ...group.members[0],
      name: group.name,
      pathData: group.members.map(member => member.pathData).join(' '),
      svgLength: group.members.reduce((sum, member) => sum + member.svgLength, 0),
    }, group.members))
    .filter(Boolean);
  project.layout.patchBoard = createDefaultPatchBoard(strips);
  project.layout.patchBoard.patches.forEach((patch, index) => {
    patch.playback.patternId = PATTERNS[index % PATTERNS.length];
  });
  project.layout.wiring = makeDefaultWiring(strips);
  return project;
}

// Four groups of four sections: a canopy ring, two branch arcs and the roots.
export function treeOfLifeProject() {
  const project = createDefaultProject();
  project.id = 'patterns-fixture-tree-of-life';
  project.name = 'Tree of Life';
  const names = [
    ['Canopy', ['Crown', 'East leaves', 'Low leaves', 'West leaves'], 150],
    ['Branches', ['Upper left', 'Upper right', 'Lower right', 'Lower left'], 112],
    ['Trunk', ['Heartwood', 'Bark east', 'Base', 'Bark west'], 74],
    ['Roots', ['Tap root', 'East root', 'Deep root', 'West root'], 38],
  ];
  const groups = names.map(([name, parts, r], groupIndex) => ({
    id: `tol-${name.toLowerCase()}`,
    name,
    members: parts.map((part, index) => arcStrip({
      id: `tol-${name.toLowerCase()}-${index + 1}`,
      name: part,
      cx: 320, cy: 200, r,
      from: -Math.PI * 0.75 + index * (Math.PI / 2) + 0.05,
      to: -Math.PI * 0.75 + (index + 1) * (Math.PI / 2) - 0.05,
      pixels: Math.max(6, Math.round(r / 8)),
      color: COLORS[groupIndex % COLORS.length],
    })),
  }));
  return finish(project, groups);
}

// Twenty groups of mixed size (one to three sections each, 40 sections).
export function twentyGroupProject() {
  const project = createDefaultProject();
  project.id = 'patterns-fixture-twenty-groups';
  project.name = 'Lotus Field';
  const groups = Array.from({ length: 20 }, (_, groupIndex) => {
    const size = [1, 2, 3][groupIndex % 3];
    const column = groupIndex % 5;
    const row = Math.floor(groupIndex / 5);
    const cx = 80 + column * 120;
    const cy = 56 + row * 96;
    const name = `Petal ${String(groupIndex + 1).padStart(2, '0')}`;
    return {
      id: `lotus-${groupIndex + 1}`,
      name,
      members: Array.from({ length: size }, (_, index) => arcStrip({
        id: `lotus-${groupIndex + 1}-${index + 1}`,
        name: size === 1 ? name : `${name} ${['inner', 'middle', 'outer'][index]}`,
        cx, cy, r: 14 + index * 12,
        from: -Math.PI * 0.9,
        to: Math.PI * 0.9,
        pixels: 6 + index * 4,
        color: COLORS[groupIndex % COLORS.length],
      })),
    };
  });
  return finish(project, groups);
}

export const PATTERNS_FIXTURES = { tree: treeOfLifeProject, lotus: twentyGroupProject };
