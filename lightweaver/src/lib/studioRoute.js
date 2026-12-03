// The URL hash is the single source of truth for which Studio screen is
// showing, and for which section of the card workspace is open.
//
// It used to share that job with a React `view` state, reconciled by an
// effect. Two writers, one meaning: in-app navigation moved the state and let
// the effect move the URL, while twenty-odd screens navigate by assigning
// window.location.hash directly. A hash assignment moves the URL immediately
// but delivers `hashchange` a task later, so between those two moments the
// state was stale — and an effect that reconciled from stale state stamped the
// old screen back over the destination. That is how the card's "continue to
// Patterns" handoff died: the owner picked a project, the URL became
// #screen=pattern, and the shell rewrote it to #screen=card before the
// listener ever ran.
//
// Deriving `view` from the hash removes the second writer instead of trying to
// referee it. Everything here is a pure function of a hash string, so
// reconciliation is idempotent: applying it to an already-canonical route is a
// no-op, and there is no stored state left to be stale.

export const DEFAULT_CARD_SECTION = 'overview';
export const FIRST_RUN_CARD_SECTION = 'setup';
const CARD_SECTION_KEYS = new Set(['setup', 'overview', 'install', 'settings', 'workshop', 'support', 'preferences', 'boards']);
const SUPPORT_TOOL_KEYS = new Set(['technician', 'guide', 'json', 'recovery', 'deployment', 'connection-log']);
const SETUP_TASK_KEYS = new Set([
  'connect-card', 'pair-card', 'reconnect-card', 'recover-operation',
  'update-firmware', 'configure-wifi', 'install-project', 'discover-lights',
  'place-lights', 'test-and-save', 'confirm-visible-lights',
  'load-matching-project', 'open-patterns',
]);

// Screens that were their own rail destination before the card workspace
// absorbed them. Every link, bookmark and printed handoff card carrying one
// still resolves, and a legacy hash is left in the URL as written rather than
// rewritten to its canonical form — `installRouteRef` and the install lock
// both compare against the exact string the owner arrived on.
export const LEGACY_CARD_SCREENS = new Set(['flash', 'settings', 'installer', 'production', 'setup']);

export const STUDIO_ROUTE_EVENT = 'lw-studio-route';

// Four rooms (approved 2026-12-02). A room is a pure function of the view:
// the screen ids stay the canonical routes, so the twenty-odd direct
// `window.location.hash = '#screen=pattern'` writers and every bookmark keep
// working, and there is still exactly one store of where the owner is.
// `home` is where a rail click on the room lands. There is no "last tab"
// memory per room: that would be a second store of the current screen.
export const STUDIO_ROOMS = Object.freeze([
  Object.freeze({ id: 'card', label: 'Card', views: Object.freeze(['card']), home: 'card' }),
  Object.freeze({ id: 'layout', label: 'Layout', views: Object.freeze(['layout']), home: 'layout' }),
  Object.freeze({ id: 'looks', label: 'Looks', views: Object.freeze(['pattern', 'look-design', 'pattern-lab']), home: 'pattern' }),
  Object.freeze({ id: 'play', label: 'Play', views: Object.freeze(['playlist', 'show']), home: 'playlist' }),
]);

export function roomForView(view) {
  return STUDIO_ROOMS.find(room => room.views.includes(view)) || null;
}

// One extra route key, `tab`, for the two rooms whose tabs split one screen:
// Looks › Stacks lives on the Patterns screen, Play › Scenes on the Show
// screen. Absent tab means the screen's first tab (Choose, Live sound), so
// existing links such as #screen=show&tool=microphone are unchanged.
const ROUTE_TABS = Object.freeze({ pattern: 'stacks', show: 'scenes' });

export function studioTabFromHash(hash, view) {
  const tab = routeParams(hash).get('tab');
  return tab && ROUTE_TABS[view] === tab ? tab : '';
}

function routeParams(hash) {
  const body = String(hash || '').replace(/^#/, '');
  // `#v3` and other bare fragments are not routes; parsing them would invent a
  // `screen` key out of the fragment name.
  return new URLSearchParams(body.includes('=') ? body : '');
}

export function isCardSection(section) {
  return CARD_SECTION_KEYS.has(section);
}

// Where a bare URL (no hash at all) lands, decided from the journey instead
// of a flag. A returning owner whose saved project is already complete for
// the card Studio remembers should never be forced back through the setup
// ladder just because they reopened Studio — "Existing installation verified
// → Open patterns; do not rerun setup merely because Studio reopened." Card
// Home is still the landing screen either way (the owner sees the connection
// before anything else), but a finished project lands on the overview, not
// the ladder.
//
// Pure and synchronous so it can run at bootstrap, before the card is ever
// probed: `savedProject` is the raw autosave payload's `layout` plus the
// persisted installation record (`{ layout, installation }` — see
// setupJourney.js's `layoutProgress` for the identical placement check, and
// projectLifecycle.js's `markInstalled`/`lifecycleRecordFromState` for the
// installation record shape). `rememberedCard` is the persisted card identity
// (`readPersistedCardIdentity` in cardIdentity.js). Deliberately NOT the
// `SETUP_SKIP_STORAGE_KEY` completion flag — that key records that Setup once
// finished, not that the project it finished for is still the one open and
// still bound to this exact card.
export function bareRouteFor({ savedProject, rememberedCard } = {}) {
  const cardId = String(rememberedCard?.id || '').trim();
  const layout = savedProject?.layout;
  const placementDone = layout?.starterPending === false
    && Array.isArray(layout.strips)
    && layout.strips.length > 0;
  const installedForThisCard = Boolean(cardId)
    && String(savedProject?.installation?.cardId || '').trim() === cardId;
  const complete = Boolean(cardId) && placementDone && installedForThisCard;
  return `#screen=card&section=${complete ? DEFAULT_CARD_SECTION : FIRST_RUN_CARD_SECTION}`;
}

export function isBridgeCallbackHash(hash) {
  return String(hash || '').startsWith('#bridge-result?');
}

export function isLayoutSpecsRoute(hash) {
  const params = routeParams(hash);
  return params.get('screen') === 'layout'
    && params.get('mode') === 'draw'
    && params.get('panel') === 'specs';
}

export function cardRouteFromHash(hash = '') {
  const params = routeParams(hash);
  const screen = String(params.get('screen') || '').toLowerCase();
  if (screen === 'flash') {
    return params.get('mode') === 'install'
      ? { section: 'install', supportTool: '' }
      : { section: 'support', supportTool: 'technician' };
  }
  if (screen === 'installer') return { section: 'support', supportTool: 'guide' };
  if (screen === 'production') return { section: 'workshop', supportTool: '' };
  if (screen === 'settings') return { section: 'preferences', supportTool: '' };
  // #screen=setup was its own rail destination before the merge.
  if (screen === 'setup') return { section: 'setup', supportTool: '' };
  const section = params.get('section');
  const safeSection = CARD_SECTION_KEYS.has(section) ? section : DEFAULT_CARD_SECTION;
  if (safeSection === 'support') {
    const tool = params.get('tool');
    return { section: safeSection, supportTool: SUPPORT_TOOL_KEYS.has(tool) ? tool : '' };
  }
  if (safeSection === 'setup') {
    const task = String(params.get('task') || '');
    if (task === 'update-firmware') return { section: 'install', supportTool: '' };
    return { section: safeSection, supportTool: '', task: SETUP_TASK_KEYS.has(task) ? task : '' };
  }
  return { section: safeSection, supportTool: '' };
}

export function normalizeStudioView(value, { screenKeys = [], fallbackView = 'layout' } = {}) {
  const requested = String(value || '').trim().toLowerCase();
  if (requested === 'patterns' || requested === 'looks') return 'pattern';
  if (requested === 'play') return 'playlist';
  if (LEGACY_CARD_SCREENS.has(requested)) return 'card';
  return screenKeys.includes(requested) ? requested : fallbackView;
}

export function studioViewFromHash(hash, options = {}) {
  // A bridge callback lands mid-handoff on a hash that names no screen. It
  // resolves to Layout, where the connection center opens over the piece.
  if (isBridgeCallbackHash(hash)) return 'layout';
  const params = routeParams(hash);
  const screen = params.get('screen');
  // Retired Test & Install tab: old bookmarks open Card install, not Layout.
  if (String(screen || '').toLowerCase() === 'layout' && params.get('mode') === 'wire') {
    return 'card';
  }
  return normalizeStudioView(screen || options.fallbackView, options);
}

// The route the given hash SHOULD be, once the screen it names is settled.
// Pure and idempotent — `canonicalStudioHash(canonicalStudioHash(h, v), v)`
// equals `canonicalStudioHash(h, v)`.
export function canonicalStudioHash(hash, view) {
  const params = routeParams(hash);
  const screen = String(params.get('screen') || '').toLowerCase();
  const incomingWireInstall = screen === 'layout' && params.get('mode') === 'wire';
  // Leave a legacy card entrance exactly as the owner arrived on it.
  if (view === 'card' && LEGACY_CARD_SCREENS.has(screen)) return String(hash || '');
  params.set('screen', view);
  if (view === 'card') {
    if (incomingWireInstall) {
      params.set('section', 'setup');
      params.set('task', 'install-project');
    } else if (params.get('section') === 'setup' && params.get('task') === 'update-firmware') {
      params.set('section', 'install');
      params.set('intent', 'update-card');
    } else if (!isCardSection(params.get('section'))) {
      params.set('section', DEFAULT_CARD_SECTION);
    }
    params.delete('mode');
    if (params.get('section') !== 'setup' || !SETUP_TASK_KEYS.has(params.get('task'))) params.delete('task');
  } else {
    params.delete('section');
    params.delete('task');
  }
  // `mode` is the Layout screen's Wire-drawing deep link (#screen=layout&mode=draw).
  // Old `mode=wire` is handled above as a Card install entrance.
  if (view !== 'layout' || params.get('mode') === 'install') params.delete('mode');
  if (view !== 'layout' || params.get('mode') !== 'draw' || params.get('panel') !== 'specs') params.delete('panel');
  // The Card Home update door is a view selection for one visit to Install.
  // Once the owner leaves that section, an ordinary install must resume its
  // saved commissioning stage rather than inherit the earlier update click.
  if (view !== 'card' || params.get('section') !== 'install') params.delete('intent');
  // `tab` survives only where it names a real tab of that screen.
  if (ROUTE_TABS[view] !== params.get('tab')) params.delete('tab');
  return `#${params.toString()}`;
}

// A subscribable view of window.location.hash.
//
// history.replaceState fires no `hashchange`, so in-app navigation has to send
// its own notification — synchronously, so that a caller which navigates and
// then reads the route back sees where it just went.
export function createStudioRouteStore(win = globalThis) {
  const read = () => String(win.location?.hash || '');
  const subscribe = listener => {
    win.addEventListener('hashchange', listener);
    win.addEventListener(STUDIO_ROUTE_EVENT, listener);
    return () => {
      win.removeEventListener('hashchange', listener);
      win.removeEventListener(STUDIO_ROUTE_EVENT, listener);
    };
  };
  const replace = hash => {
    const next = String(hash || '').startsWith('#') ? String(hash) : `#${hash || ''}`;
    if (read() === next) return false;
    try {
      win.history.replaceState(null, '', `${win.location.pathname}${win.location.search}${next}`);
    } catch {
      // Without history access the hash assignment is the only route we have;
      // it fires its own hashchange.
      win.location.hash = next;
      return true;
    }
    win.dispatchEvent(new Event(STUDIO_ROUTE_EVENT));
    return true;
  };
  // Screen changes and dedicated Card tool pages can be visited with Back.
  const push = (hash, state = null) => {
    const next = String(hash || '').startsWith('#') ? String(hash) : `#${hash || ''}`;
    if (read() === next) return false;
    try {
      win.history.pushState(state, '', `${win.location.pathname}${win.location.search}${next}`);
    } catch {
      win.location.hash = next;
      return true;
    }
    win.dispatchEvent(new Event(STUDIO_ROUTE_EVENT));
    return true;
  };
  return { read, subscribe, replace, push };
}
