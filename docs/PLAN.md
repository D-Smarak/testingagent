# TestingAgent — Active Plan & Owner Decisions

Last updated: **2026-11-25** on `feat/phase-a-nepolive`.

This file is the single source of truth for active product direction, locked NepoLive business rules, and upcoming milestones. The multi-machine fleet rollout (Phase B: Contabo, Mac mini, GCP) is planned separately in [`docs/fleet/WORKFLOW.md`](fleet/WORKFLOW.md). Older planning/handoff drafts were removed to keep agent context clean (preserved in Git history).

---

## 1. Product North Star & Operating Principles

1. **Full-stack autonomous QA + developer partner:** Replace manual repetitive QA and give developers grounded, reproducible bugs with verified code citations, backend logs, screenshots, and replay tests.
2. **Dashboard-first, terminal-optional:** Everything must be usable from the TestingAgent dashboard (`http://127.0.0.1:18401`) by **both engineers and non-technical teammates** — starting/stopping/replaying tests, configuring projects/schedules/models/devices/rules, viewing analytics and replays, reviewing BRD traceability, and managing findings/tests/decisions through a **Kanban-like workflow**. CLI and coding-agent entry points remain supported alongside the UI.
3. **Physical-device priority (emulator for dev only):** Team QA will run primarily on **real physical Android devices**. Local `ta-*` AVDs (1 at a time by default, more on the Mac when RAM allows, D-36; 2 GiB boot guard, D-33) are used during current system development. Every mobile capability (observation, typing, permissions, exploration, replay, profiling) must work identically on physical devices and emulators without breaking physical phone safety.
4. **Open-source backbone + thin custom glue:** Prefer proven open-source tools, plugins, and spec sheets over redundant custom builds. Because TestingAgent is strictly internal, evaluate tools on **engineering quality, real-device safety, and live proof** (`docs/RADAR.md`), not license restrictions alone. Build in-house only the differentiating orchestration layer (full-stack backend/BRD oracles, screen-graph + `fast-check` + AI loop, quarantine/promotion, and dashboard workflow).
5. **Independent oracles (never let an explorer grade itself):** An explorer's UI claim never closes or passes a check on its own (an early exploratory branch falsely reported Welcome as Home). Every outcome is verified independently against backend APIs/DB, Mailpit, WebSocket state, correlated logs (`X-TestingAgent-Run`), Flutter error/frame/accessibility checks, and approved BRD rules.
6. **App-agnostic core, continuous improvement:** Keep NepoLive specifics strictly under `targets/nepolive/` (enforced by `tests/unit/portability-guard.test.ts`). Adapt plans cleanly when better tools or patterns emerge, always gated by live proof.

---

## 2. Locked NepoLive Business Rules & Product Decisions (Owner Approved, 2026-11-22)

These rules govern NepoLive acceptance checks and exploration oracles.

1. **Document precedence:** **Owner's latest decisions > Master BRD (`nepolive-infra/BRD/00_MASTER_BRD.md`) > Derived audits & `Design/*.md`.**
2. **VAT & E-commerce (Nepal VAT Act, 2052, Sec. 12(3) + BRD `EC-05`, `EC-07`, `EC-08`, `EC-10`):**
   - Commercial discounts are subtracted *before* applying 13% VAT (e.g., `Rs. 100 → Rs. 80` yields **Rs. 10.40 VAT**, not Rs. 13.00). Taxing `original_price` (`NepoLiveServer/apps/Ecommerce/submodules/cart/views.py:1004–1009`) is a defect.
   - Non-VAT-registered vendors / exempt goods must not charge or display 13% VAT. The hard-coded `VAT (13%)` label (`Nepolive-Flutter/lib/features/ecom/cart/views/widgets/checkout/checkout_order_summary.dart:104`) is a defect.
   - Stock validation (`EC-05`), checkout idempotency (`EC-07`), and immutable checkout snapshots (`EC-08`) must be verified against backend state.
3. **Checkout flow:** **3-step checkout** (*Shipping Address → Delivery/Payment Selection → Confirm Order*), matching `nepolive-infra/Design/Checkout.md:47`. The active 2-step Flutter enum (`checkout_step.dart:1–27`, with `paymentMethod` commented out) is a gap to flag/verify.
4. **Authentication & Input (`UM-01`, `UM-F01`):**
   - **Email OTP resend:** Required (60 s cooldown). Empty `_handleResendOTP() {}` (`sign_in_otp_verification.dart:224`) is a source lead to verify live.
   - **Password policy:** Enforce **all** rules — at least 8 characters plus uppercase, lowercase, digit, and special character (`sign_up_with_phone.dart:238` currently checks length ≥ 8 only).
   - **Nepali numerals (`०–९`):** Must be accepted in phone, age, and OTP fields (Dart `int.tryParse` currently rejects them).
   - **Onboarding location:** Skippable; must not act as a dead-end blocking app entry.
5. **VIP (`UM-09`):** Follow the **exact permission labels written on NepoLive's frontend VIP screens strictly** as the source of truth for tier entitlements; verify single active tier, renewal/upgrade transitions, and lower-tier refusal against backend state.
6. **Private messaging:** Monotonic delivery status (`sent → delivered → read`); a delayed `sent` echo must never downgrade `delivered` or clear `read` (`chat_room_provider.dart:1414–1425`).
7. **UX & performance:** Follow standard UX and user adaptability guidelines (Material 3 / WCAG AA: ≥ 48×48 logical px touch targets, 4.5:1 normal / 3:1 large text contrast, labeled tap targets, no keyboard occlusion, responsive startup, smooth frame pacing — baselined separately on physical devices vs. guest-GPU AVDs).
8. **Missing or ambiguous rules:** Never guess or file a speculative bug. Emit a **plain, non-technical English Owner Decision Card** (screen, minimal steps, screenshot, API observation, conflicting/silent BRD citation, and 2–3 clear choices) for review in the dashboard/report. Once answered, the choice becomes a permanent rule.

---

## 3. Approved Mobile Tooling & Architecture (Physical + AVD Parity)

- **Device transport (`DeviceBroker`):**
  - Keep strict package allowlist + per-device grant + foreground checks on every device.
  - Approved additions: package-scoped ASCII `input text` and package-scoped `pm grant` / `pm revoke`.
- **Flutter in-app visibility & Unicode (works identically on physical devices and AVDs, zero extra helper APKs):**
  - Extend TestingAgent's SHA-256-pinned dev build overlay with `TA_ROUTE` route logging and Flutter-native widget/semantics inspection + Unicode `enterText` (evaluating LeanCode `marionette_flutter` first to avoid redundant custom code, or a minimal loopback Dart hook if offline caching favors it).
- **Deterministic fuzzing & shrinking:** Adopt `fast-check` (MIT) in the TypeScript worker for seeded stateful command walks (`fc.commands`), realistic edge-case variations, and automatic minimal-repro shrinking.
- **In-process Flutter replay & accessibility:** Adopt Flutter's built-in `integration_test` + `meetsGuideline` (`androidTapTargetGuideline`, `labeledTapTargetGuideline`, `textContrastGuideline`) + `watchPerformance`.
- **Native permission dialogs & system surfaces:** Start with package-scoped `pm grant` / `pm revoke` state matrices; evaluate **Patrol** (`<package>.test` instrumentation, works on both physical phones and AVDs) for OS runtime permission dialogs, WebViews, and notifications.
- **Exploration AI models:** `codex:gpt-6-luna` (sandboxed) + free gateway pools (`aistudio/` Gemini Flash/Flash-Lite, OpenRouter failover). Follow the LLMDroid / AutoDroid pattern: let the screen graph and `fast-check` drive coverage systematically, and invoke AI for semantic goals, form data, unsticking, and visual UX critique.
- **Test quarantine & promotion:** Every discovered journey or shrunk bug repro compiles into a deterministic replay test (extended `mobile-flow` YAML and/or Flutter Dart test), must verify **3/3 consistently on a fresh local restore with 0 LLM calls**, and lands in a **quarantine queue** for owner approval before promotion to `targets/nepolive/flutter/flows/`.

---

## 4. Active Milestones

### M1 — Mobile Foundations & Repeatable Local Fixtures
*Status 2026-11-22: implemented and live-verified on `ta-small-phone`; awaiting owner review. Open items: physical-phone proof, Claude probe (owner `claude setup-token` step), three legacy serial-keyed phone incidents (see `docs/IMPLEMENTATION.md`).*
- Fix the two open A3 backlog defects (`deviceProfile` derived from AVD/device profile instead of serial hash; passing `control-visibility` assertions so incidents auto-close).
- Add approved `DeviceBroker` primitives: package-scoped ASCII `input text` and `pm grant`/`pm revoke`.
- Enable `codex:gpt-6-luna` for the `exploration` role (keeping the bubblewrap sandbox).
- Add SHA-256-pinned `TA_ROUTE` logging + Flutter semantics/Unicode bridge (`marionette_flutter` trial or minimal overlay hook) — verified to work without emulator-only dependencies.
- Build a deterministic `nepolive-ta` DB + MinIO seed and snapshot/restore script (synthetic buyer/peer accounts, VAT-registered & unregistered products with discounts and stock, address, VIP tiers, and a local playable MP4 reel).

### M2 — `mobile-explore` Engine & Measurable 3-Arm Pilot
*Status 2026-11-24: implemented and live-verified via 3-arm pilot + post-gap-fix run on `ta-small-phone` (0 false passes, \$0 API spend, 3/3 deterministic replayability after M2 gap fixes); **awaiting owner review**. Open item: physical Android phone handoff verification when a phone is attached (see `docs/IMPLEMENTATION.md` and `.state/reports/phase-a/M2/`).*
- Implement `mobile-explore` (`packages/worker/src/engines/flutter/explore.ts`):
  - **Screen-graph explorer** (DroidBot/Ape abstract state hashing + unvisited frontier),
  - **`fast-check` seeded stateful walker** (edge inputs, Nepali Unicode, double-taps, rapid Back, shrinking),
  - **AI-assisted explorer** (`codex:gpt-6-luna` / free gateway for goals, forms, multi-step mini-plans, and stalled-coverage recovery),
  - **Independent backend/DB/Mailpit/log/BRD oracles** + automated 2xx polling-storm / slow-API / accessibility audit + plain-English Owner Decision Card emitter.
- Run a controlled **3-arm pilot** (Rule-based vs. `fast-check` Random vs. AI-assisted) on `ta-small-phone` (6 GiB guard, identical DB/MinIO restores, identical time budget):
  - Measure: unique abstract screens, `TA_ROUTE` coverage of the 213 router constructors, correlated API ops reached of 1,142, confirmed unique defects & precision, zero false passes, 3/3 replayability rate, actions/min, host RAM headroom, and model calls/spend (`$0` API spend).
- Verify the winning pipeline on an authorized **physical Android device** once available for team handoff.

### M3 — Test Promotion Pipeline, Native Permissions & Profiling
*Status 2026-11-24: implemented and live-verified on `ta-small-phone` (3/3 fresh-restore replay verified in Postgres, Dart `integration_test` export with `meetsGuideline`+`watchPerformance`, `android-profile` physical-device parity + `gfxinfo`/Perfetto detection, Patrol fail-closed adapter & live readiness verdict); **awaiting owner review**. Open item: physical-phone verification, dev APK rebuild for updated bridge SHA-256 `3a94d766…`, and owner review before promoting quarantined tests.*
- Automatic trace minimization/shrinking → deterministic YAML & Flutter `integration_test` export → 3/3 restore verification → quarantine approval flow (`0007_m3_m4_m5_qa_platform.sql`, `/api/v1/quarantine/*`).
- Live trial of `Patrol` (native OS permission dialogs, WebViews, notifications on AVD + physical device) and `Perfetto` (deep frame/jank timelines alongside `android-profile`), graduating only via the 5-line `docs/RADAR.md` gate.

### M4 — Dashboard Control Center (Terminal-Optional QA Platform)
*Status 2026-11-24: implemented, built, and live-verified at `http://127.0.0.1:18401` (`Kanban`, `BRD`, upgraded `Coverage` + sweep launcher, `Analytics` + Handoff exporter, `ReplayInspector`, terminal-optional `Runs` launcher); **awaiting owner review**.*
Upgrade `apps/dashboard` so engineers and non-technical users can operate the entire QA lifecycle without touching the terminal:
- **Kanban Workflow Board:** Unified columns (`Needs Decision` → `Triage / Confirmed` → `In Fix / Verifying` → `Resolved / Promoted`) handling incidents, quarantined generated tests, and plain-English Owner Decision Cards.
- **BRD Traceability View:** Interactive mapping from every locked BRD rule (`UM-*`, `EC-*`, messaging, VIP, UX) to approved tests, latest pass/fail runs, screenshots, correlated logs, and open bugs.
- **Full Run & Config Control:** Launch/cancel/replay any engine, investigation, or exploration; edit schedules, project targets, BRD rules, model pools, budgets, and per-device grants directly in the UI.
- **Analytics & Replay Inspector:** Coverage trends (routes, screens, API ops), performance timelines (frame p95, PSS, cold start), defect precision/dismissal analytics, and step-by-step visual run replays.

### M5 — Autonomous Full-Coverage Orchestration & Coding-Agent Handoff Gate
*Status 2026-11-24: implemented and live-verified (`1,142/1,142` = 100% live API ops reaching app with 0 nginx 502s and 27 real Django 500s in job `2077d0f0`; `181/213` = 84.98% clean/redirected Flutter routes across 210 swept live GoRouter paths, excluding 29 error/`requires-extra` routes; `34/48` = 70.83% admin web routes; unified Postgres Coverage Ledger + Gap-Targeted Sweep API + Automated Coding-Agent Handoff Report exporter); **awaiting owner review**.*
- Full-catalog `api-coverage` engine (`packages/worker/src/engines/api/coverage.ts`) executing 100% of live OpenAPI operations across primary and service schemas safely with destructive-op guards and zero false passes.
- Unified Coverage Ledger (`catalog_coverage` + `GET /api/v1/projects/:name/coverage/ledger` + `POST /api/v1/projects/:name/coverage/sweep`) uniting Flutter routes, live API operations, and Web routes.
- Automated deduplicated coding-agent handoff report generator (`GET /api/v1/projects/:name/handoff-report`) exporting confirmed bugs, Decision Cards, and coverage ledgers directly for target coding agents.

### M6 — Deep Flutter UI/UX, Vision & Check-and-Balance Exploration
*Status 2026-11-25: implemented across Phases 6A–6C and live-verified on `nepolive-ta` (`m6-rich-seed`) + `ta-small-phone` (`flutter-build` `04d10b46`, `mobile-explore` `d8b85342` with 49 `uiHealth` snapshots + 12 adaptability routes + 12 defects, auto-chained live Android Vision `ux-review` v3 `57719e4d` with 8/8 conclusive & 6 confirmed findings at \$0 spend, live N9 free-diamond P0 confirmation; 161/161 unit + 110/110 isolated integration tests passing); **awaiting owner review**. Open item: physical Android phone verification once a phone is attached.*
- **Phase 6A:** In-app Flutter `ext.testingagent.uiHealth` + `ext.testingagent.setDisplayOverrides` (`TestingAgentDisplayHost`), Silent API Failure Detector, live `android` Vision UX Review v3 (`UX_RUBRIC_VERSION = 3`, `details.capturedScreens` mapping, `autoUxReview` chaining gated by `models` breaker), Set-of-Mark visual stall recovery (`imaging-child.ts`), and `m6-rich-seed` fixtures (diamond packages, wallets, streamer, multi-status orders, collections, notifications).
- **Phase 6B:** Goal-driven Mission Mode (`explore-missions.ts`) with parent→child `entryRecipes`, 3-way UI↔Backend API↔Persistence (`cold-relaunch`/`pull-to-refresh`) check-and-balance oracles, 6 NepoLive missions, and Dashboard `Runs` launcher + `ReplayInspector` **UI Health & Check-and-Balance** tab.
- **Phase 6C:** Rich gestures (`swipe-left`/`right`, top-edge-guarded `pull-to-refresh`, `long-press`, `ime-submit`) with narrow physical-device-safe `DeviceBroker` allowlist (`KEYCODE_SEARCH`, swipe durations `350`/`650`/`750`), app-scoped `adaptabilityPass` (`1.3×` text scale + Dark Mode), and opt-in loopback Toxiproxy `fault-ux.ts` resilience pass.


### M7 — SkillTree Knowledge, System One in Engines, Harness² Tutor, Persona × AVD Display & iOS Seam
*Status 2026-11-25: implemented and live-verified (`explabs/clef` 10/10 golden-decision at 0 output tokens; diagnose and explore A/Bs on `ta-small-phone`; AVD display apply/restore proven; Harness² tutor end to end; 167/167 unit + 110/110 integration); **awaiting owner review**. Token-saving bars were partly missed. Details and misses: `docs/IMPLEMENTATION.md` M7 and `.state/reports/phase-a/M7/`.*
- Target SkillTree (`targets/<app>/skills/*.md`) + Hermes memory in `mobile-explore`, `diagnose` and `ux-review`, with CI hygiene guard and Dashboard pruning.
- System One placements (shadow by default, fail-closed fallback), with act mode only after ≥ 90% shadow agreement over ≥ 30 decisions plus owner approval.
- Offline Harness² tutor (`prompt-tune` engine + `scripts/harness2/`), with guardrails and oracles hash-locked and human-reviewed promotion only.
- Persona × AVD-only display matrix (skipped on physical phones); producer-neutral iOS artifact contract + verifier.

### M8 — Deterministic Trust Pyramid (AST Guardrails, Feature Maps, Statecharts, Temporal Invariants & Formal Models)
*Status 2026-11-25: implemented across Phases 8A–8E and live-verified at `http://127.0.0.1:18401` (`npm run lint:arch` 227/227 files 0 violations; 178/178 unit + 112/112 isolated integration tests; live `/knowledge` 8 Feature Map entries & 0 skill drift; live `/replay` 14-node/47-edge Feature-annotated Statechart on real M6 job `d8b85342`; 19/19 doctor healthy; 0 Gitleaks leaks; \$0 API spend); **awaiting owner review**. Evidence: `.state/reports/phase-a/M8/`.*
- **Phase 8A — AST Architecture & Boundary Guardrails (`scripts/arch-guard.ts`, `tests/unit/architecture-guard.test.ts`, `npm run lint:arch`):** Zero-dependency TypeScript Compiler API AST linter enforcing cross-package import boundaries (`contracts` / `dashboard` / `coordinator` / `worker`), single-chokepoint `adb` (`DeviceBroker` only), no `eval`/`new Function`, no `dangerouslySetInnerHTML`, no `.secrets`/`.env` direct reads, no cloud-helper leaks, and deterministic non-sleep unit tests — each with an actionable root-cause remediation message.
- **Phase 8B — Declarative Feature Map & CI Skill/Catalog Drift Guard (`packages/contracts/src/feature-map.ts`, `targets/nepolive/project.json`):** User-facing Feature Map linking human feature names to routes, backing API prefixes, key UI controls, BRD rules, and missions; deterministic CI drift validator catching stale/typo route or API prefixes in `targets/<app>/skills/*.md`; Feature Map context in `mobile-explore` user prompts and Dashboard `KnowledgePanel`.
- **Phase 8C — Visual Statechart Engine & Dashboard Statechart View (`packages/contracts/src/statechart.ts`, `apps/dashboard/src/views/StatechartPanel.tsx`):** Serialize `ScreenGraph` transitions + dead controls in `mobile-explore`, construct route/state-level statecharts (with fallback for historical traces) + sanitized Mermaid `stateDiagram-v2` export, and render an interactive offline SVG Statechart in `ReplayInspector` (click node/edge to scrub to step & screenshot).
- **Phase 8D — Bombadil-Style Temporal UI Invariants (`packages/contracts/src/temporal-invariants.ts`):** Declarative safety and bounded-liveness properties (`no-infinite-spinner`, `no-foreground-escape`, `no-silent-error-swallow`, `no-navigation-trap`, `no-raw-error-leak`, and configurable `no-status-regression`) evaluated across `mobile-explore` traces and live mid-walk in `fast-check` with minimal-prefix shrinking.
- **Phase 8E — Formal Specifications & Exhaustive Model Checking (`specs/formal/*.tla`, `tests/unit/formal-model-check.test.ts`):** TLA+ specifications for TestingAgent's own coordinator job-lease/fencing/incident-auto-closure/quarantine-promotion lifecycle and NepoLive's two-peer monotonic private-messaging protocol, paired with a deterministic exhaustive BFS state-space model checker in CI that verifies safety invariants and confirms planted historical bugs produce minimal counterexamples.

### M9 — Momentic-Class Workflow, Sub-300ms Protocols, Self-Improving Outcome Harness & Verification Studio
*Status 2026-11-26: implemented across Phases 9A–9F and live-measured (dispatch p50 1,552 → 11.7 ms; dashboard lag 5,536 → 9.9 ms; full explore observe 5,454 → 434 ms, 159 ms with the ADB socket transport; warm locator 100% hit at 10 ms web / 18 ms Flutter with in-run drift healing; ta-bench Suite B recall 1/6 → 5/6 at 100% precision with 3/3 clean-room reproduction; 32 A/B trials in `experiment_runs` incl. 18 honest rejections/pivots; \$0 spend); **awaiting owner review**. Open: physical-phone proofs, Flutter mutated-label drift A/B, parallel web exploration tabs, 4 Harness² candidate_ready cards. Evidence: `.state/reports/phase-a/M9/m9-summary.md`.*
- **Phase 9A — Fast Communication Protocols & Hot Interactive Sessions:** Postgres `LISTEN/NOTIFY` + worker lease long-poll (`<80 ms` dispatch), Coordinator→Dashboard/CLI SSE stream (`GET /api/v1/events/stream`, `<150 ms` UI updates), batched Flutter VM RPC (`ext.testingagent.stepSnapshot`, `<300 ms` observe), A/B-tested persistent ADB server socket transport (`adb-socket.ts` strictly behind `DeviceBroker`), and warm lease-guarded interactive browser/mobile sessions.
- **Phase 9B — Intent-Weighted Multi-Signal Locator Cache & 3-Layer Anti-Flake Engine (`0008_m9_momentic_parity_and_self_improve.sql`):** Post-reasoning causal attribute weights + alternative-target collision guard (`>=95%` cache hit, `<250 ms` cached resolution on Web + Flutter, 0 LLM calls, branch fallback, conditional `aiAction` branches), Smart Settle Wait, ephemeral blocker recovery via `execution_memory`, and 3-way AI failure classifier (`app-bug` / `test-drift-healable` with reviewable Kanban diff / `env-flake`).
- **Phase 9C — Outbound Coding-Agent Verification MCP (`testingagent mcp`), Flow Modules & `SKILL.md` Bundles:** Full-stack developer MCP (`ta_session_start/stop`, `ta_locate_elements`, `ta_preview_step`, `ta_assert_oracle`, `ta_splice_flow`, `ta_verify_change`, `ta_get_open_bugs`, `ta_reproduce_incident`), reusable `*.module.yaml` / `softAssert` / `aiAction`, and `testingagent skills --target claude-code|cursor|codex|antigravity`.
- **Phase 9D — Self-Improving Outcome Harness (`Harness² v2`), Clean-Room Reproducer Gate & Cooperative Leases:** Automatic fresh-restore Clean-Room Reproducer Gate before confirmed Kanban incidents (`>=90%` precision target, unreproducible anomalies routed to `flake_telemetry`); closed-loop Harness² v2 outcome corpus & autonomous *Diagnose → Propose Orthogonal Hypothesis → Offline Golden+Corpus Gate → Live A/B → Pareto Keep/Pivot* loop across tunable non-safety components (`explorer-guidance`, `locator-weights`, `compaction`, `target-skills`, `memory-distillation`) with all guardrails/oracles SHA-256 locked; shared (`using`) vs. exclusive (`modifying`) cooperative `resource_leases` verified in TLA+ (`CoordinatorLifecycle.tla`).
- **Phase 9E — Competitive Full-Stack & Mobile Benchmark (`ta-bench`) & Quickstart (`testingagent init --quick`):** Reproducible benchmark suite across NepoLive + >=1 external OSS web/API fixture measuring Recall, Precision, 3/3 Reproducibility, Step Latency, Locator Hit Rate, Root-Cause Citation Accuracy, and Cost/Bug, plus `<5 min` v2 target scaffolding.
- **Phase 9F — Dashboard Verification Studio Overhaul (`apps/dashboard`):** Offline-safe Tailwind + `lucide-react` dark/light redesign, collapsible 4-workspace sidebar (*Command Center*, *Verify*, *Triage*, *System*) + `Cmd+K` palette, live SSE Command Center, video-like Replay Studio with tap-coordinate overlays + synchronized 3-pane oracle/cache/Statechart inspector, drag-and-drop Kanban with slide-over drawers & heal/experiment approval cards, and responsive SVG analytics charts.
---

## 5. SkillTree, Hermes Memory, Personas, System One & Temporary iOS Build Checklist

Approved 2026-11-24 to lower token spend, increase exploration depth, and enable temporary iOS `.ipa` builds without adopting heavyweight third-party agent runtimes:

### SkillTree Workflow Integration Checklist (Token Efficiency & Progressive Disclosure)
- [x] **Route-scoped target memory slicing:** `captureTargetMemorySnapshot()` + `sliceTargetMemory()` load only `## Global` + current-route sections (`<= 1,200` chars) once per run (Hermes frozen-snapshot pattern protecting LLM prefix caches).
- [x] **Screen-relevant BRD oracle injection:** `mobile-explore` injects only BRD rules matching `cur.route` instead of dumping full manifests.
- [x] **0-LLM deterministic skill crystallization:** M3 shrinks and exports discovered mobile journeys into YAML + Flutter `integration_test` Dart replays gated by 3/3 fresh-restore verification.
- [x] **Closed-loop Hermes memory reflection (0 LLM tokens):** `memory-reflect.ts` distills dead controls, runtime exceptions, API polling/retry storms, a11y hotspots, and Decision Cards into `memory-reflection.md` and non-destructively updates `## Learned (Auto-Distilled)` in `targets/<app>/MEMORY.md` (secret-redacted + prompt-injection sanitized).
- [x] **System One decision gateway (`explabs/clef`, `/v1/systemone`):** Native `noul`/`choice`/`score` decision endpoint wired fail-closed under our free `explabs` allowance (0 output tokens) for fast triage/classification without chat prose overhead.
- [x] **Hierarchical `targets/<app>/skills/` tree (M7):** Split complex target playbooks (auth, e-commerce, chat, live, VIP) into small on-demand `SKILL.md` branches loaded by surface + route prefix for `mobile-explore`, `diagnose`, and `ux-review`.
- [x] **Pre-LLM context compaction (M7; logs −45% in diagnose, explore candidates unchanged on current screens):** Prune unchanged/off-screen semantics nodes and deduplicate repeated container log frames before sending evidence to `diagnose` and `ux-review`.
- [x] **Skill & memory hygiene audit (M7, `tests/unit/target-knowledge-hygiene.test.ts`):** Enforce automated token-budget caps, secret redaction, and prompt-injection checks in CI across every `targets/*/MEMORY.md` and `targets/*/skills/*.md`.
- [x] **Offline Harness² (`arXiv:2610.14224`) prompt/playbook tutor (M7; explorer guidance only, corpus still small):** Run offline *Propose → Probe → Compose* prompt tuning strictly on non-safety exploration/UX/diagnosis templates graded against the frozen golden suite (`tests/golden/cases.json`) and 3-arm mobile pilot — keeping policy, taint, and assertion guardrails human-locked.

### User Personas (`mobile-agent-testers` Pattern)
- [x] 5 app-agnostic personas (`default`, `first-time-user`, `unicode-a11y`, `impatient-buyer`, `edge-input`) wired across contracts, `mobile-explore` AI planner, persona-weighted `fast-check` command/input distributions, and the Dashboard `Runs` launcher.
- [x] (M7) Optional AVD-only persona display matrix (e.g., `200%` font scale / dark mode on `ta-*` AVDs only — strictly forbidden on physical team phones).

### Temporary Remote iOS Builds (Codemagic → Retire on Mac Mini Arrival)
- [x] Minimal decoupled helper (`scripts/ios-codemagic.mjs`: `apps`, `trigger`, `status`, `download`) + `targets/nepolive/flutter/codemagic.yaml.example`; token stored strictly in OpenBao (`providers/codemagic`) / `.secrets/codemagic.key` (zero Git secrets).
- [ ] **Retirement trigger:** Remove `scripts/ios-codemagic.mjs` and `providers/codemagic` once the local Mac mini iOS build/test host is online. M7 seam: the Mac mini writes the same `producer: "local-mac"` manifest (`packages/contracts/src/ios-build.ts`) and must pass `scripts/ios-build-verify.ts`.

---

## 6. Reference Research & Key Code Leads
- Mobile research sources: Mobilerun (`droidrun/mobilerun`), `fast-check` (`dubzzz/fast-check`), LeanCode Patrol (`leancodepl/patrol`) & Marionette (`leancodepl/marionette_mcp`), LLMDroid (`arXiv:2506.05079`), Kea/Kea2 (`ecnusse/Kea2`), DroidBot (`honeynet/droidbot`), Ape (`tianxiaogu/ape`), AutoDroid (`MobileLLM/AutoDroid`), Midscene (`web-infra-dev/midscene`), AndroidWorld (`arXiv:2405.14573`), Flutter `integration_test` / `meetsGuideline`, Google ATF, Perfetto.
- Open NepoLive source leads recorded in `.state/reports/phase-a/overnight/` for live mobile verification:
  - VAT discount base (`cart/views.py:1004–1009`) and static label (`checkout_order_summary.dart:104`).
  - 2-step vs. 3-step checkout (`checkout_step.dart:1–27` vs. `Design/Checkout.md:47`).
  - Empty email OTP resend handler (`sign_in_otp_verification.dart:224`), phone password length-only gate (`sign_up_with_phone.dart:238`), ASCII-only email regex (`string_extension.dart:6`), Devanagari digit parsing.
  - Message status downgrade on delayed `sent` echo (`chat_room_provider.dart:1414–1425`).
  - Profile-footer vs. legacy Home reel comment hit target (`threaded_tiktok_video_view.dart:751–758` vs. `tiktok_video_view.dart:287–305`).
  - Live-chat teardown failure (1 of 36 committed widget tests) and invitation 404 retry storm (A3).
