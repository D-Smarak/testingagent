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
  - `claude:<model>` (official Claude Code, `-p --json-schema --tools ''`): admitted only after `scripts/phase-a/subscription-probe.ts` passes within 14 days (subscription sign-in, exact nonce/arithmetic answer, injected instruction ignored). Claude uses only a long-lived `claude setup-token` file, never the owner's interactive login (which is rewritten atomically and could be invalidated by a refresh inside the sandbox).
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

## 6. M7 target knowledge, System One placements, Harness² and the iOS seam

- **Target knowledge (SkillTree + Hermes memory):** `targets/<app>/MEMORY.md` holds `## Global` facts and the auto-distilled `## Learned (Auto-Distilled)` bullets. `targets/<app>/skills/*.md` is a flat SkillTree: frontmatter `name`, `summary`, optional `parent`, `routes` prefixes (UI routes or API paths, trailing `*` = plain prefix) and `surfaces` (`mobile-explore`, `diagnose`, `ux-review`). The project manifest points at both with `knowledge: {memoryFile, skillsDir}`.
  - Pure rules live in `packages/contracts/src/target-knowledge.ts`; the loader is `packages/worker/src/shared/target-knowledge.ts`. It takes a frozen snapshot per job, confines files under `targets/` by realpath, lstat-checks every path segment, and skips any file that fails the audit (caps, secret probe, injection markers).
  - The same audit runs in CI (`tests/unit/target-knowledge-hygiene.test.ts`).
  - How each engine uses it:
    - `mobile-explore`: route skills as a trusted block (≤1,200 chars); memory stays untrusted-wrapped.
    - `diagnose`: stack skills scoped by incident surface, route skills, `## Global` memory, and matching Learned bullets as untrusted text (≤600 chars).
    - `ux-review`: human skill notes only. Learned memory never primes the vision oracle.
- **Pre-LLM compaction (`shared/compact.ts`):**
  - Explore candidates drop off-viewport, already-inert and duplicate-label controls. Text fields are always kept, and chosen ids remain a subset of the full set.
  - Correlated logs collapse repeated frames into verbatim first lines plus markers. The MCP log tool reads `correlated-logs.compact.txt`; grounding still checks quotes against the full lines.
- **System One placements (`shared/system-one.ts`, `explabs/clef`, 0 output tokens):**
  - Placements are `explore-pick` (stall/new-route single taps), `diagnose-triage` (ordering plus a two-key skip: S1 p ≥ 0.9 AND a deterministic 502/503/504 signal), `card-triage`, and `ux-precheck` (shadow-only).
  - Each placement runs `off | shadow | act`, default shadow.
  - Unavailable answers always fall back to the existing path, and a per-job circuit stops further calls after the first failure. Calls are serial per job.
  - Untrusted text goes only into `state`.
- **AVD-only display matrix (`android/avd-display.ts`):** `DeviceBroker.runAvdDisplayCommand` is the only path to `settings … font_scale` / `cmd uimode night`. The generic `checkAdbCommand` still refuses them.
  - Before every command it re-verifies: serial `emulator-*`, a `ta-*` AVD name from the emulator console, and `ro.boot.qemu`/`ro.kernel.qemu=1`.
  - A restore marker is written under `.state/avd-display/` before changes and reconciled at the next run.
  - On physical phones the override is skipped and the persona still runs. Display runs get a `deviceProfile` suffix (`@2x-dark`).
- **Harness² (`engines/tune`, `scripts/harness2/`):** the `prompt-tune` engine (policy class `model`, light lane) runs the golden non-regression floor, decision-point corpus replay and guidance proposals through job-scoped free-only calls. `scripts/harness2/tutor.ts` orchestrates Propose → Probe → Compose under `scripts/harness2/locked-files.json`. Only `EXPLORER_GUIDANCE` is tunable in M7; output goes to `.state/harness2/<runId>/` for human review.
- **iOS artifact seam:** `packages/contracts/src/ios-build.ts` (producer-neutral v1 manifest, empty fail-closed bundle allowlist) plus `scripts/ios-build-verify.ts`. The temporary cloud helper lives only under `scripts/`; a boundary test keeps it out of `apps/` and `packages/`.

## 7. M8 deterministic trust pyramid (AST guardrails, Feature Maps, Statecharts, temporal invariants & formal models)

- **AST architecture & boundary guard (`scripts/arch-guard.ts`, `npm run lint:arch`, `tests/unit/architecture-guard.test.ts`):** Uses the installed TypeScript Compiler API (`ts.createSourceFile`, zero new dependencies) to enforce layer import boundaries (`contracts` pure leaf; `dashboard` browser-only; `coordinator` / `worker` decoupled), single-chokepoint `adb` (`DeviceBroker` / `android/adb.ts` only), approved `child_process` runners, no `eval` / `new Function` / `dangerouslySetInnerHTML` / direct `.secrets`/`.env` reads / cloud-helper imports, and no wall-clock Promise sleeps in `tests/unit/`, emitting root-cause remediation guidance per violation.
- **User-facing Feature Map & CI skill/catalog drift guard (`packages/contracts/src/feature-map.ts`, `projectV2Schema.featureMap`):** Maps human-readable product features to UI routes, backing API prefixes, key controls, BRD rules, and M6 missions. `formatFeatureContext()` injects a bounded user-prompt feature line in `mobile-explore` (keeping Harness²-locked system prompt lines untouched), while `auditSkillCatalogDrift()` runs in CI (`tests/unit/target-knowledge-hygiene.test.ts`) and in `GET /api/v1/projects/:name/knowledge` / Dashboard `KnowledgePanel` to fail fast on stale or typoed route/API prefixes in `targets/<app>/skills/*.md`.
- **Visual Statechart engine & ReplayInspector view (`packages/contracts/src/statechart.ts`, `apps/dashboard/src/views/StatechartPanel.tsx`):** `ScreenGraph.summary()` persists `transitions` and `deadControls`; `buildExploreStatechart()` builds layered SVG coordinates and sanitized Mermaid `stateDiagram-v2` from either new transition graphs or historical `explore-trace.json` runs, annotated with Feature Map names and defect/warning badges (`clipped text`, `dead control`, `silent API error`, `temporal invariant`). Clicking any SVG node or edge scrubs `ReplayInspector` directly to that step and screenshot.
- **Bombadil-style temporal UI invariants (`packages/contracts/src/temporal-invariants.ts`):** Evaluates 6 cross-step safety, bounded-liveness, and monotonicity properties (`no-infinite-spinner`, `no-foreground-escape`, `no-silent-error-swallow`, `no-navigation-trap`, `no-raw-error-leak`, and declarative `monotonicRules` such as `sent <= delivered <= read`) post-run in `mobile-explore` (`temporal-invariants.json`) and live mid-walk inside `fast-check` (`explore-fastcheck.ts`) with minimal-prefix shrinking.
- **Formal specifications & exhaustive BFS model checking (`specs/formal/*.tla`, `tests/unit/formal-model-check.test.ts`):** TLA+ specifications for `CoordinatorLifecycle` (job leases, monotonic fencing tokens, per-probe incident auto-closure, 3/3 quarantine promotion) and `PrivateMessagingMonotonicity` (delayed/reordered WebSocket echoes), paired with an exhaustive deterministic TypeScript BFS state-space model checker in CI that proves invariants hold across all reachable states and verifies planted historical defects produce minimal counterexample traces.
