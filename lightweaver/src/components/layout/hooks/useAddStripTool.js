import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { DENSITY_OPTIONS, svgPt } from '../../../lib/layoutGeometry.js';
import { isClosedPathData } from '../../../lib/pathClosure.js';
import { newStripPinChoices, defaultNewStripPin, DEFAULT_NEW_STRIP_PIN } from '../../../lib/newStripPins.js';
import {
  DEFAULT_ADD_STRIP_TOOL, densityChoices, dragIsClick, isShapeTool, ledCountForLength,
  penReadout, penStripName, planDraggedShape, plannedCounts, readoutText,
} from '../../../lib/addStripTool.js';
import {
  SNAP_RADIUS_PX, penSnapTargets, resolveSnap, stripEndpointTargets,
} from '../../../lib/penCurve.js';

// The Add strip tool (owners): one tool in place of Draw and Shapes.
//
//   Shape tools (Line, Circle, Square, Rings, Spiral, Grid) are dragged out to
//   size on the artwork. While dragging, a dashed preview and a readout show
//   what release will make; release creates the strips.
//   The Pen clicks out a path with the canvas's own waypoint drawing (drawMode)
//   and finishes straight into a strip, with no naming step.
//
// Both go through the strip creation the older Shapes chooser uses
// (addPrimitiveStrip), wired to the tray's pin with the wiring assignment the
// strip list uses (assignStripGpio), in one undo step. This hook owns only the
// tool's own state and gestures; nothing here is written to a card.

// The snap distance in canvas units: SNAP_RADIUS_PX screen pixels at this zoom.
function snapRadiusAt(svg, clientX, clientY) {
  const a = svgPt(svg, clientX, clientY);
  const b = svgPt(svg, clientX + SNAP_RADIUS_PX, clientY);
  return Math.hypot(b.x - a.x, b.y - a.y);
}

const isTextTarget = target => ['INPUT', 'TEXTAREA', 'SELECT'].includes(target?.tagName) || target?.isContentEditable;

export function useAddStripTool({
  state, enabled, wiring, standaloneController, wiringActionsRef, suspended = false,
}) {
  const {
    strips, density: projectDensity, pxPerMm, wiringCard,
    svgRef, vpRef, spaceRef,
    drawMode, setDrawMode, waypoints, setWaypoints, setGhostPt,
    setWireOverlayMode, directDrawRef, isPanning,
    addPrimitiveStrip, selectStrips, starterLayoutActive,
  } = state;

  const [open, setOpen] = useState(false);
  const [tool, setTool] = useState(DEFAULT_ADD_STRIP_TOOL);
  const [chosenDensity, setChosenDensity] = useState(null);
  const [chosenPin, setChosenPin] = useState(null);
  // What a drag in progress would make: { paths, text, x, y }.
  const [preview, setPreview] = useState(null);
  // Where the pointer is while the pen draws, in canvas pixels, for its readout.
  const [penPointer, setPenPointer] = useState(null);
  // The point the pen or line would snap to right now: { x, y, kind } or null.
  const [snapMarker, setSnapMarker] = useState(null);

  const active = Boolean(enabled && open && !starterLayoutActive);
  const penActive = active && tool === 'pen';
  const shapeToolActive = active && isShapeTool(tool) && !suspended;
  const density = Number.isFinite(chosenDensity) && chosenDensity > 0 ? chosenDensity : projectDensity;
  const densities = useMemo(() => densityChoices(DENSITY_OPTIONS, density), [density]);

  const pinChoices = useMemo(() => newStripPinChoices({
    wiring, wiringCard, controls: standaloneController?.controls,
    currentPin: Number.isInteger(chosenPin) ? chosenPin : DEFAULT_NEW_STRIP_PIN,
  }), [wiring, wiringCard, standaloneController, chosenPin]);
  const pin = defaultNewStripPin(pinChoices, Number.isInteger(chosenPin) ? chosenPin : DEFAULT_NEW_STRIP_PIN);

  // Everything a gesture reads at release, kept current without re-binding it.
  const latest = useRef(null);
  latest.current = { tool, density, pin, pxPerMm, stripCount: strips.length, strips, waypoints, addPrimitiveStrip, selectStrips };

  const dragRef = useRef(null);
  // Where the last pen drag was released, until the click that follows it has
  // been seen, so that click is not taken for a second point.
  const penDragEndRef = useRef(null);

  // A point after snapping (Option or Alt skips it). The pen snaps to strip ends
  // and the start of its own path; the line to strip ends.
  const snapped = useCallback((svg, client, point, { bypass = false, forTool } = {}) => {
    const now = latest.current;
    const targets = (forTool || now.tool) === 'pen'
      ? penSnapTargets(now.strips, now.waypoints)
      : stripEndpointTargets(now.strips);
    return resolveSnap(point, targets, snapRadiusAt(svg, client.x, client.y), { bypass });
  }, []);

  const cancelDrag = useCallback(() => {
    dragRef.current?.cleanup?.();
    dragRef.current = null;
    setPreview(null);
    setSnapMarker(null);
  }, []);

  const disarmPen = useCallback(() => {
    setDrawMode(false);
    setWaypoints([]);
    setGhostPt(null);
  }, [setDrawMode, setWaypoints, setGhostPt]);

  const close = useCallback(() => {
    cancelDrag();
    setOpen(false);
    setPenPointer(null);
    setSnapMarker(null);
    disarmPen();
  }, [cancelDrag, disarmPen]);

  const toggle = useCallback(() => {
    if (open) { close(); return; }
    setWireOverlayMode('idle');
    setOpen(true);
  }, [open, close, setWireOverlayMode]);

  const selectTool = useCallback(key => {
    cancelDrag();
    setPenPointer(null);
    setTool(key);
    if (key !== 'pen') disarmPen();
  }, [cancelDrag, disarmPen]);

  // The pen is the canvas's waypoint drawing. It stays armed for as long as the
  // pen is the open tool: finishing, Escape and right-click each end one path
  // and the next path can begin straight away.
  useEffect(() => {
    if (penActive && !drawMode) setDrawMode(true);
  }, [penActive, drawMode, setDrawMode]);
  // A shape tool and the freehand drawing never run together.
  useEffect(() => {
    if (shapeToolActive && drawMode) disarmPen();
  }, [shapeToolActive, drawMode, disarmPen]);
  // The tool closes with the screen state that would make it meaningless.
  useEffect(() => {
    if (open && (!enabled || starterLayoutActive)) close();
  }, [open, enabled, starterLayoutActive, close]);

  // ── Wiring the new strips to the chosen pin ────────────────────────────────
  // One strip per pass: each assignment rewrites the wiring the next one reads.
  // The tool made this strip's undo step already, so the wiring change joins it.
  const [pendingPin, setPendingPin] = useState(null);
  useEffect(() => {
    if (!pendingPin) return;
    const [stripId, ...rest] = pendingPin.stripIds;
    if (!strips.some(strip => strip.id === stripId)) return;
    wiringActionsRef?.current?.assignStripGpio?.(stripId, pendingPin.pin, { recordHistory: false });
    setPendingPin(rest.length ? { ...pendingPin, stripIds: rest } : null);
  }, [pendingPin, strips, wiringActionsRef]);

  const finishCreate = useCallback((ids, usedPin) => {
    if (!ids?.length) return;
    if (Number.isInteger(usedPin)) setPendingPin({ stripIds: ids, pin: usedPin });
    latest.current.selectStrips?.(ids);
  }, []);

  // ── Pen: a finished path becomes a strip, named like the naming step names it
  useEffect(() => {
    if (!penActive) { directDrawRef.current = null; return undefined; }
    directDrawRef.current = ({ pathData, svgLength }) => {
      const now = latest.current;
      const count = ledCountForLength(svgLength, now.pxPerMm, now.density);
      const planned = [{
        name: penStripName(now.stripCount),
        pathData,
        svgLength,
        closed: isClosedPathData(pathData),
        emit: 'dir',
      }];
      const ids = now.addPrimitiveStrip('free', count, now.density, undefined, { strips: planned, keepNames: true });
      finishCreate(ids, now.pin);
    };
    return () => { directDrawRef.current = null; };
  }, [penActive, directDrawRef, finishCreate]);

  // The pen's readout follows the pointer.
  useEffect(() => {
    if (!penActive) return undefined;
    const onMove = event => {
      const rect = vpRef.current?.getBoundingClientRect();
      if (rect) setPenPointer({ x: event.clientX - rect.left, y: event.clientY - rect.top });
    };
    window.addEventListener('pointermove', onMove);
    return () => window.removeEventListener('pointermove', onMove);
  }, [penActive, vpRef]);

  // The snap marker follows the pointer for the pen and the line.
  const hoverSnapActive = active && !suspended && (tool === 'pen' || tool === 'line');
  useEffect(() => {
    if (!hoverSnapActive) { setSnapMarker(null); return undefined; }
    const onMove = event => {
      const svg = svgRef.current;
      const rect = svg?.getBoundingClientRect();
      const inside = rect && event.clientX >= rect.left && event.clientX <= rect.right
        && event.clientY >= rect.top && event.clientY <= rect.bottom;
      // A Shift-constrained line end is not at the pointer, so nothing to mark.
      if (!inside || event.altKey || (tool === 'line' && dragRef.current && event.shiftKey)) {
        setSnapMarker(null);
        return;
      }
      const client = { x: event.clientX, y: event.clientY };
      const { target } = snapped(svg, client, svgPt(svg, client.x, client.y), { forTool: tool });
      setSnapMarker(previous => {
        if (!target) return previous ? null : previous;
        return previous && previous.x === target.x && previous.y === target.y ? previous : target;
      });
    };
    window.addEventListener('pointermove', onMove);
    return () => window.removeEventListener('pointermove', onMove);
  }, [hoverSnapActive, tool, svgRef, snapped]);

  const penLive = penActive ? penReadout(waypoints, pxPerMm, density) : null;

  // ── Escape: close the tool when nothing is being dragged or drawn ──────────
  useEffect(() => {
    if (!active) return undefined;
    const onKeyDown = event => {
      if (event.key !== 'Escape' || isTextTarget(event.target)) return;
      if (dragRef.current) {
        event.stopPropagation();
        cancelDrag();
        return;
      }
      // A pen path in progress is cancelled by the canvas's own Escape; the
      // tool stays open for the next one.
      if (penActive && waypoints.length > 0) return;
      event.stopPropagation();
      close();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [active, penActive, waypoints.length, cancelDrag, close]);

  // ── Shape gesture: press, drag to size, release ────────────────────────────
  const shapePointerDown = useCallback(event => {
    if (!shapeToolActive || event.button !== 0 || spaceRef.current || !svgRef.current) return;
    event.preventDefault();
    event.stopPropagation();
    const svg = svgRef.current;
    try { event.currentTarget?.setPointerCapture?.(event.pointerId); } catch { /* Optional. */ }
    const startClient = { x: event.clientX, y: event.clientY };
    const toolKey = latest.current.tool;
    // Only the line snaps; the other shapes are sized by a box.
    const snapLine = toolKey === 'line';
    const rawStart = svgPt(svg, event.clientX, event.clientY);
    const startSvg = snapLine ? snapped(svg, startClient, rawStart, { bypass: event.altKey }).point : rawStart;

    const plan = ev => {
      const raw = svgPt(svg, ev.clientX, ev.clientY);
      // Shift fixes the angle, so it wins over snapping the end.
      const end = snapLine && !ev.shiftKey
        ? snapped(svg, { x: ev.clientX, y: ev.clientY }, raw, { bypass: ev.altKey }).point
        : raw;
      return planDraggedShape(toolKey, startSvg, end, { shift: ev.shiftKey });
    };
    const show = ev => {
      if (dragIsClick(startClient, { x: ev.clientX, y: ev.clientY })) { setPreview(null); return; }
      const planned = plan(ev);
      if (!planned.length) { setPreview(null); return; }
      const now = latest.current;
      const counts = plannedCounts(planned, now.pxPerMm, now.density);
      const rect = vpRef.current?.getBoundingClientRect() || { left: 0, top: 0, width: 600 };
      setPreview({
        paths: planned.map(strip => strip.pathData),
        text: readoutText(counts),
        x: Math.max(4, Math.min(ev.clientX - rect.left + 14, rect.width - 190)),
        y: ev.clientY - rect.top + 16,
      });
    };
    const onMove = ev => { if (dragRef.current) show(ev); };
    const finish = (ev, create) => {
      cancelDrag();
      if (!create || dragIsClick(startClient, { x: ev.clientX, y: ev.clientY })) return;
      const planned = plan(ev);
      if (!planned.length) return;
      const now = latest.current;
      const { requested } = plannedCounts(planned, now.pxPerMm, now.density);
      const ids = now.addPrimitiveStrip(toolKey, requested, now.density, undefined, { strips: planned });
      finishCreate(ids, now.pin);
    };
    const onUp = ev => finish(ev, true);
    const onCancel = ev => finish(ev, false);
    const cleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
    };
    cancelDrag();
    dragRef.current = { cleanup };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
  }, [shapeToolActive, spaceRef, svgRef, vpRef, cancelDrag, finishCreate, snapped]);

  // ── Pen gesture: press and drag to place a smooth point ────────────────────
  // A press that stays put is a click and the click handler places a corner.
  // Dragging past the click distance places a point where the press began and
  // the drag sets its curve handle; the click that follows is swallowed.
  const penPointerDown = useCallback(event => {
    if (!penActive || suspended || event.button !== 0 || spaceRef.current || isPanning || !svgRef.current) return;
    const svg = svgRef.current;
    const startClient = { x: event.clientX, y: event.clientY };
    const anchor = snapped(svg, startClient, svgPt(svg, event.clientX, event.clientY), { bypass: event.altKey }).point;
    let placed = false;
    let lastClient = startClient;
    const onMove = ev => {
      lastClient = { x: ev.clientX, y: ev.clientY };
      if (!placed && dragIsClick(startClient, { x: ev.clientX, y: ev.clientY })) return;
      const handle = svgPt(svg, ev.clientX, ev.clientY);
      const next = { x: anchor.x, y: anchor.y, hx: handle.x, hy: handle.y };
      if (!placed) {
        placed = true;
        setWaypoints(previous => [...previous, next]);
      } else {
        setWaypoints(previous => (previous.length ? [...previous.slice(0, -1), next] : previous));
      }
    };
    const cleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
    function onUp() {
      cleanup();
      if (placed) {
        penDragEndRef.current = lastClient;
        // The browser sends that click in the same task as the release.
        setTimeout(() => { penDragEndRef.current = null; }, 0);
      }
    }
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  }, [penActive, suspended, spaceRef, isPanning, svgRef, snapped, setWaypoints]);

  const onPointerDownCapture = useCallback(event => {
    if (penActive) penPointerDown(event);
    else shapePointerDown(event);
  }, [penActive, penPointerDown, shapePointerDown]);

  // While a tool owns the canvas, clicks on it are the tool's: the shape tools
  // swallow them (a strip under the pointer is not selected, empty space does
  // not clear the selection); the pen turns each into a waypoint, even over a
  // strip, as a drawing tool does.
  const onClickCapture = useCallback(event => {
    if (!active || suspended) return;
    if (shapeToolActive) {
      event.stopPropagation();
      event.preventDefault();
      return;
    }
    if (!penActive) return;
    event.stopPropagation();
    if (isPanning || spaceRef.current || event.detail > 1 || !svgRef.current) return;
    // The click that ends a curve drag is not another point.
    const dragEnd = penDragEndRef.current;
    penDragEndRef.current = null;
    if (dragEnd && Math.hypot(event.clientX - dragEnd.x, event.clientY - dragEnd.y) <= 3) return;
    const svg = svgRef.current;
    const raw = svgPt(svg, event.clientX, event.clientY);
    const { point } = snapped(svg, { x: event.clientX, y: event.clientY }, raw, { bypass: event.altKey });
    setWaypoints(previous => [...previous, point]);
  }, [active, suspended, shapeToolActive, penActive, isPanning, spaceRef, svgRef, setWaypoints, snapped]);

  // What the canvas draws and the readout shows.
  const dragPreview = preview ? { paths: preview.paths } : null;
  let readout = null;
  if (preview) readout = { text: preview.text, x: preview.x, y: preview.y };
  else if (penLive && penPointer) {
    const rect = vpRef.current?.getBoundingClientRect();
    const width = rect?.width || 600;
    readout = { text: penLive.text, x: Math.max(4, Math.min(penPointer.x + 14, width - 190)), y: penPointer.y + 16 };
  }

  return {
    enabled, open: active, tool, penActive, shapeToolActive,
    // Either tool takes the press on the canvas.
    pointerToolActive: shapeToolActive || (penActive && !suspended),
    snapMarker,
    density, densities, pin, pinChoices,
    toggle, close, selectTool,
    setDensity: setChosenDensity, setPin: setChosenPin,
    onPointerDownCapture, onClickCapture,
    preview: dragPreview, readout,
  };
}
