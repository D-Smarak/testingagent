# TestingAgent: System Audit & NepoLive Continuous Testing Design Research

- **Document type:** Independent system audit, target-product analysis, and architectural design research (read-only audit; no application code modified).
- **Date:** 2026-11-19
- **Audited baseline:** `/home/dabs/coding/testingagent` at commit `9b3fee2a7f1e0f33809c23deed5d5e96888bd51e` (Phase 1 MVP).
- **Primary real-world target:** **NepoLive** (`/home/dabs/coding/NepoLive` — Django backend + real-time chat/messaging services + React admin dashboard + Flutter mobile app).
- **Audience:** Human owner and downstream implementation/review agents.
- **Hard rules preserved:** Do not treat this design doc as authorization to mutate Phase 1 boundaries without explicit approval. Preserve `AGENTS.md` rules (no secrets in Git/logs/prompts/reports, no global Podman prune, no unapproved external production mutations, keep Phase 1 pilot evidence intact).

---

## 1. Executive Summary & Strategic Scope

### 1.1 Strategic Milestones (Ordered)
1. **Breakthrough 1 — Local Fedora → Real Bug Finding & Debugging on NepoLive (Current Priority):**
   - Run TestingAgent locally on Fedora Linux to continuously test and debug **NepoLive Web (`NepoLive-Admin`)**, **NepoLive APIs/Sockets (`NepoLiveServer`, `Nepo-Live-Chat`, `Nepolive-Private-Messaging`)**, and **NepoLive Mobile (`Nepolive-Flutter`)**.
   - Primary objective is **24/7 automated bug discovery, root-cause debugging, security testing, and deep mobile/web visual & UX quality auditing** — NOT premature autonomous code rewriting.
   - Start with the existing **free-model gate** (`budget.freeOnly = true`) while engineering the deterministic/structural pipelines and initial end-to-end proof; unlock paid Zero-Data-Retention (ZDR) model credits once technical plumbing works and model capability/rate limits become the sole bottleneck.
2. **Breakthrough 2 — Local Fedora Operating Against Contabo Production/Testing Server:**
   - Operate TestingAgent locally against the live Contabo server (currently under pre-launch testing, transitioning to production) with hard-enforced environment safety policies, synthetic/canary isolation, and correlated backend log/trace capture.
3. **Breakthrough 3 — Always-On Home Lab (Mac mini) + Contabo Production + Private Access Anywhere (Future Scope):**
   - Migrate TestingAgent hosting to an Apple Silicon **Mac mini** home lab (unlocking always-on execution plus native **iOS Simulator & physical iPhone/iPad** testing for Flutter), monitor/test Contabo from an independent failure domain, and provide private HTTPS access from mobile and any owned laptop over **Tailscale** (zero public ports exposed).
   - *Design rule:* Do not build Mac mini / remote infra yet, but avoid introducing new Linux/Fedora lock-ins during Breakthrough 1 & 2.

### 1.2 Honest Audit Verdict
TestingAgent's Phase 1 core (~400 LOC of dense TypeScript across coordinator, worker, and CLI) has **sound architectural bones**:
- Durable PostgreSQL job queue (`FOR UPDATE SKIP LOCKED`, 90s leases, fencing tokens, exclusive `resource_leases`) in `apps/coordinator/src/db.ts` and `apps/coordinator/src/index.ts`.
- Outbound-polling worker (`packages/worker/src/index.ts`) — ideal for a future distributed/Mac mini device host since no inbound ports are needed on the machine holding physical phones.
- Metered model gateway (`apps/coordinator/src/models.ts`) with OpenBao secret isolation and short-lived job-scoped tokens.
- Local evidence spool + S3/SeaweedFS recovery (`packages/worker/src/index.ts` `flushSpool`).

However, **neither `docs/summarized.txt` nor `docs/CTO_RESEARCH_AND_HANDOFF.md` addressed the concrete blockers for NepoLive, Flutter, 24/7 visual/UX/security testing, Contabo safety, or macOS portability**:
1. **The system today is a pilot harness, not a general Web + Flutter bug hunter.** Hardcoded pilot walls (`internal.testingagent.pilot`, raw `javac`/`aapt2` APK builds, arithmetic review prompts, shallow Playwright smoke, no HTTP 4xx/5xx capture, no Flutter diagnostics, no multi-viewport responsive testing, no diagnosis-only bug dossier mode) block immediate real-app value.
2. **No environment safety envelope exists** (`local | staging | production`) to prevent destructive tests or data corruption on Contabo.
3. **Hidden Fedora/Linux x86_64 lock-ins** (`/proc` scraping, x86_64 binary installer regexes, hardcoded SELinux `:z`/`:Z` mounts, hardcoded `/home/dabs/...` paths, hardcoded loopback CSRF origins, 30-day OpenBao token expiry) will break on a 24/7 Mac mini home lab unless isolated behind clean abstractions.

---

## 2. Codebase Audit Findings (Verified Line-by-Line)

### 2.1 Hard Blockers for Breakthrough 1 (Real Web + Flutter Testing & Debugging)

| # | Area | Exact Code Location | Observed Implementation | Impact on Real NepoLive Testing |
|---|---|---|---|---|
| 1 | **Hardcoded Android package** | `packages/contracts/src/index.ts:13`, `apps/coordinator/src/index.ts:57-58`, `packages/worker/src/engines.ts:8,37,39,48,59`, `packages/worker/src/artemis.ts:13,15` | Hardcodes `internal.testingagent.pilot` and `/.MainActivity`. | Cannot register or run `com.nepolive.nepo_live.dev` or `.stg`. Needs a **fail-closed per-device package allowlist** (still blocking system apps, launchers, settings, banking apps) and configurable launch activity / `monkey` launcher resolution. |
| 2 | **Hardcoded Java Android build & port** | `packages/worker/src/repair.ts:65,67`, `scripts/build-android.py`, `packages/worker/src/engines.ts:60` | Skips `project.buildCommand` whenever `packageName` is set; calls `build-android.py` (`javac`/`aapt2`/`d8`) expecting `build/pilot.apk`; hardcodes `adb reverse tcp:18500 tcp:18500`. | Completely incompatible with Flutter (`flutter build apk --flavor dev --debug`), Gradle/pub caches, and configurable backend URLs/ports. |
| 3 | **Minimal mobile diagnostic capture** | `packages/worker/src/engines.ts:48-49` | Captures only the last 200 lines of `logcat --pid=...`. Zero HTTP/API capture, zero frame-jank (`gfxinfo`) capture, zero keyboard/IME state capture. | Dart async stack traces (`E/flutter`) easily exceed 200 lines; impossible to distinguish Flutter UI bugs from Django API 500s or live-chat socket drops. |
| 4 | **Overly restrictive Maestro validator** | `packages/worker/src/engines.ts:40-41` | Blocks all `pressKey` except `ENTER`/`TAB`; regex-blocks `runFlow`, `openLink`, `runScript`, `evalScript`. | Blocks Android `BACK`, `HIDE_KEYBOARD`, reusable subflows (e.g., shared `login.yaml`), and `app_links` deep-link testing. Needs a **parsed YAML AST allowlist** instead of raw regex bans. |
| 5 | **Shallow Playwright web engine** | `packages/worker/src/engines.ts:16-35` | Without a custom `.mjs` `browserTest`, only runs `page.goto()` + `body` visible + `pageerror`. Logs `requestfailed` (network drops) but **ignores HTTP 4xx/5xx API responses**. No HAR capture, no authenticated `storageState`, no AI web explorer. | A React admin screen hitting Django `500 Internal Server Error` and displaying a toast passes as green. No autonomous web bug discovery exists yet. |
| 6 | **Repair-first instead of Diagnosis-first** | `packages/worker/src/repair.ts:20-27,57,69-70` | Repair aborts if `testCommand` passes (`before.code === 0`). Pi only gets `read_source` + `replace_source` (100 KB full-file overwrite, max 8 turns, no grep/list/run-test). Review prompt & commit message hardcode `"arithmetic requirement"`. | Cannot investigate open-ended bugs, trace cross-repo issues (Flutter/React → Django/Chat/Messaging), or generate root-cause bug dossiers without editing files. |
| 7 | **False incident auto-closure bug** | `apps/coordinator/src/index.ts:85,90` | Any passing Playwright/Maestro job closes *all* `verified` incidents on the project (line 85) and all open incidents matching `(project_id, engine, input.case='')` (line 90). | One passing smoke test silently resolves unrelated open bugs. Must fingerprint and resolve by `(projectId, environment, surface, scenarioId/assertionId, errorSignature)`. |
| 8 | **Host-process execution & memory limits** | `packages/worker/src/engines.ts:25`, `packages/worker/src/runtime.ts:13,34`, `apps/coordinator/src/index.ts:12,64` | `browserTest` is `import()`ed into the worker Node process with full `...process.env` inherited; artifact uploads buffer full bytes in RAM with a 40 MiB Fastify body limit. | Untrusted test scripts share worker credential space; long screen/video recordings or HAR traces can exceed 40 MiB. |
| 9 | **Missing worker local lease watchdog** | `packages/worker/src/index.ts:10` | `heartbeat()` aborts only when coordinator replies `jobActive: false`; network partition errors are merely logged. | During a coordinator disconnect, a stale worker keeps driving the phone after lease expiration. Must enforce a local monotonic deadline. |
| 10 | **Model gateway constraints** | `apps/coordinator/src/models.ts:23,34,42` | OpenRouter-only; `budget.limitUsd` sums all historical `model_usage` forever (not per-day/per-month/per-job); `freeOnly: true` blocks paid models; no explicit ZDR / no-training enforcement. | Free models hit rate limits and often log/train on prompts. Needs multi-provider ZDR routing + daily/monthly/per-job caps once paid credits are activated. |

### 2.2 Hidden Fedora / Linux x86_64 Lock-Ins (Future Mac mini Migration Risks)

| # | Lock-In | Exact Code Location | Why It Breaks on Apple Silicon Mac mini (`darwin/arm64`) | Low-Cost Portability Rule |
|---|---|---|---|---|
| 1 | Linux `/proc` reads | `packages/cli/src/index.ts:14,26`, `scripts/infra.py:85`, `packages/worker/src/repair.ts:77` | `/proc` does not exist on macOS; `alive()`, `doctor`, and memory gates will crash. | Use Node `os.freemem()`, health endpoints, and OS-native supervisors (`systemd --user` on Fedora, `launchd` on macOS). |
| 2 | Linux x86_64 binary installer | `scripts/install-tools.py:8-18`, `infra/native-tools.lock.json` | Regexes hardcode `linux_amd64` / `linux-x86_64` and Linux x86_64 JDK17. | Key native tool locks by `os-arch` (`linux-amd64`, `darwin-arm64`) or delegate non-host tools to multi-arch containers / Homebrew. |
| 3 | Podman Linux socket & SELinux `:z`/`:Z` | `scripts/infra.py:76`, `compose.yaml`, `packages/worker/src/repair.ts:37,41,45,65,68` | Hardcodes `/run/user/<uid>/podman/podman.sock`, `docker-compose`, and SELinux mount labels (`:ro,z`, `:ro,Z`). | Auto-detect container engine (`podman` / `docker`), omit `:z`/`:Z` on non-SELinux hosts, and avoid baking single-arch local image IDs into `infra/images.lock.json:117-123`. |
| 4 | Hardcoded local user paths | `packages/worker/src/engines.ts:54`, `packages/worker/src/repair.ts:52`, `packages/worker/src/runtime.ts:9-10`, `scripts/build-android.py:7` | Hardcodes `/home/dabs/coding` and `/home/dabs/.cache/android-sdk`. | Read allowed workspace roots, Android SDK, and Flutter SDK paths from worker configuration/env. |
| 5 | Hardcoded loopback origins & `PUBLIC_URL` | `apps/coordinator/src/index.ts:27,66`, `apps/coordinator/src/config.ts:13` | CSRF origin check only allows `127.0.0.1` / `localhost`; `model-token` hands out `127.0.0.1:18401`. | Configure `PUBLIC_URL` and `ALLOWED_ORIGINS` (e.g., Tailscale MagicDNS HTTPS URL); replace static admin-token cookie (`apps/coordinator/src/index.ts:53`) with revocable server-side sessions. |
| 6 | 30-day OpenBao token TTL without auto-renewal | `scripts/init-secrets.py:41-45` | `bao-app-token` expires after `720h` and is only renewed when `testingagent up` runs. | Add periodic background token renewal inside the coordinator (or AppRole login) so a 24/7 home lab does not fail on day 31. |

---

## 3. Target System Profile: NepoLive (`/home/dabs/coding/NepoLive`)

Safe, non-secret metadata inspection of the local NepoLive workspace reveals a rich, multi-service live-streaming, social, messaging, mini-games, and e-commerce platform. Understanding its exact structure directly shapes how TestingAgent should test it:

### 3.1 Repository & Service Map

| Repository | Stack & Key Libraries | Existing Testing / Automation Assets | High-Value Bug Surfaces |
|---|---|---|---|
| **`nepolive-infra`** | Docker Compose (`docker-compose.dev.yaml`), Nginx (`dev`, `app`, `admin`), PostgreSQL, Redis, RabbitMQ, MinIO, Mailpit, Coturn (future) | Full local dev stack already exists — including **Mailpit** for email/OTP capture! | Service-to-service drift, RabbitMQ consumer failures, Nginx routing/headers, MinIO ACLs. |
| **`NepoLiveServer`** | Django `5.1.5`, DRF `3.15.2`, `drf-spectacular 0.28.0` (OpenAPI!), `djangorestframework_simplejwt`, `django-allauth`, Channels `4.2.0`, Celery `5.5.1` + Beat, `django-cors-headers`, `django-storages`/boto3, `django-silk 5.3.2` | OpenAPI schema generation (`drf-spectacular`); Locust load tests (`locustfile.py`). | Auth/RBAC/IDOR, wallet/gift/payment race conditions, Celery/RabbitMQ eventual consistency, **`django-silk` exposure check in prod**. |
| **`Nepo-Live-Chat`** | Django + WebSockets + RabbitMQ consumer | `tests/`, `LIVE_STREAM_STALE_STREAMS_ANALYSIS.md`. | Stale stream cleanup, WebSocket auth/reconnects, message ordering & burst handling, mention parsing. |
| **`Nepolive-Private-Messaging`** | Django + WebSockets + Celery + Outbox + Event consumer | `RELEASE_HARDENING.md`, `load/`. | Outbox delivery lag/duplicates, socket disconnect recovery, unauthorized room access (IDOR), media upload permissions. |
| **`NepoLive-Admin`** | React `19.1.1`, Vite `7.1.7`, TypeScript `5.8.3`, MUI `7.3.2`, MUI X Data Grid `8.17.0`, Tailwind CSS `4.1.13`, Redux Toolkit + `redux-persist`, TanStack Query `5.90.5`, Axios, Recharts | **`Nepolive API.yaml` & `admin-api.yaml`** OpenAPI specs, `scripts/spec-diff.mjs`, `scripts/probe-endpoints.mjs`, `scripts/gen-gap-report.mjs`, `scripts/debug-mode-detector.js`. | API/UI contract drift, broken DataGrid filters/pagination, silent 4xx/5xx mutation failures, RBAC route guards, broken forms/modals, mobile/tablet admin usability. |
| **`Nepolive-Flutter`** | Flutter `3.41.8` (`.fvmrc`, Dart `^3.9.2`), `flutter_riverpod 3.0.3`, `go_router 17.1.0`, `dio 5.9.2` + `dio_smart_retry` + `retrofit`, `app_links`, `flutter_screenutil 5.9.3`, `device_preview 1.2.0`, `tencent_live_uikit` (vendored) + `tencent_rtc_sdk` + `tencent_effect_flutter` + `flutter_webrtc`, `video_player`/`chewie`/`ffmpeg_kit_flutter_new`, `flutter_svga`/`lottie`/`rive`, `flutter_stripe`/`flutter_paypal_payment`, Firebase (Auth/Firestore/Storage/FCM), `pinput`, `flutter_inappwebview`, `flutter_secure_storage`, `jailbreak_root_detection 1.1.6` | **4 pre-existing flavors & entrypoints:** `dev` (`com.nepolive.nepo_live.dev`, `main_dev.dart`), `stg` (`com.nepolive.nepo_live.stg`, `main_stg.dart`), `prod`/`prod_phase1` (`com.nepolive.nepo_live`). **102 `Semantics(...)` usages** + existing widget/unit tests under `test/features/`. Local Flutter SDKs exist on Fedora (including `/home/dabs/.cache/nepolive-store-flutter-3.41.8/bin/flutter`). | **`flutter_screenutil` responsive blowups across small phone / large phone / Duo / iPad 11" & 13"**; keyboard/scroll occlusion in live chat, OTP (`pinput`), forms & private messaging; broken navigation (`go_router` + `app_links`); live-stream overlay/PiP/PK collisions; media/SVGA/Lottie frame jank; WebView/payment/auth edge cases; **`pubspec.yaml:246` bundles `.env` as an asset** (verify zero private secrets inside!); `jailbreak_root_detection` behavior on test devices/emulators. |

*Note:* No CI pipeline exists yet (another developer is adding CI soon). TestingAgent should expose **JSON CLI + Webhook/API triggers** so the upcoming CI pipeline can plug directly into TestingAgent as a verification/bug-finding stage without rework.

---

## 4. Target Architecture for 24/7 Continuous Testing, Debugging, Security & Multi-Device UX

### 4.1 Always-On Minimal Core vs. On-Demand Tools
Keep the daily footprint small and reliable (avoiding the ~5+ GiB configured ceilings of Passbolt + SigNoz/ClickHouse + full Prometheus stack while getting real bug-finding value immediately):

- **Always-On Core (5 services, ~500–800 MiB idle RAM):**
  1. `coordinator` (Fastify API + Dashboard + Scheduler + Model Gateway + Outward MCP)
  2. `postgres` (jobs, leases, screen coverage graph, deduplicated bugs/dossiers, budgets)
  3. `seaweedfs` (immutable S3 evidence store behind a thin `ArtifactStore` interface)
  4. `openbao` (runtime secrets, upgraded with automatic token renewal)
  5. `worker` (host execution daemon for Playwright, Maestro, Artemis, Flutter test/build, Security runners, Pi Diagnosis/Repair)
- **On-Demand Engines (zero idle RAM, spawned per job):** Playwright, Maestro, Artemis, Flutter SDK (`flutter test` / `flutter build`), Schemathesis, Gitleaks, Trivy, `scrcpy`, `restic`.
- **Defer / Keep Off By Default:** Passbolt + MariaDB, SigNoz + ClickHouse + Keeper, Prometheus + Grafana + Alertmanager + `node_exporter`, Ansible, SOPS/age. Use lightweight **Coordinator webhook notifications** (Telegram / ntfy / Discord / email) for new P0/P1 bugs and lightweight **Gatus** only when starting 24/7 Contabo uptime checks.

### 4.2 Separate Execution, Diagnosis (Bug Dossier), and Opt-In Repair
Shift the primary workflow from `test → auto-edit` to a **3-stage pipeline**:

```mermaid
flowchart LR
    SCHED["24/7 Coverage-Guided Scheduler"] --> EXEC["Stage 1: Execute (Web + Flutter + API + Security)"]
    EXEC -->|"Screenshots, Video, HAR, Logcat, Gfxinfo, Correlated Backend Logs"| EV[("Evidence Store")]
    EXEC -->|"Failure / Visual Defect / Security Finding"| DIAG["Stage 2: Diagnose (Read-Only Bug Dossier)"]
    EV --> DIAG
    REPOS["Read-Only NepoLive Repos (Django + Chat + Msg + Admin + Flutter)"] --> DIAG
    DIAG --> DOSSIER["Deduplicated Bug Dossier (Root Cause + File:Line + Repro + UX Suggestion)"]
    DOSSIER -->|"Notify / MCP / Dashboard"| DEV["Human or External Coding Agent"]
    DOSSIER -.->|"Opt-in Local/Staging Only"| REP["Stage 3: Pi Repair Worktree + Independent Verification"]
```

Every bug finding produces a structured **Bug Dossier** containing:
1. **Identity & Deduplication Fingerprint:** `(project, environment, surface, route/screen, deviceProfile, assertionOrDefectClass, signature)` — prevents a 24/7 loop from filing the same bug 100 times.
2. **Category & Severity:** `functional | navigation | api-contract | layout-responsive | scroll-keyboard | visual-ux | performance-jank | security` (`P0`–`P3`).
3. **Full-Stack Evidence Bundle:** Before/after screenshots, video/trace clip, failed HTTP request/response (redacted), console/Flutter `E/flutter` stack trace, `gfxinfo` frame stats (for mobile), and correlated Django/Chat/Messaging backend logs matched by `X-TestingAgent-Run` / `traceparent`.
4. **Root-Cause Hypothesis (`file:line`):** Produced by a read-only diagnosis pass that searches across the 5 NepoLive repos (`rg`, `list_files`, `read_file`).
5. **Actionable Fix / UX Recommendation:** Minimal reproduction steps (or generated Playwright/Maestro test snippet) + grounded UX fix when navigation/layout/controls are broken, strictly honoring NepoLive's existing visual design language.

---

## 5. Deep Mobile & Web UX, Visual, Scroll, Keyboard & Multi-Device Strategy

Because NepoLive serves a diverse mobile audience across **iOS, Android, iPad 13", iPad 11", small phones, large phones, and foldables/Surface Duo** (and uses `flutter_screenutil` + complex live-streaming/chat/video/game overlays), TestingAgent must evaluate mobile quality across **three complementary tiers** rather than relying solely on one phone or burning vision-LLM tokens on every frame:

### 5.1 Three-Tier Responsive & Multi-Device Matrix

| Tier | Where It Runs | Target Device Profiles | What It Catches Fast & Reliably | Cost / Speed |
|---|---|---|---|---|
| **Tier 1: Headless Flutter Multi-Viewport Matrix (`flutter test`)** | Fedora now; Mac mini later (no physical device needed!) | **Small Phone** (`360×640`, `375×667`, `dpr=2`), **Large Phone** (`430×932`, `dpr=3`), **Foldable / Surface Duo** (folded narrow `344×882` & `540×720`; unfolded dual-pane `1114×720` with `DisplayFeatureType.hinge`), **iPad 11"** (`834×1194` & `1194×834`), **iPad 13"** (`1024×1366` & `1366×1024`), each at **textScale `1.0x` & `1.3x`**, and **with simulated keyboard `viewInsets.bottom = 320`**. | `RenderFlex` overflows, clipped text/buttons, `flutter_screenutil` giant/tiny scaling regressions, off-screen widgets, hinge-seam collisions on Duo, phone-stretched tablet layouts, focused `TextField` hidden behind `viewInsets.bottom`. | **Seconds per sweep; USD 0 LLM cost.** Runs on every 2–4h cycle or commit. |
| **Tier 2: Emulators / Simulators (Android AVDs on Fedora; + iOS & iPadOS Simulators on Mac mini)** | Fedora (Android AVD profiles: Small Phone, Large Phone, Foldable/Resizable AVD, Tablet) → Mac mini adds Xcode **iPhone SE, iPhone Pro Max, iPad 11", iPad 13" Simulators**. | Real OS IME (soft keyboard), real safe-area cutouts (notches, Dynamic Island, gesture pill), real `go_router` navigation, real `WebView`/`InAppWebView`, real network/Dio/WebSocket against local dev or Contabo. | Keyboard animation glitches, IME covering inputs/submit buttons, nested scroll traps, real safe-area clipping, Maestro flows across form factors, visual screenshots fed to targeted VLM UX checks. | **Minutes per sweep; bounded LLM vision checks only on changed/unvisited screens.** |
| **Tier 3: Physical USB Devices** | Fedora (Vivo Android USB now) → Mac mini (Android + physical iPhone + physical iPad later). | Real GPU/Impeller, camera/mic, `tencent_live_uikit` & `tencent_effect_flutter` beauty/AR overlays, `flutter_svga` gift animations, real touch/haptics, real memory/thermal behavior. | Frame drops/jank (`dumpsys gfxinfo`), live-stream overlay/chat/keyboard collisions, video playback stutter, camera permission/lifecycle bugs, real-device `jailbreak_root_detection` & push notification behavior. | **Exclusive device lease; high-fidelity journeys + daily exploratory sessions.** |

### 5.2 Deterministic Mobile Ergonomics Checks (Before Calling Vision AI)
Automate these measurable invariants in the Flutter/Android/iOS worker:
1. **Flutter Error & Overflow Sniffer:** Capture complete `E/flutter` / `FlutterError` / `PlatformDispatcher` logs (not capped at 200 lines!) and fail immediately on any `RenderFlex overflowed`, `RenderBox was not laid out`, `setState() called after dispose()`, or uncaught Dart exception.
2. **Keyboard & Input Occlusion Protocol:** On every screen containing inputs (login, phone/OTP `pinput`, profile edit, e-store checkout, live-room chat composer, private messaging):
   - Focus input → verify OS keyboard appears (`dumpsys input_method` `mInputShown=true` on Android) → inspect accessibility/widget bounds to confirm both the focused input and its primary submit/send button sit cleanly *above* the keyboard rect → verify scrolling works while keyboard is open → verify dismissing keyboard (`BACK` / tap outside / keyboard hide) removes bottom whitespace cleanly.
3. **Scroll & Reachability Audit:** Verify scrollable containers actually advance when swiped; detect clipped bottom CTAs on small screens (`360×640`) lacking scroll wrappers; detect nested scroll deadlocks (e.g., `carousel_slider` / `flutter_inappwebview` / live chat stealing parent scroll); measure jank via `adb shell dumpsys gfxinfo <pkg> framestats` (flagging >16.6ms frames during feed scroll, live chat burst, and SVGA gift animations).
4. **Touch Target & Safe-Area Check:** Flag interactive semantic nodes smaller than `48×48 dp` (Android) / `44×44 pt` (iOS), overlapping clickable bounding boxes, or controls intersecting system status bars, notches, bottom gesture bars, or foldable hinge regions.

### 5.3 Vision-LLM Visual & UX Critique Rubric ("Fix Broken UX — Don't Redesign")
When screenshots (from Tier 1/2/3 mobile viewports or Playwright desktop/tablet/mobile web viewports) are sent to the vision role, constrain the model to a **strict JSON rubric** that forbids subjective aesthetic redesigns:
- **Flag (Actionable Defects):**
  1. **Broken Navigation / Dead Controls:** Tapping a button/tab/card produces no visual change, no route change, and no network activity; back navigation traps the user or exits unexpectedly; broken deep links.
  2. **Broken Layout & Aspect-Ratio Distortion:** Overlapping text/icons, mid-word clipping, stretched/squashed images or video surfaces (critical on iPad 11"/13" & Duo), misaligned dialogs/bottom sheets, modal overflow, broken dark/light text contrast.
  3. **Broken Feedback / Recovery States:** Infinite spinners (>10s), raw error codes/stack traces shown to users, silent failures when an API returns 4xx/5xx, missing retry/empty states, unguarded double-tap submits.
  4. **Grounded UX Convenience Fixes (Strictly Scoped):** Only when a control, flow, or screen layout is genuinely broken or unusable on a form factor (e.g., a phone layout stretched awkwardly across a 13" iPad, a buried submit button, or a missing back/close affordance), suggest a minimal, industry-standard mobile/web UX fix inspired by proven live-streaming/social/admin conventions — **explicitly preserving NepoLive's existing design system, typography, colors, and branding**.
- **Forbid (Reject as Noise):** Unsolicited rebranding, palette changes, aesthetic opinions on working layouts.

### 5.4 Web App (`NepoLive-Admin`) Deep Testing & UX Coverage
1. **Upgrade Playwright from single-file import to isolated Playwright Test runner:**
   - Capture every HTTP response `>= 400` (with redacted request/response snippets) and fail automatically on unexpected 5xx or uncaught console errors/React error boundaries.
   - Inject `X-TestingAgent-Run: <jobId>` via `context.setExtraHTTPHeaders` to correlate admin actions with Django logs.
   - Manage reusable authenticated `storageState` for Admin and Non-Admin roles.
   - Test responsive web viewports (`1440×900` desktop, `1024×768` laptop/iPad landscape, `768×1024` tablet, `390×844` mobile) to catch broken MUI DataGrid horizontal overflows, clipped dialogs, and unreachable sidebar navigation.
2. **Bounded AI Web Explorer (Playwright Accessibility-Tree First):**
   - Crawl `NepoLive-Admin` routes using Playwright's ARIA/accessibility snapshot first (cheap text tokens) + screenshot on route transitions/failures, discovering broken routes, dead buttons, form validation gaps, filter/sort/pagination crashes, and missing loading/error states.
3. **Contract Drift Detection:** Run `NepoLive-Admin`'s existing `spec-diff.mjs` / `probe-endpoints.mjs` alongside live `drf-spectacular` schema fetches so backend/frontend endpoint mismatches surface immediately.

---

## 6. Automated Security Testing Program (Web + Django APIs + WebSockets + Flutter)

Security testing runs continuously in **two strict modes**: full active checks on local/staging, and strictly non-destructive passive/canary checks on production.

1. **API AuthN / AuthZ / IDOR Matrix (Highest-Impact Bug Class):**
   - Parse `drf-spectacular` OpenAPI (`Nepolive API.yaml`, `admin-api.yaml`) and automatically probe every endpoint across 4 identities: `(a) Unauthenticated`, `(b) Test User A`, `(c) Test User B accessing/modifying User A's objects (IDOR)`, `(d) Admin`.
   - Assert strict `401`/`403` isolation on private messaging, user profiles, wallets, gift transactions, e-store orders, and admin routes.
2. **Schema & Business-Logic Edge-Case Fuzzing (`Schemathesis` — Local/Staging Only):**
   - Negative quantities/amounts in gifts, wallets, and e-store checkout; boundary string lengths; malformed JSON/UTF-8; concurrent double-spend / double-gift race conditions (parallel identical POST bursts); stale JWT/refresh token replay.
3. **WebSocket Security (`Nepo-Live-Chat` & `Nepolive-Private-Messaging`):**
   - Unauthenticated socket upgrade attempts, cross-user private room subscription attempts, malformed/oversized frame handling, rate/flood abuse on dev/staging.
4. **Django & Infrastructure Hardening Probes:**
   - Verify `DEBUG=False`, **`django-silk` disabled/blocked externally**, CORS origin strictness (never wildcard with `Access-Control-Allow-Credentials: true`), security headers (`HSTS`, `CSP`, `X-Content-Type-Options`, `X-Frame-Options`), OTP/login brute-force rate limiting, and MinIO bucket policies (no public listing or unauthenticated writes to private media).
5. **Web Admin (`NepoLive-Admin`) Security:**
   - Stored/reflected XSS probe payloads in admin inputs/DataGrid cells (local/staging), direct URL navigation to privileged routes without admin token, verify `debug-mode-detector.js` confirms no verbose debug/API-key leaks in production builds.
6. **Flutter Mobile Security:**
   - **Bundled `.env` Asset Audit (`pubspec.yaml:246`):** Automatically unpack built APKs and scan bundled assets/strings with Gitleaks + custom rules to guarantee zero backend secrets, admin tokens, or private API keys are compiled into the client binary.
   - Manifest & transport audit: reject `android:usesCleartextTraffic="true"` on prod builds, check unintended exported activities/receivers, verify sensitive tokens live in `flutter_secure_storage` (not plain `SharedPreferences`), verify `flutter_inappwebview` URL allowlists, and verify server-side price/signature authority on Stripe/PayPal/eSewa flows.
7. **Supply Chain & Repo Hygiene:** Scheduled `Gitleaks`, `Trivy` (containers & lockfiles), `npm audit`, `pip-audit` / `bandit`.

---

## 7. 24/7 Autonomous Operation Without Meltdown or Budget Blowout

A 24/7 continuous testing agent fails quickly if it loops blindly on one screen, fills disk with video, or trips model rate limits. Design the coordinator with a **Coverage-Guided Multi-Cadence Scheduler** in PostgreSQL:

| Cadence | Workload | Model Spend | Purpose |
|---|---|---|---|
| **Every 15–30 min** | Deterministic critical-path smoke: `NepoLive-Admin` core routes, Django `/health` + auth + key API checks, Live-Chat & Messaging WebSocket handshakes. | **USD 0** | Fast regression detection & uptime proof. |
| **Every 2–4 hours** | Full Playwright regression + Maestro repeatable Flutter flows + **Tier 1 Flutter Multi-Viewport Matrix** (small phone, large phone, Duo, iPad 11", iPad 13", keyboard insets) + OpenAPI `spec-diff`. | **USD 0** | Catch layout, responsive, keyboard, contract, and functional regressions continuously. |
| **Daily / On Repo Change** | **Coverage-Guided AI Exploration & Visual UX Audit:** Playwright AI Explorer (Web) + Artemis (Mobile) pick the *least-recently-visited or newly modified* screens from a `screen_coverage` table, run bounded journeys (max 20–25 steps), capture screenshots/evidence, and run the Vision UX Rubric + Read-Only Diagnosis Dossier on any findings. | **Free-tier first → Metered ZDR paid** (strict daily & per-job caps) | Discover unknown edge cases, dead buttons, broken UX, and weird user flows 24/7. |
| **Nightly (Dev/Staging)** | Security & resilience sweep: IDOR 4-role matrix, bounded `Schemathesis` fuzzing, concurrency/double-submit checks, Toxiproxy flaky-network/offline recovery tests, APK asset secret scan, `Gitleaks`, `Trivy`. | **Mostly USD 0** (+ targeted diagnosis on findings) | Deep security, edge-case, and resilience hardening. |

**Mandatory 24/7 Safeguards:**
- **Disk & Artifact Retention Policy:** Auto-prune passing run videos/traces after N days (e.g., 7 days); retain failing/incident evidence indefinitely until closed. Stream artifact uploads instead of 40 MiB RAM buffers.
- **Circuit Breakers & Backoff:** If the target server is down or a free model returns `429` 3× consecutively, back off exponentially instead of spinning in a tight retry loop.
- **Bug Deduplication:** Update `last_seen_at` and `occurrence_count` on existing open incidents rather than spamming duplicate alerts.
- **Model Cost Ladder:** Keep `budget.freeOnly = true` until deterministic + exploratory pipelines pass end-to-end on NepoLive. Then introduce explicit per-role routing with **daily + monthly + per-job USD ceilings** (e.g., deterministic code first → cheap/free triage → paid ZDR vision/coding/diagnosis models only for actual findings and bounded exploration).

---

## 8. Contabo Production Safety Envelope (Breakthrough 2)

Even though Contabo is currently under testing, designing the **Production Safety Envelope** now guarantees a safe transition when real users arrive:

1. **First-Class `environment` Field (`local | staging | production`)** enforced in coordinator and worker code:
   - **`local` / `staging`:** Full CRUD, Schemathesis fuzzing, concurrency bursts, Toxiproxy fault injection, `clearState`, opt-in Pi repair branches.
   - **`production` (Contabo):**
     - **Hard-blocked:** `k6` load, mutating `Schemathesis` verbs, destructive DB/admin actions, `repairPolicy: 'integrate'`.
     - **Allowed:** Read-only journeys + **Canary Test-Tenant journeys** using dedicated synthetic test accounts (`ta-canary@...`) and a correlation header (`X-TestingAgent-Run: <jobId>`, `X-TestingAgent-Canary: 1`) so test activity is identifiable, cleanable, and isolated from real customer analytics, payouts, and notifications.
     - **Repair mode locked to `report` or local `branch`:** Reproduce bugs against local/staging NepoLive first; never mutate Contabo directly.
2. **End-to-End Log & Trace Correlation (Zero Heavy Observability Required Initially):**
   - Playwright (`NepoLive-Admin`) and Flutter `dev`/`stg`/canary builds attach `X-TestingAgent-Run: <jobId>` and W3C `traceparent` on every HTTP request and WebSocket connect.
   - Django (`NepoLiveServer`, `Nepo-Live-Chat`, `Nepolive-Private-Messaging`) logs `X-TestingAgent-Run` on every request/exception line.
   - A **read-only Contabo log collector** (restricted SSH read-only user or authenticated log API reachable *only over Tailscale*) fetches backend log lines matching that exact `jobId` on failure and attaches them to the Bug Dossier.
3. **Mandatory PII & Secret Redaction:** Strip `Authorization`, `Cookie`, `Set-Cookie`, JWTs, passwords, emails, and phone numbers from HAR/logs/DOM before persistence or model calls; only use synthetic accounts on Contabo so real user PII never appears in screenshots.

---

## 9. Future Home Lab & Private Remote Access Blueprint (Breakthrough 3 — Future Scope)

Do **not** implement this during Breakthrough 1, but keep interfaces aligned so migration is a configuration switch rather than a rewrite:

- **Host:** Apple Silicon **Mac mini** (always-on, low power, native Xcode for **Flutter iOS + iPadOS Simulators & physical iPhone/iPad**, plus USB Android devices).
- **Why TestingAgent lives on Mac mini (not Contabo):** Protects Contabo from browser/build CPU & RAM spikes, keeps physical USB phones local, unlocks iOS/iPadOS testing, and monitors Contabo from an independent network failure domain.
- **Private Remote Access (Zero Public Ports):** Leverage **Tailscale** (already present at `/usr/bin/tailscale` on Fedora):
  - Mac mini runs Coordinator + Dashboard behind **Tailscale Serve / Caddy HTTPS** (`https://<macmini>.<tailnet>.ts.net`).
  - Contabo joins the tailnet with strict **Tailscale ACLs** allowing only read-only log/metrics retrieval from the Mac mini (never write/root access).
  - Your **mobile phone and any laptop** connect via Tailscale and open the responsive Dashboard (PWA-ready) to inspect bug dossiers, screenshots, device matrices, and trigger/cancel runs from anywhere.
  - Any laptop's coding agent (Pi / Codex / Claude / Gemini) connects to TestingAgent's **Outward MCP Server** (stdio locally, Streamable HTTP over tailnet remotely) to pull bug dossiers and run verification checks on demand.
- **Off-Site Backups & Reliability:** Point existing `restic` script (`scripts/backup.py`) to an external USB drive or Backblaze B2 / Cloudflare R2, enable OpenBao auto-renewal, and run services under `launchd` (macOS) / `systemd --user` (Fedora).

---

## 10. Small App-Side Enablers in NepoLive (High-Leverage, Non-Invasive)

Before/during Breakthrough 1, four tiny, clean additions inside NepoLive will multiply TestingAgent's reliability 10× without altering product design:

1. **Flutter Testability Hooks (`Nepolive-Flutter`):**
   - Continue expanding `Semantics(identifier: '...', label: '...')` on core navigation tabs, auth/OTP inputs, live-room controls, chat composers, and checkout buttons (102 already exist — make them systematic on critical screens).
   - Add a `dev`/`stg`-only Dio interceptor attaching `X-TestingAgent-Run` and structured `[TA_NET]` / `[TA_ERR]` logs on failures.
   - Ensure `jailbreak_root_detection` has a clean `dev`/`stg` bypass flag so Android emulators and rooted/debug test devices aren't blocked from testing.
   - Add a small Flutter widget-test harness (reusing the existing `flutter_test` + `MediaQuery` / `DisplayFeature` capabilities) to render key screens across the 6 viewport profiles (Small Phone, Large Phone, Duo Folded/Unfolded, iPad 11", iPad 13", plus simulated keyboard insets).
2. **Backend Request Correlation (`NepoLiveServer`, `Nepo-Live-Chat`, `Nepolive-Private-Messaging`):**
   - Log incoming `X-TestingAgent-Run` / `traceparent` headers in Django middleware & exception handlers.
3. **Canary Test Accounts & Seed Fixtures:**
   - Maintain deterministic test credentials (User A, User B for IDOR checks, Creator/Host, Admin) in OpenBao — never in Git or `.env` bundled into Flutter.
4. **CI Hook Readiness:**
   - Once the other developer adds CI, expose a single CLI command (`testingagent run --project nepolive --suite ci-gate --json`) returning structured exit codes and Bug Dossier links.

---

## 11. Phased Implementation Roadmap & Exit Gates

### Phase A → Breakthrough 1 (Local Fedora, NepoLive Bug-Finding & Debugging)
**Build:**
1. **Contracts & Correctness Foundation:** Project/Environment schema v2 (`local | staging | production`), per-device package allowlist (authorizing `com.nepolive.nepo_live.dev` / `.stg` while staying fail-closed), fix incident auto-closure bug, remove hardcoded `/home/dabs`, `/proc`, and arithmetic prompts, add streaming artifact uploads & worker local lease watchdog.
2. **Web (`NepoLive-Admin`) + API (`NepoLiveServer` / Chat / Messaging) Engines:** Upgrade Playwright to capture HTTP 4xx/5xx + redacted HAR + `X-TestingAgent-Run` + responsive web viewports + isolated runner; add bounded AI Web Explorer (accessibility-tree first); wire OpenAPI `spec-diff` + 4-role IDOR security probe + bounded `Schemathesis` on local `nepolive-infra` dev stack.
3. **Flutter (`Nepolive-Flutter`) Multi-Device & Ergonomics Suite:** Add Flutter toolchain adapter (`flutter build apk --flavor dev --debug`, full `E/flutter` logcat + `gfxinfo` capture), parsed YAML Maestro allowlist (`runFlow`, `BACK`, `HIDE_KEYBOARD`, `app_links`), Keyboard/Scroll occlusion checks, and **Tier 1 Headless Multi-Viewport Matrix** (Small Phone, Large Phone, Surface Duo hinge, iPad 11", iPad 13", keyboard-open, text-scale 1.3×).
4. **Visual UX Rubric + Read-Only Diagnosis Dossier Engine:** Add the structured visual/UX critique rubric (broken UI/UX without redesign noise) and read-only cross-repo root-cause analyzer producing deduplicated Bug Dossiers.
5. **24/7 Coverage-Guided Scheduler + Free-First Proof:** Run all 4 cadences locally against `nepolive-infra` dev + physical USB Android phone / emulator using free models first; verify stability, disk retention, and zero false-pass closures; then prepare ZDR paid provider adapters (OpenRouter-ZDR / DeepSeek / Gemini / Anthropic) with daily/monthly/per-job caps ready for credit activation.

**Breakthrough 1 Exit Gate:**
- TestingAgent runs continuously on Fedora against local NepoLive (Web Admin + Django/Chat/Messaging + Flutter Android + Multi-Viewport Matrix) and autonomously catches, deduplicates, and diagnoses **real functional, API/IDOR security, responsive/overflow, keyboard/scroll, and visual UX bugs** with full-stack evidence dossiers.

### Phase B → Breakthrough 2 (Local Fedora → Contabo Testing/Production Server)
**Build:**
1. Enforce the `production` safety envelope (block mutating fuzz/load/integrate; enforce canary accounts & rate limits; add PII/header scrubber).
2. Wire read-only Contabo log correlation over Tailscale (`X-TestingAgent-Run` → Contabo Django/Nginx/Chat/Messaging logs).
3. Add coordinator push notifications (Telegram/ntfy/Discord) for new P0/P1 findings + lightweight Gatus availability checks + OpenBao token auto-renewal.
4. Activate paid ZDR credits for high-signal Vision UX & complex Diagnosis roles once free-tier bottlenecks are confirmed.

**Breakthrough 2 Exit Gate:**
- Multi-day unattended run from Fedora against Contabo with zero data pollution, real end-to-end Web/Flutter → Contabo backend bug correlation, and clean alert notifications.

### Phase C → Breakthrough 3 (Mac mini Home Lab + Private Mobile/Laptop Access — Future Scope)
**Build:**
1. Add `darwin/arm64` native tool lock & container runtime portability (Docker/OrbStack/Podman Machine without Linux-only flags).
2. Deploy Coordinator + Postgres + SeaweedFS + OpenBao + Worker on Mac mini under `launchd`.
3. Add **Flutter iOS & iPadOS Simulator + physical iPhone/iPad** support (`platform: 'ios'`) to the worker + Maestro iOS.
4. Expose Dashboard & Outward MCP Server exclusively over **Tailscale Serve / Caddy HTTPS** with configurable `ALLOWED_ORIGINS`, revocable sessions, and mobile-responsive UI.
5. Configure off-site encrypted `restic` backup (B2/R2 or external disk) and verify full restore on a clean host.

**Breakthrough 3 Exit Gate:**
- From a mobile phone on cellular data (via Tailscale), open the private Dashboard, inspect 24/7 NepoLive Web + Android + iOS/iPad/Duo test runs and Bug Dossiers, and trigger targeted verification runs safely against staging or Contabo production.

---

## 12. Downstream Agent Handoff Checklist

When another agent is authorized to begin implementing **Phase A (Breakthrough 1)**:
1. **Read first:** `AGENTS.md`, `docs/ARCHITECTURE.md`, `docs/IMPLEMENTATION.md`, and this document (`docs/SYSTEM_AUDIT_AND_NEPOLIVE_DESIGN.md`).
2. **Confirm policy update before unlocking package/model boundaries:** Phase 1 `AGENTS.md` currently restricts Android to `internal.testingagent.pilot` and keeps `freeOnly: true`. Obtain explicit human confirmation to expand the allowlist to `com.nepolive.nepo_live.dev` / `.stg` (while remaining fail-closed) before modifying package enforcement.
3. **Never touch secrets:** Never read or copy `.env*` files from NepoLive or `.secrets/*` from TestingAgent into Git, logs, prompts, or reports. Use OpenBao references only.
4. **Verify before adding complexity:** Prove Tier 1 (Flutter multi-viewport widget matrix + Playwright 4xx/5xx + OpenAPI IDOR checks) and Tier 2/3 (Maestro + Artemis + Bug Dossier) with free models first. Only enable paid ZDR routing after deterministic pipelines and free-tier smoke tests pass cleanly.
5. **Preserve portability:** Introduce zero new `/proc`, `/home/dabs`, `:z`/`:Z`, or `linux-amd64`-only assumptions so the future Mac mini migration stays clean.
6. **Keep evidence honest:** Record all verification runs and honest failures under `.state/reports/` and update `docs/IMPLEMENTATION.md`.
