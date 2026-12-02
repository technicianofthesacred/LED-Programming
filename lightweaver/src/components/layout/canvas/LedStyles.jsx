// How the pixels of a strip are drawn. Adrian chose chips over today's soft
// glow (30 Nov 2026); bead and tube stay as alternatives behind a storage key.
// Each one answers the same two questions without a blur: exactly where is
// every LED, and which layer does it belong to.
//   chip  the real part: a small dark square with a lit window, turned to
//         follow the strip, edged in the layer's colour
//   bead  a ring in the layer's colour around a lit centre, on a thin wire
//   tube  a diffuser: one lit capsule per LED with a dark gap between them
// `colours[i]` is what the pattern shows on LED i, or null when it is dark.

export const LED_STYLES = ['chip', 'bead', 'tube'];
const LED_STYLE_KEY = 'lw_layout_led_style';

export function readLedStyle() {
  try {
    const value = window.localStorage.getItem(LED_STYLE_KEY);
    return LED_STYLES.includes(value) ? value : 'chip';
  } catch { return 'chip'; }
}

const DARK = 'oklch(24% 0.012 240)';

// The wiring aid: white for a pixel being counted, blue at its first, red at its last. These are
// literal colours on purpose. They stand for the real light on the strip, not
// for interface chrome, so they must not follow the theme.
export const MARKER_LIGHT = { white: '#ffffff', blue: '#2f6bff', red: '#ff2020' };
const BODY = 'oklch(15% 0.012 240)';
// The frame around an end pixel is interface, not light: a soft sky blue at the
// first LED and a warm coral at the last, gentler than the pure light inside them.
const END_MARK = { blue: 'oklch(72% 0.13 250)', red: 'oklch(70% 0.17 28)' };

// Direction of travel at each pixel, from its neighbours.
function tangents(pixels) {
  return pixels.map((px, i) => {
    const a = pixels[Math.max(0, i - 1)];
    const b = pixels[Math.min(pixels.length - 1, i + 1)];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy) || 1;
    return { x: dx / len, y: dy / len, deg: Math.atan2(dy, dx) * 180 / Math.PI };
  });
}

function pitchOf(pixels) {
  if (pixels.length < 2) return Infinity;
  let total = 0;
  for (let i = 1; i < pixels.length; i += 1) total += Math.hypot(pixels[i].x - pixels[i - 1].x, pixels[i].y - pixels[i - 1].y);
  return total / (pixels.length - 1);
}

// `marker`: per pixel 'white' | 'blue' | 'red' | 'dim' (see lib/wiringMarker.js). White and
// red replace the pattern colour whatever the Light toggle says; 'dim' leaves
// the pixel at its usual resting look.
export function LedStyleStrip({ style, pixels, colours: patternColours, tint, scale, selected = false, stripId, marker = null }) {
  if (!pixels?.length) return null;
  const marked = Boolean(marker?.some(mark => mark === 'white' || mark === 'blue' || mark === 'red'));
  const colours = marked ? pixels.map((_, i) => MARKER_LIGHT[marker[i]] || patternColours[i] || null) : patternColours;
  const markOf = i => (marked && MARKER_LIGHT[marker[i]] ? marker[i] : undefined);
  const pitch = pitchOf(pixels);
  const dirs = tangents(pixels);
  const wire = pixels.map((px, i) => `${i ? 'L' : 'M'}${px.x} ${px.y}`).join(' ');

  if (style === 'chip') {
    const size = Math.min(scale * 9, pitch * 0.72);
    const win = size * 0.8;
    return (
      <g pointerEvents="none" data-strip-chips={stripId}>
        <path d={wire} fill="none" stroke={tint} strokeWidth={Math.min(scale * 0.8, size * 0.11)} opacity={0.45}/>
        {pixels.map((px, i) => (
          <g key={i} data-marker={markOf(i)} transform={`translate(${px.x} ${px.y}) rotate(${dirs[i].deg})`}>
            <rect x={-size / 2} y={-size / 2} width={size} height={size} rx={size * 0.16}
                  fill={BODY} stroke={tint} strokeWidth={size * (selected ? 0.14 : 0.09)}/>
            {colours[i] && <rect x={-size / 2} y={-size / 2} width={size} height={size} rx={size * 0.16} fill={colours[i]} opacity={0.38}/>}
            <circle r={win / 2} fill={colours[i] || DARK}/>
            {colours[i] && <circle cx={-win * 0.14} cy={-win * 0.14} r={win * 0.14} fill="white" opacity={0.45}/>}
            {/* An end pixel is the thing being looked for: a soft halo and a thin rounded frame in the chip's own shape make it findable under labels and selection marks without shouting. */}
            {END_MARK[markOf(i)] && <>
              <rect x={-size * 0.95} y={-size * 0.95} width={size * 1.9} height={size * 1.9} rx={size * 0.5} fill={END_MARK[markOf(i)]} opacity={0.2}/>
              <rect x={-size * 0.85} y={-size * 0.85} width={size * 1.7} height={size * 1.7} rx={size * 0.42} fill="none" stroke={END_MARK[markOf(i)]} strokeWidth={size * 0.15}/>
            </>}
          </g>
        ))}
      </g>
    );
  }

  if (style === 'bead') {
    const r = Math.min(scale * 5, pitch * 0.4);
    return (
      <g pointerEvents="none" data-strip-chips={stripId}>
        <path d={wire} fill="none" stroke={tint} strokeWidth={Math.min(scale * 0.7, r * 0.2)} opacity={0.5}/>
        {pixels.map((px, i) => (
          <g key={i} data-marker={markOf(i)}>
            {colours[i] && <circle cx={px.x} cy={px.y} r={r * 1.7} fill={colours[i]} opacity={0.22}/>}
            <circle cx={px.x} cy={px.y} r={r} fill={BODY} stroke={tint} strokeWidth={r * (selected ? 0.34 : 0.24)}/>
            <circle cx={px.x} cy={px.y} r={r * 0.5} fill={colours[i] || DARK}/>
          </g>
        ))}
      </g>
    );
  }

  // tube
  const half = Math.min(scale * 7, pitch * 0.4);
  const thick = Math.min(scale * 6, pitch * 0.6);
  return (
    <g pointerEvents="none" strokeLinecap="butt" data-strip-chips={stripId}>
      {pixels.map((px, i) => {
        const d = dirs[i];
        const x1 = px.x - d.x * half; const y1 = px.y - d.y * half;
        const x2 = px.x + d.x * half; const y2 = px.y + d.y * half;
        return (
          <g key={i} data-marker={markOf(i)}>
            <line x1={x1} y1={y1} x2={x2} y2={y2} stroke={tint} strokeWidth={thick + scale * (selected ? 2.6 : 1.8)}/>
            <line x1={x1} y1={y1} x2={x2} y2={y2} stroke={BODY} strokeWidth={thick}/>
            <line x1={x1} y1={y1} x2={x2} y2={y2} stroke={colours[i] || DARK} strokeWidth={thick * 0.62}/>
          </g>
        );
      })}
    </g>
  );
}
