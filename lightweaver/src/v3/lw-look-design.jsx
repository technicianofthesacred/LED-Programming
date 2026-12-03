import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useProject } from '../state/ProjectContext.jsx';
import { frameByStrip } from '../lib/lookEngine/index.js';
import { LookDesignerControl } from '../components/layout/modes/LookDesignerControl.jsx';
import { LookDesignerTouch, useLookDesignerClock } from '../components/layout/canvas/LookDesignerTouch.jsx';
import { useLookDesigner } from '../components/layout/canvas/lookDesignerStore.js';
import { RoomSlot } from '../components/RoomSlot.jsx';
import '../components/layout/divide-strip.css';
import '../components/layout/placed-look.css';
import './look-design.css';

// Looks › Design: the look designer on a stage of its own. Pick, bend, touch
// and "Tune it yourself" work exactly as they did beside Placed look in Layout;
// the stage here draws the owner's strips as lights and takes the taps and
// drags that Layout's canvas used to take. Nothing on it moves a strip.

const finitePoint = point => Number.isFinite(point?.x) && Number.isFinite(point?.y);

function fitBox(strips) {
  let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
  for (const strip of strips) {
    for (const point of strip.pixels || []) {
      if (!finitePoint(point)) continue;
      if (point.x < minX) minX = point.x; if (point.y < minY) minY = point.y;
      if (point.x > maxX) maxX = point.x; if (point.y > maxY) maxY = point.y;
    }
  }
  if (!Number.isFinite(minX)) return { x: 0, y: 0, w: 640, h: 400 };
  const span = Math.max(maxX - minX, maxY - minY, 1);
  const pad = Math.max(8, span * 0.08);
  return { x: minX - pad, y: minY - pad, w: maxX - minX + pad * 2, h: maxY - minY + pad * 2 };
}

function parseViewBox(value) {
  const [x, y, w, h] = String(value || '').trim().split(/[\s,]+/).map(Number);
  return [x, y, w, h].every(Number.isFinite) && w > 0 && h > 0 ? { x, y, w, h } : null;
}

export function LookDesignScreen({ active = true }) {
  const { strips = [], hidden = {}, layoutSymmetry, svgText, viewBox } = useProject();
  const designer = useLookDesigner();
  const on = Boolean(designer.look && designer.model);
  const time = useLookDesignerClock(on && active);
  const frame = useMemo(
    () => (on ? frameByStrip(designer.look, designer.model, time) : null),
    [on, designer.look, designer.model, time],
  );
  const shown = useMemo(
    () => strips.filter(strip => !hidden[strip.id] && (strip.pixels || []).some(finitePoint)),
    [strips, hidden],
  );
  const box = useMemo(() => fitBox(shown), [shown]);
  // The artwork's centre, as Layout reads it: the symmetry's turning point falls back to it.
  const artworkCentre = useMemo(() => {
    const parsed = svgText ? parseViewBox(viewBox) : null;
    return parsed ? { x: parsed.x + parsed.w / 2, y: parsed.y + parsed.h / 2 } : null;
  }, [svgText, viewBox]);

  // Drawing units per screen pixel, so a tap's reach and the rings stay the
  // same size on screen whatever the piece measures.
  const svgRef = useRef(null);
  const spaceRef = useRef(false);
  const [scale, setScale] = useState(1);
  useEffect(() => {
    const node = svgRef.current;
    if (!node) return undefined;
    const measure = () => {
      const rect = node.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) setScale(Math.max(box.w / rect.width, box.h / rect.height));
    };
    measure();
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null;
    observer?.observe(node);
    return () => observer?.disconnect();
  }, [box, active]);
  const dot = Math.max(scale * 3.2, box.w / 240);

  return (
    <div className="screen look-design" data-testid="look-design-screen">
      <RoomSlot name="status" active={active}>
        <span className="look-design-status">{on ? 'Trying a look in Studio' : 'Design a look on your piece'}</span>
      </RoomSlot>
      <div className="look-design-stage">
        {shown.length ? (
          <svg ref={svgRef} className="look-design-svg" data-testid="look-design-stage"
               viewBox={`${box.x} ${box.y} ${box.w} ${box.h}`} preserveAspectRatio="xMidYMid meet"
               role="img" aria-label={on ? 'Your piece, playing the look' : 'Your piece, lights off'}>
            {shown.map(strip => {
              const leds = frame?.get(strip.id)?.leds;
              return (
                <g key={strip.id} data-strip={strip.id}>
                  {strip.pixels.map((point, index) => {
                    if (!finitePoint(point)) return null;
                    const led = leds?.[index];
                    return (
                      <g key={index} data-testid={`strip-led-${strip.id}-${index}`}>
                        <circle cx={point.x} cy={point.y} r={dot}
                                fill={led ? `rgb(${led.r},${led.g},${led.b})` : 'var(--border)'}/>
                      </g>
                    );
                  })}
                </g>
              );
            })}
            {on && (
              <LookDesignerTouch svgRef={svgRef} scale={scale} spaceRef={spaceRef}
                                 model={designer.model} look={designer.look} selected={designer.selected}/>
            )}
          </svg>
        ) : (
          <div className="look-design-empty" data-testid="look-design-empty">
            <p>Draw your strips in Layout first. The designer plays its looks on them.</p>
            <a className="btn" href="#screen=layout">Open Layout</a>
          </div>
        )}
      </div>
      <aside className="look-design-side side" aria-label="Look designer controls">
        {shown.length > 0 && (
          <LookDesignerControl strips={strips} hidden={hidden} symmetry={layoutSymmetry || null} artworkCentre={artworkCentre}/>
        )}
      </aside>
    </div>
  );
}

export default LookDesignScreen;
