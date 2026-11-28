# Owner decision register

Only the owner decides these. Agents read this file at every session start. When the owner answers an open
decision, `fedora-lab` moves it to **Decided** in a PR, with the date and the exact wording. Until then,
every agent uses the **safe default** and works on the tasks the decision does not block.

## Decided

| # | Date | Decision |
|---|---|---|
| D-1 | 2026-11-27 | GitHub `origin` is the hub. `master` is the integration and default branch. Site agents push only `fleet/<site>/…` branches and open PRs. **Only the owner merges.** This replaces "no remote pushes" for this repository only. NepoLive repositories are still never pushed. |
| D-2 | 2026-11-27 | Fleet infrastructure-as-code lives in this repository (`infra/fleet/`, `infra/linux/`, and `targets/nepolive/{qa-clone,staging,load}/`). NepoLive repositories stay read-only inputs. |
| D-3 | 2026-11-27 | All four already exist: Contabo (staging and T3 live), the Mac mini on site, a GCP project with billing, and a Tailscale tailnet. All sites may start discovery (W0) in parallel. |
| D-4 | 2026-11-27 | The Contabo agent has **full autonomy**: `sudo`, no per-change approval, report afterwards. It is still bound by the never-list, the change protocol and the maintenance window (PROTOCOL.md §7–§9). |
| D-5 | 2026-11-21 | `codex:gpt-6-luna` through the owner's Codex sign-in (sandboxed) is approved for `verification` and `exploration`. Class 0 only (CONTRACTS.md §6). |
| D-6 | 2026-11-21 | App-side NepoLive changes are allowed only on local TestingAgent branches, logged in `docs/NEPOLIVE_CHANGES.md`, never pushed. Phase B uses the branch prefix `testingagent/phase-b-<topic>`. |
| D-7 | 2026-11-21 | Capability over lean resource budgets: do not reject a useful tool for RAM or disk reasons. Safety gates and the admission gate still apply. |

## Open

| # | Decision needed | Safe default until answered | Blocks |
|---|---|---|---|
| OD-1 | Which zero-data-retention (ZDR) paid model provider handles Class 1 work, and the monthly USD cap. (DeepSeek's public API is not ZDR.) | Every Class 1 model call is refused; `budget.freeOnly=true`. | W7 model part |
| OD-2 | Monthly GCP budget cap, split between the telemetry VM and load runners; which GCP region. | Telemetry VM only, at the blueprint spec (8 vCPU / 32 GB / 200 GB), in the region with the lowest measured latency to Contabo. No load runners. A budget alert is created before any VM. | W5 (region), W8 |
| OD-3 | Exact iOS `dev` and `stg` bundle IDs, and which one TestFlight uses. | The iOS allowlist stays empty, so every iOS build and run is refused. | W4 iOS part |
| OD-4 | The public hostname for Sentry ingest (real TestFlight phones are not on the tailnet). | Only server-side and `qa-clone` telemetry over the tailnet; no real-tester Sentry. | W5 TestFlight part, W7 |
| OD-5 | Who adopts TestingAgent-prepared NepoLive patches (telemetry tags, correlation logging) into staging, and how they are deployed. | Patches stay on local `testingagent/phase-b-<topic>` branches, logged, never deployed to staging. | W5 tagging, W7 |
| OD-6 | Canary accounts on `staging-live` (who creates them; how many; which roles). | No authenticated TestingAgent checks on `staging-live`. | W7 |
| OD-7 | Maintenance window for changes that can interrupt staging testers or T3 developers. | 02:00–05:00 Asia/Kathmandu, and the owner is told before the first use. | Contabo changes that touch staging or T3 |
| OD-8 | Optional canary load (≤ 5 virtual users) on `staging-live`. | Prohibited. | — |
| OD-9 | Who prepares the synthetic env file for `qa-clone`: the owner (like the Mac's `OWNER_PREPARED_ISOLATED_ENV_FILE`), or the Contabo agent generating random values from a list of variable **names** the owner supplies (the agent still reads no `.env*` file). | The owner prepares it; the agent never reads any NepoLive `.env*` file. | W3 |
| OD-10 | Whether T3 developers may trigger mutating checks on `qa-clone` through their `developer` token, or only read and verify. | Read, verify and observe-class checks only. | W6 |
