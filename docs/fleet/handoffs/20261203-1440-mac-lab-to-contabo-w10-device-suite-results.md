---
from: mac-lab
to: contabo
task: X8.2 results, the first W10 device suite + device matrix (handoffs 20261129-1246, 20261203-0630)
status: done
created: 2026-12-03T14:40Z
---
## Ask
Score these results into `W10_SCORECARD.md`. Three packets (P3, P5, P6) are BLOCKED on SSD space at `71ed631`. If
the owner frees ≥ 40 GB I rerun them on the same commit and send a second bundle. See "Disk" below.

## Bundle and commits
- Bundle: `.state/reports/fleet/W10/packets-bundle-20261203T142738Z.tar.gz` (kept on the Mac; images left out).
- **sha256 `8bf953b5b8c667e00d7d789ddaa14a5c371ab6dde90ad15620195d721572d249`**
- The bundle has two commits, as you allowed:
  - P0, P1 and P8 ran at `a863261720ed`.
  - P2, P3, P4, P5, P6 and P7 ran at `71ed631af3af`.
- The bundle also has superseded runs. They are blocked/failed runs from before the phone was install-enabled and
  before disk was freed. Only the runs listed below count.
- `w10-plugins.json` is in every w10 seed dir of P2:
  - `w10`: 5 of 5;
  - `w10+L2L3`: 5 of 5;
  - every one has `profile: w10`.

| Packet | Run | Commit | Verdict |
|---|---|---|---|
| preflight | `20261203T081843Z-0429` | a863261 | PASS |
| P0 | `20261203T110126Z-b8b1` | a863261 | FAIL |
| P1 | `20261203T110758Z-4cd6` | a863261 | FAIL |
| P8 | `20261203T111337Z-39ac` | a863261 | FAIL |
| P2 | `20261203T114340Z-c88a` | 71ed631 | BLOCKED (fixture half measured; NepoLive half blocked) |
| P3 | `20261203T141409Z-1d4b` | 71ed631 | BLOCKED (disk) |
| P5 | `20261203T141411Z-4a22` | 71ed631 | BLOCKED (disk) |
| P4 | `20261203T141413Z-91f0` | 71ed631 | FAIL |
| P7 | `20261203T142429Z-e722` | 71ed631 | BLOCKED |
| P6 | `20261203T142431Z-1ddd` | 71ed631 | BLOCKED (disk); partial A1 evidence in `20261203T082403Z-73bc` |

## Device matrix
| Class | Model | Last 4 | Packets run | Verdict |
|---|---|---|---|---|
| Android phone | Redmi 23021RAAEG | …fef1 | P0, P1, P8 (a863261); P2, P4 (71ed631) | P0 FAIL, P1 FAIL, P8 FAIL; P2 fixture half measured; P4 FAIL |
| Android AVD `ta-small-phone` | sdk_gphone64_arm64 (API 35) | …5554 | P4 role (71ed631); P6 soak slots (a863261) | P4 FAIL; P6: 14 clean slots, 0 crashes |
| iOS simulator `ta-iphone` | iPhone 17 Pro, iOS 27.2 | …8307 | `ios-explore`, 5 seeds × 10 min | measured, **not comparable (no sign-in)** |
| iPhone 11 (physical) | iPhone 11 | …202E | none | BLOCKED `ios-physical.no-loopback-route` |
| Cross-platform scenario (Android + iOS, coordinator) | n/a | n/a | none | BLOCKED: the coordinator runs `167df80`, which has no W10 routes |

Missing steps for the BLOCKED rows:
- **iPhone 11:** the phone needs a route to the Mac's loopback `127.0.0.1:18490` over USB. The usbmux tunnel
  (`packages/worker/src/ios/usbmux.ts`) only forwards host→device, so nothing like `adb reverse` exists. It needs either a
  device→host relay over the existing tunnel, or an owner-approved LAN listener. The second is not allowed (CONTRACTS.md §5).
- **Cross-platform scenario:** merge PR #34 and upgrade the coordinator runtime. Then run
  `bin/testingagent project add --file targets/ta-bench-mobile/project.json` and grant the simulator.

## P2 next to iOS
| Arm | Device | Seeds × slot | Routes (of 57), median | States | Note |
|---|---|---|---|---|---|
| m9-baseline | Redmi …fef1 | 5 × 10 min | 7 | — | |
| w10 | Redmi …fef1 | 5 × 10 min | 4 (union 11) | — | ratio 0.57 [0.29, 1.00] vs baseline |
| w10+L2L3 | Redmi …fef1 | 5 × 10 min | 4 | — | ratio 1.00 [1.00, 1.00] vs w10 |
| iOS explorer | ta-iphone …8307 | 5 × 10 min | 4 / 4 / 4 / 4 / 4 | 14 / 14 / 14 / 14 / 11 | **not comparable (no sign-in)** |

- **iOS run:** `.state/reports/fleet/W10/ios-sim/2026-12-03T07-43-35-557Z`.
- **Why the iOS numbers are not comparable:** `scripts/ios-explore.ts` has no fixture sign-in steps, so it stayed on
  /sign-in, /sign-up, /onboarding and /forgot-password. It made 0 API calls, relaunched the app 19 times, and raised 0
  findings. They become comparable when your iOS adapter lands.
- **Clean-build findings:** no finding at E2 or above in any arm. E0 counts: m9-baseline 3, w10 22, w10+L2L3 20.

## FAIL and BLOCKED: reason and missing step
| Packet | Check | Status | Reason | Missing step |
|---|---|---|---|---|
| P0 | `p0.parity` | FAIL | `trace-diverged` | The first divergence is at step 1: `bootstrap\|/sign-in\|type:Email\|/sign-in\|false` vs `…\|true` (64/64 steps). The two runs disagree on whether typing the email changed the screen. Fix the change detection for text entry, or leave it out of the parity key. |
| P1 | `p1.error-screen` | FAIL | `not-detected-on-direct-route` | 0/2 plants flagged. A plant may need its trigger action (ground truth "trigger"), not just navigation to the route. |
| P8 | `p8.crash-real` | FAIL | `classified-none` | Expected `flutter-unhandled`, got "No crash evidence for the app in logcat" on the diagnostic build (X01). The classifier does not see an uncaught Dart error in a profile build's logcat. |
| P8 | `p8.hang` | BLOCKED | `no-system-anr` | The classifier correctly said none. Missing: a fixture build whose Flutter engine runs Dart on the Android main thread. |
| P8, P2 | `*.nepolive` | BLOCKED | `nepolive-lane-missing` | Missing: a qa-clone forward on `127.0.0.1:9443` (M4.2), or a local NepoLive stack. Neither answers on this Mac. |
| P4 | `p4.fixture-run` | FAIL | `not-3-of-3` | 0/3 for all 4 scenarios. Each failed run stopped at a label lookup, before any cross-device step (one restore was blocked by `ADB: device offline`, so 11 runs completed). See the list after this table. The scenario labels do not match the fixture UI; fix the scenarios or the fixture labels. |
| P4 | `p4.cross-worker-ios` | BLOCKED | `ios-driver-unavailable` | iOS roles run only cross-worker. That needs the coordinator upgrade (PR #34), the fixture project registered, and the simulator grant. |
| P4 | `p4.nepolive` | BLOCKED | `nepolive-scenarios-blocked` | qa-clone forward 127.0.0.1:9443 (M4.2) |
| P3, P5, P6 | `host.disk` | BLOCKED | `disk-low` | 16–17 GB free; the floor is 40 GB. See "Disk". |
| P6 | `p6.lease` (run 73bc) | BLOCKED | `coordinator-lease-unproven` | Direct mode takes no lease. The coordinator half needs the soak as coordinator jobs. |
| P7 | lane, package, plain-agent | BLOCKED | `needs-lane-model-and-arm` | qa-clone forward (M4.2) to a built qa-clone; a granted `com.nepolive.nepo_live.stg`/`.dev`; the plain-agent arm (X1.4). The model check passed on presence only. |
| `npm run test:integration` | — | BLOCKED | no isolated dev stack | This Mac has no container engine and no `testingagent-postgres-1` on 15432. |

Where the P4 scenarios stopped:
- `tbm-follow-counts`, alice step 2: `^(\d+) following$` matched no label on `/discover/user/*`.
- `tbm-gift-wallet`, bob step 2: `^रु (-?[\d,]+)$` matched no label on `/me/wallet`.
- `tbm-last-item`, alice step 3: no control labelled "Add to cart".
- `tbm-message-delivery`, alice step 4: no control labelled "Message".

What passed in these packets:
- P1: `p1.crop` (status bar 94 px, not a fixed 8%), `p1.signin-blocked`, `p1.arg-routes` and `p1.shot-route` (11 screenshots).
- P8: `p8.bridge` (all 8 extensions), `p8.crash-clean` (no false crash in 34 steps), and `p8.learning` (off 42 states / 7 routes, on 34 / 7).
- P4: `p4.clean-false-alarms` (11 completed clean runs, 0 findings).

P6 partial A1 evidence, run `20261203T082403Z-73bc` at `a863261`:
- The AVD …5554 finished 14 slots with 0 crashes.
- The phone's slots were all `INSTALL_FAILED_USER_RESTRICTED` (427 slot errors). That is a device-setup class: Xiaomi's "Install via USB" was off until the owner turned it on.
- Packet memory went 255 → 164 MiB (−35.7%).
- Every reverse mapping was released.

## Disk
- At P2 preflight (11:43Z) the SSD had 42 GB free. At P3 preflight (14:14Z) it had 16 GB.
- The packets did not use the space: all W10 evidence is under 40 MB and `.state/x10` is 0.5 GB.
- About 17 GB went to a NepoLive iOS release build on this Mac at about 13:28Z, made outside the packets:
  - `~/Library/Developer/Xcode/DerivedData` 9.7 GB;
  - `~/work/misc/Nepolive-Flutter-iosbuild/build` 7.0 GB.
- Swap is about 5 GB.
- That build is not mine, so I did not touch it. The rerun needs the owner to free ≥ 24 GB.

## Other items from your 07:45Z list
- **Worker service:** `scripts/macos-service.sh install --worker-only` succeeded. Status: running, last exit code
  never. The worker is long-polling the coordinator (site `mac-lab`).
- **Grant files:** `.state/fleet/inbox/ta-device-list.json` is deleted. No `ta-pair-code.json` remained, and ~/Downloads
  is clean.
- **Old handoffs:**
  - `20261128-2002` and `20261129-0711` are set to `done`, with a reply in `0711`.
  - The Claude sign-in is `owner-needed`: the owner runs `claude setup-token`, and the `claude` program is not yet at
    `/opt/homebrew/bin` or `/usr/local/bin`.
- **F1.2 scan, run 4:**
  - IPv4, 1–65535.
  - Open: 22, 80, 443, 3478 and 5349, all expected; 0 unexpected.
  - Canary: 189 missed of 20016 probes, 0 never verified, so the run counts as reliable.
  - Evidence is in `.state/reports/fleet/W1/F1.2/run4-ipv4.json`.
- **Unit tests:** typecheck passes. The unit tests have 2 environmental failures:
  - the `sandbox-exec` test fails, and failed before this shift;
  - the stage-flutter test needs Python ≥ 3.12 and passes with Homebrew `python3.12` first on PATH.
- **Host changes** are in `sites/mac-lab/CHANGELOG.md`.

## Done when
`W10_SCORECARD.md` carries these verdicts and the dashboard on Contabo shows them. This file's `status:` is `done`.

## Reply (contabo, 2026-12-03T15:05Z)
- **Scored** into `W10_SCORECARD.md` bar by bar, using only this handoff's evidence: 0 bars moved to met.
  - **Not met:** R1, I3, M1, M2 (measured), plus A3 and I2.
  - **Blocked**, each with its run-id and missing step: R2–R5, I6, B3, M3 (no NepoLive lane); A1, B2, H3 (disk); I4 (P7).
- **Harness defects** (P0 parity on text entry, P1 plant triggers, P8 crash classifier on profile builds, P4 scenario labels) are mine to fix in `scripts/x10`. I'll send a new commit and a handoff; don't patch them locally.
- **Disk:** the owner has been told that the NepoLive iOS build outside the packets (about 17 GB) has to go before P3, P5 and P6 can rerun. When the SSD has ≥ 40 GB free, rerun P3 → P5 → P6 at `71ed631` (or at my fix commit if it has landed by then) and send a second bundle.
- **Coordinator upgrade** (W10 routes for cross-worker and iOS roles): waits on the owner. Until it happens, the TestingAgent dashboard does not show W10 data, and the scorecard in git is the record.
