#!/usr/bin/env node
// Test station check: one command that says which hardware tests Claude can
// run on this Mac without asking Adrian, and what is still missing.
// Read-only: it sends GET requests to cards and lists devices. It never
// writes to a card, opens a serial port, or changes a setting.
//
//   npm run station:check            (from the repo root)
//   npm run station:check -- --json
//
// Station files live in ~/.lightweaver-test-station/ (see docs/test-station.md).

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { BENCH_CARD_ID, cardFromStatus, describeCard, parseApproval, parseAvfoundationVideo, renderReport } from './station-lib.mjs';

export const STATION_DIR = process.env.LW_STATION_DIR || join(homedir(), '.lightweaver-test-station');
const BENCH_HOST = process.env.LW_BENCH_HOST || 'lightweaver.local';
const INNERSTELLAR = process.env.LW_INNERSTELLAR_SSH || 'innerstellar';
const TREE_HOST = process.env.LW_TREE_HOST || '192.168.18.50';

async function getJson(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(4000) });
  if (!response.ok) throw new Error(`answered ${response.status}`);
  return response.json();
}

function run(cmd, args, timeout = 12000) {
  const res = spawnSync(cmd, args, { encoding: 'utf8', timeout });
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '', error: res.error };
}

async function probe() {
  const r = {};

  let ports = [];
  try { ports = readdirSync('/dev').filter(n => n.startsWith('cu.usbmodem')); } catch { /* not a Mac */ }
  r['bench-usb'] = ports.length
    ? { ok: true, detail: ports.map(p => `/dev/${p}`).join(', ') }
    : { ok: false, detail: 'No /dev/cu.usbmodem* port. Plug the bench card into this Mac.' };

  try {
    const card = cardFromStatus(await getJson(`http://${BENCH_HOST}/api/firmware-info`));
    r['bench-lan'] = { ok: card?.id === BENCH_CARD_ID, detail: `${BENCH_HOST}: ${describeCard(card)}` };
  } catch (e) {
    r['bench-lan'] = { ok: false, detail: `${BENCH_HOST} did not answer (${e.message}). If the card is on, the Claude sandbox may be blocking the network.` };
  }

  const approvalFile = join(STATION_DIR, 'approval.json');
  r['bench-approved'] = parseApproval(existsSync(approvalFile) ? readFileSync(approvalFile, 'utf8') : '');

  const ff = run('ffmpeg', ['-hide_banner', '-f', 'avfoundation', '-list_devices', 'true', '-i', '']);
  if (ff.error) {
    r.camera = { ok: false, detail: 'ffmpeg not found (brew install ffmpeg).' };
  } else {
    const cams = parseAvfoundationVideo(ff.stderr);
    const aimed = existsSync(join(STATION_DIR, 'camera.json'));
    r.camera = cams.length
      ? { ok: aimed, detail: `${cams.map(c => `[${c.index}] ${c.name}`).join(', ')}${aimed ? '' : '. Not aimed yet: run npm run station:look -- --setup'}` }
      : { ok: false, detail: 'No camera listed. Plug in a webcam, or allow camera access for the terminal in System Settings > Privacy > Camera.' };
  }

  const policy = run('defaults', ['read', 'com.google.Chrome', 'SerialAllowUsbDevicesForUrls']);
  r['serial-policy'] = policy.status === 0 && /12346|303a/i.test(policy.stdout)
    ? { ok: true, detail: 'Chrome policy grants Lightweaver cards (USB vendor 0x303A) to Studio.' }
    : { ok: false, detail: 'Chrome policy not set. setup-mac.sh sets it.' };

  const profile = join(STATION_DIR, 'chrome-profile');
  const signedIn = existsSync(join(STATION_DIR, 'signed-in.json'));
  r['test-profile'] = existsSync(profile) && signedIn
    ? { ok: true, detail: `Profile at ${profile}; ${readFileSync(join(STATION_DIR, 'signed-in.json'), 'utf8').trim()}` }
    : { ok: false, detail: existsSync(profile) ? 'Profile exists but sign-in was not confirmed (npm run station:signin).' : 'No profile yet (npm run station:signin).' };

  const ssh = run('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', INNERSTELLAR, 'hostname']);
  r.innerstellar = ssh.status === 0
    ? { ok: true, detail: `ssh ${INNERSTELLAR} -> ${ssh.stdout.trim()}` }
    : { ok: false, detail: `ssh ${INNERSTELLAR} failed: ${(ssh.stderr || ssh.error?.message || '').trim().split('\n').pop()}` };

  if (r.innerstellar.ok) {
    const tree = run('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', INNERSTELLAR, `curl.exe -s -m 4 http://${TREE_HOST}/api/firmware-info`]);
    let card = null;
    try { card = cardFromStatus(JSON.parse(tree.stdout)); } catch { /* no answer */ }
    r['tree-card'] = card?.id
      ? { ok: true, detail: `${TREE_HOST} via ${INNERSTELLAR}: ${describeCard(card)}` }
      : { ok: false, detail: `${TREE_HOST} did not answer through ${INNERSTELLAR}.` };
  } else {
    r['tree-card'] = { ok: false, detail: 'Needs SSH to Innerstellar first.' };
  }
  return r;
}

const results = await probe();
if (process.argv.includes('--json')) process.stdout.write(`${JSON.stringify(results, null, 2)}\n`);
else process.stdout.write(`${renderReport(results)}\n`);
