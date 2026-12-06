# W10 — Exploration intelligence (plan for `contabo`)

- **Status:** proposed, 2026-11-29. Written by a helper session on the Fedora workstation at the owner's request. The lead (`contabo`) adopts it, owns it from then on, and may move or correct it.
- **Handoff:** `docs/fleet/handoffs/20261129-1015-fedora-lab-to-contabo-w10-exploration-intelligence.md`.
- **Written against:** `master` `167df80`. File names and line numbers were checked at that commit. Where this plan disagrees with `DECISIONS.md`, `CONTRACTS.md` or `PROTOCOL.md`, those documents win.
- **Who does what:** this session only planned and changed no code. `contabo` builds the wave, with subagents (D-25). The site that has devices runs the proof packets.

## 1. The owner's request

Owner's words to the Fedora session, 2026-11-29, verbatim:

> Increase the routes, and exapand the ranking levels. Enable multi-device communication and such. Enable more bug capturing. Turn the exploration with automation.m Increase the human behaviour with more realism cases, tuned periodically for increments. Enable reward method for every cases, from caputuring screenshots, finding bugs, and running more mintues and increment in exploration cases to manipulatively increase the intelligence. Think with you intelligence too without relying on my instruction. Yours is to plan and contabo agent will work on it continously with extended subagents to finish in one go, withour being lazy, and following the goals and hard mature completion threshold. Export the plan in sharable, push to git so another agnet can read on it.

## 2. Baseline

These numbers are the starting line. Every bar in section 6 is measured against them.

| Area | Today | Source |
|---|---|---|
| Routes reached by exploring | 7–10 of 213 per run, about 4% | `docs/fleet/sites/contabo/ENHANCEMENTS.md`; M2 pilot in `docs/IMPLEMENTATION.md` |
| Routes covered by direct navigation | 181 of 213; 25 need an argument object and fail | `docs/IMPLEMENTATION.md`, 2026-11-24 corrections |
| API operations seen while exploring | 22–29 of 1,142 per run | M2 pilot |
| Speed | 8–11 actions per minute; Android taps go through `adb shell input` | `packages/worker/src/engines/flutter/explore.ts:663-677` |
| Run length | NepoLive runs 5 minutes and 45 steps; hard caps are 30 minutes and 300 steps | `targets/nepolive/project.json`, `packages/contracts/src/mobile-explore.ts` |
| Memory between runs | The screen graph is rebuilt in every run; only action statistics persist, in a file per worker | `explore-graph.ts` (`ScreenGraph`), `explore-learn.ts` (`LearnStore`) |
| Ranking | One level: a bandit over actions, used only when the rule policy falls back. Its Android reward ignores API calls, app exits and time. | `explore.ts:1164-1184` |
| Proof that learning helps | One pair of iOS simulator runs (11, then 21 states) | `docs/fleet/sites/mac-lab/C6_COMPANION.md` |
| Human-like input | iOS explorer only | `packages/worker/src/ios/explore-ios.ts` |
| Multi-device | One device per job; no test coordinates two devices | `apps/coordinator/src/routes/workers.ts` (`device:` lease) |
| Bug capture | 2 of 10 known NepoLive bugs re-detected; 5 of 6 on a web fixture we wrote; the first Momentic comparison was 0 against 2 before fixes | `docs/IMPLEMENTATION.md`, M9 and 2026-11-27 |

## 3. How each ask is read

| The owner's words | What the plan does |
|---|---|
| Increase the routes | A permanent map of the app, and "return, then explore": each run starts at the edge of what is known instead of from the start (X2). |
| Expand the ranking levels | Three ladders. The explorer ranks at five levels instead of one (X3). Findings climb a six-step evidence ladder and get one score (X4). Realism has five levels (X6). |
| Multi-device communication | A scenario engine drives two or more devices as different users and checks what each one sees against the backend (X5). |
| More bug capturing | Twelve families of independent checks, each proven on planted defects (X4). |
| Turn the exploration with automation | Campaigns start on every new build and every night, and carry findings to the board with no manual step (X2). |
| More human realism, tuned periodically | A human input model on every platform, a catalogue of 28 realistic situations, and a tuning cycle (X6, X7). |
| Reward for every case | One reward ledger for coverage, screenshots, findings, minutes and missions. Minutes and screenshots pay only when they produce something new, because paying raw counts teaches idling and spam (X3). |
| Think with your own intelligence | Additions the owner did not ask for: a simulator and a fixture app so progress is measurable, a sealed bug bench, a "plain agent" comparison arm, and fixing the tool's own false signals first. |
| One go, hard mature threshold | Gate G10 with numeric bars (section 6) and the run rules (section 7). |

## 4. Design in one page

**Three proof tiers.** Every mechanism is proven on the cheapest tier first.
- **Tier S, simulator.** `ta-gym`: a seeded model of an app. Thousands of runs, used for statistics.
- **Tier F, fixture.** A small Flutter app we own, with planted defects, run headless on Contabo with the real explorer and the real in-app bridge.
- **Tier D, devices.** NepoLive on phones, an emulator and the iOS simulator, on a synthetic lane (`local` or `qa-clone`).

**Two stamps.** `contabo` has no devices, so "one go" has two finish lines.
- **G10-code:** every Tier S and Tier F bar met. `contabo` can reach this alone.
- **G10:** plus the Tier D bars, run by the site that has the devices, as one-command "proof packets".

**Terms.** A *cell* is one known screen state. A *recipe* is the shortest replayable path to a cell. A *slot* is one job of at most 30 minutes on one device. A *campaign* is a budgeted series of slots across devices. A *plant* is a defect placed in the fixture on purpose. A *decoy* looks like a defect but is specified behaviour.

**Rule that does not move.** The explorer never grades itself. Rewards and findings come only from independent observations: the route log, backend traffic, deterministic checks and the clean-room replay.

## 5. Workstreams

Task IDs use the new prefix `X`. "Done when" is the bar for that task; the wave's bars are in section 6. Appendices A–G hold the detail.

### X0 — Foundations (first, in the main session, before any parallel work)

| ID | Task | Reuse and files | Done when |
|---|---|---|---|
| X0.1 | Scorecard and frozen baseline arm | New `docs/fleet/W10_SCORECARD.md`, one row per G10 bar: bar, status (`not met`, `met`, `blocked`, `rejected`), evidence path, commit, date. Flag `explorer.profile: m9-baseline` keeps today's behaviour runnable. | Every bar listed as `not met`; the baseline arm runs with map, learning and realism off. |
| X0.2 | Fix false signals, since they would be rewarded as findings | List below. | A failing-first unit test per item, then the fix. |
| X0.3 | Seams for parallel work | New `explore-driver.ts` with `ExploreDriver`. The core loop takes five plug-ins with no-op defaults: driver, world graph, ranker, reward sink, human model. Checks register in a list. Android adapter wraps `DeviceBroker` and `FlutterBridge`; companion adapter serves iOS and headless; black-box adapter builds on `extractPlatformActions`. | `explore.ts` has no direct `adb` call (31 today); the loop runs against a fake driver in a unit test. Closes ENHANCEMENTS row 17. |
| X0.4 | Split `explore.ts` (2,302 lines) into core loop, Android setup, passes and report | Mechanical moves only. | Existing unit and integration tests pass unchanged. |
| X0.5 | Statistics for experiments | New `packages/contracts/src/experiment-stats.ts`. The locked `experiments.ts` is not edited. | Seeded bootstrap interval and `decideExperimentSamples()` unit-tested (Appendix G). |

X0.2 items, checked against `master` `167df80`:
- Still in the code: the fixed 8% screenshot crop (`explore.ts:170`); 10-digit clock values redacted as phone numbers (`packages/worker/src/shared/redact.ts:44-52`); the device profile reads the initial display density, not the active one (`packages/worker/src/android/device-profile.ts`); the bridge's health check does not detect Flutter's error screen (`targets/nepolive/flutter/testingagent_bridge.dart`).
- To verify, then fix if present: a run whose sign-in failed and saw no API traffic must be `blocked`, never `passed`, and must close no incident (`explore.ts:2235`); the adaptability pass must not jump to routes that need an argument object (`explore.ts:1244`); decision cards must carry the steps to their own screen; a screenshot must pair with the route it shows.

### X1 — Measurement backbone

| ID | Task | Reuse and files | Done when |
|---|---|---|---|
| X1.1 | `ta-gym` simulator | A pure TypeScript `ExploreDriver`. Five frozen app shapes with sha256, one shaped like NepoLive's 213 routes, with gated screens, dead controls, flaky transitions and planted defects. | 1,000 simulated steps per second; the baseline arm's route share is within a factor of 2 of the live baseline. |
| X1.2 | Fixture app and backend with sealed plants | `fixtures/ta-bench-mobile/` (Flutter, no mobile-only plugins, Android ID `internal.testingagent.pilot`, already allowlisted) and `fixtures/ta-bench-social/server.mjs`, after the pattern of `fixtures/ta-bench-shop/`. At least 40 routes; 36 plants in 12 classes, 12 of them reachable only under a realism case; 12 decoys; 8 cross-device plants. | Suites C and D in `scripts/ta-bench/manifest.json` with sha256, recorded before X4 and X5 start. |
| X1.3 | Headless runner and engine `fixture-explore` | Spike three ways: Flutter's test device, a Linux desktop build under a virtual display, an emulator if the host has `/dev/kvm`. The Flutter SDK install is a host change in the main session. A new engine needs an `ENGINE_POLICY` entry and a CONTRACTS §4 row. | 4 parallel instances inside the `ta-svc` ceiling; step p50 under 150 ms. If none works on Contabo, Tier F moves to `mac-lab` and work continues on Tier S. |
| X1.4 | League table | `scripts/ta-bench/league.ts`; results in `experiment_runs`. Arms: frozen baseline, full stack, one ablation per mechanism, plain agent. | Scorecard with intervals for every arm and suite. |

**Sealed bench.** A subagent that sees the requirements, not the checks, writes the plants. The held-out set (one plant per class, and 3 of the cross-device plants) lives on a branch that is merged only after scoring. Check authors never open it, and an arch-guard rule fails the build if core code names a plant. This is sealing by process; decision P-4 in section 8 is the stronger test.

**Plain agent arm.** A generic agent with the same model, minutes and call budget. It gets screenshots and can tap, type, swipe and go back. It gets no semantics tree, no route log, no map and no checks. Its reports are graded by the same frozen matcher. It answers the question the owner's colleagues asked: how is this better than a plain agent that controls the app?

### X2 — Routes, minutes and automation

| ID | Task | Reuse and files | Done when |
|---|---|---|---|
| X2.1 | World graph: cells, edges and recipes kept across runs | New coordinator tables and `services/world-graph.ts`; workers merge through fenced routes. Synthetic lanes only. | The graph survives restarts; cells go stale on a new build until revisited. |
| X2.2 | Return by recipe | Recipes are flow v2 step lists (`packages/contracts/src/flow-v2.ts`) built with `minimizeTrace` and `recordEntryRecipe`, replayed through `shared/locator-cache.ts` with no model call. Steps use roles and list positions, not data text, so they survive a changing feed. | Return succeeds 95% on an unchanged build and 90% on the fixture's drifted build. |
| X2.3 | Route unlockers | Static navigation graph from the Dart source (which screen opens which route, and which API paths the client calls). For each unreached route the explorer aims at the nearest known screen that can open it. Slots per account role (today `userA`, `userB`, `admin`; add synthetic vendor and creator). Declared API set-ups. Valid and edge inputs per field type. | The 25 argument routes are reached by tapping, not by jumping. |
| X2.4 | Campaign engine | Coordinator planner on `services/event-bus.ts` and `services/scheduler.ts`. Triggers: build ready, nightly, manual. Each slot ends in clean-room gate, cluster, rank, board and diagnosis. Gate replays that restore lane data take the lane's resource lease, so they never run under a live slot. Generated tests stay quarantined. | Bars A1 and A2. |
| X2.5 | Throughput | Settle detection in place of fixed sleeps; bridge pointer input on Android for Flutter-drawn targets, OS input for system dialogs, platform views and the keyboard; every 20th action goes through OS input to compare. | Bar R5. |

X0 and X2 also close ENHANCEMENTS rows 8 (sign in again mid-run), 10 (settle wait), 11 (leave a stalled screen) and 16 (enforce the time limit).

### X3 — Reward everywhere and five ranking levels

| ID | Task | Reuse and files | Done when |
|---|---|---|---|
| X3.1 | Reward ledger v2 (Appendix A) | New pure `packages/contracts/src/reward.ts`, added to the Harness² lock list. Replaces `stepReward` in `explore-learn.ts`. | Bar I1. |
| X3.2 | Missing signals | Network tap in the companion at the `dart:io` layer, chaining any existing override: method, path shape, status and time, never headers or bodies. Screenshot novelty by perceptual hash. App exit and elapsed time on Android. | The API reward is non-zero on a profile build. |
| X3.3 | Ranking levels L0–L4 (Appendix B) | New `explore-rank.ts`; extends `ActionValueLearner`. Statistics move from per-worker files to the coordinator, so all devices share them. | Bar I2. |
| X3.4 | Model proposes, checks decide | On a new route the explorer model proposes up to 3 testable hypotheses in the `oracle-expr` form. Only a deterministic check or the replay can confirm one. | Hypotheses raise held-out recall, or the mode stays off. |
| X3.5 | Intelligence Index | Geometric mean of held-out recall, precision, routes per device-hour, confirmed defects per device-hour, and inverse cost. | Computed after every tuning cycle on Tier F and shown on the dashboard. |

### X4 — Bug capture

| ID | Task | Reuse and files | Done when |
|---|---|---|---|
| X4.1 | Evidence ladder, clusters and one rank score | New `packages/contracts/src/finding-rank.ts`; incidents gain cluster, level and score. The board shows one card per cluster at E2 and above; lower levels stay searchable. Each card carries steps, a filmstrip of in-app frames, the API exchange and the replay file. | Bar B4. |
| X4.2 | Twelve check families (Appendix D) | Each is a pure detector with a plant in Suite C or D and a clean-build check; then it joins the lock list. | Bars B1 and B2. |
| X4.3 | Release parity | Replay quarantined journeys on a build without the bridge, through the black-box driver. | A planted release-only defect is found. |

**Ladder.** E0 seen once. E1 two independent signals. E2 reproduced in a clean room with no model call. E3 seen on a second device or path, shrunk and clustered. E4 root cause cited and verified. E5 accepted or fixed by a developer.

**Score.** Severity × evidence level × reach (routes, devices, users affected) × novelty. One card per root cause. "Confirmed" in this plan means E2 or above.

### X5 — Multi-device

| ID | Task | Reuse and files | Done when |
|---|---|---|---|
| X5.1 | Scenario contract | New `packages/contracts/src/scenario.ts`: roles on mobile or web, steps, barriers, waits, cross-device and backend expectations. | Schema and examples unit-tested. |
| X5.2 | Engine `mobile-scenario` and multi-device lease | Same worker: one job leases N devices in sorted order, all or nothing (`routes/workers.ts`, `services/leases.ts`). Across workers: an orchestrator job plus `session-mobile` jobs over `session_commands`. A TLA+ lease spec in `specs/formal/`, model-checked. | Bar M4. |
| X5.3 | Cross-device checks | Delivery, order, exactly once, status never goes backwards (`monotonicRules`), counters and balances conserved, offline catch-up, two buyers and one item. | Bar M1. |
| X5.4 | Two explorers as actor and observer; shared campaigns | The campaign planner hands each device a different part of the map. | Bar M5. |
| X5.5 | NepoLive scenarios (Appendix E) | At least 8, drawn from the Feature Map in `targets/nepolive/project.json`. | Bar M3. |

All messaging between accounts runs on synthetic lanes only. Live video is tested only if the lane has a working streaming path; otherwise it is recorded as a lane limit.

### X6 — Human behaviour

| ID | Task | Reuse and files | Done when |
|---|---|---|---|
| X6.1 | Human input on every driver | `humanTapPoint`, `humanSwipePath` and `BehaviourOptimizer` move behind the seam. | Bar H1. |
| X6.2 | Human model v1 | New seeded `explore-human.ts`: pointing time by distance and size, tap offset and miss-taps, reading time, per-character typing with typos, fling speed, hesitation, impatience. Personas become parameter sets. Two modes, fast and human, because today's tuner optimizes speed. | Unit-tested distributions. |
| X6.3 | Realism catalogue (Appendix C) | 28 cases, each with a safety class and an invariant. A new in-app lifecycle signal in the bridge; no new `adb` command family on physical phones. | Bars H2 and H3. |
| X6.4 | Recorder and calibration | Opt-in recorder in the companion for pointer paths and key timing, never characters, synthetic lanes only; `testingagent human record` and `fit`. | Bar H5. |
| X6.5 | Realism levels | RL1 fixed timing. RL2 motor model. RL3 interruption and impatience cases. RL4 environment, session and two-device cases. RL5 calibrated against recorded sessions. | Bar H4. |

### X7 — Periodic tuning and visibility

| ID | Task | Reuse and files | Done when |
|---|---|---|---|
| X7.1 | Tuning loop v3 | Generalise `scripts/harness2/experiment-loop.ts`: propose up to 3 changes, simulator gate, fixture gate, devices when available. Rejected changes become anti-patterns and are not proposed again. For the gate, cycles run back to back; afterwards weekly. | Bar I5. |
| X7.2 | Parameter registry with bounds and rollback | New coordinator table; the bounds file is locked. | A rollback drill passes. |
| X7.3 | Dashboard and daily digest | Coverage map, campaigns, league table, reward by level, index trend, realism levels, side-by-side scenario replay, cluster board (`services/digest.ts`, `apps/dashboard/src/views/`). | The dashboard check passes with no console error. |

### X8 — Device acceptance and close-out

| ID | Task | Done when |
|---|---|---|
| X8.1 | Proof packets `scripts/x10/packet.ts P0`–`P8`: one command each, self-checking, synthetic lane only | Each packet runs on the fixture first. |
| X8.2 | `contabo` sends the packets by handoff to the site with devices | Evidence bundles returned with sha256. |
| X8.3 | `docs/IMPLEMENTATION.md`, `RADAR.md`, `ARCHITECTURE.md` and `PLAN.md` updated; release tag | Honest failures listed. |

Packets: P0 refactor parity; P1 false-signal fixes on a phone; P2 routes; P3 learner on and off; P4 scenarios; P5 realism; P6 two-hour soak; P7 known NepoLive bugs and the plain agent; P8 the open M9 phone proofs.

## 6. Gate G10: the completion threshold

> **D-43 (owner, 2026-12-06):** the fixture app (X1.2) and the proof packets (X8.1) were removed and W10 runs on
> NepoLive. The current form of each bar, and the replaced fixture-only bars, are in `docs/fleet/W10_SCORECARD.md`.
> This plan is kept as written.

A bar is met only with recorded evidence. Only the owner can change a bar. **D** needs devices; **O** needs one step from the owner; all other rows form G10-code.

| # | Bar |
|---|---|
| R1 | Fixture: 90% of reachable routes by exploring within 60 device-minutes; every argument route reached by tapping. |
| R2 D | NepoLive: median routes in a 10-minute slot at least 3 times the frozen baseline, on the same device, build and day, 5 seeds per arm. |
| R3 D | NepoLive campaign of at most 6 device-hours: 50% of reachable routes by exploring and 95% in the route ledger. Routes excluded as unreachable on the lane: at most 15% of the 213, each with a file and line. |
| R4 D | 60% of the API operations the Flutter client source references (list from X2.3) seen in one campaign. |
| R5 | Fast mode: 40 actions per minute headless. D: 25 on Android, with 99% agreement on the sampled OS-input steps. |
| A1 | Eight hours unattended on the fixture: 95% of slots finish or block with a named class, no orphaned lease, worker memory growth under 20%, five recovery drills pass (worker killed mid-slot, coordinator restarted, app killed, backend down for two minutes, model unavailable). |
| A2 | No manual step from "build ready" to ranked findings, quarantined replays and a coverage report. |
| A3 D | Two hours unattended on the device host. |
| I1 | The ledger covers every event on every driver. Property tests show that screenshot spam, repeated findings, state toggling, crash loops and idling earn nothing. |
| I2 | Each level L0–L4 measured against its ablation: 30 seeds on 5 simulator shapes and 10 runs per arm on the fixture. A level stays on only if its interval excludes zero; otherwise it is off and recorded as rejected. |
| I3 | Full stack against the frozen baseline on the fixture: 2 times the routes and 1.5 times the confirmed defects per device-hour. |
| I4 O | Full stack against the plain agent: 2 times the confirmed defects per device-hour at equal budget, with precision no lower. Needs a model sign-in on Contabo. |
| I5 | The index does not fall over 3 tuning cycles and rises significantly in at least one. |
| I6 D | NepoLive learner on and off, 5 seeds per arm, reported with its interval whatever it shows. |
| B1 | Held-out set (12 plants, one per class): at least 10 found at E2 or above; precision at least 90%, with decoys counted as false alarms. |
| B2 | Clean fixture build, 5 campaigns: no finding at E2 or above. |
| B3 D | 7 of 10 known NepoLive bugs re-detected, or shown fixed at the tested commit. |
| B4 | One card per cluster; every E2 card replays 3 of 3. |
| M1 | 7 of 8 cross-device plants found; no false alarm on 5 clean runs. |
| M2 | Every fixture scenario passes 3 of 3 on clean restores. |
| M3 D | 8 NepoLive scenarios pass 3 of 3 on one device pair; 3 of them also on an Android device with the iOS simulator. |
| M4 | Multi-device lease model check passes. D: cross-worker mode proven once. |
| M5 | Three explorers in one campaign: at most 25% duplicate cell visits. |
| H1 | Human model on headless. D: on Android and iOS. |
| H2 | 24 or more cases implemented; at least 10 of the 12 realism-only plants are found with their case on and missed with it off, 5 paired seeds. |
| H3 | No finding caused by a realism case on 5 clean runs; 99% of actions that should change the screen do. |
| H4 | 3 tuning cycles recorded, at least 1 change adopted and 1 rejected; RL4 reached. |
| H5 D O | Simulated and recorded distributions agree on 5 of 6 features. Needs the team recordings. |
| S1 | Typecheck, arch guard, unit, integration and build pass at the final commit; no test weakened or skipped. |
| S2 | New checks, gates, the reward function and the tuning bounds are in the lock list. |
| S3 | No Class 1 data in any W10 artifact; the sealed-bench rule held. |

**What the device bars need.** Android bars: two Android devices (two phones, or one phone and one `ta-*` emulator) on a host with a synthetic NepoLive stack. Today that is the Fedora workstation's `local` lane in a helper session; later a `qa-clone` worker. iOS and mixed-pair bars: `qa-clone` built (K3.1–K3.3) and reachable from the Mac (M4.1–M4.3), with a companion build that points at it.

## 7. Rules for the one-go run (`contabo`)

**Start here.** Pull `master` and read this file and its handoff. Set the handoff to `accepted`. Record the owner's words as a decision and add W10, G10 and the prefix `X` to `WORKFLOW.md`. Create the scorecard. Start X0.

1. **Order.** X0 in the main session. Then six parallel tracks in subagent worktrees: X1, X2, X3, X4, X5, X6. Tracks add files and register through the X0.3 seams; they do not edit the core loop. Then X7 and X8. Host changes stay in the main session.
2. **Done means** merged code, tests, an evidence file with commands and numbers under `.state/reports/fleet/W10/<task>/`, and the scorecard row updated in the same PR.
3. **No shortcuts.** One run never stands in for a bar that names seeds. A weaker metric never replaces a bar. No stub, `skip` or "unit-tested only" on a bar that says live.
4. **Blocked is not stopped.** A blocked row names the exact owner or device step; work continues on every other row.
5. **Failure is recorded.** A mechanism that misses its bar after two different attempts is switched off and logged as rejected. Outcome bars still have to be met.
6. **Checkpoints, not stops.** Four checkpoint PRs with the scorecard: after X0–X1, X2–X3, X4–X6, X7–X8. The owner's "finish in one go" replaces the review stop after each milestone, for this wave only. That is this session's reading of the owner's words; the lead records it or corrects it.
7. **Locked files.** The tuning loop never edits a file in `scripts/harness2/locked-files.json`. A task that must edit one (checks, leases) does it in its own PR that names the file. Files are added to the list, never removed.
8. **Paths.** Code under `packages/worker/src/ios/` belongs to `mac-lab`: changes go as `cross-path:mac-lab` PRs. Bridge changes reach NepoLive builds through the reviewed, hash-pinned build overlay, never by editing a NepoLive repository.
9. **Migrations** are forward-only and get their number from the main session at merge.
10. **Limits.** Fixture load stays inside the `ta-svc` ceiling, with the staging health check before and after heavy runs. Lanes and model roles follow `DECISIONS.md` and `CONTRACTS.md` as merged when a task starts. Exploration, scenarios and learning run on synthetic lanes only.
11. **Names.** "G10-code" is never reported as "W10 done".
12. **Every session ends** with `STATUS.md` and the scorecard current.

**Unchanged by W10.** The Android package allowlist and per-device grant. No global setting on a physical phone. Production stays disabled. Existing tests and acceptance criteria are not weakened. Generated tests stay quarantined until the owner reviews them. NepoLive repositories are never pushed. No paid provider beyond what `DECISIONS.md` allows.

## 8. What only the owner can give

- Devices for Tier D, as listed under the gate.
- The model sign-in on Contabo (already asked in PR #30), for bar I4 and task X3.4.
- Three 10-minute recorded sessions by team members on a synthetic build, once X6.4 is ready.
- Five decisions. The safe default applies until the owner answers.

| # | Decision | Safe default |
|---|---|---|
| P-1 | May the tuning cycle apply a better numeric setting by itself, inside locked bounds, with automatic rollback? | No: every change waits as a card. Recommended: yes; cards have gone unreviewed since M9. |
| P-2 | Real Home and app-switch presses on physical phones | No: in-app lifecycle signal on phones, real presses on emulators only. |
| P-3 | Two canary accounts messaging each other on `staging-live` | No: synthetic lanes only. |
| P-4 | The owner's Flutter developer plants 15 blind bugs on a local branch as the final human test | Held-out fixture plants only. |
| P-5 | A local, unpushed NepoLive branch that boots the app headless with plugins stubbed, so `contabo` can pre-measure routes without a phone. Time-boxed; never counts as device proof. | No. |

## 9. Risks

- Simulator results may not carry over to real phones, so they never count toward a NepoLive bar.
- A bench can be overfitted. The held-out plants, the decoys and the plain agent arm guard against it.
- Bridge-injected touches are not OS touches, and the in-app lifecycle signal does not reproduce native effects. The sampled comparison in X2.5 and the emulator cases measure the gap.
- Devices are the critical path for G10. They are not for G10-code.
- Bar I4 can fail. If the plain agent wins, that is a result: its method becomes the AI arm and the bar is run again.
- The wave is large. X0 and X2 come first because they give the biggest route gain.

## Appendix A — Reward ledger v2

| Event | Pays when | Seen by | Guard |
|---|---|---|---|
| New cell | The screen state is not in the world graph for this build (1) | Bridge semantics, `abstractStateHash` | Once per cell per build |
| New route | First reach by tapping: in this run (2), ever (6) | Bridge route log | A jump by `navigate` pays nothing |
| New feature area | First touch of a Feature Map area in a campaign (3) | Route to feature mapping | Once per campaign |
| New API operation | Method and path shape not seen in this run (0.25), ever (1) | Network tap, backend logs | Cap 4 per step |
| Novel screenshot | Its perceptual hash is far from every stored shot of that route and display mode (0.2) | Image hash | Cap 1 per step, 6 per route per build |
| Candidate finding | A check fires for a signature that is not open: E0 (0.5), E1 (1) | Deterministic checks | Cap 2 per step; a repeat pays 0 |
| Confirmed finding | The clean-room replay reproduces it: E2 (8), E3 (+4) | Reproducer gate | Paid later, to the whole path |
| Accepted finding | A developer accepts or fixes it: E5 (+16) | Board | |
| Dismissed finding | A developer rejects it (−8) | Board | |
| Productive minute | A minute with at least one event above (0.5); an idle or looping minute (−0.5) | Ledger | Raw minutes pay nothing |
| Milestone | A mission or scenario milestone (2); a completed scenario (5) | Mission and scenario checks | Once per run |
| No change, left the app | A step with no effect (−0.25); the app left the foreground (−1) | Driver | |
| Cost | Each model call (−0.05) | Usage meter | |

The numbers are starting weights in one locked file. They change only through X7 experiments judged on outside measures (held-out recall, precision, coverage), never on reward itself. Credit goes to the step, with a discounted share to the 5 steps before it, and up to the slot (L1) and the campaign (L0).

## Appendix B — Ranking levels

| Level | Chooses | Method | Ablation arm |
|---|---|---|---|
| L0 Campaign | The next slot: strategy × persona × account role × device class × feature area | Thompson sampling on reward per device-minute; every arm keeps a 5% floor | Uniform rotation |
| L1 Frontier | Which known cell to return to | Untried actions × route novelty × staleness ÷ √(visits + 1) | Nearest frontier (today's search) |
| L2 Action | The next action on the screen, for the rule, fast-check and AI arms | UCB1 on abstract action keys with back-off (route and label, then label, then control kind), so "Skip" or "Next" transfers to new screens | Rule order |
| L3 Input | What to type in a field | A bandit per field type over input classes: valid, boundary, empty, long, Unicode and Nepali numerals, pasted | `ruleTextForField` only |
| L4 Behaviour | Think time, hold, swipe, settle and gesture style | `BehaviourOptimizer` with two objectives: fast mode and human mode | Fixed defaults |

## Appendix C — Realism catalogue

Safety classes: **A** in-app through the bridge, any device. **B** own package only. **C** emulator or simulator only. **D** lane side, on a synthetic lane.

| # | Case | Class | Must stay true |
|---|---|---|---|
| 1 | Background and resume in the middle of a form | A | Typed values remain |
| 2 | Background while a request is pending | A | One result, no duplicate, no stuck spinner |
| 3 | Kill and relaunch the app | B | Session kept; no crash on start |
| 4 | Rotate or resize mid-flow | A, C | No overflow; state kept |
| 5 | Keyboard opens over the focused field | A | The field stays visible |
| 6 | Short interruption, inactive then active | A | Timers and media recover |
| 7 | Double tap on a submit button | A | Exactly one backend change |
| 8 | Rage taps on a slow control | A | No crash, no duplicate |
| 9 | Back while loading | A | No orphan spinner or late error |
| 10 | Tap during a page transition | A | Lands on the intended screen |
| 11 | Fast fling to the end and back | A | The list stays consistent; frame budget kept |
| 12 | Leave a flow half way and return | A | Draft or cart is kept or clearly reset |
| 13 | Typos with corrections | A | Validation matches the final text |
| 14 | Paste long text, emoji, Devanagari, Nepali numerals | A | No overflow; accepted or clearly refused |
| 15 | Leading and trailing spaces in sign-in fields | A | Trimmed, or a clear message |
| 16 | Instant fill and immediate submit | A | Validators still run |
| 17 | Keyboard action key instead of the button | A | Same result as the button |
| 18 | Slow network, then normal | D | Loading state, then content; no technical text |
| 19 | Offline in the middle of an action, then online | D | Retry works; no duplicate |
| 20 | Server error on a change request | D | Clear message; data not corrupted |
| 21 | Large text with dark mode | A | No clipped text; contrast floor |
| 22 | Small screen with large text | A | Controls stay reachable |
| 23 | Deep link while signed out | A | Sign-in, then the linked screen |
| 24 | System back against in-app back | A | Same destination; no exit loop |
| 25 | Session expires mid-use | D | Sign in again, then continue; nothing lost |
| 26 | Same account on two devices | A | Defined, consistent behaviour |
| 27 | Permission denied, later granted | B | A working path without the permission |
| 28 | Long idle, then resume | A | Stale data refreshes |

## Appendix D — Check families

| # | Family | Compares | Example plants |
|---|---|---|---|
| 1 | UI against backend | What the screen says against the matching API response | Error shown on a success; "no items" with data; count differs from list; "offline" while requests succeed |
| 2 | Same result after navigation | State before and after back, refresh, resume, relaunch | Cart count resets on back; a like disappears after refresh |
| 3 | Lifecycle | App state across pause, resume and kill | Form cleared on resume; crash on resume during a request |
| 4 | Visual change between builds | A screenshot baseline per cell, dynamic regions masked | Overlapped button at one size; missing image |
| 5 | Accessibility | Contrast, target size, labels, text scale | 30 dp target; unlabeled icon button; clipped text at 1.3× |
| 6 | Performance and memory | Frame times, start-up, memory growth over repeated visits | A list that janks; a leak on open and close |
| 7 | Error screens and technical text | Flutter's error screen, raw exceptions, key names | Error screen; "null"; untranslated key |
| 8 | Client security | Deep links, data left after sign-out, secrets in logs (redacted) | A deep link opens a signed-in screen while signed out |
| 9 | Input and locale | Validation and rendering for edge inputs | Price accepts letters; Nepali digits rejected or mis-summed |
| 10 | Cross-device | What user B sees after user A acts | Message never delivered; read status goes backwards |
| 11 | Release parity | The same journey on a build without the bridge | Crash only in release |
| 12 | Network faults | Behaviour under slow, offline, error and timeout | Endless spinner; duplicate order after retry |

## Appendix E — NepoLive scenario candidates

A scenario for a feature the app lacks is replaced, not dropped.

| # | Scenario | Expectation |
|---|---|---|
| 1 | A sends B a private message | B sees it once, in order; read status only moves forward |
| 2 | B is offline, A sends three messages, B returns | All three arrive once, in order |
| 3 | A follows B | B's follower count and A's following count rise by one; B is notified; the backend agrees |
| 4 | A sends B a gift | A's balance falls and B's rises by the documented amounts; totals are conserved |
| 5 | A comments on B's reel, then deletes it | Comment and count appear for both, then disappear for both |
| 6 | A and B buy the last item at the same moment | One order succeeds; stock never goes negative |
| 7 | One account signs in on a second device | The first device behaves as designed; no mixed state |
| 8 | A blocks B, then unblocks | B loses and regains exactly the access the rules name |

## Appendix F — Data model sketch

- `world_cells`, `world_edges`, `world_recipes`: the map, per project, platform and build family.
- `campaigns`, `campaign_slots`: trigger, budget, plan, arm, device, reward, status.
- `reward_events`: run, step, event, value, source, and the keys of each level that gets credit.
- `learn_stats`: level, key, count, mean. Replaces `.state/learn/*.json`.
- `finding_clusters`, plus `cluster_id`, `evidence_level` and `rank_score` on incidents.
- `scenario_runs`: roles, timeline per device, verdict.
- `tuning_params`, `tuning_changes`: value, bounds, version, experiment, rollback.

## Appendix G — Statistics protocol

- Bars and arms are written in the scorecard before a run. No bar is edited after its data exists.
- Both arms run the same seeds, fixture build and device.
- Report the median, the ratio of medians and a 95% bootstrap interval (10,000 seeded resamples).
- A mechanism wins when the interval excludes no effect. It is rejected when it does not after two different attempts.
- The held-out set is scored once, by a script, at G10-code. Opening it earlier voids bars B1 and M1.
- Simulator results select and reject ideas. Only fixture and device results count for bars that name them.
