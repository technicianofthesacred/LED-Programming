---
name: lightweaver
status: active
stack: [ESP32-S3, Lightweaver firmware, React, Vite]
deploy: public Studio at led.mandalacodes.com; local Lightweaver card command path
family: installation
last_reviewed: 2026-11-24
---

# Lightweaver — branded LED installation controller

For orientation, read [Adrian’s North Star](../home-repo/NORTH-STAR.md), [Lightweaver’s product direction](PRODUCT.md#product-direction), and its [current outcome](PRODUCT.md#current-outcome).

## What this is
Custom LED lighting control platform for laser-cut art installations. **Project name: Lightweaver.** The active product uses Lightweaver firmware on an ESP32-S3 card, with Studio accessible from phone or browser.

## Current plan — ESP32-only (Pi deferred)
As of 2026-06 the runtime is **ESP32-S3 only**. The card runs the Lightweaver firmware and **serves its own branded scene-selector page (this is the visitor UI)** plus the WLED-compat JSON/WS API at `lightweaver.local` / `192.168.4.1`. The public Studio at `led.mandalacodes.com` is the design/export surface and reaches the card directly on the LAN / via the card-page postMessage bridge. **There is no Raspberry Pi in the runtime path.** A Pi integration is planned for *later* — `lightweaver/server/` (the WLED proxy), `visitor-ui/`, and `docs/pi-hosted-deployment.md` are **kept for that future** but are **not part of the current plan**; don't treat them as the live runtime or invest in them unless the Pi work is explicitly resumed.

## Current contents
- `research.md` — hardware options (ESP32-S3, WLED firmware, Madrix integration), Art-Net/E1.31 protocols, control architecture, color management
- `branded-installation-ui.md` — visitor-facing branded UI design spec (captive portal, scene selector)
- `led-art-mapper/` — Vite app for designing LED strip paths over artwork SVGs and exporting external geometry formats
- `lightweaver/` — React Studio/control app, controller package export, runtime contract tests, and deferred Pi proxy
- `firmware/lightweaver-controller/` — standalone ESP32-S3 Lightweaver card firmware for local playback
- `docs/deployment-checklist.md` — bench-to-gallery checklist, including code/runtime launch gate

## Key decisions from research
- **Active runtime**: standalone ESP32-S3 Lightweaver card for local playback.
- **Deferred options**: WLED, Raspberry Pi hosting, and Madrix/Art-Net remain research and future integration lanes.
- **Public UI split**: `led.mandalacodes.com` is the public Studio/setup/support surface. Actual LED commands stay local through the card page or its verified local bridge.
- **Launch gate**: before deployment, run `npm run launch:check` from `lightweaver/`, then complete the hardware and site smoke tests in `docs/deployment-checklist.md`.

## Project name
**Lightweaver** — use this name in UI copy, WiFi SSIDs, and any public-facing branding.

## Public web / GitHub
- **Parent site**: `mandalacodes.com` is Adrian Rasmussen's site.
- **Canonical public Lightweaver UI URL**: `led.mandalacodes.com`.
- **LED repo GitHub**: `https://github.com/theyemingzhu/LED-Programming.git` (owner changed 2026-08-28; use HTTPS so the `gh` CLI's stored credentials authenticate — the `github-tech` SSH alias is pinned to one key and no longer covers this owner).
- **Mandala Codes repo GitHub**: `https://github.com/adroart/mandalacodes.git` (owner changed 2026-08-28).
- **Deployment split**: the Lightweaver browser UI lives at `led.mandalacodes.com`. The active command path stays local through the Lightweaver card page or verified local bridge.

## Architectural decisions
- `led-art-mapper/` is the standalone geometry tool. Its WLED and coordinate artifacts are external exports, not the active card runtime contract.
- `lightweaver/` (React) is the public Studio, installer, design, commissioning, and control surface.
- `visitor-ui/` is a **future Pi-hosted** branded React UI (captive-portal scene selector per `branded-installation-ui.md`). **Not in the current ESP-only plan** — the firmware card page is today's visitor UI. Retained for a future Pi integration; visitor-facing polish goes into the firmware page for now.
- **Tests** live under `/e2e/`. **Diagnostic scripts** are archived in `/scripts/debug/`.

## Shipment vocabulary and standing authorization

Use these words precisely in every Lightweaver handoff:

- **Committed**: the change exists in a local Git commit. Not necessarily on GitHub.
- **Pushed**: a remote branch contains the commit. Not necessarily reviewed or on `origin/main`.
- **PR-ready**: the pushed branch has its required tests and a truthful ready-for-review pull request. Not merged.
- **Merged**: the integrated change is contained in `origin/main`. Not necessarily deployed.
- **Deployed**: the production workflow used real production credentials, published the exact integrated revision, and succeeded. A credential-skipped green workflow is not deployed.
- **Shipped**: tested, merged into `origin/main`, deployed successfully, and then independently proven live at `https://led.mandalacodes.com` by its strict no-store `/studio-release.json` revision and the exact deployed files in the staged build graph.

Every **Deployed** and **Shipped** report must name the **build numbers** — the repository's total commit count, which is exactly the number GitHub prints as "N Commits" at the top of the file list. Adrian checks GitHub, checks the screen, and knows whether he is running the newest code. Never switch this to a prettier counter that steps by one per change — neat increments are worthless if they match nothing he can see. The same number is used for both surfaces:

- **Studio build** — `buildNumber` in `/studio-release.json`, shown in the Studio footer beacon.
- **Firmware build** — `buildNumber` in the signed `/firmware/release-manifest.json`, compiled into the binary as `LW_BUILD_NUMBER` and reported by the card on `/api/firmware-info` and `/api/status`. A card and the release it was flashed from always report the same number.

Say "Shipped — Studio build 412, firmware build 411", not just a commit SHA. Those numbers are how Adrian confirms a browser and a card are current without decoding a hash. The two can differ by one on a firmware release, because the signer commits the signed artifacts on top of the revision the binary was compiled from; that is expected, not drift.

"Ship it to main" is standing authorization to complete that entire sequence, including the integration PR, merge, production workflow, and final live proof. A commit, push, PR, merge, or green CI result alone never satisfies it. If any boundary cannot be crossed, report **not shipped** and name the exact last verified state and blocker. Do not claim completion before the final live proof against the terminal `origin/main` revision, including any protected firmware signer commit triggered by the merge.

## Firmware development loop — bench vs release

Two paths, chosen by one question: **is the card on a USB cable?**

- **Bench (USB, ~90 seconds)** — `bash scripts/firmware-dev.sh` compiles locally
  (~50s clean, ~20s incremental) and flashes over USB (~22s). The card reboots
  itself keeping Wi-Fi, project, patterns, and settings. This is THE loop for
  all firmware iteration. Dev builds report `buildId "dev"` / `buildNumber 0`
  so they can never be mistaken for a signed release; Studio will show an
  "update available" chip against the official release — expected, ignore it
  while iterating.
- **Release (merge to main, ~30 min, unattended)** — only when work is done and
  should become the official signed update: for cards with no USB cable (a
  customer's wall, Wi-Fi-only updates from the browser) and for the public
  download. "Ship it to main" runs it. Requires a `VERSION` bump; run
  `node scripts/ci-preflight.mjs` first — it answers in ~2s what CI will demand.

**Anything held back for want of a release goes in the waiting list, never in
prose.** `firmware-queue/queue.json` is the one register of finished changes
that are firmware-sensitive but not worth a customer-facing signed release on
their own. Park with `node scripts/firmware-queue.mjs add …` (ci-preflight
prints the exact command when it refuses a change for want of a VERSION bump);
read it with `npm run firmware:waiting`; drain it with `npm run
firmware:release`, which merges every parked change, bumps VERSION and its
pinned literal, empties the register, and opens ONE pull request without
merging or publishing. Full contract: `docs/firmware-queue.md`. Do not
reintroduce the old pattern of a TODO paragraph, a stash, or a patch file
outside the repo — all three lost work.

Iterating never needs the release path. A bench card can live on dev builds
indefinitely and jump to a signed release any time (USB flash or Wi-Fi update).

**"Ship it" defaults to quick, and a signed card release is on demand.**
Studio source is embedded in the card bundle, so every visual change is
technically firmware-sensitive. It is NOT treated as a release: when the
firmware lane fires only because of that embedded copy
(`firmwareBundleOnly` in `scripts/ci-changed-lanes.mjs`), the signer is
skipped and the site deploys straight away — no VERSION bump, live in
~10 minutes. Bundle drift accumulates harmlessly and ships with the next
release.

A signed card release happens when either is true: real firmware changed
(`firmware/**` source, platformio, release machinery), or **VERSION was
bumped** — the bump IS the on-demand trigger, so "finalize firmware" means
bump `firmware/lightweaver-controller/VERSION` plus its pinned literal in
`firmware/lightweaver-controller/tests/firmware-version-policy.mjs` and merge (~30 min, signed, published).

A release cannot be lost by timing. Lane classification can only answer "did
THIS merge touch the card", so a release run that is cancelled — or overtaken by
an unrelated merge landing seconds later — used to leave the bump stranded on
`main` with nothing left to trigger it. `scripts/ci-release-owed.mjs` asks a
question that stays true instead: does `VERSION` name a release the signer has
never published? If so the signer runs on the next green `main` build whatever
that build changed, and stops the moment the release is published. Nothing to
queue, and no coordination between parallel sessions.

The firmware TEST lane is unchanged: Studio changes still compile against the
card, so a bundle that no longer fits fails on the PR rather than twenty
minutes into a release. Predict what a diff gets before pushing:
`node scripts/ci-preflight.mjs`.

Consequence to keep in mind: between releases, the signed download and any
Wi-Fi update are older than the live site. A bench card on a dev build is
unaffected; a customer card gets the drift at the next release.

## Which card to test against

Three tools, each for one kind of question. Full guide: `docs/practice-card.md`.

- **Practice card, Fast** — the default. Unit-speed and bulk browser tests,
  state logic, the card-state matrix, anything run on every change. Not for
  any question about time: it answers instantly and never goes quiet.
- **Practice card, Real-timing** — anything about waits, restarts, reconnects,
  slow or silent replies, progress and failure wording, and **any fix for a
  fault first seen on the real card**. Its numbers come from real-card traces
  (a save restarts the card for ~14 s; silences of 4–12 s; status replies
  ~0.06–0.1 s). Not for bulk runs on every change.
- **Physical test card** (`lw-b0fe81f61b44`, `http://192.168.18.70`, USB
  `/dev/cu.usbmodem1101`) — final proof of a fix, Wi-Fi, flashing, real
  lights. One session at a time: say in the session that you hold it, and
  when you release it. It may be reset and flashed. **Never raise brightness
  or the power cap while the strip runs from the Mac's USB port.** Save a full
  copy of the card's project before writing and restore it after.

**Test station.** Creation is set up so Claude runs physical-card, USB,
signed-in and camera checks itself. Start with `npm run station:check`; it says
what is ready. Writes and flashes go only to a card named in
`~/.lightweaver-test-station/approval.json`. Full guide: `docs/test-station.md`.

A green Fast run is not evidence about timing. A fix for a real-card fault is
not done until Real-timing reproduces the fault red and then passes.

How: in a spec, `createPracticeCard(spec, { timing: 'real' })` from
`lightweaver/tests/harness/practiceTiming.ts` (`LW_PRACTICE_TIMING=real` sets
the run default). On screen, `lw practice` (Fast on 7101, Real-timing on 7102,
page with lights and controls, "Open Studio on this card"). Drift check
against the physical card, read-only, on demand: `npm run practice:contract`
in `lightweaver/`.

## Where tests run — GitHub before merge, not the laptop

Several agents running browser suites on one laptop overload it and produce
failures that are not real. So the heavy proof runs on GitHub's machines:

- **Every pull request is tested by `Branch tests`** (`.github/workflows/branch-tests.yml`):
  the source/build gate and all browser lanes, on GitHub-hosted runners. Push
  the branch, open the pull request (a draft is fine), and read the result with
  `gh pr checks <number> --watch`. Only the newest push of a pull request runs.
- **On the laptop, run only what you are working on**: the one spec or unit
  file you changed, plus `node scripts/ci-preflight.mjs`. Do not run
  `ci:browser-smoke`, `test:release-ui`, `launch:check` or any whole browser
  suite locally to "prove" a branch — that is what `Branch tests` is for.
- **Stays local**: anything that needs the physical card (one session at a
  time, see the three test tools rule) and the Practice card.
- **`Tests` on `main` is unchanged** and still gates the deploy. A green
  `Branch tests` is evidence about the pull request, not about `main`.
- **Merge queue: ready but not available.** GitHub offers the merge queue only
  to organization-owned repositories, and this one belongs to a personal
  account (checked 2026-12-01: the ruleset editor has no merge-queue rule).
  The plumbing is in place for the day the repo moves to an organization:
  `test.yml` runs on `merge_group` and its `pr-checks` job reports the
  required check there, `merge-danger.yml` answers in the queue, and a `main`
  push reuses a passed merge-group run for the same commit. Keep the required
  check names `pr-checks` and `merge-danger` stable in both workflows.
- **`main` reuses the pull request's proof.** Branch tests records the exact
  tree it passed on (artifact `branch-tests-proved-tree-<tree>`). When the
  squash merge lands that same tree on `main` (the PR was tested against the
  `main` it merged onto), `Tests` skips the source, browser, cloud and
  production lanes and still runs firmware and artifact when selected. If
  `main` moved after the PR's last test, the trees differ and `Tests` runs in
  full. Deploy then starts within a couple of minutes of the merge.
- **Browser lanes are split for speed**: smoke five ways, journeys eight ways
  (test-level shards, Real-timing specs dealt out separately). Each job runs
  in about 1 to 6 minutes, so a run takes about 6.
- **This is free only while the repository is public.** Never register a
  self-hosted runner while it is public: any outside pull request could then
  run code on that machine. When the repository goes private, hosted minutes
  become a metered allowance — move `Branch tests` to a self-hosted runner in
  the same change that flips visibility, and add the meter rule.

## Agent ownership boundaries
- `led-art-mapper/app/src/` — owned by led-art-mapper agent; do not edit
- `lightweaver/src/` — owned by lightweaver-app agent; do not edit
- `firmware/lightweaver-controller/src/` — owned by firmware agent; do not edit
- `scripts/`, `.github/`, `docs/`, root markdown files, `lightweaver/scripts/`, `lightweaver/vite.config.js`, `lightweaver/package.json` (scripts section only), `.gitignore` — owned by CI/docs agent

## Tools already built
- `led-art-mapper/` — design tool: draw LED strip paths over artwork, set pixel counts, write live patterns (JS), and export WLED/FastLED/CSV geometry for external consumers

## Next steps
- [x] Tooling: led-art-mapper design tool, lightweaver React building blocks, visitor-ui scaffold
- [x] Operational docs: `docs/deployment-checklist.md`, `docs/hardware-setup.md`, `docs/segments.md`
- [x] Launch gate: `npm run launch:check` in `lightweaver/` runs core runtime contract tests and production build
- [ ] Complete current signed Lightweaver firmware acceptance on the physical ESP32-S3 card
- [ ] Complete project read-back, visible-strip, power-cycle, offline, microSD, and Wi-Fi recovery checks
- [ ] _(deferred)_ Configure WLED/Madrix and Art-Net only when that future lane is explicitly resumed
- [ ] _(deferred — future Pi integration, not current plan)_ Build out `visitor-ui/` against the WLED JSON API and deploy to the Pi

## Branch landing rules (standing policy — read before pushing or merging)
Full policy: `docs/branch-maintenance.md`. The short version every session must follow:
- Every branch is either **PR'd**, **`archive/`-prefixed with a TODO.md entry**, or **deletable**. Never end a session with only "pushed to branch X".
- Before opening a PR for a branch you don't own, open it as a **draft**; you may message the owning session through the app's session messaging, but check git/PR state rather than waiting on a reply.
- Once the owning session confirms the build is done, hand the reviewed revision to GitHub auto-merge where available. Preserve required checks. Land one stream at a time and remove the branch after confirmed merge.
- "**Wrap it up**" from Adrian means finish the increment and follow the [branch handoff policy](docs/branch-maintenance.md#session-ending-verb-wrap-it-up). Let CI handle the wait.
- **Half-built work never merges.** Wrapping an unfinished stream = push the branch + a TODO.md resume entry (branch name, done, remaining, resume point). No resume entry, no wrap.

## Where to look for…
- **Launch checklist / deployment source of truth** → `docs/deployment-checklist.md`
- **Project roadmap (living source of truth)** → `docs/roadmap.md`
- **Hardware research** → `research.md`
- **Visitor UI design plan** → `branded-installation-ui.md`
- **LED layout design tool** → `led-art-mapper/`
- **Direction / strategy log** → `THINKING.md` (rejected paths + tensions across chats)
- **Outstanding work** → `TODO.md` (project root)

## TODO format
`TODO.md` follows the workspace TODO convention: one plain sentence with `_(band: …)_ _(effort: …)_`; big items link a plan in `todo/plans/<slug>.md`. The old **Bold lead.** format is retired.

@./THINKING.md
