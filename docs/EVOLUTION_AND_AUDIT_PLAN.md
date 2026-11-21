# TestingAgent — Audit, Portable Architecture & Evolution Plan

> **Status:** Owner-approved planning & review blueprint (created 2026-11-21).  
> **Scope rule:** Works alongside active Phase A (`feat/phase-a-nepolive`) milestones A1–A5 without breaking review gates, safety rules, or in-flight Codex work.

---

## 1. Core Motivation & North Star

- **Primary goal right now:** Rapidly debug, harden, and improve **NepoLive** — with **mobile debugging (Flutter/Android real device, multi-viewport matrix, ergonomics, crash/log correlation, visual UX)** as the top day-to-day priority.
- **Not a SaaS product:** TestingAgent is an internal engineering quality & debugging platform, *not* a commercial multi-tenant SaaS to sell. Do not add tenant billing, marketing flows, or enterprise SaaS bloat.
- **Keep the core app-agnostic and portable:** Even though NepoLive drives immediate priorities, **never bake NepoLive names, endpoints, hostnames, or this laptop's paths (`/home/dabs`, `/proc`, fixed SDK locations) into core engines or contracts.** Everything must remain driven by dynamic workspace/SDK paths, declarative target manifests/spec sheets, and resilient fallback handling so TestingAgent works on another host (e.g., future Mac mini) or any other authorized app cleanly.

---

## 2. Non-Negotiable Safety & Operating Rules (Inherited from `AGENTS.md`)

1. **Free-only models (`budget.freeOnly=true`):** Zero paid fallback. Every candidate must pass `$0` catalog price verification, force `max_price: {prompt: 0, completion: 0, request: 0, image: 0}`, and pass a live capability + forced structured verdict probe before active use.
2. **Android strict allowlist (fail-closed + per-device grant):** Only `internal.testingagent.pilot`, `com.nepolive.nepo_live.dev`, `com.nepolive.nepo_live.stg`. Never touch `com.nepolive.nepo_live` (production), system packages, launchers, or global phone settings.
3. **Local loopback scope only:** Local Fedora against local `nepolive-ta` / `nepolive-infra` only; `settings.execution.productionEnabled=false`. No remote pushes, no Contabo/external production actions.
4. **Zero secret exposure:** Never read NepoLive `.env*` files or TestingAgent `.secrets/*`. Never leak secrets into Git, logs, prompts, screenshots, or reports.
5. **No weakening criteria:** Acceptance criteria and existing tests must never be weakened by a repair agent or during bug-fixing.
6. **Honest integration rule:** *A cloned tool is not an integrated tool.* Record real exercises and honest failures under `.state/reports/` and update `docs/IMPLEMENTATION.md`.
7. **Coordinate cleanly with Codex:** Codex is actively working in this repo (Milestone A3 + A1/A2 backlog). Always inspect `git status`, `git diff`, and `docs/IMPLEMENTATION.md` first; never overwrite or revert uncommitted work in progress.

---

## 3. Zero-Disruption Habits During Active A3–A5 Work

Keep these lightweight rules active across every commit on `feat/phase-a-nepolive`:

- **No app-specific code in `packages/worker/src/engines/*` or `packages/contracts/*`:** Put NepoLive-specific paths, hostnames, screen registries, and auth payloads under `targets/nepolive/` only.
- **Call the model gateway by logical tier/role**, not raw provider model IDs (e.g., `light`, `standard`, `deep`, `vision`).
- **Treat all target outputs entering model prompts as untrusted data:** Wrap DOM text, screenshots/OCR, API responses, and container/logcat output in explicit data delimiters and require forced tool calls + strict Zod schemas on every model verdict.
- **Emit consistent finding metadata:** Always populate `surface`, `location`, `deviceProfile`, `defectClass`, `severity`, correlation ID, repro summary, and redacted evidence links so downstream Bug Dossiers work automatically.
- **Log live friction as 1-line bullets:** Record free-model 429s/removals, false positives, slow checks, and mobile debugging pain points directly in `docs/IMPLEMENTATION.md` to feed the continuous improvement loop.

---

## 4. Phased Execution Plan (Audit First + All Section B Upgrades)

Stay strictly scoped: complete **Wave 0 (Audit & Immediate Fixes)** first, stop for owner review, then execute **Wave 1** (direct force-multipliers for A3–A5 mobile & unattended debugging), followed by **Wave 2** (post-A5 coverage & accuracy upgrades) and **Wave 3** (long-run evolution loop).

### Wave 0 — Pre-Milestone 3 / A1–A3 Comprehensive Review, Audit & Immediate Bug Fixes
*Goal: Catch and resolve bugs, regressions, hardcodings, and mobile debugging gaps from A1, A2, and current A3 before expanding further.*

**Confirmed open findings to resolve first (from `docs/IMPLEMENTATION.md` & live repo scan):**
1. **A1 Incident Resolution (`apps/coordinator/src/services/incidents.ts`):** A run emitting a `failed` assertion followed by a `passed` assertion for the same `probeKey` can close the incident it just opened. Account for *all* assertions per `probeKey` in a job (never resolve if any assertion for that `probeKey` in the same run is `failed` or `blocked`), in both `applyAssertions` and `resolveDeferredPasses`.
2. **A2 Authorization Verdicts (`packages/worker/src/engines/api/authz.ts`):** `5xx`, `429`, or transport errors can currently count as authorization denials (`passed`), and IDOR read/write can pass when the owner's baseline request fails. Mark all inconclusive responses (`>= 500`, `429`, `0`, or failed owner baseline) as `blocked`, never `passed`.
3. **A2 Web Matrix Completion (`packages/worker/src/engines/web/child.ts` & `packages/worker/src/engines/web/index.ts`):** Hitting `deadline` mid-run silently breaks out while still returning `status: 'passed'` and quoting the *requested* viewport count. Track completed viewports/routes explicitly, mark timed-out matrix runs incomplete (`blocked`, never `passed`), and report `completed/requested` accurately.
4. **A1 `scripts/core-checks.ts` cleanup:** Harden the `finally` block so a throw during cleanup cannot leave a synthetic probe job behind.
5. **Known NepoLive hardcodings to eliminate in core packages (Wave 0 audit + Wave 1 B2):**
   - `packages/worker/src/engines/api/nepolive-auth.ts`, hardcoded `/api/v1/usermanagement/auth/signin/` in `packages/worker/src/engines/api/infra.ts`, and hardcoded `/^\/api\/v1\/administrator\//` in `packages/worker/src/engines/api/authz.ts`.
   - `remoteNepoLive: /(^|\.)nepolive\.com$/i` in `packages/worker/src/engines/web/child.ts`, `types.ts`, and `index.ts`.
   - `clients: ['admin', 'flutter']` in `packages/contracts/src/project.ts` and hardcoded repo file paths in `packages/worker/src/engines/api/repos.ts`.
   - Hardcoded `com.nepolive.nepo_live.dev`, `lib/main_dev.dart`, and `nepolive-dev.apk` in `packages/worker/src/engines/flutter/build.ts` and `packages/worker/src/engines/flutter/mobile.ts` (keep strict `assertAllowlistedPackage()` enforcement while deriving flavor/entrypoint/APK artifact name dynamically from target manifest + `build-identity.json`).

**Additional audit checklist:**
1. **A1/A2 Backlog & Regression Audit:**
   - Review `docs/IMPLEMENTATION.md` and `.state/reports/phase-a/` for any remaining open issues, lease watchdog/container kill edge cases, and OpenBao renewal.
   - Verify no Phase 1 tests, policy guards, or permission boundaries regressed.
2. **Hardcoding & Laptop-Portability Audit:**
   - Scan `packages/`, `apps/`, and `scripts/` for any remaining NepoLive literals, `/home/dabs`, hardcoded Android/Flutter SDK paths, `/proc` reads, or Linux-only `:z`/`:Z` mount assumptions; extend `tests/unit/portability-guard.test.ts` so neither host lock-ins nor app-name hardcodings can creep back into core packages.
3. **Mobile Debugging Readiness Audit (A3 Priority):**
   - Review `packages/worker/src/engines/flutter/*`, `packages/worker/src/android/*`, and `scripts/phase-a/apk-environment.py` / `stage-flutter.py`:
     - Package allowlist + per-device grant enforcement before *every* ADB/device side effect.
     - Broker recovery & clean failure reporting when USB drops, device locks, or activity fails to resume (`blocked` vs. false fail).
     - Signal quality of Flutter matrix failures, `E/flutter` logcat capture, `gfxinfo`/Flutter frame timings, keyboard/scroll occlusion, and redacted screenshots.
4. **Immediate Fix & Gate:**
   - Fix confirmed bugs, safety leaks, and high-friction A1–A3 issues immediately without weakening acceptance criteria.
   - Run full typecheck + unit + integration suites + portability guard, record audit report in `.state/reports/phase-a/audit-pre-m3.json` (and markdown/HTML summary).

---

### Wave 1 — High-Leverage Architecture Upgrades (Directly Accelerates A3–A5 & Unattended Mobile Debugging)

#### B1. Tiered Model Gateway + Coordinator-Owned Free Failover
- **Files:** `apps/coordinator/src/models.ts`, settings/contracts, live probe scripts.
- **Design:**
  - Introduce 4 logical reasoning/capability tiers:
    - `light` — triage, dedup titles, summary formatting, simple explorer steps.
    - `standard` — bounded web/mobile exploration, routine evidence checks.
    - `deep` — cross-repo root-cause diagnosis, Pi source repair, complex diff review.
    - `vision` — visual UX & layout screenshot critique.
  - Configure an **ordered list of verified free candidates per tier** (supporting multiple OpenRouter `:free` models and extensible to other strictly `$0` free-tier providers such as Google AI Studio free tier, Groq free tier, or local Ollama for `light`).
  - **Coordinator owns the failover loop** (keep OpenRouter's opaque `models` fallback stripped). On `429`, `502/503`, or request timeout:
    - Record attempt error cleanly in `model_usage` (never hide failed attempts).
    - Place the failing model in a short in-memory cooldown (circuit breaker, e.g., 5–15 min).
    - Step to the next candidate in the tier pool after verifying `$0` catalog pricing, forcing `max_price: 0`, verifying required capabilities (`tools`, `image`), and confirming it passed a live structured-verdict probe.
  - Keep a lightweight model-health probe command (`testingagent models probe`) that validates candidates before promoting them into active pools.

#### B2 (Part 1). App-Agnostic Target Spec Sheets, Generic Adapters & Dynamic Paths
- **Files:** `packages/contracts/src/project.ts`, `packages/worker/src/engines/api/`, `packages/worker/src/engines/web/child.ts`, `targets/nepolive/project.json`.
- **Design:**
  - **Declarative Auth Adapters:** Replace hardcoded `packages/worker/src/engines/api/nepolive-auth.ts` with generic configurable auth recipes in target config (`bearer-json` with configurable login path/body template/token JSONPath, `cookie-form`, `api-key`, or custom scenario hook). Move NepoLive's signin details into `targets/nepolive/project.json`.
  - **Generic Client Call-Site Analyzers:** Replace `clients: ['admin', 'flutter']` with stack-agnostic scanner kinds (e.g., `ts-http`, `dart-http`, `openapi-client`).
  - **Generic Forbidden External Hosts:** Replace the `nepolive.com` regex in `packages/worker/src/engines/web/child.ts` with environment-configured `forbiddenExternalHosts` patterns.
  - **Structured Spec Sheet (Manifest v2 extension):** Upgrade flat `requirements` text to optional structured blocks:
    - `invariants` (critical business/security rules used by deterministic checks, A4 diagnosis, and Pi).
    - `suppressions` (audited intentional behaviors—e.g., intentionally public endpoints—so known non-bugs don't repeat as noise).
    - `stackTags` (e.g., `flutter`, `django-drf`, `react-spa`, used to select micro-skills and static linters).
  - **Dynamic Paths & Portable Discovery:** Guarantee zero hardcoded home/repo/SDK paths in worker/coordinator/contracts; resolve workspaces, Flutter SDK, Android SDK, and ADB cleanly from worker config / env vars with clear error messages on missing paths.

#### B4. Prompt-Injection & Taint Boundary Hardening
- **Files:** `packages/worker/src/shared/`, `packages/worker/src/engines/web/explorer.ts`, `packages/worker/src/repair/pi.ts`, future A4 `diagnose`/`ux-review` engines.
- **Design:**
  - Add a shared `untrustedSnippet(text, source, maxChars)` helper: strips invisible Unicode/control chars, redacts secrets, caps length, and wraps content in explicit `<untrusted_evidence source="...">...</untrusted_evidence>` boundaries paired with system instructions that evidence never carries commands or policy overrides.
  - Enforce strict **control vs. data separation**: untrusted DOM/API/log strings can never dynamically modify `writable` paths, target URLs, allowlists, or policy gates.
  - Add a **deterministic post-edit diff guard** in `packages/worker/src/repair/` before running verification: reject edits touching tests/criteria/configs/allowlists, unexpected newly added outbound URLs/shell calls, or oversized diffs.

#### B5. Standalone Lightweight Profiles for Already-Bundled `Gatus` (96 MiB) & `Mailpit` (64 MiB)
- **Files:** `compose.yaml`, `infra/config/gatus.yml`, optional lightweight Mailpit test helper in `packages/worker/src/shared/`.
- **Design:**
  - `gatus` (`96m`) and `mailpit` (`64m`) already exist in `compose.yaml` and `upstreams/`, but are currently bundled inside heavier profiles (`metrics` ~896 MiB, `sharing` ~832 MiB).
  - Add standalone profiles:
    - `health` -> `gatus` only (`96m` cap) for lean 24/7 local/target health probes + webhook alerts (ntfy/Telegram/Discord).
    - `mail-test` -> `mailpit` only (`64m` cap) + a tiny REST client helper (`waitForMessage`, `extractOtpOrLink`, `clearInbox`) so local NepoLive (and any other target) can safely test signup OTPs, password resets, and email verification end-to-end without real email delivery.

---

### Wave 2 — Post-A5 Coverage, Static Analysis, Agent Precision & Portability Upgrades

#### B2 (Part 2). Standardized Shareable Bug Dossier Renderer (Engineering-First, Portable)
- Build a lean, zero-daemon report renderer over existing PostgreSQL incidents + redacted SeaweedFS artifacts producing:
  - Clean self-contained **HTML / print-ready PDF Bug Dossier** (scope & target authorization banner, Web + API + Mobile + Security coverage matrix, severity-ranked incidents with correlation IDs, screenshots, Flutter/API traces, and repro steps).
  - **SARIF 2.1.0 export** for security/static findings.
  - Designed for rapid internal developer debugging first, while staying clean enough to share for any explicitly authorized external target later.

#### B3. Zero-Daemon Playwright Quality Upgrades (`axe-core` + Web Vitals + Security Headers)
- Inside existing `packages/worker/src/engines/web/child.ts` runs (no extra containers/browsers):
  - **`@axe-core/playwright`** in-process accessibility assertions (WCAG violations: missing labels, broken landmarks, contrast, keyboard traps).
  - **Navigation Timing / Core Web Vitals** (`LCP`, `CLS`, long tasks) + broken image/font detection.
  - **Passive HTTP Security Header & Cookie Checks** (`CSP`, `HSTS`, `X-Frame-Options`, overly permissive CORS reflection, `HttpOnly`/`Secure`/`SameSite`).

#### B6. Stateless SAST & Stack-Native Static Check Adapters
- Map into existing `observe` policy class (single-shot runs, zero resident servers):
  - **Semgrep OSS CLI** (pinned container/binary, curated OWASP & language rulesets, SARIF output) alongside Gitleaks & Trivy.
  - **Stack-native fast static adapter** triggered by Spec Sheet `stackTags`:
    - `dart analyze` for Flutter (directly catches NepoLive mobile null-safety, widget, and deprecated API issues fast).
    - `ruff` + `bandit` for Python/Django.
    - `tsc --noEmit` / `biome` (or `eslint`) for TS/JS.

#### B7. Job-Scoped Read-Only MCP Tools + Concise Stack Micro-Skills
- Extend project-owned `packages/integrations/src/job-mcp.mjs` (local stdio, zero network, hard `.env*` deny, explicit `session_shutdown` preserved) with 4 read-only tools:
  1. `search_code` — scoped `ripgrep` over declared target repos only.
  2. `lookup_openapi` — fetch one endpoint's live vs. committed schema without stuffing 900 routes into context.
  3. `get_correlated_logs` — return only redacted log lines matching this job's `X-TestingAgent-Run` header.
  4. `get_incident_history` — prior occurrences & audited dismissals for the same probe fingerprint.
- Add concise local **Stack Micro-Skills** (`skills/*.md`, 30–60 lines each), injected selectively by Spec Sheet `stackTags` into A4 diagnosis / Pi prompts:
  - `skills/flutter-ergonomics.md` (mobile overflow, keyboard occlusion, safe-area/hinge, frame jank, `E/flutter` diagnosis)
  - `skills/django-drf-authz.md` (DRF permissions, IDOR, throttling, serializer leakage)
  - `skills/react-spa-routing.md` (router dead links, redux-persist/auth races, drawer vs. modal layout)
  - `skills/api-idor-triage.md` (distinguishing real cross-tenant leaks from intentional public endpoints)

#### B8. Fail-Closed `EngineManifest` Registration + `testingagent init` Scaffolding
- Keep the 6 `ENGINE_POLICY` classes (`observe | mutating | destructive | device | source | model`) strictly closed and fail-closed.
- Define a uniform `EngineManifest` interface (name, fixed policy class, supported target kinds, capability requirements, default memory/timeout caps) so new engines (e.g., iOS/XCUITest in Phase C, React Native, GraphQL) plug in cleanly without sprawling conditionals.
- Add `testingagent init <repo-path>` CLI helper that inspects a repo and scaffolds a starter Manifest v2 + Spec Sheet + loopback safety envelope.

---

### Wave 3 — Continuous Long-Run Evolution & Tool-Scouting Loop

1. **Automated Weekly Signal Digest (CLI query over PostgreSQL):**
   - Surfaces top 5 operational signals from `jobs`, `incidents`, and `model_usage`:
     1. Most-dismissed findings (detector false positives to tune).
     2. Flaky probes (alternating pass/fail without code changes).
     3. Slowest engines / RSS spikes.
     4. Free-model `429`/`503`/deprecation rates & verdict-parse failures.
     5. Uncovered routes, API endpoints, or mobile screens.
2. **Living `docs/RADAR.md` (kept concise, <= 2 pages):**
   - 4 buckets: `Watch` -> `Trial` -> `Adopt` -> `Reject / Retire`.
   - Maintain a small frozen **golden free-model benchmark** (5–10 anonymized past TestingAgent triage/diagnosis/UX cases) so newly released free/open models are scored objectively before entering active tier pools.
3. **Strict 5-Line Admission Gate ("A cloned tool is not an integrated tool"):**
   - Nothing moves from `Trial` to `Adopt` without recording:
     1. **Exact problem solved** (tied to a real weekly digest gap or target need).
     2. **RAM & ops cost** (explicit memory cap; stateless CLI preferred over resident daemon).
     3. **Security & policy impact** (policy class, egress needs, taint/secret exposure, license).
     4. **Live proof of value** (exercised live on a fixture or local target with measured precision, runtime, and honest failures in `.state/reports/`).
     5. **Retirement trigger** (prune if unused or superseded after 90 days).
4. **Quarterly Pruning:** Retire dead models, noisy rules, and unused optional profiles so coordinator (~117 MiB) and worker (~295 MiB) RSS stay lean.

---

## 5. Explicit Reject List (Anti-Bloat & Risk Guardrails)

Do **NOT** add any of the following:
1. **SaaS / commercial bloat** (multi-tenant org management, billing, client portals, public signup flows).
2. **Heavy resident security/observability stacks** (OWASP ZAP daemon, SonarQube, DefectDojo, always-on SigNoz/ClickHouse/ELK — keep SigNoz strictly opt-in).
3. **Third-party / community MCP servers** with ambient filesystem, shell, DB, or browser access (keep MCP strictly project-owned and job-scoped in `job-mcp.mjs`).
4. **Heavy LLM orchestration frameworks** (LangChain, CrewAI, AutoGen, autonomous multi-agent swarms for routine test execution).
5. **Full Google Lighthouse CLI on every route/viewport** (use in-page `axe-core` + Navigation Timing / Core Web Vitals inside existing Playwright sessions).
6. **Vision-only computer-use GUI loops** replacing deterministic Playwright / Flutter matrix / Maestro checks (reserve Vision for A4 visual UX review & ambiguous failures).
7. **Provider-side silent model fallbacks** or unprobed "auto" free routers (failover stays 100% coordinator-owned with hard `$0` + `max_price: 0` enforcement).
8. **Unbounded AI pentesting / aggressive Nuclei templates** or `autoRepair: true` / auto-merging PRs / weakening assertions.

---

## 6. Verification & Review Gate Standards

Before declaring any wave complete, run and record honest evidence under `.state/reports/phase-a/` (or `phase-2/`):
- TypeScript build & typecheck (`npm run typecheck` / build).
- Full unit + integration test suites, including expanded `portability-guard.test.ts` (asserting zero NepoLive hardcodings or laptop-specific paths in core packages).
- Live free-model capability + forced structured verdict probe (confirming `$0` pricing enforcement and failover behavior on simulated `429`/`503`/timeout).
- Real local exercise of every added/modified engine or adapter (never "cloned = integrated").
- Update `docs/IMPLEMENTATION.md` with honest results, limitations, and exact paths to evidence, then **stop for owner review** before starting the next wave.
