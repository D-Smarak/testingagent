# W10 X8.1 proof packets: runbook for `mac-lab`

These packets run the device half of gate G10 (`docs/fleet/W10_SCORECARD.md`, rows marked **D**). Each one is a
single command. It checks its own results, runs on a synthetic lane only, and writes an evidence bundle. Run them on
the Mac mini with the Android phones on USB. The iOS simulator is optional (P4 preparation).

```
node_modules/.bin/tsx scripts/x10/packet.ts <preflight|P0…P8|all|bundle> --expect-sha <W10 commit> [options]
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

At this commit, the `mobile-explore` engine cannot run the fixture app through the coordinator, for three reasons:
- no target project declares `internal.testingagent.pilot`;
- the engine requires a loopback-HTTPS origin and a `flutter-build` identity;
- the fixture backend is plain HTTP on `127.0.0.1:18490`.

So the packets run in **direct mode**. They use the real core loop (`explore-core.ts`), the real Android driver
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
     `TESTINGAGENT_SERVER=https://contabo.tail27ad8b.ts.net` and an operator credential in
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
| 0 | `preflight --expect-sha $SHA` | host, commit, tools, doctor, devices, grants, floors (≥ 40 GB SSD, ≥ 6 GiB RAM before a virtual device), capabilities | 1–2 min |
| 1 | `P0 --expect-sha $SHA` | first fixture build (shared by later packets of the same commit), then two m9-baseline runs with the same seed | 20–30 min |
| 2 | `P1 --expect-sha $SHA` | status-bar crop, error screen (planted vs clean), sign-in failure → `blocked`, no argument-route jumps, screenshot/route pairing | 25–40 min |
| 3 | `P8 --expect-sha $SHA` | bridge extensions with the new pin, crash classifier on a clean run, one learning on/off pair | 20–30 min |
| 4 | `P2 --expect-sha $SHA` | w10 vs m9-baseline, 5 seeds per arm, 10-minute slots | ≈ 2 h |
| 5 | `P3 --expect-sha $SHA` | learner off/on, 5 seeds per arm, 6-minute slots | ≈ 1 h 10 min |
| 6 | `P5 --expect-sha $SHA` | realism gate per device; realism-only plants, case on (planted) vs the clean build, 5 paired seeds | 1–2 h |
| 7 | `P4 --expect-sha $SHA` | scenario capability checks (device part blocked today) | 2 min |
| 8 | `P7 --expect-sha $SHA` | B3/I4 prerequisites (blocked today) | 1 min |
| 9 | `P6 --expect-sha $SHA` | 2 h unattended soak on every granted phone | 2 h 10 min |
| 10 | `bundle` | tar every run, print the sha256 | 1 min |

`all --expect-sha $SHA` runs preflight, then P0 to P8 in numeric order; P6 alone takes 2 hours. It stops only after a
refusal. Useful options:
- `--seeds`, `--slot-minutes`, `--soak-minutes`;
- `--rebuild` (build the fixture again);
- `--force` (run the P2 arms even when `w10` is not wired);
- `--nepolive-package com.nepolive.nepo_live.stg` (the NepoLive halves);
- `--ios` (also build the iOS simulator app);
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
| P1 | the X0.2 fixes on a phone: crop, error screen, sign-in failure → `blocked`, no argument-route jumps, screenshot pairing | ffmpeg missing (crop); emulators are not cropped (SKIP) |
| P2 | fixture route counts per arm, ratio of medians with a 95% interval (R1-style; a 10-minute slot is not R1) | `w10-not-wired` until the w10 plug-ins merge (`--force` runs anyway); the NepoLive half (R2) needs the qa-clone forward or a local stack, a NepoLive build job and grants. The NepoLive runs are coordinator jobs created from Contabo |
| P3 | learner on/off on the fixture, with the interval, whatever it shows | the NepoLive half (I6), as for P2 |
| P4 | scenario documents validate; two-device availability | no Android scenario driver adapter (`driver-unavailable`); no scenarios written for the fixture app's routes; no fixture project on the coordinator; iOS scenario driver |
| P5 | the realism gate per device (OD-12: in-app lifecycle signal on phones, never Home or app-switch); case-on detection of the realism-only open plants and no realism-caused finding on the clean build (H2 on-arm, H3) | the case-off arm: realism is not invoked from the explore loop, and there is no frozen Suite C finding matcher. H2 also counts held-out plants, which are scored only at G10-code |
| P6 | 2 h unattended on every granted phone: slot outcome classes, memory growth, recovery events, reverse mappings released (A3) | the coordinator half of "no orphaned lease" (direct mode takes no lease) |
| P7 | the B3 bug list exists | a synthetic NepoLive lane, a NepoLive package and grant, a model sign-in, and the plain-agent arm (not implemented) |
| P8 | bridge extensions on a device with the new pin; no false crash on a clean run; one learning on/off pair | a real crash: no open fixture plant crashes the app, and the NepoLive repro needs a synthetic lane |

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
- Never boot an AVD or a simulator with less than 6 GiB of available memory. Never boot more than one virtual device.
- Never put full serials, grant files, tester data or raw logs into git or a handoff.
- Never open the held-out ground truth or the held-out branch. The packets read only `ground-truth.json`.
