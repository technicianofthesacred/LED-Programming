import { useEffect, useMemo, useRef, useState } from 'react';
import { findLayer, flattenGrouping, setLayerLook } from '../../../lib/groupings.js';
import { REAL_PATTERNS, REAL_PATTERN_BY_ID } from '../../../v3/v3-data.js';
import {
  LOOK_SPEED_SLIDER_MAX, LOOK_SPEED_SLIDER_MIN, lookSpeedToSliderValue, sliderValueToLookSpeed,
} from '../../../lib/controlScale.js';

// The Pattern panel, laid out like Illustrator's Color panel. The swatches are
// light patterns instead of colours. Picking one gives the selected layer that
// pattern; the bar under the swatches shows it moving; the sliders are its
// speed, brightness and hue shift. Double-click the title bar to fold it away.
//
// Ranges and formats match the Patterns screen (v3/lw-pattern.jsx):
//   Brightness 0.05 to 1, step 0.01, shown as a percentage
//   Speed      slider position 0 to 1000 (a log scale, see lib/controlScale.js),
//              shown as "1.00x"
//   Hue shift  -128 to 128, step 1, shown as the plain number

const COLLAPSED_KEY = 'lw_layout_pattern_panel_collapsed';
const RECENT_KEY = 'lw_layout_recent_patterns';
const RECENT_MAX = 12;
// The swatch box is resizable, in whole rows of swatches (30px and a 3px gap).
const SWATCH_H_KEY = 'lw_layout_pattern_swatch_h';
const SWATCH_ROW = 33;
const SWATCH_H_MIN = SWATCH_ROW;
const SWATCH_H_MAX = 8 * SWATCH_ROW;
const SWATCH_H_DEFAULT = 2 * SWATCH_ROW;
const clampSwatchH = value => Math.min(SWATCH_H_MAX, Math.max(SWATCH_H_MIN, Math.round(value)));

export const DEFAULT_LOOK = { speed: 1, brightness: 1, hueShift: 0 };

export const patternGradient = pattern => (pattern?.pal?.length ? `linear-gradient(90deg, ${pattern.pal.join(', ')})` : undefined);

function readCollapsed() {
  try { return window.localStorage.getItem(COLLAPSED_KEY) === '1'; } catch { return false; }
}
function writeCollapsed(value) {
  try { window.localStorage.setItem(COLLAPSED_KEY, value ? '1' : '0'); } catch { /* Kept in memory for this visit. */ }
}
function readRecent() {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(RECENT_KEY) || '[]');
    return Array.isArray(parsed) ? parsed.filter(id => REAL_PATTERN_BY_ID.has(id)).slice(0, RECENT_MAX) : [];
  } catch { return []; }
}
function readSwatchH() {
  try {
    const raw = window.localStorage.getItem(SWATCH_H_KEY);
    const value = raw == null ? NaN : Number(raw);
    return Number.isFinite(value) ? clampSwatchH(value) : SWATCH_H_DEFAULT;
  } catch { return SWATCH_H_DEFAULT; }
}
function writeSwatchH(value) {
  try { window.localStorage.setItem(SWATCH_H_KEY, String(value)); } catch { /* Kept in memory for this visit. */ }
}
function writeRecent(list) {
  try { window.localStorage.setItem(RECENT_KEY, JSON.stringify(list)); } catch { /* Kept in memory for this visit. */ }
}

const Icon = {
  chevron: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m6 4 4 4-4 4"/></svg>,
};

// A labelled range input with its value in mono text on the right. `prefix`
// picks the class family so the panel and the dialog can each style it.
export function LookSlider({ prefix, label, testId, value, min, max, step, shown, disabled, onChange }) {
  return (
    <label className={`${prefix}-slider`}>
      <span className={`${prefix}-slider-label`}>{label}</span>
      <input type="range" data-testid={testId} min={min} max={max} step={step} value={value} disabled={disabled}
             aria-label={label} onChange={event => onChange(Number(event.target.value))}/>
      <span className={`${prefix}-slider-value`}>{shown}</span>
    </label>
  );
}

// The three look sliders for one look, as the Patterns screen words them.
export function LookSliders({ prefix, look, disabled, testIds = true, onChange }) {
  const current = look || { patternId: '', ...DEFAULT_LOOK };
  return (
    <>
      <LookSlider prefix={prefix} label="Speed" testId={testIds ? 'pattern-speed' : undefined} value={lookSpeedToSliderValue(current.speed)}
                  min={LOOK_SPEED_SLIDER_MIN} max={LOOK_SPEED_SLIDER_MAX} step={1} shown={`${current.speed.toFixed(2)}×`} disabled={disabled}
                  onChange={position => onChange({ speed: sliderValueToLookSpeed(position) })}/>
      <LookSlider prefix={prefix} label="Brightness" testId={testIds ? 'pattern-brightness' : undefined} value={current.brightness}
                  min={0.05} max={1} step={0.01} shown={`${Math.round(current.brightness * 100)}%`} disabled={disabled}
                  onChange={brightness => onChange({ brightness })}/>
      <LookSlider prefix={prefix} label="Hue" testId={testIds ? 'pattern-hue' : undefined} value={current.hueShift}
                  min={-128} max={128} step={1} shown={String(current.hueShift)} disabled={disabled}
                  onChange={hueShift => onChange({ hueShift })}/>
    </>
  );
}

// A change applied to one layer, or to every layer in the grouping whose own
// pattern was `matchId`. The set is read from the stored state, not from what
// was last drawn, so a fast second change cannot miss a layer.
export function applyLookChange(update, groupingId, layerId, change, { all = false, matchId = null } = {}) {
  update(current => {
    const grouping = current.groupings.find(item => item.id === groupingId);
    if (!grouping) return current;
    const ids = all && matchId
      ? flattenGrouping(grouping).filter(row => row.type === 'layer' && row.layer.look?.patternId === matchId).map(row => row.layer.id)
      : [layerId];
    let next = current;
    for (const id of ids) {
      const layer = findLayer(grouping, id);
      if (!layer?.look && id !== layerId) continue;
      const base = layer?.look || { patternId: change.patternId || '', ...DEFAULT_LOOK };
      next = setLayerLook(next, groupingId, id, { ...base, ...change });
    }
    return next;
  });
}

// target is one of:
//   { kind: 'none' }                      nothing, or several things, selected
//   { kind: 'layer', layer, path, parentName }
//   { kind: 'strip-in-layer', stripName, layerId, layerName }
//   { kind: 'loose-strip', stripId, stripName }
// TODO(strip patterns): a strip target is handled here. Until strips can take
// a pattern of their own, canPick stays false for them and the swatches are disabled.
export function PatternPanel({ grouping, groupingId, target, update }) {
  const [collapsed, setCollapsedState] = useState(readCollapsed);
  const [recent, setRecent] = useState(readRecent);
  const [hoverId, setHoverId] = useState(null);
  const [applyState, setApplyState] = useState({ layerId: null, all: false });
  const [swatchH, setSwatchHState] = useState(readSwatchH);
  const resizing = useRef(null); // { startY, startH, pointerId } while the handle is held
  const setSwatchH = (value, save = true) => {
    const next = clampSwatchH(value);
    setSwatchHState(next);
    if (save) writeSwatchH(next);
  };

  const layer = target.kind === 'layer' ? target.layer : null;
  const look = layer?.look || null;
  const mirrors = Boolean(layer?.mirrorOf);
  // TODO(strip patterns): enable picking for 'strip-in-layer' and 'loose-strip' targets here.
  const canPick = Boolean(layer) && !mirrors;

  const setCollapsed = value => { setCollapsedState(value); writeCollapsed(value); };

  // The other layers that play this same pattern as their own.
  const sharing = useMemo(() => {
    if (!look) return [];
    return flattenGrouping(grouping)
      .filter(row => row.type === 'layer' && row.layer.id !== layer.id && row.layer.look?.patternId === look.patternId)
      .map(row => row.layer.id);
  }, [grouping, layer, look]);
  const showApply = sharing.length > 0;
  // Resets to "This layer" whenever another layer is selected.
  const applyAll = showApply && applyState.layerId === layer.id && applyState.all;

  // A hover left behind by a swatch that went away must not stick.
  useEffect(() => { setHoverId(null); }, [layer?.id]);

  const choose = patternId => {
    if (!canPick) return;
    applyLookChange(update, groupingId, layer.id, { patternId }, { all: applyAll, matchId: look?.patternId });
    const next = [patternId, ...recent.filter(id => id !== patternId)].slice(0, RECENT_MAX);
    setRecent(next);
    writeRecent(next);
  };
  const changeLook = change => {
    if (!layer || !look) return;
    applyLookChange(update, groupingId, layer.id, change, { all: applyAll, matchId: look.patternId });
  };

  const own = look ? REAL_PATTERN_BY_ID.get(look.patternId) : null;
  const hovered = canPick && hoverId ? REAL_PATTERN_BY_ID.get(hoverId) : null;
  const shown = hovered || own;
  const clearOwn = () => {
    if (!canPick) return;
    update(current => setLayerLook(current, groupingId, layer.id, null));
  };
  const targetName = layer ? target.path : target.kind === 'strip-in-layer' ? target.layerName : target.kind === 'loose-strip' ? target.stripName : '';

  let nameLine = '';
  if (hovered) nameLine = hovered.label;
  else if (layer && own) nameLine = layer.lookOn === false ? `${own.label} (effect off)` : own.label;

  const duration = Math.min(40, Math.max(0.6, 8 / Math.max(0.05, look?.speed ?? 1)));
  const degrees = ((look?.hueShift ?? 0) / 255) * 360;
  const swatch = pattern => (
    <button key={pattern.id} type="button" className="ptn-swatch" disabled={!canPick}
            aria-label={pattern.label} title={pattern.label} aria-pressed={look?.patternId === pattern.id}
            data-testid={`pattern-swatch-${pattern.id}`} style={{ background: patternGradient(pattern) }}
            onMouseEnter={() => setHoverId(pattern.id)} onMouseLeave={() => setHoverId(null)}
            onFocus={() => setHoverId(pattern.id)} onBlur={() => setHoverId(null)}
            onClick={() => choose(pattern.id)}/>
  );

  const noneSwatch = (
    <button key="none" type="button" className="ptn-swatch ptn-swatch-none" disabled={!canPick}
            aria-label="No pattern of its own" title="No pattern of its own" aria-pressed={canPick && !look}
            data-testid="pattern-swatch-none" onClick={clearOwn}>
      <svg viewBox="0 0 30 30" aria-hidden="true"><path d="M5 25 25 5"/></svg>
    </button>
  );

  return (
    <section className={`ptn${collapsed ? ' is-collapsed' : ''}`} data-testid="pattern-panel" aria-label="Pattern">
      <div className="pnl-bar" data-testid="pattern-titlebar" title="Double-click to fold or unfold"
           onDoubleClick={() => setCollapsed(!collapsed)}>
        <button type="button" className="pnl-fold" data-testid="pattern-fold" aria-expanded={!collapsed} aria-controls="ptn-body"
                aria-label={collapsed ? 'Open the Pattern panel' : 'Fold the Pattern panel away'} title={collapsed ? 'Open the Pattern panel' : 'Fold the Pattern panel away'}
                onClick={() => setCollapsed(!collapsed)} onDoubleClick={event => event.stopPropagation()}>{Icon.chevron}</button>
        <span className="pnl-title">Pattern</span>
        <span className="pnl-sub" title={targetName}>{targetName}</span>
      </div>

      {!collapsed && (
        <div className="ptn-body" id="ptn-body">
          <div className="ptn-swatches" data-testid="pattern-swatches" role="group" aria-label="Patterns"
               style={{ '--ptn-swatch-h': `${swatchH}px` }}>
            {recent.length > 0 && (
              <span className="ptn-recent" data-testid="pattern-recent" role="group" aria-label="Recent patterns">
                {recent.map(id => REAL_PATTERN_BY_ID.get(id)).filter(Boolean).map(pattern => (
                  <button key={pattern.id} type="button" className="ptn-swatch" disabled={!canPick}
                          aria-label={`Recent: ${pattern.label}`} title={pattern.label} aria-pressed={look?.patternId === pattern.id}
                          data-testid={`pattern-recent-${pattern.id}`} style={{ background: patternGradient(pattern) }}
                          onMouseEnter={() => setHoverId(pattern.id)} onMouseLeave={() => setHoverId(null)}
                          onFocus={() => setHoverId(pattern.id)} onBlur={() => setHoverId(null)}
                          onClick={() => choose(pattern.id)}/>
                ))}
                <span className="ptn-divider" aria-hidden="true"/>
              </span>
            )}
            {noneSwatch}
            {REAL_PATTERNS.map(swatch)}
          </div>

          {layer && !mirrors && (
            <>
              <div className="ptn-preview" data-testid="pattern-preview-strip">
                {shown && (
                  <div className="ptn-preview-fill" aria-hidden="true" style={{
                    background: `linear-gradient(90deg, ${[...shown.pal, ...shown.pal].join(', ')})`,
                    animationDuration: `${duration}s`,
                    filter: `brightness(${look?.brightness ?? 1}) hue-rotate(${degrees}deg)`,
                  }}/>
                )}
                <span className="ptn-name" data-testid="pattern-name" aria-live="polite">{nameLine}</span>
              </div>

              <div className="ptn-sliders">
                <LookSliders prefix="ptn" look={look} disabled={!look} onChange={changeLook}/>
              </div>

              {showApply && (
                <div className="ptn-apply">
                  <span className="ptn-apply-text">{own?.label || look.patternId} is also on {sharing.length} other layer{sharing.length === 1 ? '' : 's'}</span>
                  <div className="ptn-seg" role="group" aria-label="Apply changes to">
                    <button type="button" data-testid="pattern-apply-this" aria-pressed={!applyAll}
                            onClick={() => setApplyState({ layerId: layer.id, all: false })}>This layer</button>
                    <button type="button" data-testid="pattern-apply-all" aria-pressed={applyAll}
                            onClick={() => setApplyState({ layerId: layer.id, all: true })}>All {sharing.length + 1}</button>
                  </div>
                </div>
              )}
            </>
          )}
          <div className="ptn-resize" data-testid="panel-resize" role="separator" aria-orientation="horizontal" tabIndex={0}
               aria-label="Resize the pattern swatches" aria-valuemin={SWATCH_H_MIN} aria-valuemax={SWATCH_H_MAX} aria-valuenow={swatchH}
               title="Drag to make the swatches taller or shorter"
               onPointerDown={event => {
                 if (event.button !== 0) return;
                 resizing.current = { startY: event.clientY, startH: swatchH, pointerId: event.pointerId };
                 try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* Pointer already gone. */ }
                 event.currentTarget.dataset.active = 'true';
               }}
               onPointerMove={event => {
                 const held = resizing.current;
                 if (held && held.pointerId === event.pointerId) setSwatchH(held.startH + event.clientY - held.startY, false);
               }}
               onPointerUp={event => {
                 const held = resizing.current;
                 if (!held || held.pointerId !== event.pointerId) return;
                 resizing.current = null;
                 delete event.currentTarget.dataset.active;
                 setSwatchH(held.startH + event.clientY - held.startY);
               }}
               onPointerCancel={event => {
                 resizing.current = null;
                 delete event.currentTarget.dataset.active;
                 setSwatchH(swatchH);
               }}
               onKeyDown={event => {
                 if (event.key === 'ArrowUp') { event.preventDefault(); setSwatchH(swatchH - SWATCH_ROW); }
                 else if (event.key === 'ArrowDown') { event.preventDefault(); setSwatchH(swatchH + SWATCH_ROW); }
               }}/>
        </div>
      )}
    </section>
  );
}
