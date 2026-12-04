import { useState } from 'react';

// Whether the Comps panel (the arrangement tabs) is folded. Remembered like
// the other panels' folds.
const COMPS_COLLAPSED_KEY = 'lw_layout_comps_collapsed';
function readCompsCollapsed() {
  try { return window.localStorage.getItem(COMPS_COLLAPSED_KEY) === '1'; } catch { return false; }
}
function writeCompsCollapsed(value) {
  try { window.localStorage.setItem(COMPS_COLLAPSED_KEY, value ? '1' : '0'); } catch { /* Kept in memory for this visit. */ }
}

export function useCompsCollapsed() {
  const [collapsed, setState] = useState(readCompsCollapsed);
  const set = value => { setState(value); writeCompsCollapsed(value); };
  return [collapsed, set];
}
