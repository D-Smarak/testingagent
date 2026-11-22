# TestingAgent Architecture

Current architecture on `feat/phase-a-nepolive` (Phase A delivered + active mobile/dashboard evolution).

## 1. Core topology (loopback, rootless containers + host worker)

- **Coordinator (`apps/coordinator`):** Modular Fastify + TypeScript service (`app.ts`, `auth/`, `db/`, `routes/`, `services/`, `secrets/`). Owns the PostgreSQL durable job queue (`FOR UPDATE SKIP LOCKED`, leases, fencing tokens, exclusive device/source leases), versioned migrations (with checksum-drift refusal), policy engine (`decide()`), scheduler & circuit breakers, incident deduplication/fingerprinting, and the metered multi-provider model gateway.
- **Dashboard (`apps/dashboard`):** React SPA served on `http://127.0.0.1:18401` (and via Caddy on `18400`). Currently provides 10 views (`Runs`, `Incidents`, `Dossier`, `Matrix`, `Coverage`, `Schedules`, `Devices`, `Projects`, `Integrations`, `Settings`); expanding under `docs/PLAN.md` M4 into a full terminal-optional control center (Kanban workflow, BRD traceability, analytics, replay inspector, and full configuration).
- **CLI (`packages/cli`, `bin/testingagent`):** Modular command interface for local operations, CI envelopes (`testingagent.run.v1`), investigations, dossier export (HTML, SARIF 2.1.0, JSON), retention, and device/model administration.
- **Outbound Host Worker (`packages/worker`):** Polls the coordinator over HTTP (no inbound worker ports, transport-portable for remote device hosts). Runs a `heavy` lane (devices, builds, Flutter SDK, containers, source) and a `light` lane (browser, HTTP, model analysis) with memory admission guards, local monotonic lease watchdogs, and `oom_score_adj=1000`.
- **Storage & Secrets:**
  - **PostgreSQL:** Jobs, assertions, incidents, diagnoses, UX reviews, schedules, device grants, coverage, API inventory, and artifact checksums/lifecycle.
  - **SeaweedFS + Local Spool:** Streaming sha256-verified artifact uploads with crash-safe spool recovery (`.state/spool/<job>/<fence>/`).
  - **OpenBao:** Scoped runtime credentials and target synthetic accounts (job-scoped credential broker; periodic 7-day app token renewed every 12 h).

## 2. Policy, safety & taint boundaries

- **Single policy gate (`packages/contracts/src/policy.ts`):** Evaluated at job creation, again at lease time, and inside the worker before any side effect. Enforces `local | staging | production` ceilings and `settings.execution.productionEnabled=false`.
- **Android `DeviceBroker` (`packages/worker/src/android/broker.ts`):** Enforces exact package allowlist (`internal.testingagent.pilot`, `com.nepolive.nepo_live.dev`, `com.nepolive.nepo_live.stg`), per-device grants, APK manifest package check on install, explicit ADB command allowlist, and foreground package verification before inputs/dumps. M1 primitives: shell-inert ASCII `input text` (only after the granted app is also the focused window), `pm grant|revoke` for an exact runtime-permission list of the granted package (never development/signature permissions), and explicit-port `adb forward` for the app's own Dart VM service.
- **Flutter in-app bridge (`targets/nepolive/flutter/testingagent_bridge.dart` + `packages/worker/src/android/flutter-bridge.ts`):** SHA-256-pinned overlay file in debug/profile dev builds. Logs `TA_ROUTE <route pattern>` and registers `ext.testingagent.route|semantics|enterText` VM-service extensions (no extra APK, port or global setting; the per-launch VM-service auth code comes from the app's own pid-scoped log). Unicode text goes through `EditableTextState.updateEditingValue`, the IME entry point, so formatters and validators run; obscured values are never returned. Identical on physical phones and AVDs.
- **Incident `deviceProfile` for Android:** a screen class, not a unit: the declared Tier 1 profile of a `ta-*` AVD, else display metrics (`dumpsys window displays`) mapped onto a Tier 1 profile or `android-<w>x<h>dp`. Designed for **both physical Android devices and local `ta-*` AVDs** (single active AVD behind a 6 GiB free RAM boot guard).
- **Untrusted evidence boundary (`packages/worker/src/shared/untrusted.ts`):** All DOM text, screenshots, logs, API payloads, and stored notes entering prompts are wrapped in untrusted data delimiters. Model verdicts use forced tool calls + strict Zod schemas; `diagnose` and `investigate` verify every file/line citation and measured value deterministically; Pi repairs pass a deterministic diff guard before build/verification and never weaken tests or acceptance criteria.

## 3. Model gateway & routing

- **Multi-provider free-only gateway:** Supports Google AI Studio (`aistudio/<model>`, verified by live free-tier attestation) and OpenRouter under four logical tiers (`light`, `standard`, `deep`, `vision`) with per-provider quota/cooldown failover and Gemini thought-signature preservation. Priced calls and opaque auto-routers are rejected centrally while `budget.freeOnly=true`.
- **Sandboxed subscription CLIs (`<cli>:<model>`, `packages/worker/src/repair/codex-review.ts`):** One bubblewrap layout for every CLI: read-only `/usr`, cleared environment (no API key can switch a call to pay-per-token), isolated workdir, and a dedicated CLI home holding only its sign-in; host home, `.state`, `.secrets` and target repos are invisible. Answers are schema-checked and redacted. Roles: `verification` and `explorer` only.
  - `codex:gpt-6-luna` (`codex exec --output-schema`): owner-approved for verification and exploration.
  - `claude:<model>` (official Claude Code, `-p --json-schema --tools ''`) and `gemini:<model>` (official Gemini CLI, personal Google login, no tools): admitted only after `scripts/phase-a/subscription-probe.ts` passes within 14 days (subscription sign-in, exact nonce/arithmetic answer, injected instruction ignored). Claude uses only a long-lived `claude setup-token` file, never the owner's interactive login (which is rewritten atomically and could be invalidated by a refresh inside the sandbox).
  - The web explorer stays on gateway models (a subscription `explorer` role falls back to `escalation` there); `mobile-explore` (M2) calls the sandboxed CLI directly.
- **Paid ZDR adapter:** Prepared in contracts/coordinator (`paidProviders`), inactive until the owner explicitly enables paid zero-data-retention routing with spend caps.

## 4. Test, analysis & repair engines

| Surface | Active engines | Key capabilities |
|---|---|---|
| **Web** | `web` (`Playwright` + `axe-core`) | Route × viewport matrix (parallelizable), WCAG a11y, Web Vitals, headers/cookies, redacted HAR, same-origin `X-TestingAgent-Run` correlation, bounded explorer with deterministic fallback. |
| **API / WS / Security** | `api-contract`, `api-authz`, `api-fuzz`, `api-race`, `infra-security`, `ws-auth`, `ws-scenario`, `repo-secrets`, `image-scan`, `static-analysis` | OpenAPI contract drift across services, 4-role authz/IDOR, filtered GET-only Schemathesis shards, two-peer WebSocket delivery/reconnect, Gitleaks, Trivy, Semgrep/Ruff/Bandit/`tsc`/`dart analyze`. |
| **Flutter & Android** | `flutter-build`, `flutter-test` (matrix + widget journeys), `mobile-flow`, `android-profile`, `apk-audit`, *(M2: `mobile-explore`)* | Offline SHA-256-pinned dev/profile APK build with loopback TLS & egress block; Tier 1 multi-viewport/text-scale/keyboard/hinge matrix + committed widget journeys; Tier 2/3 package-scoped YAML flows with keyboard occlusion, Flutter logcat error & frame timing diagnostics; profile frame phases/PSS/CPU; deterministic APK audit. Legacy Phase 1 `artemis` and raw `maestro` engines remain isolated to `legacy` pilot targets. |
| **Model Analysis & Repair** | `diagnose`, `investigate`, `ux-review`, `repair` (Pi) | Read-only cross-repo root-cause diagnosis through scoped job MCP; typed deterministic investigation recipes with grounded synthesis; two-pass cropped visual UX review; isolated-worktree Pi repairs with independent verification. |

## 5. App-agnostic portability

Core packages (`apps/*`, `packages/*`) contain zero target-app literals, fixed SDK locations, or Linux-only lock-ins (guarded by `tests/unit/portability-guard.test.ts`). Target manifests, overlays, auth recipes, screen registries, flows, and invariants live under `targets/<project>/`.
