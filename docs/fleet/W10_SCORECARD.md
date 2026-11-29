# W10 scorecard — gate G10

Owned by the lead (`contabo`, D-23, D-31). One row per G10 bar from `sites/fedora-lab/W10_EXPLORATION_INTELLIGENCE.md` §6.
Bars were written here **before** any W10 data existed (plan, Appendix G); only the owner changes a bar.

- **Status values:** `not met`, `met`, `blocked` (names the exact missing owner or device step), `rejected` (a mechanism switched off after two attempts).
- **Needs:** `D` devices (run by `mac-lab` proof packets), `O` one owner step. Rows with neither form **G10-code**.
- **Evidence** lives under `.state/reports/fleet/W10/<task>/` (git-ignored) and is summarised in `docs/IMPLEMENTATION.md`.
- "G10-code" is never reported as "W10 done".

| Bar | Needs | Bar text | Status | Evidence | Commit | Date |
|---|---|---|---|---|---|---|
| R1 |  | Fixture: 90% of reachable routes by exploring within 60 device-minutes; every argument route reached by tapping. | not met | | | |
| R2 | D | NepoLive: median routes in a 10-minute slot ≥ 3× the frozen baseline, same device, build and day, 5 seeds per arm. | not met | | | |
| R3 | D | NepoLive campaign ≤ 6 device-hours: 50% of reachable routes by exploring and 95% in the route ledger; ≤ 15% of the 213 excluded as unreachable, each with a file and line. | not met | | | |
| R4 | D | 60% of the API operations the Flutter client source references seen in one campaign. | not met | | | |
| R5 |  | Fast mode: 40 actions/minute headless. D: 25 on Android, with 99% agreement on the sampled OS-input steps. | not met | | | |
| A1 |  | Eight hours unattended on the fixture: 95% of slots finish or block with a named class, no orphaned lease, worker memory growth < 20%, five recovery drills pass. | not met | | | |
| A2 |  | No manual step from "build ready" to ranked findings, quarantined replays and a coverage report. | not met | | | |
| A3 | D | Two hours unattended on the device host. | not met | | | |
| I1 |  | The ledger covers every event on every driver; property tests show screenshot spam, repeated findings, state toggling, crash loops and idling earn nothing. | not met | | | |
| I2 |  | Each level L0–L4 against its ablation: 30 seeds on 5 simulator shapes and 10 runs per arm on the fixture; a level stays on only if its interval excludes zero. | not met | | | |
| I3 |  | Full stack vs frozen baseline on the fixture: 2× routes and 1.5× confirmed defects per device-hour. | not met | | | |
| I4 | O | Full stack vs the plain agent: 2× confirmed defects per device-hour at equal budget, precision no lower. Needs a model sign-in on Contabo. | not met | | | |
| I5 |  | The Intelligence Index does not fall over 3 tuning cycles and rises significantly in at least one. | not met | | | |
| I6 | D | NepoLive learner on and off, 5 seeds per arm, reported with its interval whatever it shows. | not met | | | |
| B1 |  | Held-out set (12 plants, one per class): ≥ 10 found at E2+; precision ≥ 90%, decoys counted as false alarms. | not met | | | |
| B2 |  | Clean fixture build, 5 campaigns: no finding at E2 or above. | not met | | | |
| B3 | D | 7 of 10 known NepoLive bugs re-detected, or shown fixed at the tested commit. | not met | | | |
| B4 |  | One card per cluster; every E2 card replays 3 of 3. | not met | | | |
| M1 |  | 7 of 8 cross-device plants found; no false alarm on 5 clean runs. | not met | | | |
| M2 |  | Every fixture scenario passes 3 of 3 on clean restores. | not met | | | |
| M3 | D | 8 NepoLive scenarios pass 3 of 3 on one device pair; 3 of them also on Android + iOS simulator. | not met | | | |
| M4 |  | Multi-device lease model check passes. D: cross-worker mode proven once. | not met | | | |
| M5 |  | Three explorers in one campaign: ≤ 25% duplicate cell visits. | not met | | | |
| H1 |  | Human model on headless. D: on Android and iOS. | not met | | | |
| H2 |  | ≥ 24 realism cases implemented; ≥ 10 of the 12 realism-only plants found with their case on and missed with it off, 5 paired seeds. | not met | | | |
| H3 |  | No finding caused by a realism case on 5 clean runs; 99% of actions that should change the screen do. | not met | | | |
| H4 |  | 3 tuning cycles recorded, ≥ 1 change adopted and ≥ 1 rejected; RL4 reached. | not met | | | |
| H5 | D O | Simulated and recorded distributions agree on 5 of 6 features. Needs the team recordings. | not met | | | |
| S1 |  | Typecheck, arch guard, unit, integration and build pass at the final commit; no test weakened or skipped. | not met | | | |
| S2 |  | New checks, gates, the reward function and the tuning bounds are in the lock list. | not met | | | |
| S3 |  | No Class 1 data in any W10 artifact; the sealed-bench rule held. | not met | | | |

## Progress notes

- 2026-11-29: scorecard created at X0.1; frozen `m9-baseline` profile declared in `packages/worker/src/engines/flutter/explore-driver.ts`.
