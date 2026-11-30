import React, { useMemo } from 'react';

// A still drawing of the piece with each section stroked in the colours it
// carries in one look. It is geometry, not a simulation: the live animated
// preview stays the stage's job. Sections the look leaves dark are drawn dim
// so the artwork's shape is always recognisable.
function fitBox(segments, fallback) {
  let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
  for (const segment of segments) {
    for (const point of segment.pixels || []) {
      const x = Number(point?.x); const y = Number(point?.y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      if (x < minX) minX = x; if (y < minY) minY = y; if (x > maxX) maxX = x; if (y > maxY) maxY = y;
    }
  }
  if (!Number.isFinite(minX)) return fallback || '0 0 640 400';
  const pad = Math.max(6, Math.max(maxX - minX, maxY - minY) * 0.06);
  return `${(minX - pad).toFixed(1)} ${(minY - pad).toFixed(1)} ${(maxX - minX + pad * 2).toFixed(1)} ${(maxY - minY + pad * 2).toFixed(1)}`;
}

export function LookArtwork({ segments = [], colorsForTarget, viewBox, label, selectedTargetId = '', className = '' }) {
  const box = useMemo(() => fitBox(segments, viewBox), [segments, viewBox]);
  const size = Number(box.split(' ')[2]) || 640;
  const stroke = Math.max(1.6, size / 46);
  const gradientKey = React.useId();
  return (
    <svg className={`look-artwork${className ? ` ${className}` : ''}`} viewBox={box} role={label ? 'img' : undefined} aria-label={label || undefined} aria-hidden={label ? undefined : 'true'} preserveAspectRatio="xMidYMid meet">
      <defs>
        {segments.map((segment, index) => {
          const colors = colorsForTarget?.(segment.targetId || segment.id);
          const first = segment.pixels?.[0]; const last = segment.pixels?.[segment.pixels.length - 1];
          if (!colors?.length || !first || !last) return null;
          return (
            <linearGradient key={segment.id} id={`${gradientKey}-${index}`} gradientUnits="userSpaceOnUse" x1={first.x} y1={first.y} x2={last.x} y2={last.y}>
              {colors.map((color, stop) => <stop key={stop} offset={colors.length === 1 ? 0 : stop / (colors.length - 1)} stopColor={color} />)}
            </linearGradient>
          );
        })}
      </defs>
      {segments.map((segment, index) => {
        const colors = colorsForTarget?.(segment.targetId || segment.id);
        const points = (segment.pixels || []).map(point => `${point.x},${point.y}`).join(' ');
        if (!points) return null;
        const dimmed = selectedTargetId && selectedTargetId !== (segment.targetId || segment.id);
        return (
          <polyline
            key={segment.id}
            points={points}
            fill="none"
            stroke={colors?.length ? `url(#${gradientKey}-${index})` : 'var(--border-strong, currentColor)'}
            strokeWidth={stroke}
            strokeLinecap="round"
            strokeLinejoin="round"
            opacity={dimmed ? 0.28 : 1}
          />
        );
      })}
    </svg>
  );
}
