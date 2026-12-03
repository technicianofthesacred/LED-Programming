import { useRef, useState } from 'react';
import { DensitySelect } from './LayerOptions.jsx';
import { PIN_WORD, pinName } from './WiringPanel.jsx';
import './strip-advanced.css';

// Advanced for a selected GPIO: what the old GPIO options box offered (LEDs per
// meter for every strip on the pin), plus the lock on the pin's total. It takes
// the place of the strip's Advanced fold while a GPIO is selected in Wiring.

const COLLAPSED_KEY = 'lw_layout_advanced_collapsed';
function readCollapsed() {
  try { return window.localStorage.getItem(COLLAPSED_KEY) === '1'; } catch { return false; }
}
function writeCollapsed(value) {
  try { window.localStorage.setItem(COLLAPSED_KEY, value ? '1' : '0'); } catch { /* Kept in memory for this visit. */ }
}

const CHEVRON = <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m6 4 4 4-4 4"/></svg>;
const LOCK_SHUT = <svg viewBox="0 0 16 16" aria-hidden="true"><rect x="3.500" y="7" width="9" height="6.500" rx="1.200"/><path d="M5.500 7V5a2.500 2.500 0 0 1 5 0v2"/></svg>;
const LOCK_OPEN = <svg viewBox="0 0 16 16" aria-hidden="true"><rect x="3.500" y="7" width="9" height="6.500" rx="1.200"/><path d="M5.500 7V5a2.500 2.500 0 0 1 4.900-.7"/></svg>;

export function PinAdvanced({ pin, strips, actionsRef, locked = false, totalLocked = false, onToggleTotalLock, onApplied }) {
  const [collapsed, setCollapsedState] = useState(readCollapsed);
  const setCollapsed = value => { setCollapsedState(value); writeCollapsed(value); };
  const [error, setError] = useState('');
  const sectionRef = useRef(null);
  const actions = actionsRef?.current || {};
  const densities = strips.map(strip => actions.densityOf?.(strip.id));
  const mixed = new Set(densities).size > 1;
  const pixels = strips.reduce((sum, strip) => sum + (Number(strip.pixelCount) || 0), 0);
  const apply = value => {
    const live = actionsRef?.current || {};
    if (live.setDensityMany) { setError(live.setDensityMany(strips.map(strip => strip.id), value) || ''); onApplied?.(); return; }
    let firstError = '';
    const handled = new Set();
    // A divided strip shares one density, so it is applied once. Those go first:
    // they write the density table whole, which would undo a plain strip set before them.
    const ordered = [...strips].sort((a, b) => (live.densityScope?.(a.id) ? 0 : 1) - (live.densityScope?.(b.id) ? 0 : 1));
    for (const strip of ordered) {
      const scope = live.densityScope?.(strip.id) || '';
      if (scope) { if (handled.has(scope)) continue; handled.add(scope); }
      const message = live.setDensity?.(strip.id, value);
      if (message && !firstError) firstError = message;
    }
    setError(firstError);
    onApplied?.();
  };
  return (
    <section ref={sectionRef} className={`sadv${collapsed ? ' is-collapsed' : ''}`} data-testid="pin-advanced" aria-label="Advanced">
      <div className="pnl-bar" data-testid="pin-advanced-titlebar" title="Double-click to fold or unfold"
           onDoubleClick={() => setCollapsed(!collapsed)}>
        <button type="button" className="pnl-fold" data-testid="pin-advanced-fold" aria-expanded={!collapsed} aria-controls="padv-content"
                aria-label={collapsed ? 'Open Advanced' : 'Fold Advanced away'} title={collapsed ? 'Open Advanced' : 'Fold Advanced away'}
                onClick={() => setCollapsed(!collapsed)} onDoubleClick={event => event.stopPropagation()}>{CHEVRON}</button>
        <span className="pnl-title">Advanced</span>
        <span className="pnl-sub">{pinName(pin)}</span>
      </div>
      {!collapsed && (
        <div id="padv-content">
          <div className="sadv-body" data-testid="pin-advanced-body">
            <div className="sadv-row">
              <span className="sadv-label">On this {PIN_WORD}</span>
              <span data-testid="pin-advanced-summary">{strips.length === 1 ? '1 strip' : `${strips.length} strips`}, {pixels} LEDs</span>
            </div>
            <div className="sadv-row">
              <label className="sadv-label" htmlFor="pin-density">LEDs/m</label>
              <DensitySelect id="pin-density" testId="pin-density" label={`LEDs per meter for ${pinName(pin)}`} actions={actions}
                             value={densities[0]} mixed={mixed} disabled={locked} onChange={apply}/>
            </div>
            <p className="sadv-note">Sets every strip on this {PIN_WORD}. Select one strip to give it a different density.</p>
            <div className="sadv-row">
              <span className="sadv-label">Total</span>
              <button type="button" className="lyr-icon sadv-icon" data-testid={`wire-pin-lock-${pin}`} aria-pressed={totalLocked} disabled={locked}
                      aria-label={totalLocked ? `Unlock the total on ${pinName(pin)}` : `Lock the total on ${pinName(pin)}`}
                      title={totalLocked ? 'Total locked: plus and minus move LEDs between neighbouring strips' : 'Lock this total'}
                      onClick={onToggleTotalLock}>{totalLocked ? LOCK_SHUT : LOCK_OPEN}</button>
            </div>
            {locked && <p className="sadv-note" data-testid="pin-advanced-locked">Wiring is locked. Unlock it to change this.</p>}
            {error && <p className="sadv-error" role="alert">{error}</p>}
          </div>
        </div>
      )}
    </section>
  );
}
