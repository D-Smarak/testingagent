# W10 on NepoLive (D-43)

On 2026-12-06 the owner decided: "Yes use W10 on nepolive removing prev app" (D-43). The bench fixture app
(`ta-bench-mobile`), its backend (`ta-bench-social`), its sealed ground truth, the frozen Suite C/D matcher and the
direct-mode proof packets P0–P9 that drove it were removed. The W10 bars now run on NepoLive. The scorecard is
`docs/fleet/W10_SCORECARD.md`.

## Where W10 bars run now

| Lane | Build | Used for |
|---|---|---|
| `staging-live` (D-36) | `prod_phase1` code as `com.nepolive.nepo_live.dev` (D-38), imported for the staging environment, on the Mac emulators | route, throughput and learner arms (R2, R5, I6, also I2/I3), the five staging scenarios (M2), the W11 night campaign (R1, R3, R4, A1, A3) |
| `qa-clone` (Class 0) | the same flavor built against `qa-clone` | anything that needs a clean restore or a model that sees the screen: E2 replays (I3, B2, B4), realism cases (H3; the catalogue refuses other lanes), the e1–e8 scenarios (M3), planted defects (B1, M1, H2) once a planted NepoLive build exists |

Every run is a coordinator job (`mobile-explore`, `mobile-scenario`). The coordinator leases the device, resolves the
account role (test accounts on staging, never a secret in this repository) and enforces the lane rules: no `clearState`
on staging, no production package, no production lane. Nothing runs in direct mode any more, so nothing bypasses the
lease.

## The runner: `scripts/x10/nepolive.ts`

```
node_modules/.bin/tsx scripts/x10/nepolive.ts plan R2 --device emulator-5556          # jobs and notes, no coordinator
node_modules/.bin/tsx scripts/x10/nepolive.ts run  R2 --device emulator-5556 --build-job <uuid> --build-sha256 <sha> \
     [--env staging-live|qa-clone] [--role user1] [--seeds 5] [--slot-minutes 10] [--state <file>] [--dry-run]
node_modules/.bin/tsx scripts/x10/nepolive.ts run  M2 --devices emulator-5556,emulator-5558,emulator-5560 --env staging-live
node_modules/.bin/tsx scripts/x10/nepolive.ts score <state.json>
```

Run it where the CLI's coordinator client works (`TESTINGAGENT_SERVER` plus the operator credential, as for
`scripts/w11/night.ts`). It queues one job at a time and waits for it. A rerun with the same `--state` re-attaches to
queued jobs and never queues one twice.

| Bar | Arms or jobs | Lanes | Metric (from the job's `details`) |
|---|---|---|---|
| R2 | `m9-baseline` vs `w10`, 5 seeds, 10-minute slots, seeds interleaved | staging-live, qa-clone | `uniqueRoutes`, ratio of medians ≥ 3 with its 95% interval |
| R5 | `w10` fast mode, 5 slots | staging-live, qa-clone | `actionsPerMinute` ≥ 25 (the 99% OS-input agreement is not reported by the job) |
| I2 | `w10` with no level vs `w10+Lk` for each level, 10 seeds | qa-clone, staging-live | routes, paired difference of medians, a level stays on only if its interval excludes 0 |
| I3 | `m9-baseline` vs `w10`, 5 seeds | qa-clone, staging-live | routes ratio ≥ 2; candidate findings per device-hour (E2 needs the clean-room replays) |
| I6 | learner off / on / tiered (`m9-baseline`), 5 seeds, 6-minute slots | staging-live, qa-clone | states and routes, paired difference with its interval, reported whatever it shows |
| H3 | `w10` with every realism case on, 5 runs | qa-clone only | realism-caused findings from the job evidence |
| M2 | the five `targets/nepolive/scenarios-staging/` scenarios × 3, one AVD per role | staging-live | passed of runs, per scenario |
| M3 | the `targets/nepolive/scenarios/` scenarios that list the lane × 3 | qa-clone | passed of runs (clean restores) |

How the runner keeps the arms comparable:
- Arms are per-job explorer overrides (`input.w10Arm`, `w10ArmOverrideSchema` in `packages/contracts/src/mobile-explore.ts`).
  An override may set only these knobs: `learning`, `rankLevels`, `human`, `realism`, `carryOver`, and a learner store
  tag. It cannot touch the deny list, the profile or any lane setting.
- Exploration memory carry-over is off in the arms, so the seeds of an arm are independent samples.
- `sweepAllRoutes` is off, so the route count is what the explorer reached by its own actions.
- Each learning arm writes its own store: `learn/<target>-<run tag>[-tiered]-android.json`.

`plan <bar>` also names what is missing for the bars this script cannot run yet: R1, R3, R4, A1, A3 (the W11 night
campaign plus scoring), I4 (no plain-agent arm as a job yet), I5 and H4 (no NepoLive tuning runner), and B1, M1, H2
(no planted NepoLive build; that needs a change made through T3 Code, D-40).

Evidence goes to `.state/reports/fleet/W10/nepolive/<bar>/<run-id>/`: `state.json`, `score.json` and `summary.md`.
These files hold counts only, with no screen text, account or tester data, so a summary may be quoted in the
scorecard (S3).

## Tier S tools kept here

- `campaign-e2e.ts`: the real coordinator campaign engine over the gym (bar A2, Tier S).
- `m5-three-explorers.ts`: three explorers in one campaign (bar M5).

Both run the gym through `scripts/ta-bench/campaign-sim/`. Since D-43 that simulator registers a synthetic gym project
(`gymSimProject()`) in place of the deleted fixture project.

## Never

- Never use the production app `com.nepolive.nepo_live` or the production lane. The runner refuses them (exit 3), and
  the coordinator refuses them again.
- Never clear app data on staging. Never use a non-test account there. Never run realism cases there.
- Never put device serials, accounts, staging screen text or tester data into git or a handoff. Only the counts in
  `summary.md` may leave the run.
- Never run two of these bars on the same device at once. The runner queues one job at a time for this reason.
