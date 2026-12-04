// What the footer says about the Studio build, and the one line a tester pastes
// into a report. The footer is on every screen, so this is the single place
// that answers "which Studio, which card firmware, and is the card live?".

// The suffix after the build number. "✓" only when the freshness check proved
// this tab runs the build its server publishes; "local" for a dev server, where
// a matching marker proves nothing about the live site.
export function studioBuildSuffix(freshness, { local = false } = {}) {
  if (local) return 'local';
  if (freshness?.status === 'current') return '✓';
  if (freshness?.status === 'update-ready' && Number.isSafeInteger(freshness.buildNumber)) {
    return `→ ${freshness.buildNumber}`;
  }
  return '';
}

export function studioBuildLabel(release, freshness, options = {}) {
  const suffix = studioBuildSuffix(freshness, options);
  return `Studio ${release.buildNumber}${suffix ? ` ${suffix}` : ''}`;
}

function studioPhrase(release, freshness, { local = false } = {}) {
  const base = `Studio build ${release.buildNumber} (${release.buildId})`;
  if (local) return `${base}, local dev server`;
  if (freshness?.status === 'current') return `${base}, newest`;
  if (freshness?.status === 'update-ready') return `${base}, newer build ${freshness.buildNumber} waiting to load`;
  if (freshness?.status === 'unknown') return `${base}, newest unknown`;
  return `${base}, checking for newer`;
}

function cardPhrase({ connected, cardId, connectionLabel, firmwareStatus, installedBuildId }) {
  const who = cardId ? `card ${cardId}` : 'card';
  if (!connected) {
    const latest = Number.isSafeInteger(firmwareStatus?.releaseBuildNumber)
      ? `; newest firmware ${firmwareStatus.releaseBuildNumber}`
      : '';
    return `${who} not connected${connectionLabel ? ` (${connectionLabel})` : ''}${latest}`;
  }
  const firmware = (firmwareStatus?.label || 'Card firmware unknown').replace(/^Card firmware /, 'firmware ');
  const revision = installedBuildId ? ` (${String(installedBuildId).slice(0, 12)})` : '';
  return `${who} live${connectionLabel ? ` (${connectionLabel})` : ''}, ${firmware}${revision}`;
}

// One line, plain text, every fact needed to say what was being tested.
export function footerVersionReport({
  release,
  freshness,
  local = false,
  connected = false,
  cardId = '',
  connectionLabel = '',
  firmwareStatus = null,
  installedBuildId = '',
  origin = '',
} = {}) {
  const parts = [
    studioPhrase(release, freshness, { local }),
    cardPhrase({ connected, cardId, connectionLabel, firmwareStatus, installedBuildId }),
  ];
  if (origin) parts.push(origin);
  return `Lightweaver: ${parts.join(' · ')}`;
}
