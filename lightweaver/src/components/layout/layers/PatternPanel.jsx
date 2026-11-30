import { useEffect, useMemo, useState } from 'react';
import { findLayer, flattenGrouping, setLayerLook, setLayerLookOn } from '../../../lib/groupings.js';
import { REAL_PATTERNS, REAL_PATTERN_BY_ID } from '../../../v3/v3-data.js';
import {
  LOOK_SPEED_SLIDER_MAX, LOOK_SPEED_SLIDER_MIN, lookSpeedToSliderValue, sliderValueToLookSpeed,
} from '../../../lib/controlScale.js';

// The Pattern panel, laid out like Illustrator's Color panel. The swatches are
// light patterns instead of colours. Picking one gives the selected layer that
// pattern; the bar under the swatches shows it moving; the sliders are its
// speed, brightness and hue shift. Double-click the tab row to fold it away.
//
// Ranges and formats match the Patterns screen (v3/lw-pattern.jsx):
//   Brightness 0.05 to 1, step 0.01, shown as a percentage
//   Speed      slider position 0 to 1000 (a log scale, see lib/controlScale.js),
//              shown as "1.00x"
//   Hue shift  -128 to 128, step 1, shown as the plain number

const COLLAPSED_KEY = 'lw_layout_pattern_panel_collapsed';
const RECENT_KEY = 'lw_layout_recent_patterns';
const RECENT_MAX = 12;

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
export function PatternPanel({ grouping, groupingId, target, mirrorName, update, onSelectLayer, onWrapStrip }) {
  const [collapsed, setCollapsedState] = useState(readCollapsed);
  const [recent, setRecent] = useState(readRecent);
  const [hoverId, setHoverId] = useState(null);
  const [applyState, setApplyState] = useState({ layerId: null, all: false });

  const layer = target.kind === 'layer' ? target.layer : null;
  const look = layer?.look || null;
  const mirrors = Boolean(layer?.mirrorOf);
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
  const targetName = layer ? target.path : target.kind === 'strip-in-layer' ? target.layerName : target.kind === 'loose-strip' ? target.stripName : '';

  let nameLine = '';
  if (target.kind === 'none') nameLine = 'Select a layer to give it a pattern.';
  else if (layer) {
    if (hovered) nameLine = hovered.label;
    else if (own) nameLine = layer.lookOn === false ? `${own.label} (effect off)` : own.label;
    else if (mirrors) nameLine = '';
    else nameLine = target.parentName ? `Plays with ${target.parentName}` : "Plays its first strip's pattern";
  }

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

  return (
    <section className={`ptn${collapsed ? ' is-collapsed' : ''}`} data-testid="pattern-panel" aria-label="Pattern">
      <div className="ptn-tabs" data-testid="pattern-tabs" title="Double-click to fold the panel away or open it"
           onDoubleClick={() => setCollapsed(!collapsed)}>
        <button type="button" className="ptn-fold" data-testid="pattern-fold" aria-expanded={!collapsed} aria-controls="ptn-body"
                aria-label={collapsed ? 'Open the Pattern panel' : 'Fold the Pattern panel away'} title={collapsed ? 'Open the Pattern panel' : 'Fold the Pattern panel away'}
                onClick={() => setCollapsed(!collapsed)} onDoubleClick={event => event.stopPropagation()}>{Icon.chevron}</button>
        <span className="ptn-tab">Pattern</span>
        <span className="ptn-target" title={targetName}>{targetName}</span>
      </div>

      {!collapsed && (
        <div className="ptn-body" id="ptn-body">
          {recent.length > 0 && (
            <div className="ptn-recent" data-testid="pattern-recent">
              <span className="ptn-recent-label">Recent</span>
              <div className="ptn-recent-row">
                {recent.map(id => REAL_PATTERN_BY_ID.get(id)).filter(Boolean).map(pattern => (
                  <button key={pattern.id} type="button" className="ptn-swatch" disabled={!canPick}
                          aria-label={`Recent: ${pattern.label}`} title={pattern.label} aria-pressed={look?.patternId === pattern.id}
                          data-testid={`pattern-recent-${pattern.id}`} style={{ background: patternGradient(pattern) }}
                          onMouseEnter={() => setHoverId(pattern.id)} onMouseLeave={() => setHoverId(null)}
                          onFocus={() => setHoverId(pattern.id)} onBlur={() => setHoverId(null)}
                          onClick={() => choose(pattern.id)}/>
                ))}
              </div>
            </div>
          )}

          <div className="ptn-swatches" data-testid="pattern-swatches" role="group" aria-label="Patterns">
            {REAL_PATTERNS.map(swatch)}
          </div>

          {target.kind === 'strip-in-layer' && (
            <div className="ptn-note">
              <p>Patterns go on layers. This strip plays with {target.layerName}.</p>
              <button type="button" className="btn" data-testid="pattern-select-layer" onClick={() => onSelectLayer(target.layerId)}>Select {target.layerName}</button>
            </div>
          )}
          {target.kind === 'loose-strip' && (
            <div className="ptn-note">
              <p>Patterns go on layers.</p>
              <button type="button" className="btn" data-testid="pattern-wrap-strip" onClick={() => onWrapStrip(target.stripId)}>Put it in a new layer</button>
            </div>
          )}

          {(target.kind === 'none' || layer) && (
            <p className="ptn-name" data-testid="pattern-name" aria-live="polite">{mirrors ? `This layer mirrors ${mirrorName}. Remove the mirror to give it a pattern.` : nameLine}</p>
          )}

          {layer && !mirrors && (
            <>
              <div className="ptn-preview" data-testid="pattern-preview-strip" aria-hidden="true">
                {shown && (
                  <div className="ptn-preview-fill" style={{
                    background: `linear-gradient(90deg, ${[...shown.pal, ...shown.pal].join(', ')})`,
                    animationDuration: `${duration}s`,
                    filter: `brightness(${look?.brightness ?? 1}) hue-rotate(${degrees}deg)`,
                  }}/>
                )}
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

              <div className="ptn-effect">
                <button type="button" className="ptn-toggle" data-testid="pattern-effect-toggle" disabled={!look}
                        aria-pressed={Boolean(look) && layer.lookOn !== false}
                        title={look ? 'Off: the layer above plays this layer again. The pattern and its settings are kept.' : 'This layer has no pattern of its own'}
                        onClick={() => update(current => setLayerLookOn(current, groupingId, layer.id, layer.lookOn === false))}>
                  {look && layer.lookOn === false ? 'Effect off' : 'Effect on'}
                </button>
                <button type="button" className="ptn-clear" data-testid="pattern-clear" disabled={!look}
                        title={look ? 'Remove this layer\'s own pattern' : 'This layer has no pattern of its own'}
                        onClick={() => update(current => setLayerLook(current, groupingId, layer.id, null))}>Clear</button>
              </div>
            </>
          )}
        </div>
      )}
    </section>
  );
}
