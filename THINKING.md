# Lightweaver — Thinking Log

Append-only log of direction / design / strategy conversations for Lightweaver
that produced rejected-with-reasoning calls or left open tensions worth
preserving across chats.

Future Claude: read these entries before re-proposing accounts, Stripe, cloud
catalogs, or other scaling infrastructure for Lightweaver. The rejections are
*reasoned*, not accidental.

---

## 2026-06-16 — Security hardening pass; three deliberate non-fixes

**Topic:** End-to-end security audit of the Lightweaver codebase (firmware,
Studio, Pi/Node server, mapper) followed by a full remediation pass in PR #8.
Fifteen findings, all addressed except three that require owner decisions or
are architectural rewrites.

**What shipped (commit 441650b):**
- C1: WiFi password stripped from `/api/firmware-info` (was readable by any
  device on the open AP in fallback mode)
- H1: `maxMilliamps` clamped at `LW_MAX_MILLIAMPS=20000` before FastLED
- H2: CORS allowlist tightened to exact origins; dropped the `*.mandalacodes.com`
  and `*.pages.dev` suffix wildcards
- M1: WebSocket (:81) handshake Origin validated
- M4: NVS size gate moved before parse/alloc
- C2: `new Function()` pattern eval hardened — globals shadowed as `undefined`
  params + compile-time denylist; covers AI drafts
- H3: CSP + X-Frame-Options added to `public/_headers`
- M3: `cardHost` URL param validated; bridge requires verified-local origin
  before privileged sends
- M5: `npm ci` in CI/go-live
- M6: dead unsanitized-SVG `dangerouslySetInnerHTML` path deleted
- H4 (Pi): `isAllowedWledHost` guards every `/api/wled/*` handler; WS Origin
  check; `wsPort` clamped to {80, 81}; RFC1918-only subnet scan
- M2 (Pi): rate-limit map bounded; startup warning when AI endpoint is
  unauthenticated beyond loopback
- Low: mapper innerHTML escaping; mapper pattern compiler global-shadowing

**Three deliberate non-fixes (reasoned, not missed):**

**1. Pattern execution is NOT sandboxed in a Web Worker (C2).** The
`new Function()` path keeps running synchronously in the page. The hardening
(global-shadowing + denylist + CSP `connect-src 'self'`) blocks the realistic
exfil vectors (token theft, outbound fetch). A true Worker sandbox was
evaluated and rejected because the per-pixel `evalPixel` API is synchronous —
moving to a Worker requires a full async rewrite of the preview engine and a
messaging protocol for frame-by-frame results. That's a multi-day architectural
change. Future Claude: do not re-propose the Worker sandbox without first
reworking the preview contract. The trigger for revisiting is either (a) a
report of actual exploit in the wild or (b) a decision to rewrite the pattern
preview pipeline anyway for another reason.

**2. AI endpoint auth remains default-open (M2).** `hasValidAuthToken` returns
`true` when `AI_PATTERN_AUTH_TOKEN` is unset. The fix adds a startup warning
but does not flip the default. Forcing it to default-required would break the
documented local single-user flow (Adrian runs the Pi server locally; there's
no deploy-time secret management) and would break all existing tests. The
correct unlock is: set the env var when/if the Pi server is ever exposed beyond
localhost (e.g., a public-facing Pi). Future Claude: don't re-flip the
default without knowing how the server is deployed.

**3. Firmware postMessage bridge still trusts `*.lightweaver-edw.pages.dev`
(H2 follow-up).** The HTTP CORS allowlist (H2) was tightened to exact origins,
but `lwBridgeAllowed` in `LightweaverWeb.cpp` — the card-side postMessage
receiver — still uses a regex matching any `lightweaver-edw.pages.dev`
subdomain. This was deliberately left to stay surgical (separate trust surface,
different code path, its own test coverage). It means any Pages preview branch
can send postMessage commands to a connected card. Low real-world risk today
because the attacker would need to (a) push a Pages branch on the
`lightweaver-edw` project and (b) socially engineer the owner to open it while
on the card's WiFi. Future Claude: the fix is to replace the subdomain regex in
`lwBridgeAllowed` with the same exact-origin list used by `corsOriginAllowed`.

**Open tensions:**
- The "trust model is whoever is on the WiFi" is a deliberate product decision
  for a gallery art piece, not an oversight. Authentication on the firmware HTTP
  API would require session tokens or a PIN, which breaks the captive-portal
  zero-friction UX. That tradeoff stands.
- The audit could not probe live deployed endpoints (`led.mandalacodes.com` or
  real cards) — all findings are from source. Production header values (H3 CSP)
  and C1/H2 card behavior should be confirmed on hardware.

**Full report:** `docs/security-audit-2026-06-16.md`
**Follow-up TODOs:** "Security hardening" block in `TODO.md` (under ## Soon)

---

## 2026-05-28 — Defer accounts, Stripe, and cloud catalog while sales are one-on-one

**Topic:** Mid-session, after shipping zones + drift palette + push-to-card + a
designer bundle at /design, the conversation turned to "what unlocks the launch."
Adrian asked about owner accounts ("they sign up like Amazon"), and what would
help close in-person sales. The pull was strong toward building auth + a
customer DB + a cloud pattern catalog. The question was whether that's the
right next investment.

**Convergent answer:** Build for the actual sale shape, which is one-on-one
in-person handoffs with cash/Venmo. The right work right now is anything that
helps a customer take a piece home and *love it after the first night*: a
printable handoff card, a support page at led.mandalacodes.com, an on-card
recovery story for when they lose WiFi. Accounts, Stripe, and cloud catalogs
are scaling infrastructure for "the website is the sale" and "I push patterns
to customers I've never met." Adrian has neither problem today. The deeper
realization: building auth + catalog now is the technically interesting work,
but it's the wrong work — it costs days and unlocks nothing until there's
both a checkout flow AND ≥5 customers asking for new patterns. Until then,
manual push from the designer (already shipped, push-to-card with host input)
plus a paper card handed to the buyer plus a support URL is enough.

**Rejected paths, with reasons:**

- **Build Tier 1 accounts (Clerk signup, profile page, order history) now.** Rejected because Adrian has no checkout flow yet; an account that does nothing transactional is a sign-up flow customers will skip and a maintenance burden Claude will add to without value returning.
- **Build the cloud catalog (Sprint 3) — server-side pattern publishing with per-customer targeting.** Rejected because (a) requires card-identity + claim protocol + check-in protocol — multiple days of architectural lift, (b) unlocks nothing until there are enough pieces in customers' homes that you actually want to push to them without being on their WiFi. Threshold is ~5 pieces shipped + customers asking for new patterns.
- **Wire Stripe to led.mandalacodes.com as a "buy a piece" path.** Rejected as premature — the page doesn't have hero photography of an actual piece, doesn't have a price, doesn't have a real product description. Stripe is the last 10%, not the first 10%.
- **Build pattern authoring as a tier-3 "customers create their own patterns" feature.** Rejected because the homeowner market wants new patterns *delivered to them*, not authored. The designer at /design is the artist's tool, not the customer's. Customer pattern authoring is a totally different product (an art platform) and conflating the two muddies both.
- **Add Tier 2 (cards bound to accounts) at the same time as Tier 1.** Rejected because card-claim protocols, card-side check-in, secure phone-home are all real engineering. Tier 1 alone (account + profile + order history) is ~1 day if Clerk is wired; Tier 2 adds ~2-3 days on top of that.

**The honest tensions left unresolved:**

- Adrian likes the *idea* of accounts ("owners becoming registered for many reasons"), so deferring them is a judgment call about timing, not a permanent no. The trigger for revisiting was named: ≥5 pieces sold or a website-driven sale request.
- The "Why sign up?" copy on the landing currently says "you don't need an account to use your piece" — which is honest now but flips meaning when accounts ship. Future copy work will have to revise this section without making it feel like a bait-and-switch.
- The designer at /design and the customer surface at / share infrastructure (same mandalacodes Pages project, same hostname split via led.*) but serve completely different audiences. Long-term, the designer probably needs auth (so other artists can't push to your customers' cards) before the catalog ships. That's connected work.
- Codex landed Madrix/Art-Net + WLED-realtime frame sources in parallel during this session. Capable but invisible until pushed to. Worth surfacing in a future demo when the in-person flow can show "and Madrix users can stream into this too" as a power-user pitch — but that's not a homeowner pitch.

**Concrete next moves, in order:**

1. ~~Ship 9-pattern grid, drift palette, push-to-card, designer bundled at /design, support content on the landing, printable handoff card draft.~~ Done this session.
2. **Print 25 handoff cards** at a local print shop or VistaPrint from led/docs/handoff-card.md. Then use them for the next 25 sales.
3. **Do the next in-person handoff** with the card. Watch the customer's face during steps 2-3 (join AP, captive portal). The friction you see is the next thing to fix.
4. **Take a real photo of a Lightweaver piece running** (strip lit, wood-and-LEDs surface visible, in a room) and replace the placeholder Lightweaver wordmark on led.mandalacodes.com with hero photography. This is what turns the landing from "support page" into "I want one." No code change, just an asset and a copy pass.
5. **Defer everything else** — accounts, Stripe, cloud catalog, multi-card UI, schedules — until either ≥5 pieces are sold OR a customer asks for a feature whose absence is blocking a sale.

**What this entry exists to prevent:** Future Claude reading this file: don't re-propose accounts, Stripe checkout, or a cloud pattern catalog for Lightweaver without first checking whether the in-person sales shape has changed. If Adrian still hands pieces to people he meets, the answer to "let's add auth" is still no. The unlock is a website-driven sale or ≥5 pieces in the wild, not a feeling that "we should have accounts by now."

---

## 2026-07-26 — "Live" means at the address Adrian uses; OTA deliberately deferred

**Topic:** During the wiring/sizing UI redesign sessions (PRs #32–#35 and the
strips-first follow-ons), repeated confusion about whether shipped work was
visible: merged-to-main ≠ deployed ≠ what Adrian's phone showed (mobile Chrome
cache), and Adrian set a standard: **a thing is "live" only when it fully works
at the address he uses.** Anything else must be named precisely: "deployed to
the web app" (led.mandalacodes.com serves it) or "published, needs a flash"
(signed firmware on the site awaiting a USB flash).

**Architecture facts pinned while resolving this (verified in source):**
- The card serves ONLY the C++-embedded visitor scene-selector and advanced
  setup pages. Every Studio screen (Wire/Size/Draw, commissioning) runs from
  led.mandalacodes.com in a browser and reaches the card through the bridge
  tab. "The card's wiring UI" does not exist — it always was the website.
- There is NO OTA path. Cards never poll for updates and cannot be updated
  over the LAN. The only firmware path: CI compiles/signs/publishes the
  factory bin on merge to main, then a human flashes over USB Web Serial from
  the Studio flash screen.

**Rejected for now: building card OTA without an explicit owner decision.**
The signing/manifest/verification infrastructure already exists and would
support it, but a gallery wall piece that updates itself mid-show — or bricks
on a failed write — is a product decision, not a technical one. USB bench
flashing stands until Adrian explicitly opts in. The unlock trigger: Adrian
asks for it, or ≥ several pieces live in customers' homes where bench
reflashing stops scaling (which intersects the 2026-05-28 cloud-catalog
thresholds — read that entry too before proposing).

**Also learned, cheap to fix later:** mobile Chrome has no hard refresh
(clear site data is the only reliable path), which twice made Adrian believe
deployed work wasn't deployed. The build-stamp TODO exists so version
questions become observable instead of argued.

---

## 2026-08-05 — Build numbers replace commit hashes; two things that look like bugs but aren't

**Topic:** Adrian: "The number where it says studio current is unrelatable. How
about you actually have a number and I can compare each build each push." The
Studio footer showed `Studio current fe1948d0aea2`. Answering "am I on the
latest?" from a phone meant comparing two opaque hashes — the concrete cost
named in the 2026-07-26 entry. Both Studio and firmware now publish a
first-parent Git depth build number (411 → 412 → 413, one per merge to main).

**Two deliberate choices that a future reader will mistake for defects:**

**1. `buildNumber` is optional when READING a firmware manifest, required when
BUILDING one.** `MANIFEST_KEYS` does not contain it; `OPTIONAL_MANIFEST_KEYS`
does. This is not laziness. The signing key lives only in the protected CI
secret, so the manifest committed at the time of this change could not be
re-signed locally. Making the field required would have made the already-signed
release fail validation the moment the change merged — and the signer only runs
*after* a green Tests gate, so Tests would have gone red and blocked the very
job that fixes it. Deadlock. The builder emits it unconditionally and
`assertFirmwareManifestBuildNumber` refuses to produce a manifest without one,
so every release from here forward has it. Future Claude: the TODO item
"Require `buildNumber` in the firmware manifest" is the unlock — do it only
after confirming the live signed manifest actually carries the field.

**2. The Studio number and the firmware number can differ by one. That is
correct.** On a firmware-sensitive merge, the signer compiles the binary from
revision N, then commits the signed artifacts *on top* of N and deploys the
site from N+1. Both numbers honestly describe the source each artifact was
built from. Do not "fix" this by forcing them equal — that would mean one of
them lying about its provenance. The comparison that actually matters to the
owner is card-number vs signed-manifest-number, and those two are built in the
same job from the same revision, so they always agree exactly.

**Rejected: deriving the number from a date (`2026.08.05-1`).** Readable, but
it breaks determinism — the release marker has to be byte-identical across
rebuilds of the same revision or the live freshness proof (which SHA-256s the
marker against the deployed build graph) fails. First-parent depth is a pure
function of the revision. Commit-count without `--first-parent` was also
rejected: merging a 10-commit PR would jump the number by 11 instead of 1.

**Also pinned:** CI checkouts that build or test a numbered artifact now use
`fetch-depth: 0`. A shallow clone makes `git rev-list --count` return 1, which
would have silently published "build 1" — a wrong number is worse than no
number, because it reads as authoritative.

---

## 2026-08-07 — The URL is the only place the current screen lives

**Topic:** The Studio navigation race that broke twice in one day and was
patched twice. The second patch (in `694f250`) added a one-shot "claim" ref so
the hash-sync effect could tell a real in-app navigation from a screen that had
already moved the URL. Adrian's read — "I patched it but don't fully trust it"
— was correct, and the diagnosis found two holes in it before any code moved.

**Root cause, which is not timing.** `view` (React state) and
`window.location.hash` were two stores of one fact, reconciled by an effect.
Three kinds of code moved them: `navigateStudio`/`openCardSection` moved state
and let the effect move the URL; twenty-odd screens navigate by assigning
`window.location.hash` directly, which moves the URL immediately but delivers
`hashchange` a task later; and three `setView` calls in the bridge-callback
path moved state and wrote no URL at all. Between a direct hash assignment and
its `hashchange`, the state is stale — and an effect reconciling from stale
state stamps the old screen back over the destination. That is how the card's
"continue to Patterns" handoff died.

**Why the claim ref was not the fix:**

1. *It leaked.* `navigateStudio` armed the ref and then called `setView(next)`.
   Navigating to the screen you are already on is a React bail-out, so the
   effect never ran and never consumed the claim. It stayed armed, and an armed
   stale claim authorizes exactly the overwrite it was added to prevent.
2. *It made three navigations silently lie.* The guard's other half —
   "canonicalize only a hash that still names the screen we are on" — means any
   `setView` that is not a claimed navigation now leaves the URL naming a
   different screen. A Bridge result accepted in another tab does exactly that:
   Layout renders under `#screen=card&section=setup`, and a reload, a bookmark
   or the recovery support code all read the wrong screen. This was reproduced
   in a browser before the fix and is now `tests/studio-route.spec.ts`.

**What shipped instead.** `view` and `cardRoute` are derived from the hash via
`useSyncExternalStore`; the hash is the only store. `src/lib/studioRoute.js`
holds the route vocabulary and the canonicalization as pure functions of a hash
string, so reconciliation is idempotent. There is one reconciler effect and it
reads the *live* URL for both the route and the screen — never the rendered
`view`, which is a snapshot of the route as it was when that render began. The
first attempt at the refactor passed `view` in and reintroduced the same class
of bug one layer down; the new test caught it. Net −51 lines in `app.jsx`.

**Deliberately not done: converting the twenty-odd `window.location.hash = …`
call sites to a navigate() helper.** Under the derived model they are already
correct — they move the single source of truth, and the screen follows. Routing
them through a helper would be tidier to read but would change no behaviour, so
it stays a cleanup, not a fix. Future Claude: if you do it, it is a rename, not
a race fix, and it must not reintroduce a second store of the current screen.

**Open tension:** `history.replaceState` fires no `hashchange`, so the route
store dispatches its own event. Anything that writes the hash *without* going
through the store or a direct assignment (there is nothing today) would move
the URL invisibly. The store is the place to enforce that if it ever comes up.

---

## 2026-08-07 — The handoff loop: a guard is only as durable as the thing that holds it

**Topic:** Verifying the routing fix above turned up a second defect on the same
journey — the one that actually looked like "the pattern link is broken" to an
owner. It was not a hang. The card→Patterns handoff was a ping-pong running at
~45 resolutions per second, six HTTP requests each, aimed at the ESP32 on the
customer's shelf, while the screen sat on a disabled "Verifying project…".

**Root cause, in two halves.** The card screen issued the pattern authorization
with the installed project id read from `/api/firmware-info` (which carries
`piece.id`); the Patterns screen re-derived that binding from the card-link
readiness envelope, which is `/api/status`. Those are different payloads.
Firmware only began sending `projectId` on `/api/status` in `f1ad74e`
(2026-08-04) and has never sent `piece.id` there — so against any card flashed
before that build, the card issued an authorization Patterns could not claim,
every time, forever. That is the spark.

The amplifier is what made it a flood. Patterns returns the owner to the card
when it cannot claim, and the card auto-opens Patterns for as long as it can
read an intent in the URL. Every hop unmounts and remounts both screens, and
both screens' "only do this once" guards are component-scoped `useRef`s —
`cardProjectProbeRef` on the card, `cardReturnConsumed` on Patterns. A remount
resets them, so the guards defended nothing across exactly the transition that
needed guarding.

**Two things that look like the fix and are not.**

*Stripping the intent from the URL on a failed claim.* This was written and
then withdrawn: `patterns-v3.spec.ts` asserts the intent survives an
unauthorized landing, and it is right to. `?editPattern=ocean` is still what
the owner came for, and an explicit "Load this project" should honour it. The
breaker belongs on the automatic hand-over, not on the owner's request — so a
failed claim is now remembered at module scope in `src/lib/cardEditIntent.js`,
where a remount cannot forget it, and the card offers the project instead of
opening it.

*Fixing the fixture.* `readyStatus()` in `card-workspace.spec.ts` omitted
`projectId`, which is why `…auto-opens only with preserved edit intent` drove
the loop on every run and then passed or failed on whether its URL poll
happened to sample `#screen=pattern` mid-flip — a coin toss gating Deploy site
and the signed firmware release. Correcting the fixture alone would have turned
the gate green and left the loop shipping. It was corrected last, deliberately.

**Deliberately not done: making `cardProjectProbeRef` module-scoped.** It is
the other half of the amplifier and the change is two lines, but the guard's
signature includes the project generation and the card boot id, and a
module-scoped copy would outlive a genuine remount-to-retry that some other
screen depends on. The intent breaker already makes the loop unreachable.
Future Claude: if you do lift it, the question to answer first is which
legitimate flows expect a remount to re-probe.

**Left open:** the same omission is in most card-status fixtures across the
suite — `card-link-state.mjs` (~39 sites), `cardReadiness.test.js` (~31),
`playlist-storage`, `connection-center-quality`, `screen-smoke`. They model a
ready card that reports no installed project, which no real card does. Harmless
until someone writes an authorization test against one. Logged in `TODO.md`.

---

## 2026-08-19 — The card that could never match: legacy fingerprints, and the Access wall around the update grant

**Topic:** Adrian's real gallery card (lw-b0fe81f61b44, firmware build 1306)
was "inaccessible": Setup phase 1 offered "Use this card's project" which
appeared to do nothing however many times it was pressed, and "Start secure
Wi-Fi update" died at a bare "Failed to fetch". Both were reproduced against
the physical card on the LAN and root-caused. Two different defects, one
session.

**Bug 1 — adoption worked, recognition was impossible.** The card reports
`projectRevision: 0` and an EMPTY `projectFingerprint` for the project it
genuinely holds — it was installed before fingerprint reporting existed.
Clicking "Use this card's project" adopted the project correctly (verified in
localStorage: same id, same 41-pixel strip on pin 18), but every recognition
path — `resolveCardProject` (regex-rejects empty fp as 'invalid'),
`markInstalled` (`exactIdentity` required a well-formed fp, so `verified:
false`), `installationMatch`, `deriveCardLifecycle.exactProject` — demanded a
well-formed fingerprint equality. So Setup stayed on phase 1 with the same
buttons and the identity row said "differs from open project" about a project
with an identical id. The button looked dead because success was invisible.

**The fix is a structural stand-in, not a relaxation.** An empty card
fingerprint verifies ONLY through the `studioFingerprint` the adoption
recorded — the structural hash of the project rebuilt from the card's own
readback — plus exact card id, revision, and project id agreement
(`markInstalled`, `reverifyInstallation`, `installationMatch`,
`legacyFingerprintBinding` in `deriveCardLifecycle`). A card that reports a
real fingerprint must still match it exactly; an empty fingerprint with no
recorded stand-in still binds nothing. Future Claude: do not "simplify" this
into accepting id-equality alone, and do not require fingerprints universally
again — either direction re-strands one class of card. The legacy state heals
permanently the first time a project is saved to the card (the new install
writes a real fingerprint).

**Bug 2 — the update grant lives behind Cloudflare Access, and the error was
a lie.** `/api/library/*` on led.mandalacodes.com is deliberately behind
Cloudflare Access until the native-account cutover
(docs/deployment-checklist.md runbook; LIGHTWEAVER_NATIVE_AUTH_READY is still
unset — verified live: /api/library/session 302s to
soft-band-fe5b.cloudflareaccess.com). PR #122 later put
`/api/library/firmware-update-grant` INSIDE that wall. A browser without an
Access session gets a cross-origin login redirect on the grant POST, which
fetch reports as bare "Failed to fetch" — a dead end. The card side was
healthy the whole time (challenge endpoint + CORS + private-network preflight
all verified against the real card).

**What shipped:** the grant client detects the redirect (`redirect: 'manual'`)
and names the owner sign-in; the update panel probes `/api/library/session`
before offering software authorization and defaults to the physical
card-button path (which needs no server at all — firmware requires a recent
physical BOOT press via `runtimeOwnerPairingAuthorized`) with "Open owner
sign-in" and "Check again" affordances.

**Not done, deliberately:** the native-auth cutover itself (owner bootstrap,
password ceremony, removing the Access rule) is Adrian's runbook, not a code
fix — and until it runs, ALL /api/library features (cloud project library,
accounts) still require an Access session in the browser. The grant was NOT
moved outside the wall: it must stay owner-authenticated, and pre-cutover the
Access wall IS the owner authentication.

---

## 2026-08-20 — Correction: the build number is the TOTAL commit count, not first-parent

**Topic:** The 2026-08-05 entry above says the build number is a "first-parent
Git depth" and records that plain commit-count was *rejected* because "merging a
10-commit PR would jump the number by 11 instead of 1." That is not what ships,
and has not been since the same day it was written. This entry corrects the
record; per the append-only convention the original entry stays as written.

**What is actually true.** `lightweaver/scripts/studio-release-identity.mjs:20`
runs `git rev-list --count <revision>` with **no** `--first-parent`, and its own
comment says so explicitly and forbids changing it. The correction landed in
`4be600c0` — "Make the build number the one GitHub shows" (#73), 2026-08-05 —
after the THINKING entry was appended. Neither `CLAUDE.md` nor the entry was
updated to follow, so the documentation described a design that had already been
replaced.

**Why the code is right and the doc was wrong.** The number exists to answer one
question: is the screen running what GitHub shows? GitHub's "N Commits" is the
total reachable commit count, not first-parent depth. Verified 2026-08-20 against
the live site and the API on the same revision:

- `/studio-release.json` at `led.mandalacodes.com` → `buildNumber 1367`,
  `sourceRevision a94f0fa4`
- `GET /repos/.../commits?sha=main&per_page=1` → `rel="last"` page **1367**
- `git rev-list --count HEAD` → **1367**; `--first-parent` → **536**

So first-parent would have put 536 on screen against GitHub's 1367 — the exact
failure the number was introduced to eliminate. The 2026-08-05 rejection reasoning
optimized for a pretty +1 increment, which `CLAUDE.md` itself already warns against
in the sentence immediately following: "neat increments are worthless if they match
nothing he can see."

**What changed here:** `CLAUDE.md:59` and the 2026-08-11 card-lifecycle plan doc
now say "total commit count". No code moved. Future Claude: if you find these two
disagreeing again, GitHub's number is the arbiter — check
`gh api "repos/<owner>/<repo>/commits?sha=main&per_page=1" -i` and read the
`rel="last"` page number. Do not "fix" the generator to first-parent; the
increment is supposed to be lumpy, because GitHub's is.

---

## 2026-08-31 — Compressing a screen found six defects; the CI blind spot is why they lived

**Topic:** A bounded UI pass — compress Card Home so "connected" and the
project name are not repeated across four surfaces — turned into six real
defects and two multi-week outages. The compression itself was an hour. The
rest of the session was what the compression uncovered, and the reason it had
gone uncovered is the finding worth keeping.

**What the pass actually was.** Card Home said "connected" in three places and
named the project in four, and rendered three buttons styled as the primary
action. It now has one status (the identity row) and one primary action (the
ladder's active task, with everything below it yielding). Detected state stands
down for any verdict the row and ladder already carry; the ready banner keeps
its doors and loses its prose; the four-way choice at the first decision point
is one recommendation plus a fold. `lifecycle.connectionLabel` splits the
identity row's vocabulary from the footer chip's, because "Save to card" is an
errand and Connection is a state — printing the errand in both put the same
sentence twice inside the row that had just been made the single authority.

**The six defects, and what they have in common.** Five of them were invisible
before this pass, and four were created by an earlier, structurally correct
decision — collapsing Card's tabs into one page:

1. Card Home crashed to the recovery boundary for any project with drifted
   wiring. `prepareCardDeployment` throws on an inconsistent project and ran
   bare in a render memo. Survivable while Settings was its own tab; fatal once
   Card Home mounts it inside a `<details>`, which renders children whether or
   not it is open.
2. Declining the light check stranded the owner on the step they had refused.
   `selectedStage` was a second store of the commissioning flow's stage, read
   once at mount. This is the SAME class as the 2026-08-07 routing entry, in a
   different file, twelve days later.
3. Opening Card Home silently revoked card-edit authority — a background probe
   cleared the grant and returned before re-issuing.
4. The Connect dialog offered a second connect over a live one, and (a
   generalisation found later) replaced every specific diagnosis with a generic
   "Connect this card", hiding the route to safe recovery from exactly the
   cards that needed it.
5. A Studio page with no opener claimed an adopted card bridge, firing a
   duplicate probe at a card mid-WiFi-handoff.
6. The `install-project` task rendered `null` — an active task with an empty
   box and nothing to press.

**The systemic finding.** Two of these had been live for weeks and nothing
caught them, because the specs that covered them are in `test:release-ui`,
which runs in `launch:check` and NOT on any pull request. Nineteen spec files
sit in that lane. The per-section pattern defect (`8b1fe864`, 2026-07-13) broke
the screen an owner touches most — per-section looks did not save, and Install
discarded them silently — and lived seven weeks while `test:unit` reported 2204
green, because only the fallback branch of `deriveSectionTargets` had unit
coverage. `patterns-v3`, `connection-center-quality` and `patch-board` are now
in `ci:browser-smoke`. Cost about three minutes per PR.

**The rule this session earns:** a green unit suite says nothing about a branch
no unit test enters. When a defect is found in a lane that PRs do not run, the
fix is not only the defect — it is moving that lane's spec into the gate, or
the next one takes another seven weeks to surface.

**Two things deliberately NOT done:**

- **Public Studio no longer writes a project to a blank card by itself.**
  `67ebba23` made Wi-Fi recovery clickless and, as a side effect, spent the
  one-shot blank-card authority unattended. Adrian's call: better to confirm.
  The split that survived is exact — a restoration ATTEMPT is recorded before
  any config is posted, so with no prior attempt the write waits for the owner,
  and with one the read-back reconciliation still runs on its own (it posts
  nothing, and leaving it to a button would strand an owner whose card already
  holds the project). Future Claude: do not "simplify" this back into one
  branch; the two cases differ by whether the card has already been written to.
- **No firmware release.** Studio source is embedded in the card bundle, so
  every visual change is technically firmware-sensitive; this shipped through
  the `firmwareBundleOnly` path with no VERSION bump, as the bundle-drift rule
  in CLAUDE.md intends.

**Method note worth keeping.** Three parallel agents worked disjoint file sets
and all three found real defects rather than retargeting specs — because the
brief in each case forbade making a red spec green by deleting what it
protected, and required a machine-readable pass count rather than a summary.
Two agents' claims did not survive checking and were corrected; one agent's
"this is pre-existing" was right and worth trusting only because it had
baselined it. Host contention invented failures twice, exactly as the
2026-08-20 entry warns; both times an isolated re-run was green.

---

## 2026-09-11 — Card Home is a status, not a staircase

**Topic:** Adrian opened Card Home cold and could not tell where he was, what was
clickable, or why "Open Patterns" appeared twice under a heading the size of a
billboard. Four visual options, then three more, were rejected before the real
question surfaced: what does the card journey actually require, in what order,
and what on the screen is only there because a ladder once needed it? Four survey
agents read the journey, lifecycle, install and pattern code; Fable synthesised.

**Convergent answer:** The screen is a status readout with doors, not a sequence
of steps. Only three things gate anything: the card must answer, the lights must
be counted on a known output, and the project must be written to the card. Placing
lights in the artwork gates nothing (install reads wiring, count, pin and colour
order only; pattern preview needs only a connected card), so Layout left the chain
and became an optional door. Every fact the owner might need to change (count,
colour order, supply amps, brightness, project name, release) is edited in its own
row at any time, with the same write the setup path uses. "Still to do" lists only
the unmet gates; a finished card shows none. One primary per page. The deeper
point: the old screen taught an order the product never enforced, and every
duplicate button and banner was that imaginary order leaking.

**Rejected paths, with reasons:**

- **Reordering the existing blocks (the first seven mockups).** Rearrangement kept
  every ambiguity: the owner still could not tell a readout from a button. Adrian's
  words: "the clarity is what's needed." Layout changes without a model change are
  not design.
- **A wizard that hides later steps until earlier ones pass.** Owners arrive mid-way
  (bench cards, legacy cards, cards blacked out by a bad colour order). Hiding the
  count editor from a card on step 1 is exactly the trap he named: "if I need more
  LEDs I need to do that immediately even if I'm on a different step."
- **Keeping artwork placement as setup phase 3.** The code proved it is not a
  dependency of anything. A required step that requires nothing is theatre.
- **Two facts modules (This card / Checks & recovery) stacked.** Health is a fact
  about the card like the count is; it became a row in the one module, and it
  remembers its last result so it is never a dead button.
- **A fixed doors bar on phones.** Built, then reverted: it covered the app's own
  status chip. A full-width row scrolls with the page instead.
- **Reading the power limit from the field the UI wrote to.** The screen showed
  "not set" while the card enforced 2000 mA, because two names existed for one
  value. The row now reads the one the card reads.

**The honest tensions left unresolved:**

- The Hardware fold still carries the colour-order picker beside the new colour
  keys in the facts row. A spec guards "one owner per question" on that picker, so
  removing it is a test-and-model change, not a delete. Two owners for one question
  is exactly what this session removed elsewhere.
- Setup on an installed card reconciles the count back to what the card holds, so
  the stepper only appears on bench, provisional or mismatched cards. Correct, but
  "Change count" on an installed card sends the owner to Wire, which reads as a
  detour.
- The design canvas rounds were judged on mockups that had no real data; two
  changes that looked right on the board (fixed doors bar, a kicker on the heading)
  were wrong on the phone. Mockups settle arrangement, not fit.
- `connect-simple.spec.ts:119` is red on main and was before this work. Untouched,
  unowned.

**Concrete next moves, in order:**

1. ~~Cut the journey to three gates; Layout optional.~~ Shipped (#272, #274).
2. ~~Status row with rename-in-place, three doors, facts module with in-row editors,
   health memory, folds side by side, phone layout.~~ Shipped through #283; live
   at Studio build 1862.
3. Adrian opens Card Home on the real gallery card and names what reads wrong.
   That is the only review that counts; the harness's twelve card states are
   models of cards, not cards.
4. Decide whether the Hardware fold's colour picker goes (and retarget the
   one-owner spec) or stays as the "check colours on the strip" tool.
5. Move `patterns-v3`, `connection-center-quality` and `patch-board` into the PR
   lane (owed since 2026-08-31, still owed).

**What this entry exists to prevent:** Future Claude reading this file: do not
reintroduce a numbered setup ladder on Card Home, and do not gate any editor on a
phase. If a screen shows "step N of M", the M must be the number of things the
code actually requires (three today), and every fact must stay editable from every
step. Before adding a phase, prove in code that something reads it.


## 2026-09-26 — Flashing has no account or physical-button gate

Adrian rejected owner sign-in for flashing after the no-button release. This
supersedes the August 19 decision to require owner authentication for the online
update grant. Flashing and reboot must not require an account or a physical
BOOT/RESET press. Private project-library access remains a separate feature.

The public `/api/firmware/update-grant` endpoint retains the existing card wire
format so cards already running grant-capable firmware can update without a
bootstrap flash. It signs the exact ephemeral card challenge without cookies or
an account; firmware/ticket integrity, card/project binding, and preserving
writes remain enforced. Readiness proves the configured signing key matches the
card's pin. The production gate verifies anonymous GET and a synthetic POST
signature, without contacting a real card. A missing signing configuration is
an incomplete rollout, not an owner-sign-in task.

## 2026-09-29 — Mirror sets play as one zone, not a copy step on the card

**Topic:** Adrian asked to mirror two strips, or two groups of strips, so a symmetrical piece plays the same thing on each side, 2-way or 4-way, whatever pins they use. Four surveys, one Fable synthesis, five builders.

**Convergent answer:** A mirror set is a named group of strips stored once at piece level (`layout.mirrorSets`). It compiles to ONE card zone with one range per member. The card already renders every range of a zone from LED 1 on one shared clock (`renderZone` → `renderZoneSlice`, main.cpp:1732, re-read before dispatch), so every card in the field plays a mirror set today. No firmware change, no capability flag, no signed release. The Studio preview copies the lead's colours onto the other members (`lib/mirrorFrame.js`), and baked recordings carry that copy, because they play on the card 1:1.

**Rejected paths, with reasons:**
- **A copy step at the card's logical-to-physical choke point.** It would re-implement what zones already do. It would silently overwrite Art-Net, WLED and HTTP-stream pixels on the twins. And it needs a config key, a capability flag and a signed release.
- **Stretching per-strip reflection points across strips.** Already rejected in `docs/music-reactive-plan.md:144`.
- **Putting a strip in wiring twice.** Breaks the duplicate-source checks in scene expression.
- **A flip switch on the set.** Direction comes from each strip's own LED 1, and the inspector offers "Flip to match" when a partner runs backwards. A per-range reverse in firmware stays a v2 option only if owners ask for it.

**Also decided:** The Patterns geometry chip "Mirror" is renamed "Fold" (Adrian: "keep Fold"), so "Mirror" means one thing in the product.

**Open tensions:**
- Colour-journey recipes read `globalStart`, so a twin can drift in phase on the card. Measure on the bench card.
- Strips with reflection points, or split across runs, cannot join a set in v1.

## 2026-09-29 (later) — Symmetry sides replace mirror sets; mirroring is chosen per look

**Topic:** Hours after mirror sets shipped, Adrian asked what 2-way and 4-way mirroring should feel like for someone who does not know the system, and added two requirements: some strips mirror while others play their own, and a mirror may apply to some patterns and not others. He also chose that a pattern should flow across all of a side's strips.

**Convergent answer:** Two layers. Layout says once which strips belong to which side, in flow order, with the rest "on their own" (this only describes the artwork). Each look on Patterns chooses "Mirror each other" or "Play their own". On the card each side is one continuous zone, and a mirrored look marks sides 2..n as copies of side 1 (`mirrorOf`, `mirrorFlip`), rendered after the source. Firmware 1.2.0, capability `symmetrySides`, gated in Studio.

**Why the morning's decision was reversed:** mirror sets compiled a set to one multi-range zone, which needs no firmware but fixes the mirror into the layout for every pattern and restarts the pattern on every strip. Per-look mirroring and flow across strips both need the card to know which zone copies which. The copy step rejected this morning (it would overwrite streams) is now safe because it runs only during internal rendering and never touches Art-Net, WLED or HTTP frames.

**Rejected:** a separate symmetry panel (the owner: "fit into the context of what's already there, not the island"); sides living only on the canvas (most of the work belongs in the sidebar); a per-strip "Mirror with…" checklist (v1, retired).

**Open:** recordings do not yet record which choice they were baked with; Pattern Lab's decimated preview does not map side flow.

## 2026-11-23 — Nothing on the card requires a touch

**Decision, Adrian's words:** "Nothing requires a touch on the card. When the artwork is installed, you're not going to be able to touch the card." Earlier the same day, about loading a recording: "It sounds like touching the card is a false limitation ... I won't always be able to touch the card."

**What this supersedes.** Since the owner-permission work, a card that holds a real project issued its owner permission (`/api/owner/capability`) only in the 30 seconds after a press on a card control, answering 403 "touch a card control to pair" otherwise. That one permission is what recordings (`/api/media/*`), the project store (`/api/projects/*`, save and delete), live frame streaming (`/api/stream/*`) and the owner path of the firmware update all present. The firmware update checked the touch a second time and wanted a confirmation nonce. Both checks are removed. This extends the 2026-09-26 entry (flashing has no account or physical-button gate) from flashing to every owner action, and it is consistent with 2026-06-16: the trust model is whoever is on the Wi-Fi.

**What still holds, unchanged.** Allowed page origin; exact card id, boot id, network identity, owner session and generation; the project head the caller believes the card runs; the 60-second lifetime; size and shape checks; the recording store limits. For a firmware update: the signed ticket is verified in preflight before anything is written, a downgrade is refused, the image must match the ticket's SHA-256 at commit and again on read-back, and the request must name this card, this boot and this project head. None of that ever depended on the touch.

**The controls stay controls.** BOOT and the dial still switch looks and are still reported in status. They authorise nothing.

**Honest cost.** Anyone who can load an allowed page while on the card's network can now save or delete a project, load a recording, stream frames or start a signed update without being in the room. That was already true of the ordinary look save (`/api/config`), which never used the owner permission. Future Claude: do not re-add a touch, a button press or a "confirm on the card" step to any owner action. If stronger protection is ever wanted, it has to be something a person standing away from a wall-mounted piece can do.

**Open:** Studio still shows "touch a physical control" prompts and sends a confirmation step; those lines belong to the Studio writer and are listed in the pull request. A card on older firmware still needs the touch, so Studio must keep working against both until the card update is out.

## 2026-11-25 — After a crash the card comes back to its saved look

**Topic:** Since the 2026-06 hardening, any panic, watchdog or brownout reset
started the card in warm white at 0.65 brightness, and raised the brightness
limit to 0.65 if the owner's was lower, until someone restarted it or chose a
look. The real card crashed once after 7.57 hours idle (2026-11-24) and would
have sat white all night.

**Decision (Adrian, 2026-11-25):** after an abnormal reset the card boots its
saved look at its saved brightness. Only a crash loop keeps warm white: the
start-up that just crashed had itself begun right after a crash, and crashed
again within 60 s (`lwCrashLoopDetected`, LightweaverCrashRecord.h). Firmware
1.2.8.

**Also settled, no change needed:** "a freeze should record where it froze" was
already true since 1.2.7. The loop task is on the task watchdog with
`trigger_panic`, so a stall goes through the wrapped panic handler, which
writes task, fault and backtrace into the crash record. The 7.57 h reset left
nothing only because it ran on 1.2.5, before the recorder.

**Left alone:** `runtimeRecoverLights` still lifts the limit to 0.65. It is also
the owner's own Recover lights button, where a visible light is the point; it
now only runs on a crash loop at boot.

## 2026-11-30 — Layout arrangements play on the card through zones, plus one "source-only" zone

**Topic:** Adrian asked for the card to play the Layers arrangements made in Layout, so the wall matches the preview, with no interaction from him.

**Convergent answer:** Most of it needed no new firmware. A layer is a continuous zone whose ranges are its strips in listed order; the card's pixel space already runs through every GPIO, so a line crosses GPIOs, and the symmetry-sides mirror already stretches between lengths with exactly the preview's rounding. The one gap: a mirror whose source layer is drawn by several zones (a sublayer or a strip with its own look). Firmware 1.2.16 adds `zones[].sourceOnly`: a zone that draws nothing and only names the source line's pixels, so `mirrorOf` can point at it. Capability `layerArrangements`, gated in Studio. Code: `lightweaver/src/lib/cardArrangement.js`; contract in `docs/layout-layers-design.md`, "How it plays on the card".

**Rejected, with reasons:**
- **Explicit source ranges on each mirror zone.** Cleaner to read, but `ZoneConfig` is pinned at 96 bytes because it is copied per RuntimeConfig; a flag bit in the existing `symmetryFlags` byte costs nothing.
- **Splitting a composite-source mirror into one mirror per source zone.** The stretch rounding of the parts does not equal the stretch of the whole, so the wall would drift from the preview by a pixel at the joins.
- **Raising the 6-ranges-per-zone limit.** Same struct pin. Neighbouring ranges are joined, so a layer wired in order is one range; a layer that still needs more stops the save with a sentence.

**Open:** the card holds one set of zones, so it plays one arrangement for every look: the first enabled playlist entry's when entries name one, else the one open in Layout. A playlist that mixes arrangements needs looks that carry their own zones, which is a firmware change. A nested mirror inside a mirror's source is copied first on the card (it shows), where the preview leaves it dark.

## 2026-12-01 — Each playlist entry plays its own arrangement; the wall can be checked

**Topic:** Adrian picked three of ten improvements: each playlist entry plays its own Layout arrangement on the card, a "does the wall match?" check, and a parts meter that counts exactly what a save sends.

**Convergent answer:** Firmware 1.2.18 adds up to 3 `zoneSets` (compact zones, ranges as flat start,count pairs) and `looks[].zoneSet`. Set 0 stays `zones[]`, chosen as the first enabled entry's arrangement, so a one-arrangement project posts byte-identical config. The swap happens when a look starts, before mirrors resolve; it blanks the LEDs and restarts the clocks, and the full base zones are kept to restore on return. Capability `lookZoneSets`, gated in Studio. `GET /api/frame` (capability `frameReadback`) returns the logical pixels with a 20-byte header; "Check the wall" compares `/api/zones` with the project exactly, mirror copies pixel for pixel with flip, and answers in one sentence. It writes nothing.

**Rejected, with reasons:**
- **Full zones per look.** `LookZoneConfig` is pinned at 68 bytes and the config must fit 3968 bytes of NVS; lean set looks carry appearance only.
- **More than 3 sets.** The byte budget, not the struct, is the limit; Raising it later is a firmware change. The save names the limit in a sentence.
- **A camera-based wall check.** The card already knows what it draws; reading its own frame is exact and needs no setup.

**Open:** other `prepareCardDeployment` callers (app.jsx, lw-pattern.jsx, cardSectionSync.js) don't pass capabilities, so a card saved with sets may read back as "differs" from those paths. Colour comparison covers static looks only, and the UI passes no expected colours yet.

## 2026-12-02 — Wi-Fi can be changed over USB on a card that holds a project; the card has its own name

**Topic:** Adrian asked why a card on the wrong Wi-Fi, with a project on it, could only be fixed by joining the card's own network and touching it. Two related gaps came out: USB Wi-Fi setup refused any card that was not fresh, and a card had no name apart from its project's. Firmware 1.2.21.

**Convergent answer, Wi-Fi:** A cable is physical possession, and the 2026-11-23 rule says nothing on the card may need a touch. So `scan` and `provision` now work over USB on a configured card, advertised by hello `usbWifiChange: true`. The change writes only the `wifi` key and a `wifiPrev` slot. A host test runs the real storage code against a keyed NVS adapter and shows no project, look, playlist or output key is touched. `freshInstallEligible` keeps its meaning (a blank card), and the identity match, busy guards, duplicate-delivery handling and secret scrubbing are unchanged.

**The fallback, which did not exist before:** Before the new credentials are written the old ones are stashed in `wifiPrev`. If the first join fails (the 15 s join timeout, or the station restart failing) the card restores the stash as proven, removes the slot, and rejoins the old network. Association with the new network, or the credentials being marked proven, discards the slot. A power cut is safe: the stash is written first, the restore rewrites `wifi` before removing the slot, and a kept slot is restored at boot. A damaged slot is removed. The web setup page and a Wi-Fi reset discard it. Studio then says "The card went back to its previous Wi-Fi, and your project is unchanged." and never says so for an older card.

**Card name:** NVS key `cardName`, at most 32 bytes of printable UTF-8, empty by default, kept through project saves, clears and firmware updates, cleared only by a factory reset. Set by `POST /api/card-name` under the usual origin allowlist and exact-write guard, with no touch. Reported in status, firmware-info and the USB hello, capability `cardName`. Display rule, one function: the card's own name, then this browser's label, then the account name, then the project name or fallback.

**Rejected, with reasons:**
- **A touch or confirm step for the change.** Contradicts 2026-11-23; the cable already proves presence.
- **Reusing the project name as the card name.** A project save or clear would rename the card. The legacy `cardName` that older sources used for the project is ignored unless the card advertises the capability.
- **A longer retry window before rolling back.** The card would sit off the owner's network for longer; one failed join is the signal.
- **A bridge relay for the name.** Direct writes cover the owner at the card; a relay is its own trust surface.

**Open:** the rollback and the fenced rejoin after it are proven in host tests only; they need one bench run on the physical card (a deliberately wrong password, then watch it return). A slow join over 15 s rolls back, which is the intended trade. The quiet "Change Wi-Fi over USB" entry sits only on the flash screen, not Connection Center.

## 2026-12-03 — A comp is a reference to an arrangement, not a saved copy

**Topic:** Adrian: "the two sections need to reflect each other, the pattern and
the pattern in the playout. When one is tuned, can it be saved in Layout as a
comp and show in Patterns?" Layout's arrangements (layers with swatches) and the
Patterns/Playlist side (looks, sections) were two descriptions of one wall that
drifted apart.

**Decision (live model):** a comp IS the arrangement record, referenced. The
playlist entry holds `{ type: 'comp', groupingId }` and nothing else; the card
look is compiled from the arrangement at save time as an ordinary combo look.
Tuning in Layout or in Patterns writes the same record (`setLayerLook`,
`updateSwatch`), so the two screens cannot disagree. No firmware change.

**Rejected, with reasons:**
- **A snapshot copy saved as a look.** It is what already existed (saved looks)
  and it is exactly how the two sections drifted. The code keeps "Save a copy
  as..." (`addGrouping`) so a frozen copy is one menu item if Adrian wants it.
- **A second store for comp tuning on the playlist entry.** Per-entry `tuning`
  already exists for speed, hue and brightness, and still applies to a comp. A
  comp's patterns are the arrangement's; copying them onto the entry would be a
  second source of truth.

**Also recorded:** an older Studio build drops `type: 'comp'` entries when it
normalises a playlist (unknown type), so a project saved with comps and opened
in an old build loses those entries there. Studio is a web app that updates on
load, so this is accepted. Open: copies made by "Save a copy as..." each take a
card zone set (limit three beyond the live one) because zone ids follow layer
ids; merging structurally equal copies needs an id remap.
