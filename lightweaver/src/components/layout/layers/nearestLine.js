// The artwork line nearest a point on screen, or null when none is within
// `reach` pixels. Used while dragging a strip onto the artwork, so the owner
// does not have to hit a hairline exactly, and so a strip lying over a line
// does not hide it. Reads the lines the canvas draws (`data-vector-path-id`).
export function nearestArtworkLine(x, y, { reach = 28, samples = 48, root = document } = {}) {
  let best = null;
  for (const element of root.querySelectorAll('[data-vector-path-id]')) {
    if (typeof element.getTotalLength !== 'function') continue;
    const matrix = element.getScreenCTM?.();
    if (!matrix) continue;
    let length = 0;
    try { length = element.getTotalLength(); } catch { continue; }
    if (!(length > 0)) continue;
    for (let step = 0; step <= samples; step += 1) {
      const point = element.getPointAtLength((length * step) / samples);
      const screenX = point.x * matrix.a + point.y * matrix.c + matrix.e;
      const screenY = point.x * matrix.b + point.y * matrix.d + matrix.f;
      const distance = Math.hypot(screenX - x, screenY - y);
      if (distance <= reach && (!best || distance < best.distance)) best = { distance, pathId: element.getAttribute('data-vector-path-id') };
    }
  }
  return best ? best.pathId : null;
}
