# Test station: hardware tests Claude runs without asking

The Mac the bench card is plugged into (Creation) is the test station. Once it
is set up, Claude proves card, USB, Wi-Fi, signed-in and real-light behaviour
itself, and asks Adrian only for the few things below that no machine can do.

Start every hardware session with:

```
npm run station:check
```

It is read-only and prints, for each capability, `ready` or `missing` and what
the missing one blocks. Treat that output as the truth about what may run.

## What it uses

| Capability | How | Unlocks |
|---|---|---|
| Bench card on USB | `lw-b0fe81f61b44` on `/dev/cu.usbmodem*` | `bash scripts/firmware-dev.sh`, USB Wi-Fi tests, `npm run bench:rig` |
| Bench card on the network | `lightweaver.local` (`LW_BENCH_HOST` overrides) | rig read-back, live Studio checks |
| Standing approval | `~/.lightweaver-test-station/approval.json` names the card | writes and flashes without asking |
| Camera | ffmpeg + avfoundation, region in `camera.json` | `npm run station:look -- --expect red` |
| Web Serial policy | Chrome `SerialAllowUsbDevicesForUrls`, vendor 0x303A, Studio origins | scripted USB journeys with no port picker |
| Signed-in profile | `~/.lightweaver-test-station/chrome-profile`, real Chrome | online library, save online, second-computer open (`tests/harness/stationBrowser.ts`) |
| Innerstellar | `ssh innerstellar` over Tailscale | the Tree card at the studio, read-only |

## Rules that still hold

- Writes and flashes go only to a card named in `approval.json`. Every live
  spec calls `assertCardApproved(cardId)` before writing. The Tree card
  (`lw-40402bad4f7c`) is an installed piece: read-only unless Adrian says so
  for a specific change.
- Never raise brightness or the power cap while the strip runs from the Mac's
  USB port. Back up the card's project before writing and restore it after
  (the bench rig does both). For a test that writes through Studio, run
  `npm run bench:rig -- --card <id> --i-hold-the-test-card --backup` first and
  `... --restore <backup file>` after. The restore is rebuilt from the card's
  own readback, never from Studio, and must end "every readable endpoint
  matches the backup". Saving the adopted project back from Studio is not a
  restore: it rebuilds looks and can change the power ceiling.
- One session holds the bench card at a time. Say so in the thread when you
  take it and when you let it go.
- Shipping rules let Claude merge what Adrian approved without a second
  prompt. A merge that bumps `firmware/lightweaver-controller/VERSION` starts a
  signed card release, so Claude still asks Adrian for that one merge in its
  own words, and still asks before any write to the Tree card.
- Live specs skip when the station is missing, so they never run on GitHub.

## One-time setup (Adrian)

1. On Creation, in the led folder: `npm run station:setup`. It asks before each
   step: Claude's command rules for this folder, the shipping rules (merge,
   close and auto-merge pull requests in this repository, push `claude/*`
   branches; force pushes, pushes to main and `npm run firmware:release` are
   denied), the standing approval for the
   bench card, the Chrome USB policy, a camera test photo, the signed-in
   profile, and SSH to Innerstellar.
2. Aim a webcam at the bench strip and leave it there. Then
   `npm run station:look -- --setup` and tell Claude where the strip is in the
   photo, or let Claude read the photo and set the region.
3. Keep the bench card plugged into Creation, with its short strip, at its
   current brightness.

## What stays human, and why

- **Signing in again after a long break.** Studio sessions last 90 days and renew whenever Studio is opened, so a profile used at least once in that time stays signed in. Google refuses sign-in from an automated browser, so
  `npm run station:signin` opens a plain Chrome window for it.
- **A real iPhone.** Claude tests Safari's engine with Playwright WebKit on the
  Mac. A real phone in the hand is still a person's check, unless iPhone
  Mirroring on Creation is turned on and Claude is allowed to use it.
- **The installed Tree piece.** Writes to it need a yes for that change.
