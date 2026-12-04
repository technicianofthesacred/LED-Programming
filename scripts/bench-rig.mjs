#!/usr/bin/env node
// Bench rig: one command that proves a firmware change on a SPARE card over
// USB before it becomes a signed release. Run it on the Mac the card is plugged
// into. It never runs against a card that is not named with --card.
//
//   npm run bench:rig -- --card lw-xxxxxxxxxxxx --host 192.168.18.80 --dry-run
//   npm run bench:rig -- --card lw-xxxxxxxxxxxx --host 192.168.18.80 --flash
//   npm run bench:rig -- --card lw-xxxxxxxxxxxx --host 192.168.18.80 --wifi-rollback
//   npm run bench:rig -- --card lw-xxxxxxxxxxxx --backup          (before a Studio test)
//   npm run bench:rig -- --card lw-xxxxxxxxxxxx --restore <file>  (after it)
//
// Options: --card <id> (required, repeatable; LW_BENCH_CARDS adds more)
//   --host <addr>        HTTP address of the card (default lightweaver.local)
//   --usb <path>         serial port (default: first /dev/cu.usbmodem*)
//   --flash              run scripts/firmware-dev.sh first; hello must report buildId "dev"
//   --wifi-rollback      USB-provision a wrong password and expect the old network back
//   --config-body <file> the exact /api/config body Studio sends for this card
//   --backup             back up the card and stop (writes nothing)
//   --restore <file>     post the project rebuilt from that backup and compare
//   --dry-run            print the plan; touch nothing
//   --out-dir <dir>      where to write the backup and report
//
// Pure logic lives in bench-rig-lib.mjs and is tested in bench-rig.test.mjs.

import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { parseArgs, renderPlan, renderReport, runRig, validateOptions, buildPlan } from './bench-rig-lib.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function baseUrl(host) {
  return /^https?:\/\//.test(host) ? host : `http://${host}`;
}

export const httpClient = {
  async get(host, path) {
    const response = await fetch(`${baseUrl(host)}${path}`, { signal: AbortSignal.timeout(6000) });
    if (!response.ok) throw new Error(`GET ${path} answered ${response.status}`);
    return response.json();
  },
  async post(host, path, body) {
    const response = await fetch(`${baseUrl(host)}${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(10000),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`POST ${path} answered ${response.status}: ${text.slice(0, 200)}`);
    try { return JSON.parse(text); } catch { return { ok: true }; }
  },
};

function findUsbPath(explicit) {
  if (explicit) return explicit;
  let found = [];
  try { found = readdirSync('/dev').filter(n => n.startsWith('cu.usbmodem')); } catch { /* not a Mac */ }
  if (!found.length) throw new Error('No USB card found (looked for /dev/cu.usbmodem*). Plug it in or pass --usb.');
  return `/dev/${found[0]}`;
}

// The same newline-delimited JSON the Studio installer speaks
// (protocol lightweaver-usb-wifi, docs/usb-wifi-setup.md), over serialport.
export function usbClient(portPath) {
  const requireFromStudio = createRequire(join(root, 'lightweaver/package.json'));
  async function exchange(request, timeoutMs = 4000) {
    const { SerialPort, ReadlineParser } = requireFromStudio('serialport');
    const port = new SerialPort({ path: findUsbPath(portPath), baudRate: 115200, autoOpen: false });
    await new Promise((res, rej) => port.open(e => (e ? rej(e) : res())));
    try {
      const parser = port.pipe(new ReadlineParser({ delimiter: '\n' }));
      const reply = new Promise((res, rej) => {
        const timer = setTimeout(() => rej(new Error(`No USB reply to ${request.command} within ${timeoutMs} ms.`)), timeoutMs);
        parser.on('data', line => {
          let json;
          try { json = JSON.parse(line); } catch { return; } // boot chatter
          if (json?.protocol === 'lightweaver-usb-wifi' && json.id === request.id) { clearTimeout(timer); res(json); }
        });
      });
      port.write(`\n${JSON.stringify(request)}\n`);
      return await reply;
    } finally {
      await new Promise(res => port.close(() => res()));
    }
  }
  const id = () => `bench-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const envelope = command => ({ protocol: 'lightweaver-usb-wifi', version: 1, id: id(), command });
  return {
    async hello() {
      const reply = await exchange(envelope('hello'));
      if (!reply.ok) throw new Error(`hello refused: ${reply.error || 'unknown'}`);
      return reply;
    },
    // The password is passed through and never printed or stored.
    async provision(hello, ssid, password) {
      const reply = await exchange({
        ...envelope('provision'), ssid, password, clearPassword: false,
        expectedCardId: hello.cardId, expectedBootId: hello.bootId,
        expectedFirmwareVersion: hello.firmwareVersion, expectedBuildId: hello.buildId,
        expectedBuildNumber: hello.buildNumber,
      });
      if (!reply.ok) throw new Error(`provision refused: ${reply.error || 'unknown'}`);
      return reply;
    },
  };
}

async function main(argv) {
  const options = parseArgs(argv, process.env);
  if (options.help) { process.stdout.write(`${readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 23).map(l => l.replace(/^\/\/ ?/, '')).join('\n')}\n`); return 0; }
  validateOptions(options);
  if (options.dryRun) {
    process.stdout.write(`${renderPlan(options, buildPlan(options))}\n\nDry run: nothing was written, no port was opened.\n`);
    return 0;
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outDir = resolve(options.outDir || join(root, 'docs/bench-sessions'));
  mkdirSync(outDir, { recursive: true });

  const deps = {
    http: httpClient,
    usb: usbClient(options.usbPath),
    flash: async () => {
      const args = [join(root, 'scripts/firmware-dev.sh')];
      if (options.usbPath) args.push(options.usbPath);
      const run = spawnSync('bash', args, { stdio: 'inherit' });
      if (run.status !== 0) throw new Error('scripts/firmware-dev.sh failed.');
    },
    sleep: ms => new Promise(r => setTimeout(r, ms)),
    now: () => Date.now(),
    random: () => Math.random(),
    configBody: () => JSON.parse(readFileSync(resolve(options.configBody), 'utf8')),
    readBackup: () => JSON.parse(readFileSync(resolve(options.restoreFrom), 'utf8')),
    writeBackup: backup => {
      const file = join(outDir, `backup-${backup.cardId}-${stamp}.json`);
      writeFileSync(file, `${JSON.stringify(backup, null, 2)}\n`);
      return file;
    },
  };

  const result = await runRig(options, deps);
  const reportFile = join(outDir, `bench-${stamp}.md`);
  writeFileSync(reportFile, renderReport(result));
  for (const step of result.steps) process.stdout.write(`${step.ok ? 'pass' : 'FAIL'}  ${step.id}: ${step.detail}\n`);
  process.stdout.write(`\nReport: ${reportFile}\n${result.dryRun ? '' : `Verdict: ${result.failed ? 'RED' : 'GREEN'}\n`}`);
  return result.failed ? 1 : 0;
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invokedDirectly) {
  main(process.argv.slice(2)).then(code => process.exit(code), error => {
    process.stderr.write(`\n${error?.message || error}\n\n`);
    process.exit(1);
  });
}
