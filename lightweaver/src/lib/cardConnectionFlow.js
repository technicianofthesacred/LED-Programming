import { classifyCardReadiness } from './cardReadiness.js';
import { setupNetworkLabelForCardId } from './cardIdentity.js';

export const CARD_CONNECTION_ACTION_IDS = Object.freeze([
  'ready-browser-usb',
  'escape-insecure-card-frame',
  'ready-local-card',
  'pair-local-card',
  'card-needs-project',
  'needs-card-update',
  'relearn-current-card',
  'launch-native-bridge',
  'install-native-bridge',
  'handoff-supported-device',
  'wrong-card',
  'recoverable-failure',
  'needs-safe-recovery',
]);

const ACTION_COPY = Object.freeze({
  'ready-browser-usb': Object.freeze({
    legacyId: 'web-serial-install',
    title: 'Connect the card by USB',
    explanation: 'Plug the Lightweaver card into this computer with a data cable, then choose the card.',
    primaryLabel: 'Choose USB card',
  }),
  'escape-insecure-card-frame': Object.freeze({
    legacyId: 'supported-browser-handoff',
    title: 'Open secure installer',
    explanation: 'Studio is inside the local card page, where USB installation is blocked. Open the secure installer in its own tab.',
    primaryLabel: 'Open secure installer',
  }),
  'ready-local-card': Object.freeze({
    legacyId: 'connected',
    title: 'Ready for light check',
    explanation: 'Studio verified the connected card and can control it now.',
    primaryLabel: 'Continue',
  }),
  'pair-local-card': Object.freeze({
    legacyId: 'reconnect-known-card',
    title: 'Pair this Lightweaver card',
    explanation: 'Studio found a Lightweaver card on this network. Pair it once so only this card receives your commands.',
    primaryLabel: 'Connect',
  }),
  'card-needs-project': Object.freeze({
    legacyId: 'connected',
    title: 'Blank — load a project',
    explanation: 'Install your project so the card plays your design instead of its factory defaults.',
    primaryLabel: 'Install your project',
  }),
  'relearn-current-card': Object.freeze({
    legacyId: 'connected',
    title: 'This card is up to date',
    explanation: 'This card is already running the current Lightweaver software. Studio had an older note of it. Nothing needs installing.',
    primaryLabel: 'Use this card',
  }),
  'needs-card-update': Object.freeze({
    legacyId: 'web-serial-install',
    title: 'Update this Lightweaver card',
    explanation: 'Keep the card plugged into this computer and install the current Lightweaver software.',
    primaryLabel: 'Update card',
  }),
  'launch-native-bridge': Object.freeze({
    legacyId: 'supported-browser-handoff',
    title: 'Continue in secure Lightweaver Studio',
    explanation: 'The Lightweaver USB helper is not available yet. Use secure Studio in a browser with USB support, or continue on another supported computer.',
    primaryLabel: 'Show supported options',
  }),
  'install-native-bridge': Object.freeze({
    legacyId: 'connector-fallback',
    title: 'Continue in secure Lightweaver Studio',
    explanation: 'The Lightweaver USB helper is not available yet. Use secure Studio in a browser with USB support, or continue on another supported computer.',
    primaryLabel: 'Show supported options',
  }),
  'handoff-supported-device': Object.freeze({
    legacyId: 'supported-device-handoff',
    title: 'Continue on a computer',
    explanation: 'Plug the card into a Mac, Windows, or Linux computer and open Lightweaver Studio there.',
    primaryLabel: 'Show computer steps',
  }),
  'wrong-card': Object.freeze({
    legacyId: 'reconnect-known-card',
    title: 'Connect the expected card',
    explanation: 'Studio found a different Lightweaver card. Unplug it and connect the expected card.',
    primaryLabel: 'Check again',
  }),
  'recoverable-failure': Object.freeze({
    legacyId: 'retry-card-page',
    title: 'Check the card and try again',
    explanation: 'Keep the card powered, check that its page is open, then try the connection again.',
    primaryLabel: 'Try again',
  }),
  'needs-safe-recovery': Object.freeze({
    legacyId: 'connector-fallback',
    title: 'Recover the card safely',
    explanation: 'Leave the card powered and connected. Follow the recovery steps before writing to it again.',
    primaryLabel: 'Start safe recovery',
  }),
});

const UPDATE_REASONS = new Set([
  'identity-missing',
  'firmware-too-old',
  'wrong-firmware-version',
  'wrong-firmware-build',
]);
const TRANSIENT_REASONS = new Set([
  'popup-blocked',
  'no-answer',
  'card-page-closed',
  'card-stopped-answering',
  'card-unreachable',
  'bridge-missing',
  'never-connected',
  'recovery-timeout',
]);
const LOCAL_CARD_RECOVERY_REASONS = new Set([
  'no-answer',
  'card-page-closed',
  'card-stopped-answering',
  'card-unreachable',
  'bridge-missing',
  'never-connected',
  'recovery-timeout',
]);
const UNCERTAIN_REASONS = new Set([
  'preview-unconfirmed',
  'recovery-unconfirmed',
  'write-status-unknown',
  'recovery-status-unknown',
]);
const MOBILE_PLATFORMS = new Set(['android', 'ios']);
const DESKTOP_PLATFORMS = new Set(['macos', 'windows', 'linux']);

function action(id, additions = {}) {
  const copy = ACTION_COPY[id];
  if (!copy || !CARD_CONNECTION_ACTION_IDS.includes(id)) {
    throw new RangeError(`Unknown card connection action: ${String(id)}`);
  }
  return { id, ...copy, ...additions };
}

// A reason the owner can clear by simply trying again — as opposed to
// evidence that something is wrong with the card, project, or firmware.
// Exported for cardActionAuthority, which marks these verdicts retryable.
export function isTransientCardConnectionReason(reason) {
  return TRANSIENT_REASONS.has(reason);
}

// The busy "Studio is checking the card" presentation. One copy source: the
// connecting/reconnecting/revalidating branch below and the authority's
// `confirming` verdict (a verified transport whose readiness evidence has not
// arrived yet) both render exactly this.
export function connectingCardAction() {
  return action('recoverable-failure', {
    title: 'Connecting to the Lightweaver card',
    explanation: 'Keep the card powered and leave its page open while Studio checks it.',
    primaryLabel: 'Connecting…',
    busy: true,
    pending: true,
    primaryDisabled: true,
  });
}

// Exact agreement with the signed release Studio itself publishes. Anything
// less than an exact build match must keep the ordinary update question.
function matchesReleaseFirmware(card, release) {
  if (!card || !release) return false;
  const buildId = String(card.buildId || '').trim();
  const releaseBuildId = String(release.buildId || '').trim();
  if (!buildId || buildId !== releaseBuildId) return false;
  const version = String(card.firmwareVersion || '').trim();
  const releaseVersion = String(release.firmwareVersion || '').trim();
  return !releaseVersion || version === releaseVersion;
}

function hasCardIdentity(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value.id ?? value.cardId;
  if (typeof candidate !== 'string') return false;
  const id = candidate.trim();
  return id.length > 0 && id.length <= 64;
}

function cardLabel(value, fallback) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fallback;
  if (typeof value.name === 'string') {
    const name = value.name.trim().slice(0, 128);
    if (name) return name;
  }
  if (hasCardIdentity(value)) return (value.id ?? value.cardId).trim();
  return fallback;
}

function isMobile(capabilities) {
  return capabilities.isMobile === true || MOBILE_PLATFORMS.has(capabilities.platform);
}

function requiresInstaller(intent, reason) {
  return intent === 'blank-card' || intent === 'deep-recovery' || UPDATE_REASONS.has(reason);
}

function isSetupMode(value) {
  return value === true || value === 'setup' || value === 'ap' || value === 'access-point';
}

function hasSetupEvidence(input, link) {
  const setupNetwork = input.setupNetwork;
  const networkEvidence = setupNetwork === true || (
    setupNetwork && typeof setupNetwork === 'object' && (
      setupNetwork.available === true
      || setupNetwork.found === true
      || /^Lightweaver-/i.test(String(setupNetwork.ssid || ''))
    )
  );

  return networkEvidence
    || isSetupMode(input.setupMode)
    || isSetupMode(input.mode)
    || isSetupMode(input.accessPoint)
    || isSetupMode(input.discovery?.mode)
    || isSetupMode(input.discoveredCard?.mode)
    || isSetupMode(link.card?.mode);
}

function installationRoute(capabilities) {
  if (capabilities.mustEscapeToSecureInstaller === true) {
    return action('escape-insecure-card-frame');
  }
  if (capabilities.canWebSerialInstall === true) return action('ready-browser-usb');
  if (isMobile(capabilities) || capabilities.platform === 'unknown') {
    return action('handoff-supported-device');
  }
  if (DESKTOP_PLATFORMS.has(capabilities.platform)) return action('launch-native-bridge');
  return action('handoff-supported-device');
}

function classifiedLinkReadiness(link = {}, options = {}) {
  const evidence = link.readiness ?? link.cardReadiness ?? link.status ?? link;
  const expectedCard = options.expectedCard || link.expectedCard || link.card || null;
  return classifyCardReadiness(evidence, {
    expectedCard,
    expectedCardId: options.expectedCardId
      || link.expectedCard?.id
      || link.expectedCard?.cardId
      || link.card?.id
      || link.card?.cardId
      || '',
    previousBootId: options.previousBootId || link.previousBootId || '',
  });
}

// Whether the card is ANSWERING, regardless of whether it holds a usable
// project. `isCardLinkConnected` deliberately also requires command readiness,
// which is right for anything that sends the card an instruction — but wrong
// for reading what the card has already told us about itself. A freshly
// flashed card reports its firmware version and build on the first
// /api/status and is factory-blank at the same time; gating the footer's
// firmware line on command readiness printed "Card firmware unknown" beside a
// card that had just named its build, which reads as a fault on a healthy card.
export function isCardTransportConnected(link = {}) {
  if (!link || typeof link !== 'object' || Array.isArray(link)) return false;
  return link.state === 'connected-bridge' || link.state === 'connected-direct';
}

export function isCardLinkConnected(link = {}, options = {}) {
  if (!link || typeof link !== 'object' || Array.isArray(link)) return false;
  const transportConnected = link.state === 'connected-bridge' || link.state === 'connected-direct';
  return transportConnected && classifiedLinkReadiness(link, options).connected;
}

// Playback sibling of `isCardLinkConnected`: same transport requirement and
// the same contract/identity/blank checks, but it reads the card's separate
// `playbackReady` claim instead of the command gate, so patterns, brightness,
// and scenes stay available while the card is reassociating. On firmware that
// predates the split `playbackAccess` mirrors the command gate, making this
// identical to `isCardLinkConnected` there.
export function isCardLinkPlaybackReady(link = {}, options = {}) {
  if (!link || typeof link !== 'object' || Array.isArray(link)) return false;
  const transportConnected = link.state === 'connected-bridge' || link.state === 'connected-direct';
  return transportConnected && classifiedLinkReadiness(link, options).playbackAccess === 'ready';
}

export function nextCardConnectionAction(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return action('recoverable-failure');
  }

  const link = input.link && typeof input.link === 'object' ? input.link : {};
  const capabilities = input.capabilities && typeof input.capabilities === 'object'
    ? input.capabilities
    : {};
  const reason = link.reason;
  const readiness = classifiedLinkReadiness(link, {
    expectedCardId: input.expectedCard?.id || input.expectedCard?.cardId || '',
    previousBootId: input.previousBootId || '',
  });

  if (
    (link.state === 'connected-bridge' || link.state === 'connected-direct')
    && readiness.state === 'blank'
  ) {
    return action('card-needs-project');
  }

  if (isCardLinkConnected(link, {
    expectedCardId: input.expectedCard?.id || input.expectedCard?.cardId || '',
    previousBootId: input.previousBootId || '',
  })) {
    return action('ready-local-card');
  }

  if (UNCERTAIN_REASONS.has(reason)) return action('needs-safe-recovery');

  if (reason === 'wrong-card') {
    const expected = cardLabel(input.expectedCard || link.expectedCard, 'the expected card');
    const detected = cardLabel(
      input.detectedCard || input.discoveredCard || input.card || link.card,
      'a different card',
    );
    return action('wrong-card', {
      explanation: `Studio expected ${expected}, but found ${detected}. Unplug it and connect the expected card.`,
      secondaryAction: {
        id: 'adopt-discovered-card',
        label: 'Use this card instead',
      },
    });
  }

  if (reason === 'native-bridge-missing') return action('install-native-bridge');

  if (UPDATE_REASONS.has(reason)) {
    if (capabilities.mustEscapeToSecureInstaller === true) {
      return action('escape-insecure-card-frame');
    }
    // ui-repair B1: a remembered card whose FIRMWARE identity changed is
    // usually a card the owner just reflashed on purpose (a bench build has a
    // different buildId). Offering only "Update card" re-flashes and undoes
    // that update, with no way forward. When the card at this address is
    // provably the SAME physical card (exact id match), also offer to
    // re-learn its new firmware — the existing re-pair path does the rest.
    const discovered = input.discoveredCard || link.discoveredCard || null;
    const remembered = input.rememberedCard || null;
    const sameCard = hasCardIdentity(discovered)
      && hasCardIdentity(remembered)
      && (discovered.id ?? discovered.cardId).trim() === (remembered.id ?? remembered.cardId).trim();
    if ((reason === 'wrong-firmware-build' || reason === 'wrong-firmware-version') && sameCard) {
      // The card is running the OFFICIAL current software and the only stale
      // thing is what Studio wrote down. Offering "Update this Lightweaver
      // card" here was worse than noise: the newest possible firmware was on
      // the card, the panel printed the identical build number on both rows
      // while claiming the firmware had changed, and the offered fix would
      // have reflashed the very build already installed. Nothing needs
      // updating — Studio's note does, and re-pairing is what rewrites it.
      if (matchesReleaseFirmware(discovered, input.firmwareRelease)) {
        return action('relearn-current-card', {
          explanation: 'This card is already running the current Lightweaver software. Studio had an '
            + 'older note of it, which is why it stopped to check. Nothing needs installing.',
          secondaryAction: null,
        });
      }
      return action('needs-card-update', {
        explanation: 'This is the card Studio remembers, but its firmware changed — usually because it '
          + 'was just updated or reflashed. Updating from here would overwrite that firmware. '
          + 'If the new firmware is intentional, keep it and re-pair instead.',
        secondaryAction: { id: 'trust-updated-card', label: 'Keep the new firmware on this card' },
      });
    }
    return action('needs-card-update');
  }

  if (requiresInstaller(input.intent, reason)) return installationRoute(capabilities);

  // A verified card already discovered on the setup network needs its
  // explicit Pair action before any setup guidance. Otherwise the generic
  // "Finish card setup" route masks the only action that can turn
  // found-unpaired into a current exact-card connection.
  if (reason === 'found-unpaired' && hasCardIdentity(link.discoveredCard || input.discoveredCard)) {
    return action('pair-local-card');
  }

  if (input.intent === 'factory-beacon') {
    return action('recoverable-failure', {
      route: 'setup-network',
      title: 'Join the Lightweaver setup network',
      // No card identity is known on the factory-beacon path, so the exact
      // hotspot suffix cannot be derived. Describe the network instead of
      // naming one that does not exist.
      explanation: `Join ${setupNetworkLabelForCardId(input.expectedCard?.id || input.rememberedCard?.id || '')} to finish setting up this card, then return to Studio.`,
      primaryLabel: 'Continue',
    });
  }

  if (reason === 'disconnected-by-user' && hasCardIdentity(input.rememberedCard || link.expectedCard)) {
    return action('recoverable-failure', {
      route: 'reconnect-disconnected-card',
      title: 'Card disconnected',
      explanation: 'Studio released the connection. Reconnect to use this card again.',
      primaryLabel: 'Reconnect this card',
    });
  }

  if (input.intent === 'working-card' && hasSetupEvidence(input, link)) {
    return action('recoverable-failure', {
      route: 'setup-network',
      title: 'Finish card setup',
      explanation: `Power the card, join ${setupNetworkLabelForCardId(input.expectedCard?.id || input.rememberedCard?.id || '')}, finish Wi-Fi setup on the card page, then return to Studio.`,
      primaryLabel: 'Continue after setup',
    });
  }

  if (reason === 'found-unpaired' || (input.discoveredCard && !hasCardIdentity(input.rememberedCard))) {
    // Pairing is the one action. "Use this card instead" is the wrong-card
    // adoption, not a second name for the same pair.
    return action('pair-local-card');
  }

  if (TRANSIENT_REASONS.has(reason)) {
    return action('recoverable-failure', LOCAL_CARD_RECOVERY_REASONS.has(reason)
      ? { route: 'local-card-recovery' }
      : {});
  }

  if (link.state === 'connecting' || link.state === 'reconnecting' || link.state === 'reconnecting-bridge' || link.state === 'revalidating') {
    return connectingCardAction();
  }

  return action('recoverable-failure');
}
