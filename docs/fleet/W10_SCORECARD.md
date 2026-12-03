# W10 scorecard — gate G10

Owned by the lead (`contabo`, D-23, D-31). One row per G10 bar from `sites/fedora-lab/W10_EXPLORATION_INTELLIGENCE.md` §6.
Bars were written here **before** any W10 data existed (plan, Appendix G); only the owner changes a bar.

- **Status values:** `not met`, `met`, `blocked` (names the exact missing owner or device step), `rejected` (a mechanism switched off after two attempts).
- **Needs:** `D` devices (run by `mac-lab` proof packets), `O` one owner step. Rows with neither form **G10-code**.
- **Evidence** lives under `.state/reports/fleet/W10/<task>/` (git-ignored) and is summarised in `docs/IMPLEMENTATION.md`.
- "G10-code" is never reported as "W10 done".

| Bar | Needs | Bar text | Status | Evidence | Commit | Date |
|---|---|---|---|---|---|---|
| R1 |  | Fixture: 90% of reachable routes by exploring within 60 device-minutes; every argument route reached by tapping. | blocked: Tier F (fixture) runs on `mac-lab` (Contabo has no Flutter SDK and no `/dev/kvm`, plan X1.3); step: packet P2 | fixture app: 57 routes, 13 argument routes (X1.2) | 71c8f28 | 2026-11-29 |
| R2 | D | NepoLive: median routes in a 10-minute slot ≥ 3× the frozen baseline, same device, build and day, 5 seeds per arm. | not met | | | |
| R3 | D | NepoLive campaign ≤ 6 device-hours: 50% of reachable routes by exploring and 95% in the route ledger; ≤ 15% of the 213 excluded as unreachable, each with a file and line. | not met | | | |
| R4 | D | 60% of the API operations the Flutter client source references seen in one campaign. | not met | | | |
| R5 |  | Fast mode: 40 actions/minute headless. D: 25 on Android, with 99% agreement on the sampled OS-input steps. | blocked: Tier F (fixture) runs on `mac-lab` (Contabo has no Flutter SDK and no `/dev/kvm`, plan X1.3); step: packet P2 (actions per minute reported) |  | 71c8f28 | 2026-11-29 |
| A1 |  | Eight hours unattended on the fixture: 95% of slots finish or block with a named class, no orphaned lease, worker memory growth < 20%, five recovery drills pass. | blocked: Tier F (fixture) runs on `mac-lab` (Contabo has no Flutter SDK and no `/dev/kvm`, plan X1.3); step: packet P6; the 8 h fixture soak and five recovery drills are not yet run | X2/evidence.md | 71c8f28 | 2026-11-29 |
| A2 |  | No manual step from "build ready" to ranked findings, quarantined replays and a coverage report. | not met: campaign engine (build ready → gate → cluster → rank → board → diagnosis) built and unit-tested, never run end to end | X2/evidence.md | 71c8f28 | 2026-11-29 |
| A3 | D | Two hours unattended on the device host. | not met | | | |
| I1 |  | The ledger covers every event on every driver; property tests show screenshot spam, repeated findings, state toggling, crash loops and idling earn nothing. | not met: property tests pass at 1,000 runs (screenshot spam, repeats, toggling, crash loops, idling earn ≤ 0); ledger wired on Android, gym and fake drivers; companion and black-box drivers not built | X3.1/evidence.md | 71c8f28 | 2026-11-29 |
| I2 |  | Each level L0–L4 against its ablation: 30 seeds on 5 simulator shapes and 10 runs per arm on the fixture; a level stays on only if its interval excludes zero. | not met: Tier S half done (30 seeds × 5 shapes, two attempts per level): **L0–L4 all rejected**, so no level is on by default; fixture half (10 runs per arm) pending, packets P2/P3 | X7-integrate/i2.md | 71c8f28 | 2026-11-29 |
| I3 |  | Full stack vs frozen baseline on the fixture: 2× routes and 1.5× confirmed defects per device-hour. | blocked: Tier F (fixture) runs on `mac-lab` (Contabo has no Flutter SDK and no `/dev/kvm`, plan X1.3); step: packet P2. Gym only, not this bar: full stack equals baseline on 150 runs | X7-integrate/league/ | 71c8f28 | 2026-11-29 |
| I4 | O | Full stack vs the plain agent: 2× confirmed defects per device-hour at equal budget, precision no lower. Needs a model sign-in on Contabo. | not met | | | |
| I5 |  | The Intelligence Index does not fall over 3 tuning cycles and rises significantly in at least one. | not met: 3 gym cycles, index 1.000 → 1.004 → 1.004; the rise is not significant (lower bound 1.000); fixture cycles pending | X7-integrate/tuning/ | 71c8f28 | 2026-11-29 |
| I6 | D | NepoLive learner on and off, 5 seeds per arm, reported with its interval whatever it shows. | not met | | | |
| B1 |  | Held-out set (12 plants, one per class): ≥ 10 found at E2+; precision ≥ 90%, decoys counted as false alarms. | not met: held-out set sealed on branch `fleet/contabo/W10-X1-heldout` (32defd3), not opened; scored once, by script, at G10-code | X1.2/evidence.md | 71c8f28 | 2026-11-29 |
| B2 |  | Clean fixture build, 5 campaigns: no finding at E2 or above. | blocked: Tier F (fixture) runs on `mac-lab` (Contabo has no Flutter SDK and no `/dev/kvm`, plan X1.3); step: packet P2/P5 clean runs |  | 71c8f28 | 2026-11-29 |
| B3 | D | 7 of 10 known NepoLive bugs re-detected, or shown fixed at the tested commit. | not met | | | |
| B4 |  | One card per cluster; every E2 card replays 3 of 3. | not met: card contract built (one card per cluster at E2+, 3-of-3 replay flag); no real cards yet | X4.1/evidence.md | 71c8f28 | 2026-11-29 |
| M1 |  | 7 of 8 cross-device plants found; no false alarm on 5 clean runs. | blocked: Tier F (fixture) runs on `mac-lab` (Contabo has no Flutter SDK and no `/dev/kvm`, plan X1.3); step: packet P4; 8 cross-device plants exist (5 open, 3 held out) |  | 71c8f28 | 2026-11-29 |
| M2 |  | Every fixture scenario passes 3 of 3 on clean restores. | blocked: Tier F (fixture) runs on `mac-lab` (Contabo has no Flutter SDK and no `/dev/kvm`, plan X1.3); step: packet P4; 3 fake-backend scenarios pass 3 of 3 (input only) | X5-multidevice/evidence.md | 71c8f28 | 2026-11-29 |
| M3 | D | 8 NepoLive scenarios pass 3 of 3 on one device pair; 3 of them also on Android + iOS simulator. | not met | | | |
| M4 |  | Multi-device lease model check passes. D: cross-worker mode proven once. | met (G10-code half): TS transcription of `MultiDeviceLease.tla` model-checked, 82,669 states, 0 violations, 4 planted lease bugs caught; D half (cross-worker proven once) open; TLC not installed | X5-multidevice/evidence.md | 71c8f28 | 2026-11-29 |
| M5 |  | Three explorers in one campaign: ≤ 25% duplicate cell visits. | not met: frontier partitioning in the campaign planner unit-tested (disjoint, balanced); no 3-explorer campaign run | X2/evidence.md | 71c8f28 | 2026-11-29 |
| H1 |  | Human model on headless. D: on Android and iOS. | not met: human model wired on gym and Android paths (unit-tested); headless fixture run pending (P5) | X6-human/evidence.md | 71c8f28 | 2026-11-29 |
| H2 |  | ≥ 24 realism cases implemented; ≥ 10 of the 12 realism-only plants found with their case on and missed with it off, 5 paired seeds. | not met: 26 of 28 realism cases implemented (≥ 24 reached); plant on/off half pending (P5); RC04 partial, RC27 blocked (no own-package revoke in the locked broker) | X6-human/evidence.md | 71c8f28 | 2026-11-29 |
| H3 |  | No finding caused by a realism case on 5 clean runs; 99% of actions that should change the screen do. | blocked: Tier F (fixture) runs on `mac-lab` (Contabo has no Flutter SDK and no `/dev/kvm`, plan X1.3); step: packet P5 clean runs |  | 71c8f28 | 2026-11-29 |
| H4 |  | 3 tuning cycles recorded, ≥ 1 change adopted and ≥ 1 rejected; RL4 reached. | not met: 3 gym cycles, 1 change adopted (humanThinkScale 0.75, written as an owner card per OD-11), 8 rejected; RL4 not reached on a run | X7-integrate/tuning/ | 71c8f28 | 2026-11-29 |
| H5 | D O | Simulated and recorded distributions agree on 5 of 6 features. Needs the team recordings. | not met | | | |
| S1 |  | Typecheck, arch guard, unit, integration and build pass at the final commit; no test weakened or skipped. | blocked: typecheck, arch guard, 550 unit tests and build pass; the integration suite needs an isolated Postgres + S3, and on Contabo the only ones belong to the live control plane (password in `.secrets/`, which agents may not read); step: `npm run test:integration` on `mac-lab` or `fedora-lab` | checkpoint 1 | 71c8f28 | 2026-11-29 |
| S2 |  | New checks, gates, the reward function and the tuning bounds are in the lock list. | met: 34 W10 files added to `scripts/harness2/locked-files.json`, nothing removed | commit 71c8f28 | 71c8f28 | 2026-11-29 |
| S3 |  | No Class 1 data in any W10 artifact; the sealed-bench rule held. | met so far: all W10 data synthetic (gym, fake drivers, fixture); check authors never opened plant code; held-out file on its own branch | re-check at close-out | 71c8f28 | 2026-11-29 |

## Progress notes

- 2026-11-29: scorecard created at X0.1; frozen `m9-baseline` profile declared in `packages/worker/src/engines/flutter/explore-driver.ts`.
- 2026-11-29, checkpoint 1 (X0–X6 + X7 Tier S + X8.1 packets), branch `fleet/contabo/W10-exploration-intelligence`: every track built and merged; no bar measured on the fixture or a device yet. G10-code is **not** reached.
- **Pre-registered before any fixture data (Appendix G):** on Tier F and Tier D, I2 and R1/R2 use *routes reached by the explorer's own actions per slot* as the primary metric, and *distinct cells* as secondary; arms are `m9-baseline`, `w10` (levels off, as I2 Tier S decided) and `w10+L2L3` (opt-in, because L2 warm and L3 warm were the only levels with a positive secondary score on the gym). This declaration is not a change of any bar.
