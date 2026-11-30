// Runs one part of an npm script that is a chain of commands joined by " && ",
// so a slow chain can be spread over parallel CI jobs without rewriting it.
//
//   node scripts/run-chain-part.mjs <script-name> <part>/<parts>
//
// The chain itself stays the single list of what runs (other checks read it
// from package.json). Commands are dealt out in turn: part 1 of 3 takes the
// 1st, 4th and 7th command. Every command lands in exactly one part.
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export function chainCommands(script) {
  return String(script || '').split(' && ').map(command => command.trim()).filter(Boolean);
}

export function chainPart(script, part, parts) {
  if (!Number.isInteger(parts) || parts < 1 || !Number.isInteger(part) || part < 1 || part > parts) {
    throw new RangeError(`part must be between 1 and ${parts}`);
  }
  return chainCommands(script).filter((_, index) => index % parts === part - 1);
}

function main() {
  const [name, slice = '1/1'] = process.argv.slice(2);
  const [part, parts] = slice.split('/').map(Number);
  const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const script = packageJson.scripts?.[name];
  if (!script) {
    console.error(`No npm script named ${name}.`);
    process.exit(2);
  }
  const commands = chainPart(script, part, parts);
  console.log(`${name}: part ${part} of ${parts}, ${commands.length} of ${chainCommands(script).length} commands`);
  for (const command of commands) {
    console.log(`\n> ${command}`);
    // npm puts node_modules/.bin on PATH for scripts it runs; this is started by npm, so it is inherited.
    const result = spawnSync(command, { shell: true, stdio: 'inherit' });
    if (result.status !== 0) process.exit(result.status ?? 1);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
