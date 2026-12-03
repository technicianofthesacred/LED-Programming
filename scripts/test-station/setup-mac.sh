#!/usr/bin/env bash
# One-time test station setup for the Mac the bench card is plugged into.
# Run it yourself, from the led folder:  bash scripts/test-station/setup-mac.sh
# Every step says what it does and asks before anything that grants access.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
STATION="${LW_STATION_DIR:-$HOME/.lightweaver-test-station}"
BENCH_CARD="lw-b0fe81f61b44"
mkdir -p "$STATION"
ask() { read -r -p "$1 [y/N] " a; [[ "$a" =~ ^[Yy] ]]; }

echo "1/6  Let Claude run the station's own commands in this folder without a prompt"
echo "     (card GETs on the local network, ssh to Innerstellar, the bench rig, USB flashing, camera)."
if ask "     Add these rules to $ROOT/.claude/settings.local.json?"; then
  node - "$ROOT/.claude/settings.local.json" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const current = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
const allow = [
  'Bash(npm run station:*)', 'Bash(npm run bench:rig:*)', 'Bash(bash scripts/firmware-dev.sh:*)',
  'Bash(node scripts/test-station/*)', 'Bash(ssh innerstellar:*)', 'Bash(scp innerstellar:*)',
  'Bash(curl -s -m * http://192.168.*)', 'Bash(curl -s -m * http://lightweaver.local*)',
  'Bash(ffmpeg -hide_banner -f avfoundation:*)', 'Bash(ipconfig getsummary:*)',
  'Bash(networksetup -getairportnetwork:*)', 'Bash(tailscale status:*)', 'Bash(system_profiler SPUSBDataType:*)',
  'Bash(system_profiler SPCameraDataType:*)',
];
const excluded = ['npm run station', 'npm run bench:rig', 'bash scripts/firmware-dev.sh', 'node scripts/test-station',
  'ssh innerstellar', 'scp innerstellar', 'curl', 'ffmpeg', 'ipconfig', 'networksetup', 'tailscale', 'system_profiler'];
current.permissions = current.permissions || {};
current.permissions.allow = [...new Set([...(current.permissions.allow || []), ...allow])];
current.sandbox = current.sandbox || {};
current.sandbox.excludedCommands = [...new Set([...(current.sandbox.excludedCommands || []), ...excluded])];
fs.mkdirSync(require('path').dirname(file), { recursive: true });
fs.writeFileSync(file, JSON.stringify(current, null, 2) + '\n');
console.log('     Written.');
NODE
fi

echo
echo "1b   Let Claude finish shipping you already approved, without a second prompt:"
echo "     merge, close or auto-merge pull requests on theyemingzhu/LED-Programming, mark them ready,"
echo "     and push its own claude/* branches. Never main, never a force push."
echo "     Still asks you: signed firmware releases (a VERSION bump or npm run firmware:release),"
echo "     any write to the Tree card, and anything outside this repository."
if ask "     Add these rules too?"; then
  node - "$ROOT/.claude/settings.local.json" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const current = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
const repo = 'repos/theyemingzhu/LED-Programming/pulls';
const allow = [
  'Bash(gh pr merge:*)', 'Bash(gh pr close:*)', 'Bash(gh pr ready:*)', 'Bash(gh pr checks:*)',
  `Bash(gh api -X PUT ${repo}/*/merge:*)`, `Bash(gh api -X PATCH ${repo}/*:*)`,
  `Bash(gh api -X PUT ${repo}/*/ccr/auto_merge:*)`, `Bash(gh api -X POST ${repo}/*/ccr/ready_for_review:*)`,
  'Bash(git push -u origin claude/*)', 'Bash(git push origin claude/*)',
];
const deny = [
  'Bash(git push --force:*)', 'Bash(git push -f:*)', 'Bash(git push origin main:*)', 'Bash(git push -u origin main:*)',
  'Bash(npm run firmware:release:*)',
];
current.permissions = current.permissions || {};
current.permissions.allow = [...new Set([...(current.permissions.allow || []), ...allow])];
current.permissions.deny = [...new Set([...(current.permissions.deny || []), ...deny])];
fs.mkdirSync(require('path').dirname(file), { recursive: true });
fs.writeFileSync(file, JSON.stringify(current, null, 2) + '\n');
console.log('     Written.');
NODE
fi

echo
echo "2/6  Standing approval for ONE dedicated test card: $BENCH_CARD"
echo "     Claude may then save projects to it and flash dev builds without asking."
echo "     The bench rules still hold: never raise brightness or the power cap, back up before writing and restore after."
if ask "     Grant it?"; then
  printf '{"cards":[{"id":"%s","grantedAt":"%s"}]}\n' "$BENCH_CARD" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$STATION/approval.json"
  echo "     Saved to $STATION/approval.json (delete the file to take it back)."
fi

echo
echo "3/6  Let Studio open Lightweaver cards over USB without the port picker"
echo "     (Chrome policy SerialAllowUsbDevicesForUrls, Espressif USB vendor 0x303A, Studio sites only)."
if ask "     Set it?"; then
  POLICY='{ devices = ( { "vendor_id" = 12346; } ); urls = ( "https://led.mandalacodes.com", "http://localhost:7341", "http://127.0.0.1:7341" ); }'
  for domain in com.google.Chrome com.google.chrome.for.testing org.chromium.Chromium; do
    defaults write "$domain" SerialAllowUsbDevicesForUrls -array "$POLICY"
  done
  echo "     Set. Restart Chrome once; chrome://policy should list it."
fi

echo
echo "4/6  Camera. Aim a webcam (or this Mac's camera) at the bench strip."
echo "     macOS will ask once to allow camera access for Terminal: say Allow."
if ask "     Take a test photo now?"; then
  (cd "$ROOT" && node scripts/test-station/look.mjs --setup) || echo "     Camera not ready yet; run npm run station:look -- --setup later."
fi

echo
echo "5/6  Signed-in test browser profile (separate from your everyday Chrome)."
if ask "     Open it now to sign in to Studio?"; then
  (cd "$ROOT" && node scripts/test-station/signin.mjs) || true
fi

echo
echo "6/6  SSH to Innerstellar (for the Tree card)."
if ssh -o BatchMode=yes -o ConnectTimeout=8 innerstellar hostname >/dev/null 2>&1; then
  echo "     Works."
else
  echo "     'ssh innerstellar' does not work yet. Add this to ~/.ssh/config, with your Windows user name:"
  echo "       Host innerstellar"
  echo "         HostName 100.106.111.31"
  echo "         User <windows-user>"
  echo "     and make sure Tailscale is signed in on both machines."
fi

echo
(cd "$ROOT" && node scripts/test-station/station-check.mjs) || true
