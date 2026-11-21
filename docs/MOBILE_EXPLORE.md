# Mobile exploration (`mobile-explore`) — design, hardening and local-data strategy

Status: branch `feat/phase-a-mobile-explore`, built in parallel with Milestone A4 (2026-11-21). Not merged. Scope: the
local `nepolive-ta` stack and the granted dev package `com.nepolive.nepo_live.dev` on device `00149153R000003` only.

## 1. What the engine does

`mobile-explore` drives a real Android app with a multimodal model, one structured decision per step:

1. **Observe.** Raw screenshot (`exec-out screencap`), UIAutomator tree filtered to the granted package, IME state,
   package-scoped `flutter`/`AndroidRuntime` logcat.
2. **Map.** `ui-map.ts` turns the tree into at most 45 numbered Set-of-Mark targets and draws them on a downscaled copy
   of the screenshot. The clean raw screenshot is what gets stored as evidence.
3. **Decide.** A pluggable brain returns one schema-validated decision: `createCodexMobileBrain` (Codex CLI inside
   bubblewrap: no host home, no repo, no `.secrets`) or `createGatewayMobileBrain` (TestingAgent model gateway, `tier:vision`).
4. **Act.** `executeDecision` runs the action through `DeviceBroker`, which allow-lists every ADB command, checks that the
   granted package is the only resumed app before each input, and refuses global device changes.
5. **Judge.** Model findings plus deterministic checks (keyboard occlusion, Flutter error signatures, frame timing,
   crash/foreground loss, correlated backend logs) become v2 assertions.

Inputs: `goal` (directed investigation) or none (autonomous exploration); `authMode` `auto|signin|signup|none`.

## 2. Audit findings and fixes in this branch

| Area | Weakness found | Fix |
|---|---|---|
| `executeDecision` | `type_text` with characters outside the ADB-safe alphabet (`!`, `?`, `'`, `#`, emoji — exactly what edge-case probing produces) threw out of the loop and killed the run. | Text is sanitized to `[A-Za-z0-9 @._:+/,-]`; dropped characters and typing failures are returned to the model as a note. Only foreground loss propagates. |
| `ui-map` | Elements were sorted top→bottom and cut at 45, so on long feeds the bottom tab bar was dropped — the opposite of multi-tab breadth. | Cap by importance (navigation chrome bonus), then number in reading order. Off-screen nodes are skipped; taps use the centre of the visible part. |
| `ui-map` | Screen size came from node bounds (fallback 1080×2400 with an empty tree), so `tap_xy` could be mis-scaled. | The real frame size comes from the screenshot's PNG header. |
| Stuck escape | Three no-op steps always sent BACK; on a root screen that backgrounds the app. | Escapes alternate BACK and a scroll; with the keyboard up, BACK hides it. |
| Credentials | Once any signup screen was seen, a seeded sign-in typed the synthetic email; `authMode=signin` without a seeded account silently fell back to signup. | Seeded credentials on sign-in screens, synthetic ones only for signup and after a synthetic email was submitted. `signin` without the account role is `blocked`. |
| Classification | Empty onboarding pickers (no seed data) were reported as two P1 `auth-blocker` app defects. | New environment classes `missing-test-data` and `environment-limitation` are recorded as **blocked**, never failed; findings that are consequences of a gap on the same screen are re-classed. A run limited only by the environment ends `blocked` with the gaps listed. |
| Runtime errors | Only counts reached the model and the report. | Redacted excerpts (head + two message lines, scoped to lines newer than the previous step) go to the model and into the assertion evidence. |
| Declared limitations | The Shop red screen (`[core/no-app]`) is caused by TestingAgent's own overlay, but was a P1. | `mobileExplore.environmentLimitations` (manifest, per environment kind): matching errors become `environment-limitation` with the reason, and are subtracted from the session error totals. Process crashes are never hidden. |
| Broker | Clearing a field cost ~80 ADB round trips (one foreground check per DEL). | One bounded `input keyevent` batch of ≤64 editing keys (DEL/FORWARD_DEL/MOVE_*). ENTER/BACK cannot be batched. |
| Actions | No long-press; swipes always used the full screen, so carousels and nested lists could not be scrolled on purpose. | `long_press` (zero-distance swipe, 800 ms) and `swipe` scoped to an element's box. |
| Auth providers | Tapping "Continue with Google" in a local build opens a system account picker (a foreign package). | During auth, taps on providers listed as unavailable for the environment are refused deterministically. |
| Breadth | Nothing told the model what it had already tried. | Deterministic coverage hints: controls already exercised on this screen, navigation targets seen but never opened, unused techniques, known gaps. |
| Defaults | The built-in deny pattern did not include logout. | Default deny now includes `log out`/`sign out` (the NepoLive manifest already did). |

Unchanged on purpose: the broker allowlist (no new command families), the Codex sandbox, credential handling (secrets are
injected by the harness and never appear in prompts, traces or logs), and `flow.ts`/`mobile.ts` (deterministic Maestro
flows; reviewed, no defect found that this work depends on).

## 3. Why local screens were empty, and what belongs where

Measured in `nepolive_ta_api` before seeding: `Reel=0`, `Product=0`, `Category=0`, `NepalProvince=0`, 9 users, and no
MinIO bucket at all.

| Symptom | Root cause | Owner | Action |
|---|---|---|---|
| Onboarding "Where are you based?" dead-ends: "No province options are available yet". | Reference data (`seed_nepal_geo`, interests, levels…) never ran in the isolated DB. | TestingAgent (stack bootstrap) | `scripts/phase-a/seed-mobile-fixtures.py` runs NepoLive's own reference seeders. |
| Reels feed / Shop empty. | No content in a fresh volume. | TestingAgent | Same script runs NepoLive's dev seeders with small counts, **without `--force`**, so nothing is deleted. |
| Seeded media points at unsplash/pravatar/w3schools and a `cloudfront.net` URL. | NepoLive's dev seeders use public CDNs. The local transport blocks off-origin Dart requests, and native video players cannot use the pinned local certificate. | TestingAgent | Synthetic label-free PNGs are stored in the isolated MinIO; remote image URLs in content tables are rewritten to them; video reels become photo reels. Animations, audio and documents are left alone. |
| No MinIO buckets. | `nepolive-infra/scripts/bootstrap.sh` step 7 (bucket creation) is not part of `local-stack.sh up`. | TestingAgent | The seeder mirrors that step exactly (`nepolive-media` anonymous download, `nepolive-music` private). |
| API uploads would fail (`Invalid endpoint: https://<account_id>.r2.cloudflarestorage.com`). | The isolated API inherits R2 placeholders from `.env.dev`; only the messaging service overrides S3 to MinIO. | TestingAgent (stack override) | **Proposed, not applied** (needs recreating `nepolive_ta_api`, which A4 is using): add `AWS_S3_ENDPOINT_URL=http://minio:9000`, `AWS_S3_PUBLIC_URL=https://localhost:8443/media/nepolive-media`, bucket `nepolive-media` to the API/celery services in `compose.ta-local.override.yaml`. The messaging service's public URL also lacks the `:8443` port locally. |
| Shop tab red screen `ProviderException [core/no-app]` in `ExploreLiveStreamsProvider`. | The local overlay deliberately removes `_initializeFirebase()`; `EcomHomeScreen` watches `providerOfExploreLiveStreams`, whose repository reads `FirebaseFirestore.instance`. | TestingAgent overlay (cause) + NepoLive lead (resilience) | Declared as `local-overlay-no-firebase` limitation. Overlay option for later: Firebase Local Emulator Suite on loopback (Firestore only), initialised by the overlay with the emulator host — a build change, so it waits for an owner decision. |
| "Shop label vs `enableEcommerce=false`" (earlier report). | **Not a bug.** The dev flavor uses `FeatureFlags.internal()` with `enableEcommerce=true`, so "Shop" + `EcomHomeScreen` is correct. The earlier note was wrong. | — | Retracted. |

### NepoLive leads (documented, not changed)

1. **Unguarded synchronous Firestore failure → red screen.** `FirestoreReferences._ref` is a static initializer;
   `LiveStreamRepositoryImpl.getAllLiveStreamsStream()` touches it before `.listen`, so a Firebase init failure is thrown
   synchronously and bypasses the provider's `onError`/error state. In production this needs Firebase init to fail (rare,
   but possible on devices with broken Play Services). Suggested minimal fix: wrap the stream creation in a try/catch in
   the provider and emit `GetLiveStreamsState.error`.
2. **Onboarding location step has no skip.** With empty geo data the user cannot finish onboarding at all ("Retry
   province" only). Production always has geo data, so this is low priority; it is listed because a backend outage of
   that endpoint would block every new signup.

## 4. Forward compatibility: staging/production Google OAuth

Driving Google's account picker means tapping inside `com.google.android.gms`, a foreign package — forbidden by the
Android allowlist and refused by the broker. The planned route for staging is therefore **not** UI automation of Google:

- Staging adds `google-oauth` to `supportedMethods` and keeps it out of `unavailableIn<Env>`; the explorer then stops
  refusing the button but still cannot type into the picker.
- Authentication for exploration on staging should use a backend-issued, short-lived test session for a canary account
  (e.g. a staging-only deep link carrying a one-time login token), injected like the existing seeded credentials.
  That needs an app-side enabler and owner approval (design §10), so it is recorded here and not built.
- Production execution stays disabled (`productionEnabled=false`).

## 5. prod_phase1 flavour (owner request, 2026-11-21)

NepoLive's Gradle flavour `prod_phase1` has `applicationIdSuffix = ""`, i.e. it builds the **production package
`com.nepolive.nepo_live`**, which AGENTS.md prohibits on the device and which `DeviceBroker` refuses by design. TestingAgent
therefore builds and tests the prod_phase1 **feature set** instead, under the allowlisted dev test package:

- Manifest flavour `phase1`: `packageName com.nepolive.nepo_live.dev`, `androidFlavor dev`, entrypoint
  `lib/testingagent_main_prod_phase1.dart`.
- That entrypoint is one reviewed overlay file (SHA-pinned in the manifest): `installLocalTransport()` then
  `AppBootstrap(AppFlavor.prodPhase1)`. The reviewed overlay patch is unchanged.
- What it exercises: `FeatureFlags.prodPhase1()` (no e-commerce → the second tab is **Live**, the first is **Reels**; no game
  list, chests, roulette or product sharing), `ProdPhase1AppInfo`, and the default (prod) Dio/REST providers. Every flavour's
  Dio comes from the patched `createDio`, `kUrlBase` points at the loopback origin and the transport refuses other hosts,
  so a prod_phase1 build still cannot reach a NepoLive server.
- What it does not exercise: the production signing config and application id, and anything gated on the Android
  package name. Testing the real `com.nepolive.nepo_live` package would need the owner to change the AGENTS.md allowlist.
- Schema guards (unit-tested): `phase1` must name `androidFlavor` `dev` or `stg`; the production package is refused.

Build and test without the coordinator: `scripts/phase-a/flutter-build-live.ts --flavor phase1`, then
`mobile-explore-live.ts --flavor phase1 --install --build-job <id> --build-sha <sha256>`. Both need `TESTINGAGENT_ROOT`
pointing at a checkout that contains the overlay file.

## 6. How to run

```
# Disposable synthetic content in the isolated stack (idempotent; prints counts only)
scripts/phase-a/seed-mobile-fixtures.py --scale small --report .state/reports/phase-a/mobile-explore/fixtures/seed-report.json

# Live checks against the attached device (Codex brain, no coordinator involvement)
TESTINGAGENT_ROOT=<repo> npx tsx scripts/phase-a/mobile-explore-live.ts --mode signup --clear-state --steps 30 --label <name>
TESTINGAGENT_ROOT=<repo> npx tsx scripts/phase-a/mobile-explore-live.ts --mode signin --seed-ephemeral --clear-state --steps 34 --label <name>
TESTINGAGENT_ROOT=<repo> npx tsx scripts/phase-a/mobile-explore-live.ts --mode signin --seed-ephemeral --goal "..." --label <name>
```

Through the coordinator: `testingagent mobile explore nepolive [--goal …] [--mode …] --wait`.
