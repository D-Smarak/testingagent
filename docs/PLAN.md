# TestingAgent — Active Plan & Owner Decisions

Last updated: **2026-11-22** on `feat/phase-a-nepolive`.

This file is the single source of truth for active product direction, locked NepoLive business rules, and upcoming milestones. Older planning/handoff drafts were removed to keep agent context clean (preserved in Git history).

---

## 1. Product North Star & Operating Principles

1. **Full-stack autonomous QA + developer partner:** Replace manual repetitive QA and give developers grounded, reproducible bugs with verified code citations, backend logs, screenshots, and replay tests.
2. **Dashboard-first, terminal-optional:** Everything must be usable from the TestingAgent dashboard (`http://127.0.0.1:18401`) by **both engineers and non-technical teammates** — starting/stopping/replaying tests, configuring projects/schedules/models/devices/rules, viewing analytics and replays, reviewing BRD traceability, and managing findings/tests/decisions through a **Kanban-like workflow**. CLI and coding-agent entry points remain supported alongside the UI.
3. **Physical-device priority (emulator for dev only):** Team QA will run primarily on **real physical Android devices**. Local `ta-*` AVDs (1 at a time, 6 GiB boot guard) are used during current system development. Every mobile capability (observation, typing, permissions, exploration, replay, profiling) must work identically on physical devices and emulators without breaking physical phone safety.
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
- Implement `mobile-explore` (`packages/worker/src/engines/flutter/explore.ts`):
  - **Screen-graph explorer** (DroidBot/Ape abstract state hashing + unvisited frontier),
  - **`fast-check` seeded stateful walker** (edge inputs, Nepali Unicode, double-taps, rapid Back, shrinking),
  - **AI-assisted explorer** (`codex:gpt-6-luna` / free gateway for goals, forms, and stalled-coverage recovery),
  - **Independent backend/DB/Mailpit/log/BRD oracles** + plain-English Owner Decision Card emitter.
- Run a controlled **3-arm pilot** (Rule-based vs. `fast-check` Random vs. AI-assisted) on `ta-small-phone` (6 GiB guard, identical DB/MinIO restores, identical time budget):
  - Measure: unique abstract screens, `TA_ROUTE` coverage of the 207 router constructors, correlated API ops reached of 1,081, confirmed unique defects & precision, zero false passes, 3/3 replayability rate, actions/min, host RAM headroom, and model calls/spend (`$0` API spend).
- Verify the winning pipeline on an authorized **physical Android device** once available for team handoff.

### M3 — Test Promotion Pipeline, Native Permissions & Profiling
- Automatic trace minimization/shrinking → deterministic YAML & Flutter `integration_test` export → 3/3 restore verification → quarantine approval flow.
- Live trial of `Patrol` (native OS permission dialogs, WebViews, notifications on AVD + physical device) and `Perfetto` (deep frame/jank timelines alongside `android-profile`), graduating only via the 5-line `docs/RADAR.md` gate.

### M4 — Dashboard Control Center (Terminal-Optional QA Platform)
Upgrade `apps/dashboard` so engineers and non-technical users can operate the entire QA lifecycle without touching the terminal:
- **Kanban Workflow Board:** Unified columns (`Needs Decision` → `Triage / Confirmed` → `In Fix / Verifying` → `Resolved / Promoted`) handling incidents, quarantined generated tests, and plain-English Owner Decision Cards.
- **BRD Traceability View:** Interactive mapping from every locked BRD rule (`UM-*`, `EC-*`, messaging, VIP, UX) to approved tests, latest pass/fail runs, screenshots, correlated logs, and open bugs.
- **Full Run & Config Control:** Launch/cancel/replay any engine, investigation, or exploration; edit schedules, project targets, BRD rules, model pools, budgets, and per-device grants directly in the UI.
- **Analytics & Replay Inspector:** Coverage trends (routes, screens, API ops), performance timelines (frame p95, PSS, cold start), defect precision/dismissal analytics, and step-by-step visual run replays.

---

## 5. Reference Research & Key Code Leads
- Mobile research sources: Mobilerun (`droidrun/mobilerun`), `fast-check` (`dubzzz/fast-check`), LeanCode Patrol (`leancodepl/patrol`) & Marionette (`leancodepl/marionette_mcp`), LLMDroid (`arXiv:2506.05079`), Kea/Kea2 (`ecnusse/Kea2`), DroidBot (`honeynet/droidbot`), Ape (`tianxiaogu/ape`), AutoDroid (`MobileLLM/AutoDroid`), Midscene (`web-infra-dev/midscene`), AndroidWorld (`arXiv:2405.14573`), Flutter `integration_test` / `meetsGuideline`, Google ATF, Perfetto.
- Open NepoLive source leads recorded in `.state/reports/phase-a/overnight/` for live mobile verification:
  - VAT discount base (`cart/views.py:1004–1009`) and static label (`checkout_order_summary.dart:104`).
  - 2-step vs. 3-step checkout (`checkout_step.dart:1–27` vs. `Design/Checkout.md:47`).
  - Empty email OTP resend handler (`sign_in_otp_verification.dart:224`), phone password length-only gate (`sign_up_with_phone.dart:238`), ASCII-only email regex (`string_extension.dart:6`), Devanagari digit parsing.
  - Message status downgrade on delayed `sent` echo (`chat_room_provider.dart:1414–1425`).
  - Profile-footer vs. legacy Home reel comment hit target (`threaded_tiktok_video_view.dart:751–758` vs. `tiktok_video_view.dart:287–305`).
  - Live-chat teardown failure (1 of 36 committed widget tests) and invitation 404 retry storm (A3).
