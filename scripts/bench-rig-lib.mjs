// Pure logic for the bench rig (scripts/bench-rig.mjs): argument parsing, the
// plan, the safety guards, reconstruction of the card's own project from its
// readable endpoints, snapshot comparison, the orchestration over injected
// dependencies, and the markdown report. Nothing here touches a serial port,
// the network, the disk or a clock directly, so scripts/bench-rig.test.mjs can
// drive the whole run against a fake card.

// The shared physical test card. It is reserved for the one-session-at-a-time
// rule in CLAUDE.md, so the rig never runs against it unless told it is held.
export const PHYSICAL_TEST_CARD = 'lw-b0fe81f61b44';

const CARD_ID = /^lw-[0-9a-f]{12}$/;

// Keys that change on every read and must never count as a difference.
const VOLATILE_KEY = /^(uptimeMs|bootId|rssi|lastFrame\w*|stateRevision|resetReason|nowMs|millis|heap\w*|freeHeap|stationIp|lastSeen|timestamp|uptime\w*)$/;

export const STEPS = Object.freeze([
  'hello', 'backup', 'flash', 'save', 'restart', 'wifi-rollback', 'restore',
]);

// ----------------------------------------------------------------- options --

export function parseArgs(argv, env = {}) {
  const options = {
    cards: [], host: 'lightweaver.local', flash: false, wifiRollback: false,
    dryRun: false, usbPath: '', configBody: '', outDir: '', holdsTestCard: false, help: false,
    backupOnly: false, restoreFrom: '',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) throw new Error(`${arg} needs a value.`);
      i += 1;
      return next;
    };
    if (arg === '--card') options.cards.push(value());
    else if (arg === '--host') options.host = value();
    else if (arg === '--usb') options.usbPath = value();
    else if (arg === '--config-body') options.configBody = value();
    else if (arg === '--out-dir') options.outDir = value();
    else if (arg === '--restore') options.restoreFrom = value();
    else if (arg === '--backup') options.backupOnly = true;
    else if (arg === '--flash') options.flash = true;
    else if (arg === '--wifi-rollback') options.wifiRollback = true;
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--i-hold-the-test-card') options.holdsTestCard = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`Unknown option ${arg}.`);
  }
  const fromEnv = String(env.LW_BENCH_CARDS || '').split(',').map(s => s.trim()).filter(Boolean);
  options.allowlist = [...new Set([...options.cards, ...fromEnv])];
  return options;
}

export function validateOptions(options) {
  if (options.help) return;
  if (!options.cards.length) throw new Error('--card lw-xxxxxxxxxxxx is required: name the spare card this run may touch.');
  if (options.backupOnly && options.restoreFrom) throw new Error('--backup and --restore are separate runs: back up first, restore later.');
  if ((options.backupOnly || options.restoreFrom) && (options.flash || options.wifiRollback || options.configBody)) {
    throw new Error('--backup and --restore run on their own, without --flash, --wifi-rollback or --config-body.');
  }
  for (const id of options.allowlist) {
    if (!CARD_ID.test(id)) throw new Error(`"${id}" is not a card id (expected lw- followed by 12 hex digits).`);
  }
}

export function checkCardAllowed(cardId, options) {
  if (!CARD_ID.test(String(cardId || ''))) throw new Error(`The card reported an unusable id (${JSON.stringify(cardId)}). Nothing was changed.`);
  if (!options.allowlist.includes(cardId)) {
    throw new Error(`Card ${cardId} is not on the allowlist (${options.allowlist.join(', ') || 'empty'}). `
      + 'Pass --card for it or set LW_BENCH_CARDS. Nothing was changed.');
  }
  if (cardId === PHYSICAL_TEST_CARD && !options.holdsTestCard) {
    throw new Error(`Card ${cardId} is the shared physical test card. Say in the session that you hold it, `
      + 'then pass --i-hold-the-test-card. Nothing was changed.');
  }
}

// -------------------------------------------------------------------- plan --

export function buildPlan(options) {
  if (options.backupOnly) {
    return [
      { id: 'hello', writes: false, text: 'USB hello, then check the card id is on the allowlist.' },
      { id: 'backup', writes: false, text: 'Back up everything readable over HTTP to a JSON file, then stop. Restore it later with --restore <file>.' },
    ];
  }
  if (options.restoreFrom) {
    return [
      { id: 'hello', writes: false, text: 'USB hello, then check the card id is on the allowlist and matches the backup.' },
      { id: 'backup', writes: false, text: 'Save what the card holds now, as a safety copy.' },
      { id: 'restore', writes: true, text: `Post the project rebuilt from ${options.restoreFrom} (looks, zones, wiring segments, controls, power cap) and compare every readable endpoint with that backup.` },
    ];
  }
  const plan = [
    { id: 'hello', writes: false, text: 'USB hello, then check the card id is on the allowlist.' },
    { id: 'backup', writes: false, text: 'Back up everything readable over HTTP (status, firmware-info, wiring, patterns, zones, playlist, client pattern/playlist) to a JSON file.' },
  ];
  if (options.flash) plan.push({ id: 'flash', writes: true, text: 'bash scripts/firmware-dev.sh, then hello must report buildId "dev".' });
  plan.push(
    { id: 'save', writes: true, text: 'POST the card\'s own project back to /api/config and read it back; compare. No brightness or power-cap increase is allowed.' },
    { id: 'restart', writes: true, text: 'POST /api/reboot and wait up to 30 s for a new bootId.' },
  );
  if (options.wifiRollback) {
    plan.push({ id: 'wifi-rollback', writes: true, text: 'USB provision of the current SSID with a deliberately wrong password; expect the card back on its old network.' });
  }
  plan.push({ id: 'restore', writes: true, text: 'Re-post the backup project and compare every readable endpoint with the backup.' });
  return plan;
}

export function renderPlan(options, plan = buildPlan(options)) {
  const lines = [`Bench rig plan for ${options.cards.join(', ')} at ${options.host}${options.dryRun ? ' (dry run, nothing is written)' : ''}:`];
  plan.forEach((step, i) => lines.push(`  ${i + 1}. ${step.text}${step.writes ? '' : ' (read only)'}`));
  return lines.join('\n');
}

// ------------------------------------------------------------------ guards --

function numbers(value, pick, out = []) {
  if (Array.isArray(value)) value.forEach(item => numbers(item, pick, out));
  else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      if (pick(key) && typeof child === 'number') out.push(child);
      else numbers(child, pick, out);
    }
  }
  return out;
}

// The highest brightness and power cap a body (or backup) carries. Brightness
// keys cover controls.brightness, looks[].brightness and zones[].brightness.
// In a config body, controls.brightness beside controls.encoder is the analog
// knob's GPIO pin, not a light level, so it is left out.
function withoutControlPins(value) {
  if (Array.isArray(value)) return value.map(withoutControlPins);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [key, child] of Object.entries(value)) {
    if (key === 'brightness' && value.encoder && typeof value.encoder === 'object') continue;
    out[key] = withoutControlPins(child);
  }
  return out;
}

export function limitsOf(input) {
  const object = withoutControlPins(input);
  const brightness = numbers(object, key => key === 'brightness' || key === 'lookBrightness');
  const caps = numbers(object, key => key === 'maxMilliamps');
  return {
    brightness: brightness.length ? Math.max(...brightness) : null,
    maxMilliamps: caps.length ? Math.max(...caps) : null,
  };
}

export function backupLimits(backup) {
  const readable = {};
  for (const [name, entry] of Object.entries(backup.endpoints || {})) if (entry?.ok) readable[name] = entry.body;
  return limitsOf(readable);
}

// Refuses any body that raises brightness or the power cap above what the
// backup already held. A body that names a number the backup never had is also
// refused: it cannot be shown to be no brighter.
export function assertBodySafe(body, backup) {
  const allowed = backupLimits(backup);
  const wanted = limitsOf(body);
  for (const [key, label] of [['brightness', 'brightness'], ['maxMilliamps', 'power cap']]) {
    if (wanted[key] === null) continue;
    if (allowed[key] === null) {
      throw new Error(`Refused: the body sets a ${label} (${wanted[key]}) but the backup holds none to compare with.`);
    }
    if (wanted[key] > allowed[key]) {
      throw new Error(`Refused: the body sets ${label} ${wanted[key]}, above the backup's ${allowed[key]}.`);
    }
  }
  return true;
}

// ---------------------------------------------------------- reconstruction --

function endpointBody(backup, name) {
  const entry = backup.endpoints?.[name];
  return entry?.ok ? entry.body : null;
}

// The control pins the card reports on /api/firmware-info, in the shape
// /api/config takes. Null unless every pin is there, so a partial report never
// invents one.
function controlsFromReport(reported) {
  const encoder = reported?.encoder;
  const pin = value => Number.isInteger(value) && value >= -1 && value <= 48;
  if (!encoder || ![encoder.a, encoder.b, encoder.press, reported.previous, reported.next, reported.blackout, reported.statusLed].every(pin)) return null;
  return {
    encoder: {
      a: encoder.a, b: encoder.b, press: encoder.press,
      alternatePress: pin(encoder.configuredAlternatePress) ? encoder.configuredAlternatePress : -1,
      ...(encoder.rotateDirection ? { rotateDirection: encoder.rotateDirection } : {}),
      ...(Number.isInteger(encoder.brightnessStep) ? { brightnessStep: encoder.brightnessStep } : {}),
    },
    previous: reported.previous,
    next: reported.next,
    blackout: reported.blackout,
    ...(pin(reported.brightnessAnalog) ? { brightness: reported.brightnessAnalog } : {}),
    statusLed: reported.statusLed,
  };
}

// Rebuilds the config body for the project the card already runs from what it
// answers on GET endpoints (it has no GET /api/config). It is best effort and
// says so: when a needed part is unreadable it returns { body: null, reason }
// and the save test reports "needs --config-body" instead of guessing.
// A --config-body file, exported from Studio for this card, always wins.
export function reconstructConfigBody(backup) {
  const status = endpointBody(backup, '/api/status');
  const info = endpointBody(backup, '/api/firmware-info');
  const wiring = endpointBody(backup, '/api/wiring/status');
  const patterns = endpointBody(backup, '/api/patterns');
  const zones = endpointBody(backup, '/api/zones');
  const playlist = endpointBody(backup, '/api/client-playlist');
  if (!status || !info) return { body: null, reason: 'status or firmware-info was not readable.' };
  if (!status.projectId) return { body: null, reason: 'the card holds no project to post back.' };
  const looks = Array.isArray(patterns) ? patterns : patterns?.patterns || patterns?.looks;
  const zoneList = Array.isArray(zones) ? zones : zones?.zones;
  const outputs = wiring?.outputs || wiring?.active?.outputs || info?.outputs;
  if (!Array.isArray(looks) || !looks.length) return { body: null, reason: '/api/patterns did not list looks.' };
  if (!Array.isArray(zoneList)) return { body: null, reason: '/api/zones did not list zones.' };
  if (!Array.isArray(outputs) || !outputs.length) return { body: null, reason: 'the wiring outputs were not readable.' };
  // Everything the card reports about its own project goes back, so a restore
  // leaves the card as it was. Dropping segments or controls here once put a
  // flipped strip back the wrong way and reset the buttons (2026-12-04).
  const led = status.led || {};
  const controls = controlsFromReport(info.controls);
  const configPlaylist = patterns && !Array.isArray(patterns) ? patterns.playlist : null;
  const body = {
    piece: { id: status.projectId, name: info.piece?.name || status.projectName || 'Lightweaver' },
    projectRevision: status.projectRevision,
    projectFingerprint: status.projectFingerprint,
    led: {
      type: led.type || info.ledType || 'WS2812B',
      ...(Number.isFinite(Number(led.pixels)) ? { pixels: Number(led.pixels) } : {}),
      colorOrder: led.colorOrder || info.outputColor?.order || info.colorOrder || 'RGB',
      ...(Number.isFinite(Number(info.led?.brightnessLimit)) ? { brightnessLimit: Number(info.led.brightnessLimit) } : {}),
      maxMilliamps: led.maxMilliamps ?? status.maxMilliamps,
      ...(typeof led.outputGammaEnabled === 'boolean' ? { outputGammaEnabled: led.outputGammaEnabled } : {}),
      ...(Number.isFinite(Number(led.outputGammaValue)) ? { outputGammaValue: Number(led.outputGammaValue) } : {}),
      ...(led.calibration && typeof led.calibration === 'object' ? { calibration: led.calibration } : {}),
      outputs: outputs.map((o, index) => {
        const segments = Array.isArray(o.segments) && o.segments.length
          ? o.segments.map(segment => ({ id: segment.id, count: segment.count, direction: segment.direction === 'reverse' ? 'reverse' : 'forward' }))
          : null;
        const directions = new Set((segments || []).map(segment => segment.direction));
        return {
          id: o.id || `out${index + 1}`,
          ...(o.name ? { name: o.name } : {}),
          pin: o.pin ?? o.gpio,
          pixels: o.pixels ?? o.pixelCount ?? o.count,
          ...(segments ? { direction: directions.size > 1 ? 'mixed' : [...directions][0], segments } : {}),
        };
      }),
    },
    ...(controls ? { controls } : {}),
    looks,
    ...(patterns?.startupPatternId ? { startupPatternId: patterns.startupPatternId } : {}),
    zones: zoneList,
    ...(zones && typeof zones.syncZones === 'boolean' ? { syncZones: zones.syncZones } : {}),
  };
  if (configPlaylist) body.playlist = configPlaylist;
  else if (playlist) body.playlist = playlist.playlist || playlist;
  return { body, reason: '' };
}

// -------------------------------------------------------------- comparison --

// A revision hash (client-playlist revision, savedControlsRevision,
// lookTuning revision) is minted by the card on every write, so a correct
// restore still changes it (bench card, 2026-12-04). Numbered revisions such
// as projectRevision are compared.
const REVISION_HASH_KEY = /(^r|R)evision$/;
const isHash = value => typeof value === 'string' && /^[a-f0-9]{16,}$/.test(value);

export function stripVolatile(value) {
  if (Array.isArray(value)) return value.map(stripVolatile);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (REVISION_HASH_KEY.test(key) && isHash(value[key])) continue;
      if (!VOLATILE_KEY.test(key)) out[key] = stripVolatile(value[key]);
    }
    return out;
  }
  return value;
}

export function diffValues(left, right, path = '', out = []) {
  if (JSON.stringify(left) === JSON.stringify(right)) return out;
  const both = x => x && typeof x === 'object';
  if (!both(left) || !both(right) || Array.isArray(left) !== Array.isArray(right)) {
    out.push(path || '(root)');
    return out;
  }
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of keys) diffValues(left[key], right[key], path ? `${path}.${key}` : key, out);
  return out;
}

// Compares two backups endpoint by endpoint, ignoring volatile counters, and
// returns the list of differing paths. Empty means the card reads the same.
// Build identity (firmware, buildId) is not project state, so a --flash run is
// not a difference.
const BUILD_IDENTITY = /^(firmwareVersion|build|buildId|buildNumber|capabilities|recipeCapabilities|firmwareUpdate|limits|crash|lastCrash)(\.|$)/;
export function compareBackups(before, after) {
  const names = new Set([...Object.keys(before.endpoints || {}), ...Object.keys(after.endpoints || {})]);
  const differences = [];
  for (const name of [...names].sort()) {
    const a = before.endpoints?.[name];
    const b = after.endpoints?.[name];
    if (!a?.ok && !b?.ok) continue;
    if (!a?.ok || !b?.ok) { differences.push(`${name} (${a?.ok ? 'readable' : 'unreadable'} before, ${b?.ok ? 'readable' : 'unreadable'} after)`); continue; }
    for (const path of diffValues(stripVolatile(a.body), stripVolatile(b.body))) {
      if (BUILD_IDENTITY.test(path)) continue;
      differences.push(`${name} ${path}`);
    }
  }
  return differences;
}

// ----------------------------------------------------------------- the run --

export const BACKUP_ENDPOINTS = Object.freeze([
  '/api/status', '/api/firmware-info', '/api/wiring/status', '/api/patterns',
  '/api/zones', '/api/client-pattern', '/api/client-playlist', '/api/update/status',
]);

// After a write the card restarts or reloads its project; a read in that
// window shows a card still starting (2026-12-04: brightness, phase and
// limits all "differed" for a moment). Wait until status answers as ready.
export async function waitForCardToSettle(deps, host, { timeoutMs = 25000 } = {}) {
  const deadline = deps.now() + timeoutMs;
  await deps.sleep(1500);
  while (deps.now() < deadline) {
    try {
      const status = await deps.http.get(host, '/api/status');
      if (status && (status.runtimePhase === undefined || status.runtimePhase === 'ready')) {
        await deps.sleep(1500);
        return true;
      }
    } catch { /* still restarting */ }
    await deps.sleep(1000);
  }
  return false;
}

export async function takeBackup(http, host) {
  const endpoints = {};
  for (const path of BACKUP_ENDPOINTS) {
    try {
      endpoints[path] = { ok: true, body: await http.get(host, path) };
    } catch (error) {
      endpoints[path] = { ok: false, error: String(error?.message || error) };
    }
  }
  return { takenAt: null, host, endpoints };
}

const wrongPassword = rand => `lw-bench-wrong-${rand}`;

// deps: { http: { get(host,path), post(host,path,body) }, usb: { hello(), provision(hello, ssid, password) },
//         flash(), sleep(ms), now(), random(), writeBackup(backup), configBody() }
export async function runRig(options, deps) {
  const plan = buildPlan(options);
  const result = { options, plan, steps: [], backup: null, startedAt: deps.now(), failed: false, wrote: false };
  const record = (id, ok, detail) => { result.steps.push({ id, ok, detail }); if (!ok) result.failed = true; return ok; };

  validateOptions(options);
  if (options.dryRun) { result.dryRun = true; return result; }

  let hello;
  try {
    hello = await deps.usb.hello();
    checkCardAllowed(hello.cardId, options);
    record('hello', true, `card ${hello.cardId}, firmware ${hello.firmwareVersion}, build ${hello.buildNumber}, buildId ${hello.buildId}`);
  } catch (error) {
    record('hello', false, String(error.message || error));
    return result;
  }

  const backup = await takeBackup(deps.http, options.host);
  backup.takenAt = deps.now();
  backup.cardId = hello.cardId;
  result.backup = backup;
  const status = endpointBody(backup, '/api/status');
  if (!status) { record('backup', false, 'GET /api/status failed, so nothing can be restored. Nothing was changed.'); return result; }
  if (status.cardId !== hello.cardId) { record('backup', false, `HTTP host ${options.host} answered as ${status.cardId}, not ${hello.cardId}. Nothing was changed.`); return result; }
  const readable = Object.values(backup.endpoints).filter(e => e.ok).length;
  const backupFile = deps.writeBackup(backup);
  result.backupFile = backupFile;
  record('backup', true, `${readable} of ${BACKUP_ENDPOINTS.length} endpoints readable, saved to ${backupFile}`);
  if (options.backupOnly) { result.finishedAt = deps.now(); return result; }
  if (options.restoreFrom) return restoreFromBackup(options, deps, result, record, hello);

  if (options.flash) {
    try {
      await deps.flash();
      await deps.sleep(8000);
      const after = await deps.usb.hello();
      checkCardAllowed(after.cardId, options);
      if (after.buildId !== 'dev') throw new Error(`hello reports buildId ${JSON.stringify(after.buildId)}, expected "dev".`);
      hello = after;
      record('flash', true, `dev build running (buildNumber ${after.buildNumber})`);
    } catch (error) {
      record('flash', false, String(error.message || error));
      return result;
    }
  }

  // Save test
  let body = null;
  let reason = '';
  if (options.configBody) body = deps.configBody();
  else ({ body, reason } = reconstructConfigBody(backup));
  const postBody = async () => {
    assertBodySafe(body, backup);
    result.wrote = true;
    return deps.http.post(options.host, '/api/config', body);
  };
  if (!body) {
    record('save', true, `skipped: could not rebuild the project (${reason}) Pass --config-body <file> exported from Studio for this card.`);
  } else {
    try {
      const response = await postBody();
      if (response?.requiresConfirmation || response?.state === 'staged') {
        throw new Error('The card staged a wiring change instead of saving. The rig does not confirm wiring. Roll back with the Studio wiring screen.');
      }
      await waitForCardToSettle(deps, options.host);
      const readBack = await takeBackup(deps.http, options.host);
      const diff = compareBackups(backup, readBack);
      record('save', diff.length === 0, diff.length ? `read-back differs: ${diff.join('; ')}` : 'posted the card\'s own project; read-back matches');
    } catch (error) {
      record('save', false, String(error.message || error));
    }
  }

  // Restart test
  if (!result.failed) {
    try {
      const before = (await deps.http.get(options.host, '/api/status')).bootId;
      await deps.http.post(options.host, '/api/reboot', {});
      result.wrote = true;
      const deadline = deps.now() + 30000;
      let next = null;
      while (deps.now() < deadline) {
        await deps.sleep(1000);
        try {
          const s = await deps.http.get(options.host, '/api/status');
          if (s.bootId && s.bootId !== before) { next = s.bootId; break; }
        } catch { /* still restarting */ }
      }
      record('restart', next !== null, next ? 'new bootId within 30 s' : 'no new bootId within 30 s');
    } catch (error) {
      record('restart', false, String(error.message || error));
    }
  }

  // Wi-Fi rollback
  if (options.wifiRollback && !result.failed) {
    try {
      const wifi = endpointBody(backup, '/api/status')?.wifi || {};
      if (!wifi.ssid) throw new Error('The backup shows no current Wi-Fi network to roll back to.');
      const wrong = wrongPassword(String(deps.random()).replace(/\D/g, '').slice(0, 8).padEnd(8, '0'));
      const fresh = await deps.usb.hello();
      checkCardAllowed(fresh.cardId, options);
      result.wrote = true;
      await deps.usb.provision(fresh, wifi.ssid, wrong);
      const deadline = deps.now() + 90000;
      let back = false;
      while (deps.now() < deadline) {
        await deps.sleep(2000);
        try {
          const s = await deps.http.get(options.host, '/api/status');
          if (s.cardId === fresh.cardId && s.wifi?.ssid === wifi.ssid && s.wifi?.transport !== 'ap') { back = true; break; }
        } catch { /* off the network while it tries */ }
      }
      record('wifi-rollback', back, back ? `card is back on ${wifi.ssid}` : 'the card did not come back on its old network within 90 s');
    } catch (error) {
      record('wifi-rollback', false, String(error.message || error));
    }
  }

  // Restore and compare. Re-post the project only if we posted one, so a
  // run that never wrote leaves nothing to undo.
  try {
    if (body && result.wrote) {
      const response = await postBody();
      if (response?.requiresConfirmation || response?.state === 'staged') throw new Error('The card staged a wiring change on restore.');
      await waitForCardToSettle(deps, options.host);
    }
    const final = await takeBackup(deps.http, options.host);
    const diff = compareBackups(backup, final);
    record('restore', diff.length === 0, diff.length ? `differs from backup: ${diff.join('; ')}` : 'every readable endpoint matches the backup');
  } catch (error) {
    record('restore', false, String(error.message || error));
  }
  result.finishedAt = deps.now();
  return result;
}

// Puts back a backup taken earlier with --backup, for a test that wrote to
// the card through Studio. The body is rebuilt from that backup, never from
// Studio, so whatever Studio got wrong is not written back.
async function restoreFromBackup(options, deps, result, record, hello) {
  try {
    const saved = deps.readBackup();
    const savedStatus = endpointBody(saved, '/api/status');
    const savedCard = saved.cardId || savedStatus?.cardId;
    if (savedCard !== hello.cardId) throw new Error(`The backup is of ${savedCard || 'an unknown card'}, not ${hello.cardId}. Nothing was changed.`);
    const { body, reason } = reconstructConfigBody(saved);
    if (!body) throw new Error(`The backup cannot be rebuilt into a project (${reason}). Nothing was changed.`);
    assertBodySafe(body, saved);
    result.wrote = true;
    const response = await deps.http.post(options.host, '/api/config', body);
    if (response?.requiresConfirmation || response?.state === 'staged') {
      throw new Error('The card staged a wiring change on restore. Confirm or roll it back from the Studio wiring screen, then compare again.');
    }
    await waitForCardToSettle(deps, options.host);
    const final = await takeBackup(deps.http, options.host);
    const diff = compareBackups(saved, final);
    record('restore', diff.length === 0, diff.length ? `differs from backup: ${diff.join('; ')}` : 'every readable endpoint matches the backup');
  } catch (error) {
    record('restore', false, String(error.message || error));
  }
  result.finishedAt = deps.now();
  return result;
}

// ------------------------------------------------------------------ report --

export function renderReport(result) {
  const stamp = new Date(result.startedAt).toISOString();
  const lines = [
    `# Bench session ${stamp}`,
    '',
    `Card: ${result.options.cards.join(', ')}  `,
    `Host: ${result.options.host}  `,
    `Options: ${['flash', 'wifiRollback', 'dryRun'].filter(k => result.options[k]).join(', ') || 'none'}`,
    '',
  ];
  if (result.dryRun) {
    lines.push('Dry run. Nothing was written to the card.', '', '## Plan', '');
    result.plan.forEach((step, i) => lines.push(`${i + 1}. ${step.text}`));
    return `${lines.join('\n')}\n`;
  }
  lines.push(`Verdict: ${result.failed ? 'RED' : 'GREEN'}`, '');
  if (result.backupFile) lines.push(`Backup: ${result.backupFile}`, '');
  lines.push('| Step | Result | Detail |', '| --- | --- | --- |');
  for (const step of result.steps) lines.push(`| ${step.id} | ${step.ok ? 'pass' : 'FAIL'} | ${String(step.detail).replace(/\|/g, '/')} |`);
  return `${lines.join('\n')}\n`;
}
