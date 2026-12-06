# W10 X8.1 proof packets: runbook for `mac-lab`

These packets run the device half of gate G10 (`docs/fleet/W10_SCORECARD.md`, rows marked **D**). Each one is a
single command. It checks its own results, runs on a synthetic lane only, and writes an evidence bundle. Run them on
the Mac mini with the Android phones on USB. The iOS simulator is optional (P4 preparation).

```
node_modules/.bin/tsx scripts/x10/packet.ts <preflight|P0…P9|all|bundle> --expect-sha <W10 commit> [options]
```

Every check prints `PASS`, `FAIL`, `BLOCKED`, `PLAN` or `SKIP` with a named reason. A `BLOCKED` check also names the
exact missing step. The packet's verdict and exit code:

| Verdict | Exit | Meaning |
|---|---|---|
| PASS | 0 | every check passed |
| PLAN | 0 | dry run: plan and static checks only |
| FAIL | 1 | at least one check failed: this is a result, report it |
| BLOCKED | 2 | a capability, device or owner step is missing: report the `missing:` text |
| REFUSED | 3 | a safety refusal (lane or package): nothing ran |

Evidence goes to `.state/reports/fleet/W10/packets/<packet>/<run-id>/` (git-ignored). Each run directory holds:
- `manifest.json`: commands, git SHA, the last 4 characters of each device serial, tool versions, timings and the
  sha256 of every file;
- `summary.md`;
- `checks.json`;
- the per-check files.

Every text file is scrubbed of full serials, the checkout path and the home folder before it is hashed.

## How the packets drive devices (read this once)

The fixture now has a target project (`targets/ta-bench-mobile/project.json`: package `internal.testingagent.pilot`,
lane `local`, origin `http://127.0.0.1:18490`, explorer profile `m9-baseline` by default and `w10` per job). With it,
`mobile-scenario` jobs can target the fixture through the coordinator (the scenario engine needs no build identity).
Since X2.4/X5.4 (`packages/contracts/src/fixture-lane.ts`), `mobile-explore` can also run the fixture **through the
coordinator**: an `apk-import` job uploads the packet-built fixture APK (identity: sha256-pinned, `transport:
'loopback-http'`, no certificate pin), then a `mobile-explore` job on a granted phone installs that APK by sha256. The
loopback-HTTP exception is narrow: environment kind `local`, origin `http://127.0.0.1|localhost:<port>` with nothing
else, and **every** flavor plus the job package equal to `internal.testingagent.pilot`. Product projects (dev/stg
packages), staging, qa-clone and production keep the loopback-HTTPS and certificate-pin rules
(`tests/unit/w10-x24-fixture-lane.test.ts`). This coordinator path has been exercised in unit tests and the Tier S
campaign simulator only, not yet on a phone. Since X2.5 a campaign slot's `input.campaign.frontier` (start route,
region fence, seeded flag) reaches the device explorer too (`frontierExploreOptions` → `explore-core.ts`).

The explore packets still run in **direct mode** by default; P4's scenario runs call the scenario engine (`runScenarioJob`) with the
registered Android scenario driver, exactly as a worker does, minus the coordinator lease. They use the real core loop (`explore-core.ts`), the real Android driver
(`AndroidExploreDriver` over `DeviceBroker`, with the same command allowlist), and the real passes and report. The
Android setup follows `explore-android-setup.ts` step for step, without the APK identity check.

Direct mode takes no coordinator lease, so:
- the packets **refuse to run while a TestingAgent worker process runs on the Mac**;
- the packets check the **per-device grant on the coordinator** themselves before they touch a device.

## Before the first packet (once)

1. Check out the commit named in the handoff, then install the dependencies:
   ```sh
   git fetch origin && git checkout <W10 commit>
   npm ci --no-audit --no-fund
   ```
   The checkout must have no modified tracked files.
2. Tools: Flutter 3.24 or newer on `PATH` (or `TA_X10_FLUTTER=<path to flutter>`), the Android SDK (the worker config
   or `ANDROID_HOME`), Xcode, and `ffmpeg` (`brew install ffmpeg`; only the P1 crop check needs it).
3. Phones: connect them by USB, unlock them and authorize USB debugging. `adb devices -l` must show `device` for each
   phone.
4. **Grants** (owner or lead, on Contabo), one per phone:
   ```sh
   bin/testingagent device grant <serial> --package internal.testingagent.pilot
   ```
   The packet reads the grants in one of two ways:
   - **Live from the coordinator** (preferred): the operator CLI on the Mac needs
     `TESTINGAGENT_SERVER=https://host.example-tailnet.ts.net` and an operator credential in
     `~/.config/testingagent/cli-auth.json` (mode 0600). The owner provides the credential.
   - **From a file**: `--grants-file <file>`, where the file is the output of `bin/testingagent device list --json` on
     Contabo. Copy it over the tailnet. It contains full serials, so it **never goes into git or a handoff**.
5. **Stop the worker for the packet run:**
   ```sh
   scripts/macos-service.sh uninstall --worker-only
   ```
   After the packets, run `scripts/macos-service.sh install --worker-only` and
   `scripts/macos-service.sh status --worker-only`.
6. Port `127.0.0.1:18490` must be free. The packets start `ta-bench-social` there and map it to each phone with
   `adb reverse` (the `local` lane).

## Order, duration, commands

Set `SHA=<W10 commit>` first. Choose the phones with `--devices <last4>,<last4>`; the default is every authorized
device. P0–P3, P5 and P8 use the first chosen device, P6 uses all of them, and P4 needs two.

| # | Packet | What it runs | Time |
|---|---|---|---|
| 0 | `preflight --expect-sha $SHA` | host, commit, tools, doctor, devices, grants, floors (≥ 10 GB SSD (D-33), ≥ 2 GiB RAM before a virtual device), capabilities | 1–2 min |
| 1 | `P0 --expect-sha $SHA` | first fixture build (shared by later packets of the same commit), then two m9-baseline runs with the same seed | 20–30 min |
| 2 | `P1 --expect-sha $SHA` | status-bar crop, error screen (planted vs clean), sign-in failure → `blocked`, no argument-route jumps, screenshot/route pairing | 25–40 min |
| 3 | `P8 --expect-sha $SHA` | bridge extensions with the new pin, crash classifier on a clean run and on the diagnostic build (crash, freeze), one learning on/off pair | 25–35 min |
| 4 | `P2 --expect-sha $SHA` | m9-baseline, w10 and w10+L2L3, 5 seeds per arm, 10-minute slots, then the clean-room replays of each slot's E1 findings | ≈ 3 h (+ ≤ 6 min of replay per slot that has E1 findings) |
| 5 | `P3 --expect-sha $SHA` | learner off/on/tiered, 5 seeds per arm, 6-minute slots | ≈ 1 h 45 min |
| 6 | `P5 --expect-sha $SHA` | realism gate per device; realism-only plants, case on (planted) vs the clean build, 5 paired seeds; then the explore-loop arms: case on vs case off per plant (5 paired seeds, 2-minute slots from the plant's screen) and 5 clean runs with every case on | ≈ 5–6 h |
| 7 | `P4 --expect-sha $SHA` | scenario checks, then 4 fixture scenarios × 3 clean restores on 2 phones | 40–60 min |
| 8 | `P7 --expect-sha $SHA` | B3 prerequisites; I4 on the fixture: m9-baseline, w10 (full stack) and the plain agent, 5 seeds each, equal budget (BLOCKED until the model is admitted, see below) | 1 min blocked; ≈ 2 h 40 min when it runs |
| 9 | `P6 --expect-sha $SHA` | 2 h unattended soak on every granted phone | 2 h 10 min |
| 10 | `P9 --expect-sha $SHA` | fixture-tier tuning: 3 `tuning-loop-v3` cycles on device 1 (planted build, w10, all levels, human mode), index with its 95% interval per cycle, owner cards for adopted and rejected changes, rollback drill | ≈ 4–5 h |
| 11 | `bundle` | tar every run, print the sha256 | 1 min |

`all --expect-sha $SHA` runs preflight, then P0 to P9 in numeric order; P6 alone takes 2 hours and P9 4–5 hours. It stops only after a
refusal. Useful options:
- `--seeds`, `--slot-minutes`, `--soak-minutes`;
- `--rebuild` (build the fixture again);
- `--force` (run the P2 arms even when `w10` is not wired);
- `--model <cli:model>` (P7: the plain agent's model; default `claude:claude-haiku-5-5`, the `explorer` role of D-29);
- `--nepolive-package com.nepolive.nepo_live.stg` (the NepoLive halves);
- `--ios` (also build the iOS simulator app);
- `--ios-udid <udid>` (P2 and P6: also run the arms on that granted TestingAgent iOS simulator through the companion
  driver, as separate rows with `platform: ios`; lane `local` only, no AVD at the same time, ≥ 2 GiB available);
- `--tuning-gate-seeds`, `--tuning-eval-seeds` (P9, default 3 each);
- `--dry-run` (plan and static checks only).

**Fixture build failures.** The fixture app was written without a Flutter SDK, so small compile fixes are expected.
If bootstrap, analyze, test or a build fails, the packet stops with `BLOCKED fixture.<step> fixture-compile` and keeps
the full compiler output in `logs/fixture-<step>.log`. Send the summary line and the last 30 lines of that log to
`contabo`, which fixes the fixture. Do not patch it on the Mac: a packet proves a commit, not a working tree.

## What each packet can and cannot prove at this commit

| Packet | Can prove now | Reports BLOCKED (the missing piece) |
|---|---|---|
| preflight | host floors, commit, tools, grants, bench pins (Suite C/D sha256), bridge pin | worker running, a missing grant or tool |
| P0 | m9-baseline determinism on a real phone (S1 support) | the pre-split comparison is optional (`--baseline-trace`) |
| P1 | the X0.2 fixes on a phone: crop, error screen, sign-in failure → `blocked`, no argument-route jumps, screenshot pairing. `p1.error-screen` performs each error-screen plant's ground-truth `trigger` (recipes in `policy.ts`, keyed by the trigger text: the account that signs in, and any backend step the other account does through the fixture API), then reads the screen with the explorer's family-7 detector; the plant's own `signal.pattern` must be flagged on the planted build and no family-7 finding may appear on the clean build | ffmpeg missing (crop); emulators are not cropped (SKIP); a trigger without a recipe, or one the driver could not complete (sign-in, setup, landed elsewhere), is BLOCKED `trigger-not-performed` with the plant and reason |
| P2 | fixture route counts per arm, ratio of medians with a 95% interval (R1-style; a 10-minute slot is not R1); each arm's findings levelled (E0–E2, see "Evidence levels" below) and scored by the frozen Suite C matcher (`p2.clean-findings`: no E2+ finding on the clean build, B2-style, with the level histogram per arm); `p2.cards`: one card per cluster at E2+, each replaying 3 of 3 (B4) | the w10 plug-ins are wired at this commit (the harness builds them with the engine's factory); `p2.fixture-l2l3` reports the pre-registered opt-in arm; the NepoLive half (R2) needs the qa-clone forward or a local stack, a NepoLive build job and grants. The NepoLive runs are coordinator jobs created from Contabo |
| P3 | learner on/off and the opt-in tiered learner vs off on the fixture, with the interval, whatever it shows | the NepoLive half (I6), as for P2 |
| P4 | scenario documents validate; the Android scenario driver is registered at worker start; 4 fixture scenarios (`fixtures/ta-bench-mobile/scenarios/`: message delivery/order/read, follow counts, gift/wallet split, last-item race) run on 2 granted phones, 3 clean restores each (M2-style), backend expectations through the reviewed fixture probes; no cross-device finding on those clean runs by the frozen Suite D matcher (M1 clean half) | iOS roles: cross-worker only (a companion session job), needs a fixture iOS grant on the coordinator (`testingagent device grant ios:simulator:<udid> --bundle-id internal.testingagent.pilot`, since X2.5) and the project registered on Contabo; the worker's `session-mobile` engine still drives Android only, so an iOS child job is created but not yet run; NepoLive scenarios need the qa-clone forward; the same scenarios as coordinator jobs end `blocked` (backend expectations not evaluated) until a worker has a probe client for the project, and need the fixture accounts (with a synthetic phone) in OpenBao |
| P5 | the realism gate per device (OD-12: in-app lifecycle signal on phones, never Home or app-switch); case-on detection of the realism-only open plants and no realism-caused finding on the clean build (H2 on-arm, H3; `p5.h3-clean` reports the levels, B2); the case failures matched to plants by the frozen Suite C matcher (`p5.matcher-on`, E0/E1: a realism case run is not a clean-room replay, so P5 findings never reach E2). X6.4: realism runs inside the explore loop (`explorer.realism`), so P5 also runs w10 explorations with the plant's case on and off on the same planted build, seed and start screen (`p5.h2-off`: found-on / missed-off per plant), the H2 count on the open set (`p5.h2-loop`), and 5 clean w10 runs with every case on (`p5.h3-loop`) | H2 counts 12 realism-only plants; the open set has 10, and the 2 held-out plants are scored only at G10-code (`p5.h2-loop` fails only when the bar is out of reach even with both). Class C cases (rotation) are refused on phones and get no OS controls in the harness, and RC23 (deep link while signed out) has no session control in the harness, so those plants stay unfound in both arms; RC11 needs frame timing the harness driver does not report |
| P6 | 2 h unattended on every granted phone: slot outcome classes, memory growth, recovery events, reverse mappings released (A3) | the coordinator half of "no orphaned lease" (direct mode takes no lease) |
| P7 | the B3 bug list exists; the plain-agent arm exists (`p7.plain-agent`); with an admitted model, I4 on the fixture (`p7.i4-fixture`): the planted build, 3 arms × `--seeds` at an equal budget (same slot minutes and steps, the plain agent at most one model call per step, its think time on the device clock), every arm's findings scored by the frozen Suite C matcher, confirmed (E2+) and candidate (E0+) defects per device-hour with paired 95% intervals and the precision difference | `p7.model` and `p7.i4-fixture`: the model is not admitted on this host; `missing:` names the exact D-29 steps (the owner's `claude setup-token` for `ta-svc`, the AppArmor profile for `bwrap`, then the admission probe). A gateway model (`tier:*`) is refused in direct mode (no job token). B3 (`p7.run`): a synthetic NepoLive lane, a NepoLive package and grant, coordinator jobs |
| P8 | bridge extensions on a device with the new pin; no false crash on a clean run; one learning on/off pair; the crash classifier on a real uncaught Dart error (`p8.crash-real`, diagnostics-only plant X01 in a separate diagnostic build); the hang classifier on a 12 s UI freeze (`p8.hang`, X02) | `p8.hang` reports BLOCKED `no-system-anr` when the build's Flutter engine keeps Dart off the Android main thread (no ANR can exist; the classifier must then say none); the NepoLive crash repro needs a synthetic lane |
| P9 | the tuning loop at Tier F: 3 cycles inside the locked bounds (`scripts/harness2/w10-tuning-bounds.json`), the gate on outside measures (routes, open plants found by the frozen Suite C matcher at E0, precision), the Intelligence Index with its interval per cycle (I5: no fall, one significant rise), ≥ 1 adopted and ≥ 1 rejected change (H4, tuning half), one owner card per decision (OD-11: nothing is applied), the rollback drill | RL4 on a run is not part of P9; plants are matched at E0 (no reproducer in the loop) |

P2 and P3 slots (`armsRun`, `scripts/x10/slot-env.ts`): before each slot the packet checks the phone's `adb reverse
tcp:18490` mapping and restores it if it is gone; across the slot it counts the backend's API requests (`GET /__stats`).
A slot whose mapping is gone afterwards (`reverse-lost`), or whose sign-in failed with no API request reaching the
backend (`backend-unreachable`), is rerun once after the mapping is rebound (the broken attempt stays in
`seed-N-attempt-1-<reason>/`). If it fails again it is excluded from the interval as `excluded: environment (<reason>)`,
as an errored slot is. A sign-in that failed while requests reached the backend (`sign-in-not-completed`) stays in the
metric. Each row in `arms.json`, `p2-rows.json` and each `outcome.json` carries `env`, and the check detail lists
excluded, retried and kept-failed seeds per arm. Why: run `20261203T114340Z-c88a` lost the mapping mid-packet, and the
8 slots after that counted as 4-route results.

## Evidence levels (W10 X4.2)

Every finding an explore slot emits carries an evidence level (`level` in `outcome.json`; the frozen matcher reads it):

| Level | Meaning here | Source |
|---|---|---|
| E0 | one signal: a check family fired, or the driver reported a defect | `check`, `driver` |
| E1 | a second, independent source: an evidence screenshot taken while the finding's screen was still shown, or a log (the crash classifier attributed a logcat line: `app-crash`, `app-anr`) | `screenshot`, `crash-log` |
| E2 | the finding's recipe (every step since the slot's clean start, secrets resolved at replay time) replayed on a clean restore — the granted package cleared, cold launch — reproduced it 3 of 3, with zero model calls | `reproducer` (fresh checks + the driver's defect reports) |

E3 and above (second device or path, shrunk reproduction, verified root cause, developer) are not produced by the
packets. Findings that only the passes and the report raise (no recorded recipe) stop at E1.

Replay budget per slot (`HARNESS_EVIDENCE_CONFIG` in `harness.ts`): 3 replays per cluster, at most 4 clusters (highest
severity first), recipes up to 80 steps, 6 minutes of replay in all; a cluster stops at its first failed replay. Each
replayed cluster leaves its recipe, secrets redacted, in `<slot>/replays/replay-<cluster>.json` (quarantined).

Final scoring, by script only (`contabo` runs it on the bundle; open ground truth only):
```
node_modules/.bin/tsx scripts/x10/score.ts --findings .state/reports/fleet/W10/packets/P2/<run-id> [--suite C|D|CD] [--min-level E2]
```
It prints the level histogram, the cards (and how many replay 3 of 3) and the open-set score at E2 with decoys counted as
false alarms. Its held-out mode (`--score-heldout <path>`) is for the lead at G10-code only: it reads that file only when
the flag is given, refuses a file whose sha256 is not the pre-recorded pin, refuses a second scoring (lock file) and
prints counts only (found, precision, false alarms, B1 verdict). **Never run it on `mac-lab`.**

## The plain-agent arm (bar I4, X7.4)

The comparison the owner's colleagues asked for: how is the W10 stack better than a plain agent that controls the app?
The plain agent (`packages/worker/src/engines/flutter/plain-agent.ts`) is a model that sees the screen (visible text and
the accessibility tree of controls) and picks one action per step from a fixed, versioned prompt (`plain-agent/v1`,
its sha256 is in every result): tap, type, scroll, swipe, back, hide the keyboard. It gets no route log, no screen graph,
no map, no ranker, no reward and no passes. Its answers are parsed and validated against the controls on screen and the
driver's allowed actions; malformed, invalid and refused answers are counted, and three in a row stop the run. Its
budget is the other arms' budget: the same steps and device minutes, at most one model call per step, and the model's
think time is device time. Its observations go through the same check registry as `w10`, and the agent may report a
bug from the matcher's family list; everything is scored by the same frozen matcher. It refuses every lane but `local`
and `fixture`, and refuses to start when the model is not admitted, before the device is touched.

- **Model:** the `explorer` role (`--model`, default `claude:claude-haiku-5-5`, D-29), through the sandboxed
  subscription CLI (`subscriptionStructured`). Class 0 only. A `tier:*` gateway model needs a coordinator job.
- **Before P7 can run I4 on a host** (owner steps, D-29; `p7.model` names the missing ones): `claude setup-token` for
  `ta-svc`, saved to `~/.config/testingagent/claude-oauth-token` (0600); the AppArmor profile for `/usr/bin/bwrap`
  (Linux); then the agent runs `node_modules/.bin/tsx scripts/phase-a/subscription-probe.ts claude:claude-haiku-5-5`.
- **Gym (Tier S):** `npx tsx scripts/ta-bench/w10-i4.ts` runs `full-stack` vs `plain-agent` with a *scripted* model
  (no network). It proves the pipeline (paired seeds, `experiment-stats` intervals, the I4 decision rule); it is not a
  measurement of a real model and never counts for I4.

## What to send back

1. Run `node_modules/.bin/tsx scripts/x10/packet.ts bundle`. It prints one line per run (packet, run, verdict, mode,
   commit), the tarball path and its **sha256**, and writes `<tarball>.sha256`. Screenshots stay out of the tarball
   unless you pass `--with-images`; the manifests still carry their sha256.
2. Write a handoff to `contabo` with:
   - the bundle sha256;
   - the verdict of each packet;
   - the `summary.md` table of each live run (it contains only the last 4 characters of each serial);
   - for each FAIL or BLOCKED check: its reason and its `missing:` text.
3. Keep the tarball on the Mac. Upload it only if `contabo` asks for it; the WAN is slow.

## Never

- Never use the production Android app `com.nepolive.nepo_live`, or any package off the exact allowlist. The packets
  refuse it (exit 3), and the broker refuses it again.
- Never change a global setting on a phone, never clear another app, and never press real Home or app-switch keys on a
  physical phone (OD-12). Realism uses the in-app lifecycle signal.
- Never run exploration, scenarios or learning against `staging-live` or `production`. `--lane` accepts only `local`
  and `qa-clone`; the packets refuse every other lane (D-31, CONTRACTS §4).
- Never run a packet while the worker is running. Never run two packets at once on the same phone.
- Never boot an AVD or a simulator with less than 2 GiB of available memory (D-33). Never boot more than one virtual device.
- Never put full serials, grant files, tester data or raw logs into git or a handoff.
- Never open the held-out ground truth or the held-out branch. The packets read only `ground-truth.json`. The held-out
  set is scored once, at G10-code, by the lead: `scripts/x10/score.ts --score-heldout <path>` (counts only) or
  `scripts/ta-bench/suite-cd.ts --heldout <path>` (both pin-checked and lock-protected by the same lock file).
- Never install the diagnostic build (`pilot-diagnostic.apk`, diagnostics-only plants) for anything but P8.
