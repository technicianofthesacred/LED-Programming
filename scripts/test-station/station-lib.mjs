// Pure logic for the test station check. No I/O here, so it is unit tested.
//
// A "capability" is one thing Claude needs to test without asking Adrian.
// Each probe result is { ok: boolean, detail: string }.

export const CAPABILITIES = [
  { id: 'bench-usb', label: 'Bench card on this Mac\'s USB', unlocks: 'flashing dev builds, USB Wi-Fi tests, bench rig' },
  { id: 'bench-lan', label: 'Bench card answers on the network', unlocks: 'bench rig read-back, live Studio checks' },
  { id: 'bench-approved', label: 'Standing approval to write to the bench card', unlocks: 'writing projects and flashing without asking' },
  { id: 'camera', label: 'Camera that sees the bench strip', unlocks: 'checking what the lights really show' },
  { id: 'serial-policy', label: 'Chrome may open the card over USB without a picker', unlocks: 'scripted Studio USB journeys' },
  { id: 'test-profile', label: 'Signed-in test browser profile', unlocks: 'online library, save online, second-computer open' },
  { id: 'innerstellar', label: 'SSH to Innerstellar', unlocks: 'reaching the Tree card at the studio' },
  { id: 'tree-card', label: 'Tree card answers through Innerstellar', unlocks: 'read-only checks on the installed piece' },
];

export const BENCH_CARD_ID = 'lw-b0fe81f61b44';

// The approval file is the single, explicit record that Adrian granted
// standing write access to one dedicated card. Nothing else grants it.
export function parseApproval(text) {
  if (!text) return { ok: false, detail: 'No approval file (scripts/test-station/setup-mac.sh writes it after you say yes).' };
  let json;
  try { json = JSON.parse(text); } catch { return { ok: false, detail: 'Approval file is not valid JSON.' }; }
  const cards = Array.isArray(json?.cards) ? json.cards.filter(c => /^lw-[0-9a-f]{12}$/.test(c?.id || '')) : [];
  if (!cards.length) return { ok: false, detail: 'Approval file names no card.' };
  return { ok: true, detail: `Approved: ${cards.map(c => c.id).join(', ')}`, cards: cards.map(c => c.id) };
}

export function cardFromStatus(json) {
  if (!json || typeof json !== 'object') return null;
  const id = json.cardId || json.deviceId || json.id || json.card?.id || null;
  const firmware = json.firmwareVersion || json.firmware?.version || json.version || null;
  const build = json.buildNumber ?? json.firmware?.buildNumber ?? null;
  const project = json.projectName || json.piece?.name || json.project?.name || null;
  return { id, firmware, build, project };
}

export function describeCard(card) {
  if (!card?.id) return 'answered, but did not name itself';
  const parts = [card.id];
  if (card.firmware) parts.push(`firmware ${card.firmware}${card.build != null ? ` (build ${card.build})` : ''}`);
  if (card.project) parts.push(`project "${card.project}"`);
  return parts.join(', ');
}

// ffmpeg -f avfoundation -list_devices prints video devices on stderr.
export function parseAvfoundationVideo(stderr) {
  const out = [];
  let inVideo = false;
  for (const line of String(stderr || '').split('\n')) {
    if (/AVFoundation video devices/.test(line)) { inVideo = true; continue; }
    if (/AVFoundation audio devices/.test(line)) { inVideo = false; continue; }
    const m = inVideo && line.match(/\[(\d+)\]\s+(.+?)\s*$/);
    if (m && !/Capture screen/i.test(m[2])) out.push({ index: Number(m[1]), name: m[2] });
  }
  return out;
}

// Average colour of a list of RGB24 pixels, and its plain-word name.
export function averageRgb(buffer, width, region) {
  const { x = 0, y = 0, w = width, h = Math.floor(buffer.length / 3 / width) } = region || {};
  let r = 0, g = 0, b = 0, n = 0;
  for (let row = y; row < y + h; row += 1) {
    for (let col = x; col < x + w; col += 1) {
      const i = (row * width + col) * 3;
      if (i + 2 >= buffer.length) continue;
      r += buffer[i]; g += buffer[i + 1]; b += buffer[i + 2]; n += 1;
    }
  }
  if (!n) return { r: 0, g: 0, b: 0 };
  return { r: Math.round(r / n), g: Math.round(g / n), b: Math.round(b / n) };
}

export function colourName({ r, g, b }) {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  if (max < 40) return 'dark';
  if (max - min < 30) return max > 180 ? 'white' : 'grey';
  if (r === max && g > 0.6 * r && b < 0.5 * r) return 'yellow';
  if (r === max && b > 0.6 * r && g < 0.5 * r) return 'magenta';
  if (g === max && b > 0.6 * g && r < 0.5 * g) return 'cyan';
  if (r === max) return 'red';
  if (g === max) return 'green';
  return 'blue';
}

export function renderReport(results) {
  const lines = ['Test station', ''];
  let ready = 0;
  for (const cap of CAPABILITIES) {
    const res = results[cap.id] || { ok: false, detail: 'not checked' };
    if (res.ok) ready += 1;
    lines.push(`${res.ok ? 'ready  ' : 'missing'}  ${cap.label}`);
    lines.push(`         ${res.detail}`);
    if (!res.ok) lines.push(`         unlocks: ${cap.unlocks}`);
  }
  lines.push('', `${ready} of ${CAPABILITIES.length} ready.`);
  return lines.join('\n');
}
