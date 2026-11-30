// The single entry contract for "the owner wants something from the card".
//
// The Studio grew ~60 bespoke entry points into the card flows — footer chips
// that get DOM-clicked from other screens, hash strings assembled inline, and
// setup tasks reached by guessing the task id. Every caller now names an
// INTENT and this module decides, from the derived card lifecycle and setup
// journey, whether the caller may proceed in place, which hash to route to, or
// that the Connection Center should open. Resolution is a pure function so the
// decision table is testable without a DOM; `openCardFlow` is the thin
// executor that moves the URL or dispatches the connect-panel event.

import { setupTaskRoute } from './setupJourney.js';
import { readCardCommissioning } from './cardCommissioningFlow.js';
import { rememberCardReturnIntent } from './cardReturnIntent.js';

// The Connection Center lives in the app shell. Screens used to open it by
// document.querySelector('[data-testid="card-link-status"]').click() — a DOM
// dependency on the footer chip's test id. The shell listens for this event
// instead, so any screen can ask for the panel without knowing the footer.
export const OPEN_CONNECT_PANEL_EVENT = 'lw-open-connect-panel';

export const CARD_FLOW_INTENTS = Object.freeze([
  'connect',
  'fix',
  'adopt-project',
  'push',
  'update-firmware',
  'install-project',
  'configure-wifi',
  'discover-strips',
  'recover-lights',
  'recover-operation',
  'edit-on-card',
  'batch',
]);

// Setup tasks that are answered by the Connection Center overlay rather than
// the Setup screen: the owner's problem is the link itself.
const CONNECT_PANEL_TASKS = new Set(['connect-card', 'pair-card', 'reconnect-card']);

const proceed = () => ({ action: 'proceed' });
const route = hash => ({ action: 'route', hash });
const connectPanel = connectIntent => ({ action: 'connect-panel', connectIntent });

function journeyTaskId({ lifecycle, journey }) {
  return journey?.taskId || journey?.nextAction?.taskId || lifecycle?.setupTaskId || '';
}

function journeyBlocked(journey) {
  return Array.isArray(journey?.blockers) && journey.blockers.length > 0;
}

function resolveFix(context) {
  const taskId = journeyTaskId(context);
  if (!taskId) return route('#screen=card&section=setup');
  return route(setupTaskRoute(taskId));
}

function resolveConnect(context) {
  const { lifecycle } = context;
  if (lifecycle?.state === 'ready') return proceed();
  const taskId = journeyTaskId(context);
  // A connected exact card whose remaining work is a project question
  // (load-matching-project, install-project, …) must go to the Setup task —
  // never back to the Connection Center, which is the ping-pong that made
  // "Find my card" send the owner in circles. Only a genuinely link-shaped
  // task (or a caller with no derived state at all, matching the legacy
  // footer-chip behaviour for unknown states) opens the panel.
  if (!taskId) return connectPanel('connect-card');
  if (CONNECT_PANEL_TASKS.has(taskId)) return connectPanel(taskId);
  return route(setupTaskRoute(taskId));
}

export function resolveCardIntent(intent, context = {}) {
  const { lifecycle, journey } = context;
  switch (intent) {
    case 'connect':
      return resolveConnect({ lifecycle, journey });
    case 'fix':
      return resolveFix({ lifecycle, journey });
    case 'adopt-project':
      return route(setupTaskRoute('load-matching-project'));
    case 'push':
      if (lifecycle?.commandReady === true && !journeyBlocked(journey)) return proceed();
      return resolveFix({ lifecycle, journey });
    case 'update-firmware':
      return route('#screen=card&section=install');
    case 'install-project':
      // Same rule as configure-wifi below: a resumable commissioning stage
      // means the Install screen's commissioning panel is already
      // mid-conversation with this exact card and holds the saved project
      // waiting to go back on it. Routing past that to the ordinary setup
      // task left the owner on a task with nothing to press. Without a
      // resumable stage this is an ordinary project install and stays on
      // Setup — it is never the firmware flasher.
      return context.resumableCommissioning === true
        ? route('#screen=card&section=install')
        : context.startProjectInstall === true
          ? route(`${setupTaskRoute('install-project')}&next=patterns${context.installerSetup ? '&installer=1' : ''}`)
        : route(setupTaskRoute('install-project'));
    case 'configure-wifi':
      // Wi-Fi is a JOIN problem unless an in-flight commissioning stage or
      // exact-card preserving USB update owns the next step. Those resume in
      // Install. Without either, routing to Install landed on the USB
      // "Find your connected card" installer — a misdirect for an owner whose
      // card is sitting on its own setup network. The Connect panel's
      // setup-network join steps are the surface that actually finishes it.
      return context.resumableCommissioning === true || context.resumablePreservingUsbUpdate === true
        ? route('#screen=card&section=install')
        : connectPanel('setup-network');
    case 'discover-strips':
      return route('#screen=discovery');
    case 'recover-lights':
    case 'recover-operation':
      return route(setupTaskRoute('recover-operation'));
    case 'edit-on-card':
      // Preserving any ?editPattern/?editLook query intent is the caller's
      // job — this only names the destination section.
      return route('#screen=card&section=overview');
    case 'batch':
      return route('#screen=card&section=workshop');
    default:
      throw new TypeError(`Unknown card flow intent: ${String(intent)}`);
  }
}

// The stages lw-flash's Install screen resumes its commissioning panel for
// (the third lw-flash trigger, web-serial install-safely, additionally
// depends on that screen's own install state, so it is deliberately not part
// of this routing question).
const RESUMABLE_COMMISSIONING_STAGES = new Set(['set-up-card', 'check-lights']);

export function hasResumableCommissioning(flow = readCardCommissioning()) {
  return RESUMABLE_COMMISSIONING_STAGES.has(flow?.stage ?? flow?.flow?.stage ?? '');
}

const RESUMABLE_USB_UPDATE_PHASES = new Set([
  'sending', 'verification-unknown', 'restarting', 'pending-reboot', 'probation', 'valid',
]);

// Navigation eligibility only. A managed USB attempt can still reach LAN
// verification after the public release has moved on. USB setup and a new
// update still require the verified release and exact card evidence.
export function hasResumablePreservingUsbUpdate({ session, cardId, releaseManifest } = {}) {
  return Boolean(session?.mode === 'usb'
    && RESUMABLE_USB_UPDATE_PHASES.has(session.phase)
    && cardId && session.cardId === cardId
    && (session.usbRecoveryId || (releaseManifest
      && session.targetBuildId === releaseManifest.buildId
      && session.targetFirmwareVersion === releaseManifest.firmwareVersion
      && session.targetBuildNumber === releaseManifest.buildNumber)));
}

// Intents that TAKE the owner away from what they were doing to deal with the
// card. Entering one from a working screen records where they were, so the
// completed setup can offer them the way back instead of always landing them on
// Patterns. A `connect` or a `batch` is not on this list: those are asked FROM
// the card surface, so there is nothing to return to.
const RETURN_INTENT_INTENTS = new Set([
  'fix',
  'push',
  'install-project',
  'recover-lights',
  'recover-operation',
]);

export function openCardFlow(intent, context = {}) {
  // The resolver stays pure: commissioning state is an input. Callers that
  // already know it pass it; everyone else gets it read here, at call time.
  const enriched = (intent === 'configure-wifi' || intent === 'install-project')
    && context.resumableCommissioning === undefined
    ? { ...context, resumableCommissioning: hasResumableCommissioning() }
    : context;
  const resolution = resolveCardIntent(intent, enriched);
  // Only when the owner is actually being moved. `proceed` keeps them where
  // they are, so there is no interruption to come back from — and recording one
  // would leave a stale destination for the next completed setup to honour.
  if (RETURN_INTENT_INTENTS.has(intent) && resolution.action !== 'proceed') {
    rememberCardReturnIntent({
      hash: typeof window !== 'undefined' ? window.location?.hash : '',
      cardId: context.cardId || '',
    });
  }
  if (resolution.action === 'route') {
    window.location.hash = resolution.hash;
  } else if (resolution.action === 'connect-panel') {
    window.dispatchEvent(new CustomEvent(OPEN_CONNECT_PANEL_EVENT, {
      detail: { connectIntent: resolution.connectIntent },
    }));
  }
  return resolution;
}
