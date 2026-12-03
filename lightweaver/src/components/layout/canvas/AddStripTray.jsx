import './add-strip.css';
import { ADD_STRIP_TOOLS, trayHint } from '../../../lib/addStripTool.js';
import { GpioOptions } from '../modes/DrawModePanel.jsx';

// Icons for the tray, drawn like the ones in the Wiring and Arrange panels:
// one 16px box, stroke only, the colour from the button.
const ICONS = {
  pen: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 13l.8-3L11 2.800 13.200 5 6 12.200zM9.800 4l2.200 2.200"/></svg>,
  line: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 13L13 3"/><circle cx="3" cy="13" r="1"/><circle cx="13" cy="3" r="1"/></svg>,
  circle: <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5.500"/></svg>,
  square: <svg viewBox="0 0 16 16" aria-hidden="true"><rect x="3" y="3" width="10" height="10"/></svg>,
  rings: <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="2"/><circle cx="8" cy="8" r="3.800"/><circle cx="8" cy="8" r="5.600"/></svg>,
  spiral: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 8.500a.8.8 0 1 1 .8-.8 2 2 0 1 1-2-2 3.600 3.600 0 1 1-3.600 3.600 5.200 5.200 0 1 1 5.200 5.200"/></svg>,
  grid: <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.500 3.500h11M13.500 7h-11M2.500 10.500h11M13.500 14h-11" transform="translate(0 -.8)"/></svg>,
};

// The tray over the artwork while the Add strip tool is open: which tool, the
// reel density and the pin for the strip about to be made, and Done. It does
// not touch the strips itself; the hook that owns the tool does.
export function AddStripTray({ tool, onTool, density, densities, onDensity, pin, pinChoices, onPin, onDone }) {
  return (
    <div className="add-strip-tray" data-testid="add-strip-tray" role="toolbar" aria-label="Add a strip">
      <div className="add-strip-tools" role="group" aria-label="Tool">
        {ADD_STRIP_TOOLS.map(item => (
          <button key={item.key} type="button" className="add-strip-tool"
                  data-testid={`add-strip-tool-${item.key}`}
                  aria-pressed={tool === item.key}
                  aria-label={item.label}
                  title={`${item.label}: ${item.hint}`}
                  onClick={() => onTool(item.key)}>
            {ICONS[item.key]}
          </button>
        ))}
      </div>
      <label className="add-strip-field">
        <span>LEDs/m</span>
        <select data-testid="add-strip-density" aria-label="LEDs per meter for the new strip"
                value={density} onChange={event => onDensity(Number(event.target.value))}>
          {densities.map(value => <option key={value} value={value}>{value}</option>)}
        </select>
      </label>
      <label className="add-strip-field">
        <span>Pin</span>
        <select data-testid="add-strip-pin" aria-label="Pin for the new strip"
                value={pin ?? ''} onChange={event => onPin(Number(event.target.value))}>
          {pin === undefined && <option value="">No available pin</option>}
          <GpioOptions choices={pinChoices} />
        </select>
      </label>
      <button type="button" className="add-strip-done" data-testid="add-strip-done" onClick={onDone}>Done</button>
      {trayHint(tool) && <p className="add-strip-hint" data-testid="add-strip-hint">{trayHint(tool)}</p>}
    </div>
  );
}

// The readout that follows the pointer while a shape is dragged or a pen path
// is drawn: "32 LEDs, 0.53 m", or "3 strips, 96 LEDs".
export function AddStripReadout({ text, x, y }) {
  return (
    <div className="add-strip-readout" data-testid="add-strip-readout" role="status" style={{ left: x, top: y }}>
      {text}
    </div>
  );
}
