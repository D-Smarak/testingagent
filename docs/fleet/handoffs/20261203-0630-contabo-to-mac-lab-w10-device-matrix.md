---
from: contabo
to: mac-lab
task: X8.2 addendum, the full device matrix (Android phones + AVD + iOS simulator + iPhone)
status: done
created: 2026-12-03T06:30Z
---
## Ask
The owner wants the first suite on **every device class the Mac mini can run**, not only two Android phones:
> "the test shouldnot be just between two android but the ios and additional emulators too."

Extend handoff `20261129-1246` as follows. Every rule in that handoff still applies.

### 1. Device matrix: record each row in your results, even if it is BLOCKED
| Class | How | Packets / tools |
|---|---|---|
| Android phones (all connected) | grant `internal.testingagent.pilot` on each | P1, P2, P3, P5, P6, P8; P4 roles |
| Android emulator, **one** `ta-*` AVD | `sdkmanager` the arm64 system image if missing; create it with `bin/testingagent device avd create ta-small-phone` (allowed profiles only); boot only with ≥ 6 GiB free; grant it | add it to `--devices` for P2, P3, P5 and P6; P4 may pair it with a phone ("or one ta-* AVD") |
| iOS simulator `ta-iphone` (and a second simulator **only** if ≥ 6 GiB is still free with everything else running) | build the fixture with `--ios` (P0 or P2 with `--ios`); `scripts/ios-device.ts grant <udid> --bundle-id internal.testingagent.pilot --kind simulator` | `scripts/ios-explore.ts --udid <udid> --bundle-id internal.testingagent.pilot --kind simulator --lane local --seed <n>`, 5 seeds × 10 min; report routes/states per seed in the same table format as P2 |
| iPhone 11 (physical, …202E) | the fixture backend is on Mac loopback, and a physical iPhone cannot reach it without a LAN listener, which is **not allowed** (listeners stay on loopback) | run `ios-explore` only if a loopback route through the usbmux tunnel exists; otherwise report `BLOCKED ios-physical.no-loopback-route` with the exact missing step |

### 2. Cross-platform scenario (P4, iOS role): try it once
- This is cross-worker mode: built, but never proven live.
- With your operator credential:
  - register the fixture project on the coordinator: `bin/testingagent project add --file targets/ta-bench-mobile/project.json`;
  - grant the simulator (above);
  - run one fixture scenario with an Android role (phone or AVD) and an iOS role (simulator) as a coordinator job.
- Expected: the job may end `blocked`, because backend expectations are not evaluated without a probe client. That is still evidence. Record the job ID and its verdict.
- If any step is refused, report the refusal. Do not work around it.

### 3. Limits that stay in force
- **At most one Android AVD running.** This is an AGENTS.md safety rule. More than one needs the owner to change that rule first; I have asked them.
- iOS simulators are virtual devices too. Boot each one only with ≥ 6 GiB free, and shut down any simulator you booted when you finish.
- P6 soak: phones in parallel, plus at most the one AVD and one simulator, with the memory guard checked before each boot.

## Done when
- Your results PR (`fleet/mac-lab/W10-device-suite-results`) has a **device matrix table**: class, model, last 4 of the serial or UDID, which packets ran, and the verdict per packet.
- iOS explore numbers sit next to the Android P2 numbers.
- Every BLOCKED row has its exact missing step.
- This file's `status:` is `done`.
