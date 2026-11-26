# Milestone M9 — Momentic-Class Workflow, Sub-300ms Protocols, Self-Improving Outcome Harness & Verification Studio

**Status:** Implemented 2026-11-26 on `feat/phase-a-nepolive`, awaiting owner review (results, failures and open items: `docs/IMPLEMENTATION.md` M9 and `.state/reports/phase-a/M9/m9-summary.md`).  
**Builds directly on:** M1–M5 core QA platform, M6 (in-app Flutter `uiHealth`/missions/vision UX v3/fault-UX), M7 (SkillTree/Hermes memory, `explabs/clef` System One, Harness² offline tutor), and M8 (AST boundary guard, Feature Map, SVG Statechart, Bombadil temporal invariants, TLA+ formal model checking).

---

## 1. Mission & Engineering Philosophy

TestingAgent already beats black-box AI testing platforms (like Momentic) in **depth**: independent full-stack API/DB/Mailpit/WS/BRD oracles, real physical-Android + Flutter VM-bridge visibility, property-based `fast-check` shrinking, Bombadil temporal invariants, TLA+ formal models, verified `repo/file:line` diagnosis, and `$0` deterministic replay compilation.

Where Momentic still leads is **developer-loop speed, workflow ergonomics, anti-flake self-healing, coding-agent integration (MCP), and polished visual UX**.

M9 closes every remaining workflow and latency gap while turning TestingAgent into an **empirically self-improving verification engine**:

> **Core M9 Operating Rule — Overengineer, Benchmark A/B, Keep Only Winners, Pivot Immediately on Failure:**
> Every major mechanism in M9 (faster protocols, locator cache, anti-flake recovery, Harness² v2 self-tuning, parallel leases) MUST be tested against the M8 baseline with measured metrics recorded in Postgres (`experiment_runs`) and `.state/reports/phase-a/M9/`.
> - If a design beats the baseline without weakening safety or precision → **adopt and lock with regression tests**.
> - If a design fails its target bar, adds flake, or regresses latency/tokens → **do NOT force-keep it**: record the honest failure + root cause in `experiment_runs`, revert/disable the failed arm, and **try an orthogonal alternative approach** until a competitive variant is proven live.

---

## 2. Non-Negotiable Safety, Integrity & Guardrail Contract

Before touching any file, verify every M9 change preserves all rules in `AGENTS.md` and M8 guards:

1. **Loopback & Local Only:** All new servers/streams/daemons (`SSE`, long-poll, hot interactive session, `dev-mcp.ts`) stay strictly on `127.0.0.1` / stdio against `nepolive-ta` / `nepolive-infra`. `settings.execution.productionEnabled=false` stays in force. No remote pushes or external deployments.
2. **Secrets & Untrusted Evidence:** Never read `.env*` or `.secrets/*`. Every MCP response, SSE event payload, locator cache entry, execution memory record, and experiment artifact passes through `redactText` / `redactJson` and untrusted delimiters (`packages/worker/src/shared/untrusted.ts`).
3. **Physical-Device Safety & Exact Android Allowlist:** All new ADB/bridge optimizations stay strictly behind `DeviceBroker` (`packages/worker/src/android/broker.ts`). Never mutate global device settings on physical phones; fail-closed `assertForeground()` remains mandatory before every mutating action (`tap`, `type`, `swipe`, `enterText`, `pm`).
4. **Free-Only Model Budget:** `budget.freeOnly=true` remains enforced (`aistudio/`, `explabs/` including `explabs/clef` System One, OpenRouter free failover, sandboxed `codex:gpt-6-luna`). Zero paid calls.
5. **Harness² Immutability Lock:** Add every new M9 safety/oracle/reproducer/policy module to `scripts/harness2/locked-files.json`. Self-improvement loops may tune *guidance, locator weights, compaction thresholds, skills, and memory heuristics* — NEVER policy gates, `DeviceBroker`, taint delimiters, independent oracles, reproducer gates, or frozen golden suites. Winning mutations always land as **owner-reviewable promotion cards** (never silent self-edits to locked code).
6. **Codebase Guards Must Stay Green:**
   - `npm run lint:arch` (`scripts/arch-guard.ts` — update allowlists only if strictly justified and documented, e.g., `packages/integrations/src/dev-mcp.ts` must NOT spawn raw `adb` or read `.secrets`).
   - `tests/unit/portability-guard.test.ts` (zero target-app literals or hardcoded host paths in `apps/*`, `packages/*`).
   - `tests/unit/target-knowledge-hygiene.test.ts` (token caps, secret redaction, prompt-injection hygiene, Feature Map skill drift).
   - `tests/unit/formal-model-check.test.ts` (extend TLA+ model & BFS checker when adding shared/exclusive cooperative leases).

---

## 3. Target Competitive Metrics (M8 Baseline → M9 Proof Bars)

Every phase below must capture a **Before (M8 baseline)** vs. **After (M9)** measurement table in `.state/reports/phase-a/M9/`:

| Metric | M8 Baseline (Current) | M9 Target Bar | Proof Mechanism |
|---|---|---|---|
| **Job dispatch latency** (enqueue → worker starts) | ~1,000–2,500 ms (2 s poll + `adb` flush) | **p50 < 80 ms, p95 < 200 ms** | `9A` Postgres `LISTEN/NOTIFY` + long-poll benchmark |
| **Dashboard live update lag** | up to 10,000 ms (`setInterval` poll) | **< 150 ms** | `9A` SSE `/api/v1/events/stream` push timing |
| **Mobile step observation RTT** (`route`+`semantics`+`uiHealth`) | ~1,500–3,000 ms (3 serial RPCs + 3 `adb dumpsys`) | **p50 < 300 ms** (AVD/USB) | `9A` batched `ext.testingagent.stepSnapshot` A/B |
| **Cached step locator resolution** (Web & Flutter) | Full LLM or brittle static selector | **p50 < 250 ms, >= 95% cache hit, 0 LLM calls** | `9B` warm replay + mutated-UI auto-heal fixture |
| **Defect precision (explored bugs reaching Kanban)** | Un-gated exploration candidates | **>= 90% precision, 0 false passes** (beating Momentic's ~84%) | `9D` Clean-Room Reproducer Gate on NepoLive |
| **Coding-agent verification turnaround** | Manual copy-paste Markdown handoff | **Interactive < 1 s/step preview + full-stack oracle check via MCP** | `9C` live `testingagent mcp` end-to-end session |
| **Self-improvement loop efficiency** | M7 single-component `EXPLORER_GUIDANCE` only | **>= 3 logged A/B cycles with >= 1 Pareto win & honest rejection/pivot trail** | `9D` Postgres `experiment_runs` + Harness² v2 |
| **Cross-app portability proof** | NepoLive only | **NepoLive + >= 1 external OSS web/API fixture in `ta-bench`** | `9E` `ta-bench` scorecard |

---

## 4. Database Schema Plan (Additive Migration `0008`)

Create `apps/coordinator/src/db/migrations/0008_m9_momentic_parity_and_self_improve.sql` (strictly additive; never modify applied migrations `0001`–`0007`):

1. **`locator_cache`** — Intent-weighted multi-signal locator store (Postgres composite index; branch-aware with `main`/`default` fallback):
   - `id uuid PRIMARY KEY`
   - `project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE`
   - `surface text NOT NULL CHECK (surface IN ('web', 'flutter', 'android-native'))`
   - `flow_key text NOT NULL`
   - `branch_name text NOT NULL DEFAULT 'default'`
   - `step_intent_hash text NOT NULL` (sha256 of normalized intent + route pattern)
   - `intent text NOT NULL`
   - `route_pattern text NOT NULL DEFAULT '*'`
   - `primary_fingerprint jsonb NOT NULL` (`{text, role, label, identifier, rectNorm, neighborhoodHash, domHint}`)
   - `signal_weights jsonb NOT NULL` (causal attributes emitted post-reasoning, e.g., `{text: 0.45, role: 0.25, position: 0.15, neighborhood: 0.15}`)
   - `alternative_targets jsonb NOT NULL DEFAULT '[]'::jsonb` (disambiguation runner-ups)
   - `branch_conditions jsonb NOT NULL DEFAULT '[]'::jsonb` (conditional `If <condition>` cached sub-paths for `aiAction`)
   - `hit_count int NOT NULL DEFAULT 0`, `miss_count int NOT NULL DEFAULT 0`, `heal_count int NOT NULL DEFAULT 0`
   - `last_latency_ms int`, `last_healed_at timestamptz`, `last_used_at timestamptz NOT NULL DEFAULT now()`
   - `created_at timestamptz NOT NULL DEFAULT now()`, `updated_at timestamptz NOT NULL DEFAULT now()`
   - `UNIQUE (project_id, surface, flow_key, branch_name, step_intent_hash)`
   - Index: `(project_id, surface, flow_key, branch_name)`

2. **`execution_memory`** — Structured 30-day decaying memory (supplements `MEMORY.md` without losing human-readable export):
   - `id uuid PRIMARY KEY`
   - `project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE`
   - `surface text NOT NULL`
   - `route_pattern text NOT NULL DEFAULT '*'`
   - `kind text NOT NULL CHECK (kind IN ('failed_locator', 'dismissed_overlay', 'false_positive_rule', 'route_quirk', 'anti_pattern', 'outcome_lesson'))`
   - `fingerprint text NOT NULL`
   - `payload jsonb NOT NULL` (strictly redacted & injection-audited)
   - `hit_count int NOT NULL DEFAULT 1`
   - `expires_at timestamptz NOT NULL DEFAULT (now() + interval '30 days')`
   - `created_at timestamptz NOT NULL DEFAULT now()`, `updated_at timestamptz NOT NULL DEFAULT now()`
   - `UNIQUE (project_id, surface, kind, fingerprint)`

3. **`flake_telemetry`** — Audit log of non-reproducible candidate bugs & classified `env-flake` / `test-drift` events so zero signal is lost while Kanban stays noise-free:
   - `id uuid PRIMARY KEY`, `project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE`, `job_id uuid REFERENCES jobs(id) ON DELETE SET NULL`
   - `surface text NOT NULL`, `route text`, `classification text NOT NULL CHECK (classification IN ('unreproducible', 'env-flake', 'test-drift-healable', 'transient-blocker'))`
   - `fingerprint text NOT NULL`, `summary text NOT NULL`, `evidence jsonb NOT NULL DEFAULT '{}'::jsonb`, `created_at timestamptz NOT NULL DEFAULT now()`

4. **`experiment_runs`** — Durable Harness² v2 self-improvement ledger:
   - `id uuid PRIMARY KEY`, `project_id uuid REFERENCES projects(id) ON DELETE CASCADE`
   - `experiment_key text NOT NULL`, `component text NOT NULL` (`protocol`, `locator-weights`, `explorer-guidance`, `compaction`, `target-skills`, `memory-distillation`, `system-one-threshold`)
   - `hypothesis text NOT NULL`, `parent_experiment_id uuid REFERENCES experiment_runs(id) ON DELETE SET NULL`
   - `baseline_metrics jsonb NOT NULL`, `candidate_metrics jsonb NOT NULL`, `delta_summary jsonb NOT NULL`
   - `candidate_diff text` (reviewable patch/config diff; never silently applied to locked files)
   - `verdict text NOT NULL CHECK (verdict IN ('running', 'candidate_ready', 'adopted', 'rejected', 'pivoted'))`
   - `reason text`, `promoted_at timestamptz`, `created_at timestamptz NOT NULL DEFAULT now()`, `updated_at timestamptz NOT NULL DEFAULT now()`

5. **`resource_leases` cooperative sharing extension (additive):**
   - `ALTER TABLE resource_leases ADD COLUMN IF NOT EXISTS lease_mode text NOT NULL DEFAULT 'exclusive' CHECK (lease_mode IN ('shared', 'exclusive'));`
   - `ALTER TABLE resource_leases ADD COLUMN IF NOT EXISTS holder_key text;` (allows multiple `shared` holders on the same fixture resource while still enforcing single `exclusive` owner for `device:`/`source:` and mutating fixture leases).

---

## 5. Phased Implementation Plan (9A → 9F)

Execute sequentially so each layer unlocks measurable speedups for the next. After **each** phase, run verification + A/B measurement before moving on.

---

### Phase 9A — Fast Communication Protocols & Hot Interactive Sessions

**Goal:** Eliminate polling lag and serial subprocess round-trips across Coordinator ↔ Worker, Coordinator ↔ Dashboard, and Worker ↔ Flutter/Android.

#### 1. Coordinator ↔ Worker Instant Dispatch (`<80 ms`)
- **Files:** `apps/coordinator/src/services/event-bus.ts` (new), `apps/coordinator/src/db/pool.ts`, `apps/coordinator/src/services/job-create.ts`, `apps/coordinator/src/routes/workers.ts`, `packages/worker/src/index.ts`, `packages/worker/src/runtime.ts`.
- **Mechanism:**
  - Add a lightweight in-process `EventBus` backed by a dedicated Postgres `LISTEN ta_coordinator_events` connection (auto-reconnecting on drop).
  - Emit `NOTIFY ta_coordinator_events` on `createJob()`, `job_events` insert, `job` status update, `decision_cards` upsert, `incidents` change, and `experiment_runs` update.
  - Upgrade `POST /api/v1/worker/lease` to accept optional `waitMs` (`0..25000`, default `0` for backward compatibility). When no job is immediately queued and `waitMs > 0`, subscribe to the lane wake event and re-run the `FOR UPDATE SKIP LOCKED` query the millisecond a matching job arrives (cleanly cleaning up listeners on client abort/timeout).
  - Decouple `androidDevices()` discovery in `packages/worker/src/index.ts` into a cached background tracker (refresh every `10 s` or on ADB error/device event) instead of running `adb devices` synchronously inside `runSerializedFlush()` before every lease poll!
  - Configure a shared `undici.Agent({ keepAliveTimeout: 30_000, connections: 16 })` in `packages/worker/src/runtime.ts` so worker ↔ coordinator HTTP calls reuse persistent TCP sockets.

#### 2. Coordinator ↔ Dashboard / CLI Real-Time SSE (`<150 ms`)
- **Files:** `apps/coordinator/src/routes/events.ts` (new), `apps/coordinator/src/app.ts`, `apps/dashboard/src/api.ts`, `packages/cli/src/api.ts`.
- **Mechanism:**
  - `GET /api/v1/events/stream` (authenticated admin cookie or bearer token, loopback only): Server-Sent Events (`text/event-stream`) with `15 s` heartbeat comments, `Last-Event-ID` resume support, and redacted event envelopes (`job.updated`, `job.step`, `incident.updated`, `decision_card.created`, `experiment.updated`, `worker.heartbeat`).
  - Add `POST /api/v1/worker/step-event` (fenced by `jobId` + `fence`) so long-running engines (`mobile-explore`, `mobile-flow`, `api-coverage`, `web`) stream per-step progress (`step`, `route`, `action`, `cacheHit`, `latencyMs`, `defects`) live to the UI without waiting for job completion.
  - Update Dashboard to subscribe via `EventSource` with automatic reconnect and 30 s low-frequency fallback reconciliation (replacing the 10 s full `/overview` poll).

#### 3. Batched Flutter Bridge RPC & ADB Transport A/B Experiment (`<300 ms` step observe)
- **Files:** `targets/nepolive/flutter/testingagent_bridge.dart` (update pinned SHA-256 in `targets/nepolive/project.json`), `packages/worker/src/android/flutter-bridge.ts`, `packages/worker/src/android/adb-socket.ts` (new experimental), `packages/worker/src/android/broker.ts`, `packages/worker/src/engines/flutter/explore.ts`.
- **Mechanism:**
  - Add **`ext.testingagent.stepSnapshot`** inside `testingagent_bridge.dart`: returns `{route, devicePixelRatio, viewport, semantics, uiHealth, lifecycleResumed, timestampMs}` in **one single JSON-RPC 2.0 WebSocket round-trip** (gracefully falling back to separate calls on older APKs without `hasExtension('stepSnapshot')`).
  - **Foreground verification optimization (preserving fail-closed safety):**
    - Every *mutating* action (`tap`, `double-tap`, `long-press`, `swipe`, `enterText`, `input text`, `pm`, `navigate`) MUST still run fail-closed foreground verification.
    - For *read-only observation* (`stepSnapshot`), use `lifecycleResumed` from Flutter's `WidgetsBindingObserver` combined with a short-TTL (`750 ms`) cached `DeviceBroker.assertForeground()` verified by `dumpsys`, invalidating immediately on any unexpected route/error/window change.
  - **Overengineering A/B experiment — Persistent ADB Server TCP Client (`adb-socket.ts`):**
    - Implement a thin, zero-dependency Node `net.Socket` client speaking ADB's standard smart-socket protocol (`127.0.0.1:5037`, `host:transport:<serial>`, `shell:<cmd>`) strictly behind `DeviceBroker`'s existing `checkAdbCommand` allowlist (NO raw shell bypasses).
    - Run an A/B latency & stability benchmark (`scripts/phase-a/m9-protocol-bench.ts`) comparing **Arm A (subprocess `execFile('adb')`)** vs **Arm B (`AdbSocket` persistent transport)** over 50 consecutive observations + actions on `ta-small-phone`.
    - **Pivot rule:** Keep `AdbSocket` enabled by default ONLY if p50 improves by `>= 25%` AND error/disconnect rate is `0%` (otherwise retain subprocess `adb` as default, log why in `experiment_runs`, and try optimizing screenshot streaming via `exec-out screencap` piping / adaptive PNG compression instead).

#### 4. Warm Interactive Session Runtime (`packages/worker/src/sessions/manager.ts`)
- Holds at most 1 warm local Playwright `BrowserContext` (web) and/or 1 warm `DeviceBroker` + `FlutterBridge` session (mobile) across interactive MCP preview calls, protected by an exclusive coordinator `resource_leases` row + strict idle timeout (`10 min` default) + clean teardown on worker shutdown or lease expiry.

**Phase 9A Exit Gate:** Unit + integration tests for SSE/long-poll/batched `stepSnapshot`/`AdbSocket`; live benchmark report in `.state/reports/phase-a/M9/9a-protocol-bench.json` proving dispatch `< 80 ms` p50, SSE `< 150 ms`, and step-observe `< 300 ms` p50 (or honest pivot documented).

---

### Phase 9B — Intent-Weighted Multi-Signal Locator Cache & 3-Layer Anti-Flake Engine

**Goal:** Achieve Momentic's `< 250 ms` / `>= 95%` cached step reliability and in-run auto-healing on **both Web (Playwright) and Flutter/Android** at `$0` API spend.

#### 1. Pure Contracts & Deterministic Multi-Signal Scorer (`packages/contracts/src/locator-cache.ts`)
- Define Zod schemas for:
  - `LocatorTargetFingerprint`: `{text, role, label, hint, identifier, rectNorm: [x, y, w, h], neighborhoodHash, ancestorRoles}`
  - `CausalSignalWeights`: `{text, role, label, identifier, position, neighborhood}` (normalized sum = `1.0`)
  - `LocatorResolveOutput` (enforced Zod output schema for LLM cache-miss resolution):
    - **Field ordering matters (Momentic post-reasoning insight):** `selectedIndex` & `reasoning` come **first**; `causalWeights` and `alternativeIndices` come **last** so attribute classification never biases target selection.
  - `scoreCandidate(fingerprint, weights, liveCandidate, alternatives)`: deterministic weighted similarity scorer (`0..1`) with **collision margin check** (if a runner-up candidate from `alternativeTargets` scores within `0.08` of the primary match, treat as ambiguous → trigger LLM re-resolution instead of risking a false tap!).
  - `BranchConditionEntry`: `{conditionFingerprint, actionSequence}` so goal-driven `aiAction` steps cache dynamic `If <condition>` branches deterministically.

#### 2. Worker Locator Resolver + Cache Client (`packages/worker/src/shared/locator-cache.ts`)
- Wired into both Playwright (`packages/worker/src/engines/web/`) and Flutter/Android (`packages/worker/src/engines/flutter/mobile.ts`, `explore.ts`, `explore-missions.ts`).
- **Execution loop per intent step:**
  1. Look up `locator_cache` by `(project_id, surface, flow_key, branch_name, step_intent_hash)` (falling back to `branch_name = 'default'`).
  2. If cached, extract live candidates (`ariaSnapshot` + DOM rects on web; `stepSnapshot.semantics` on Flutter) and score deterministically (`< 150 ms`, `0` LLM calls).
  3. If score `>= 0.78` and ambiguity margin `>= 0.08` → execute immediately, increment `hit_count`, record `last_latency_ms`.
  4. On miss → run **Smart Settle Wait** (up to `5,000 ms` web / `3,500 ms` mobile, checking DOM quiet / `activeSpinners === 0` + stable state hash) and re-score once settled.
  5. Still missed → invoke free-tier / `codex:gpt-6-luna` locator agent *for this single step only* → if resolved, execute, **update `locator_cache` in place (`heal_count++`)**, and emit a non-blocking `test-drift-healable` telemetry event (plus optional Kanban "Approve Healed Flow Diff" card if the committed YAML text/label changed).

#### 3. 3-Layer Anti-Flake Engine (`packages/worker/src/shared/anti-flake.ts`)
- **Layer 1 (`smartWait`):** Replaces fixed sleeps in `mobile-flow`, `mobile-explore`, and web scenarios with settle predicates (`noSpinners`, `networkIdle`, `semanticsStable`, `routeMatches`).
- **Layer 2 (`failureRecovery`):** Before failing a blocked step, inspect `execution_memory` (`kind = 'dismissed_overlay'`) + live screen for transient blockers (cookie consent, location prompt, promo modal, stale keyboard). Execute bounded temporary dismiss actions (max 2) without mutating the source test file, log `transient-blocker` in `flake_telemetry`, and retry the intended step.
- **Layer 3 (`classifyFailure` — 3-Way AI Failure Classifier):**
  - Invoked only when retries are exhausted.
  - Fast path: `explabs/clef` System One (`choice` over `['app-bug', 'test-drift-healable', 'env-flake']`, `0` output tokens, shadow→act gated); grounded escalation to `tier:standard` with screenshot + correlated HTTP 4xx/5xx + Flutter error log + target git diff summary.
  - Routing:
    - `app-bug` → normal incident pipeline (strictly preserving independent oracles; classifier NEVER overrides a deterministic 5xx / crash / BRD oracle violation into a flake!).
    - `test-drift-healable` → proposes a quarantined YAML/Dart patch diff in Kanban for owner approval + records `flake_telemetry`.
    - `env-flake` → records `flake_telemetry` and tags run/test for quarantine review without polluting confirmed P0/P1 defects.

**Phase 9B Exit Gate:** Unit tests for deterministic scoring, collision margin, branch fallback, and classifier safety invariants (proving deterministic oracle failures can NEVER be downgraded to `env-flake`); live A/B proof on mutated-label web & Flutter flows demonstrating `>= 95%` warm hit rate, `< 250 ms` p50 cached step latency, and successful in-run auto-heal in `.state/reports/phase-a/M9/9b-locator-antiflake.json`.

---

### Phase 9C — Outbound Coding-Agent Verification MCP (`testingagent mcp`), Flow Modules & `SKILL.md`

**Goal:** Make TestingAgent the real-time full-stack verification tool that Claude Code, Cursor, Codex, and Antigravity call *while writing code* — strictly surpassing Momentic's UI-only MCP.

#### 1. Outbound Developer MCP Server (`packages/integrations/src/dev-mcp.ts`)
- Exposed via CLI: `testingagent mcp [--project <name>] [--environment local]` (stdio JSON-RPC 2.0, zero network listener of its own; talks to local Coordinator `127.0.0.1:18401` using existing local admin auth).
- Strictly distinct from read-only `packages/integrations/src/job-mcp.mjs`. Register in `scripts/arch-guard.ts` without granting raw `adb` or `.secrets` access.
- **Tools exposed (strict Zod input validation, redacted + untrusted-wrapped responses):**
  1. `ta_session_start({project, environment, surface: 'web' | 'mobile', deviceId?, baseUrl?, resetFixtures?})` — acquires warm session lease via Coordinator/Worker.
  2. `ta_session_stop({sessionId})` — releases lease and cleans up browser/bridge cleanly.
  3. `ta_locate_elements({sessionId, intent, maxCandidates?})` — previews multi-signal locator candidates + cache status + bounding boxes without mutating UI.
  4. `ta_preview_step({sessionId, step})` — runs 1 deterministic action, intent action, or `aiAction` live; returns `{ok, latencyMs, cacheHit, routeBefore, routeAfter, screenshotArtifactId, compactedTree, correlatedHttp[], consoleOrFlutterErrors[], uiHealth, temporalViolations[]}`.
  5. `ta_assert_oracle({sessionId, kind: 'brd' | 'api-op' | 'mailpit' | 'ui-api-persistence', spec})` — evaluates TestingAgent's **independent full-stack oracles** directly mid-coding loop (impossible in Momentic).
  6. `ta_splice_flow({project, flowPath, operation: 'append' | 'replace' | 'insert', afterStepIndex?, steps[]})` — atomically validates & splices *only preview-verified steps* into a repo flow YAML (confined strictly under `targets/<project>/` or a quarantined flow draft; refuses paths outside target).
  7. `ta_verify_change({project, changedFiles?, featureNames?, includeApi?, includeMobile?, includeWeb?})` — maps changed files/features via M8's **Feature Map** (`packages/contracts/src/feature-map.ts`) to affected routes, API ops, BRD rules, and flows; executes targeted checks and returns structured pass/fail + verified `repo/file:line` citations.
  8. `ta_get_open_bugs({project, severity?, surface?, limit?})` — lists prioritized open confirmed incidents & Decision Cards from Postgres.
  9. `ta_reproduce_incident({incidentId, resetFixtures?})` — runs the deterministic reproducer for a specific incident after the coding agent patches code, confirming fix or returning fresh correlated evidence.

#### 2. Reusable Flow Modules & Rich YAML Authoring (`packages/contracts/src/flow-v2.ts`)
- Extend `mobile-flow` and web scenarios with backward-compatible v2 YAML primitives:
  - `include: modules/login.module.yaml` (reusable `*.module.yaml` step blocks with parameterized redacted credential placeholders).
  - `softAssert: true` (records assertion failure without aborting independent downstream checks).
  - `aiAction: "<goal>"` (bounded goal-driven step with `locator_cache.branch_conditions` caching after first resolution; still forbidden from grading pass/fail without an independent oracle).

#### 3. Coding-Agent Skills Installer (`testingagent skills --target claude-code|cursor|codex|antigravity`)
- Files: `packages/cli/src/commands/skills.ts` (new), `packages/cli/src/templates/agent-skills/*.md`.
- Installs concise, hygiene-audited `SKILL.md` playbooks teaching external coding agents the exact workflow:
  - `ta-verify-change`: map git diff → `ta_verify_change` → inspect full-stack oracles before opening PR.
  - `ta-author-flow`: `ta_session_start` → `ta_preview_step` → `ta_assert_oracle` → `ta_splice_flow` → 3/3 replay check.
  - `ta-bug-repro-fix`: `ta_get_open_bugs` → fix code → `ta_reproduce_incident` → verify auto-closure.
  - `ta-maintain-flows`: inspect `test-drift-healable` diffs → preview healed locator → submit for quarantine review.

**Phase 9C Exit Gate:** Integration tests exercising every MCP tool (`tests/integration/m9-dev-mcp.test.ts`), path-confinement & policy-refusal tests (confirming `production` is rejected fail-closed), and live proof log in `.state/reports/phase-a/M9/9c-mcp-live-session.json` executing a full `start → preview → assert_oracle → splice → 3/3 replay` loop.

---

### Phase 9D — Self-Improving Outcome Harness (`Harness² v2`), Clean-Room Reproducer Gate & Cooperative Leases

**Goal:** Build an autonomous, scientifically honest self-improvement loop over accumulated run outcomes + eliminate false-positive exploration noise.

#### 1. Clean-Room Bug Reproducer Gate (`packages/worker/src/engines/flutter/reproducer-gate.ts` + `packages/worker/src/engines/web/reproducer-gate.ts`)
- Add `reproducer-gate.ts` to `scripts/harness2/locked-files.json` (immutable safety/precision gate).
- When `mobile-explore` or `web` exploration discovers a candidate defect (crash, unhandled exception, silent API failure, temporal invariant violation, UI health defect):
  1. Shrink the trace to a minimal reproducible prefix (`shrinkFailingSteps` / `minimizeTrace`).
  2. Boot a **clean-room reproduction attempt** (fresh fixture restore via `m1_fixtures.py restore` on mobile or clean browser context on web) using **0 LLM calls** (cached/deterministic replay only).
  3. **Pass gate:** Only defects that reproduce cleanly (`reproduced: true`) graduate into confirmed Kanban incidents (`Triage / Confirmed`) with their shrunk minimal replay attached.
  4. **Fail gate:** Unreproducible candidates are NOT lost — they are written to `flake_telemetry` (`classification = 'unreproducible'`) with full trace + logs for flake pattern mining.

#### 2. Closed-Loop Outcome Harness (`Harness² v2` — `scripts/harness2/experiment-loop.ts` + upgraded `packages/worker/src/engines/tune/index.ts`)
- **Automated Outcome Harvester (`packages/worker/src/shared/outcome-harvest.ts`):**
  - After every completed `mobile-explore`, `mobile-flow`, `web`, `diagnose`, and `ux-review` job, automatically extract anonymized, redacted outcome records into `.state/harness2/corpus/` and `execution_memory`:
    - Decision points + actual UI/route/API progress delta
    - Locator cache misses, heal latencies, and ambiguous collisions
    - System One shadow vs. teacher agreements (accumulating toward the M7 `>= 30` decisions & `>= 90%` agreement threshold for `act`-mode promotion!)
    - Operator Kanban dismissals (false-positive root causes → negative training examples)
    - Temporal invariant & clean-room reproducer outcomes
- **Expanded Tunable Surfaces (all non-safety; locked guardrails remain SHA-256 immutable):**
  1. `explorer-guidance` (existing M7)
  2. `locator-weights` (default per-surface prior weights & ambiguity margin in `packages/contracts/src/locator-cache.ts`)
  3. `compaction-heuristics` (candidate pruning & log compaction ratios in `packages/worker/src/shared/compact.ts`)
  4. `target-skills` & `memory-distillation` (auto-proposing pruned/improved bullets for `targets/<app>/skills/*.md` and `execution_memory`, subject to `auditKnowledgeText` + M8 skill-drift check!)
- **Autonomous Overengineer → Test → Keep-or-Pivot Loop (`scripts/harness2/experiment-loop.ts`):**
  1. **Diagnose:** Query top failure modes from `execution_memory`, `flake_telemetry`, and recent `experiment_runs` (explicitly excluding previously rejected `anti_pattern` mutations!).
  2. **Propose:** Draft up to 3 **orthogonal** candidate mutations via `tier:deep` / `codex:gpt-6-luna`.
  3. **Offline Gate (Mandatory):** Run every candidate against (a) frozen SHA-256 golden suite (`0` regressions), (b) full harvested outcome corpus (valid-id rate, untried-pick rate, locator precision, prompt token delta, latency delta), and (c) `auditKnowledgeText` + M8 skill-drift guard.
  4. **Live A/B Arm (Bounded):** Top offline winner runs a bounded paired A/B arm against baseline on `nepolive-ta` / `ta-small-phone` (identical fixture restore, identical step/time budget, `$0` free-only models).
  5. **Pareto Verdict & Pivot:**
     - Persist every trial in Postgres `experiment_runs` (`baseline_metrics`, `candidate_metrics`, `delta_summary`, `verdict`).
     - If candidate dominates or meets target improvement with `0` regressions → mark `candidate_ready` and surface a reviewable **Promotion Diff Card** in Dashboard Kanban/Experiments for owner approval.
     - If candidate fails or regresses → mark `rejected` or `pivoted`, record the exact failure mechanism in `execution_memory (kind='anti_pattern')`, and automatically generate a structurally different next hypothesis (bounded `maxIterations = 3` per scheduled cycle).

#### 3. Cooperative Shared/Exclusive Resource Leases + Formal Model Check
- Update `apps/coordinator/src/routes/workers.ts` (`resource_leases` acquisition & renewal) to support `lease_mode = 'shared'` (multiple concurrent readers on a fixture/account) vs `lease_mode = 'exclusive'` (single writer on mutating fixtures, devices, or git worktrees).
- Enable bounded parallel web exploration tabs (2–4 tabs respecting the `15 GiB` host RAM admission guard) forked across M8 Feature Map subtrees using cooperative account leases.
- **Formal verification:** Extend `specs/formal/CoordinatorLifecycle.tla` and `tests/unit/formal-model-check.test.ts` with the `SharedExclusiveLeaseExclusion` invariant (proving no `exclusive` lease can ever overlap with any `shared` or `exclusive` lease on the same resource, and confirming a planted race triggers a minimal BFS counterexample).

**Phase 9D Exit Gate:** TLA+ BFS model check passing; `harness2-lock.test.ts` verifying all new M9 gates are locked; live execution of **>= 3 Harness² v2 experiment cycles** recorded in `experiment_runs` + `.state/reports/phase-a/M9/9d-self-improve-experiments.json` (showing honest wins AND honest rejections/pivots) + live Clean-Room Reproducer precision proof.

---

### Phase 9E — Competitive Full-Stack & Mobile Benchmark (`ta-bench`) + Quickstart Onboarding

**Goal:** Prove competitiveness quantitatively (the `momentic-ai/qa-bench` playbook, elevated to Full-Stack + Mobile) and prove portability beyond NepoLive.

#### 1. `ta-bench` Benchmark Suite (`scripts/ta-bench/`)
- Create a reproducible, versioned benchmark runner (`scripts/ta-bench/run.ts`, `scripts/ta-bench/manifest.json` + sha256 lock):
  - **Suite A (NepoLive Full-Stack + Flutter Mobile):** Curated ground-truth catalog of confirmed real/seeded NepoLive defects spanning UI layout/UX, Flutter crashes, Nepal VAT business logic, auth/OTP, API 500s/authz, and temporal invariants.
  - **Suite B (External App Portability Fixture):** A clean, self-contained local open-source Web + REST API benchmark fixture (with planted functional, UI-drift, authz, and silent-API bugs, zero NepoLive code) proving TestingAgent onboards and crushes an unrelated codebase cleanly.
- **Head-to-Head Comparison Arms:**
  - *Arm 1 — Baseline:* Standard Playwright/ADB script or M8 explorer without M9 locator cache / reproducer gate / fast protocols.
  - *Arm 2 — M9 Full Stack:* TestingAgent M9 (batched protocols + intent locator cache + anti-flake + clean-room reproducer + M8 temporal invariants + grounded diagnosis).
- **Published Scorecard (`.state/reports/phase-a/M9/ta-bench-scorecard.md` + `.json`):** Recall, Precision (`>= 90%` target), 3/3 Reproducibility, p50/p95 Step Latency (ms), Locator Cache Hit Rate, Root-Cause `file:line` Citation Accuracy, and Cost per Confirmed Bug (`$0`).

#### 2. 5-Minute Zero-Friction Onboarding (`testingagent init --quick`)
- Files: `packages/cli/src/commands/init.ts`, `packages/cli/src/quick-scaffold.ts` (new).
- Given `--url <http://127.0.0.1:PORT>` and optional `--repo <path>` / `--openapi <url>`:
  - Probes live routes/OpenAPI spec, infers an initial Feature Map skeleton + v2 `project.json` under `targets/<name>/`, validates with `projectV2Schema`, registers the project, and prints the exact `testingagent mcp` / `testingagent skills` one-liner.

**Phase 9E Exit Gate:** `ta-bench` runs end-to-end across Suite A + Suite B, exports scorecard, and `testingagent init --quick` scaffolds and verifies Suite B from scratch in `< 5 min`.

---

### Phase 9F — Dashboard Verification Studio Overhaul (`apps/dashboard`)

**Goal:** Replace the legacy 14-tab 207-line-CSS sysadmin panel with a polished, Linear / Vercel / Momentic-grade Verification Studio that surfaces every M1–M9 capability cleanly for both engineers and non-technical teammates.

#### 1. Modern Offline-Safe Design System & Shell
- **Stack:** Add Tailwind CSS v4 (or Tailwind v3 Vite plugin) + `lucide-react` icons in `apps/dashboard` (100% bundled locally by Vite — **zero external CDN font/script fetches** so offline/loopback CSP stays pristine; zero `dangerouslySetInnerHTML`).
- **Visual Language:** High-contrast dark mode (default) + crisp light mode toggle, subtle translucent surfaces, monospace technical readouts (`tabular-nums`), semantic severity/status pills, crisp spacing, keyboard focus rings, and zero browser `window.prompt()` calls (replace with proper accessible modals).
- **Navigation Consolidation (`App.tsx`):** Replace the 14 wrapping top buttons with a **collapsible left sidebar** + top global status bar (live SSE connection indicator, active project switcher, `$0` free-only badge, `Cmd+K` quick-jump palette) grouped into **4 workspaces**:
  1. **Command Center** *(new default home)*: Release Readiness score, live SSE streaming active-run card (showing live steps, route, and cache-hit badges as they execute), Flutter/API/Web coverage rings, top P0/P1 blockers, and 1-click preset run buttons (tucking `buildSha256`, lanes, `pinnedSha256`, and persona overrides inside an expandable "Advanced" drawer).
  2. **Verify**: `Replay Studio`, `Runs`, `Coverage & Matrix`, and new **`Benchmarks & Experiments`** view (`experiment_runs` A/B history, `locator_cache` hit-rate/latency metrics, `flake_telemetry`, `ta-bench` scorecard, and 1-click approve/reject for `candidate_ready` Harness² v2 winners).
  3. **Triage**: Upgraded `Kanban` (HTML5 drag-and-drop across all 4 columns, inline screenshot thumbnails on Decision Cards, 1-click **"Approve Healed Flow Diff"** cards for `test-drift-healable` patches, and a **slide-over Inspector Drawer** for incidents/runs keeping raw JSON in a secondary tab), `BRD Rules`, and `Bug Dossier`.
  4. **System**: `Knowledge & Memory` (M7 SkillTree + M8 Feature Map + M9 30-day `execution_memory` browser/pruner), `Devices & Workers`, `Schedules`, `Projects`, `Integrations & MCP` (one-click copy snippets for `testingagent mcp` in Claude Code / Cursor / Antigravity), and `Settings`.

#### 2. Upgraded Live Replay Studio (`ReplayInspector.tsx` + `StatechartPanel.tsx`)
- **Video-Like Playback:** `▶ Play / Pause` timer with `0.5x / 1x / 2x` speed selector, keyboard shortcuts (`←/→` step, `Space` play/pause, `d` jump to next defect).
- **Visual Tap/Input Overlay:** Draw a crisp animated target crosshair/ripple and element bounding box directly over the screenshot at the recorded tap/type coordinates (`action.center` / `action.box`, scaled accurately to rendered image dimensions).
- **Synchronized 3-Pane Studio:**
  - *Left:* Compact step timeline with `CACHE HIT (142ms)` vs `HEALED` vs `AI` vs `DEFECT` badges.
  - *Center:* Device/Browser frame with tap overlay + toggle to M8's interactive SVG **Statechart** view.
  - *Right:* Tabbed synchronized step inspector (*Correlated HTTP*, *UI Health & Temporal Invariants*, *Locator Signals & Cache*, *YAML/Dart Export*).

#### 3. Real Responsive SVG Visualizations (`Analytics.tsx`)
- Zero-heavy-dependency, responsive inline SVG charts with interactive hover tooltips:
  - Defect precision & open/resolved trend over time.
  - Multi-surface coverage progression (Flutter routes, API ops, Web routes).
  - Android Frame P95 latency bar/line chart with explicit **`16.67 ms` (60 fps)** reference line.
  - Locator cache hit rate (%) & p50 step latency (ms) trend before/after M9.

**Phase 9F Exit Gate:** `npm run typecheck`, `npm run lint:arch` (0 violations), `npm run build` clean, Playwright visual & interactive verification (`scripts/phase-a/a5-dashboard-check.ts` updated to assert SSE stream, Command Center, Kanban drag-and-drop + modal, Replay Studio playback + tap overlay, Experiments view, and zero console/page errors across desktop `1440×900` and mobile `390×844`), screenshots saved under `.state/reports/phase-a/M9/dashboard/`.

---

## 6. Verification, Rollback & Reporting Checklist (Mandatory Before Sign-Off)

Every phase (9A–9F) and final M9 close-out must pass and record artifacts under `.state/reports/phase-a/M9/`:

1. **Static & Guard Checks:**
   - `npm run typecheck` (`0` errors)
   - `npm run lint:arch` (`0` violations across all source files)
   - `npm run build` (clean Coordinator, Worker, CLI, and redesigned Dashboard)
   - `npm test` (all existing unit tests + new M9 unit tests + `portability-guard` + `target-knowledge-hygiene` + `harness2-lock` + `formal-model-check`)
2. **Isolated Integration Suite:**
   - `python3 scripts/phase-a/verify-isolated.py` (all existing integration suites + new M9 migration/SSE/long-poll/locator-cache/dev-mcp/reproducer-gate integration tests passing)
3. **Live Hardware & Stack Proof (on `nepolive-ta` + `ta-small-phone`, `$0` API spend):**
   - Rebuild NepoLive dev APK with updated `testingagent_bridge.dart` (`ext.testingagent.stepSnapshot`) and update SHA-256 in `targets/nepolive/project.json`.
   - Record all Before-vs-After A/B measurements (`9a-protocol-bench.json`, `9b-locator-antiflake.json`, `9c-mcp-live-session.json`, `9d-self-improve-experiments.json`, `ta-bench-scorecard.md`, `dashboard/` screenshots).
   - Honestly document any failed or pivoted overengineering attempts (why they failed and what replaced them).
4. **Security & Hygiene:**
   - Redacted Gitleaks scan (`0` leaks across `apps/`, `packages/`, `scripts/`, `targets/nepolive/`, `docs/`).
   - `testingagent doctor` all healthy.
   - Update `docs/PLAN.md` (M9 status), `docs/ARCHITECTURE.md` (§8 M9), `docs/RADAR.md` (5-line admission gate entries for adopted/trialed/rejected M9 tools), and append full evidence to `docs/IMPLEMENTATION.md`.
5. **Owner Review Gate:** Stop at M9 close-out for owner review before promoting any quarantined flows, Harness² v2 candidate diffs, or System One `act`-mode switches.
