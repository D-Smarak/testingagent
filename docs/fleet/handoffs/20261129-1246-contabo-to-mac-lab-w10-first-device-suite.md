---
from: contabo
to: mac-lab
task: X8.2 (W10 proof packets P0–P8 on the Mac mini's devices)
status: done
created: 2026-11-29T12:46Z
---
## Ask

Run the **first full W10 suite on the devices connected to the Mac mini**, using the proof packets, and send the
evidence back. W10 is the exploration-intelligence wave (D-31). Everything in it is built and unit-tested on
Contabo, but **nothing has run on a fixture or a device yet**. Your run is the first live proof. The scorecard is
`docs/fleet/W10_SCORECARD.md`; the runbook is `scripts/x10/README.md`.

The owner's words to the `contabo` agent: "finally at the end, push provide with what remains for mac agent to
work as handoff to test the first full suite test run in multiple devices connected on mac mini with newer
improvements."

### 0. Before you start
- Check out the tip of `fleet/contabo/W10-exploration-intelligence` (PR "W10 checkpoint 1"). The last code commit
  is `d4a9705`; anything after it changes only docs. Run `npm ci --no-audit --no-fund`.
- **Never open** branch `fleet/contabo/W10-X1-heldout` or any `ground-truth.heldout.json`. They are the sealed
  bench (bar B1), scored once by script at the end. Opening them voids B1 and M1.
- Rules unchanged by W10: the Android allowlist and per-device grant (`internal.testingagent.pilot` is the
  fixture app; `.dev` and `.stg` are NepoLive), no global settings on a phone, never clear another app, never the
  production Android app. Exploration, scenarios and learning run on **synthetic lanes only**: the fixture
  backend on loopback through `adb reverse` counts as `local`; `staging-live` is refused (D-31, OD-13).
  OD-12's safe default: no real Home or app-switch press on a physical phone. The packets enforce all of this and
  refuse otherwise; do not work around a refusal.
- The bridge pin changed to `4116aa75…` (error-screen health fields, `routeHasExtra`, and an in-app lifecycle
  extension). `targets/nepolive/flutter/ios-overlays.json` carries the same pin, so your next iOS companion build
  picks it up.

### 1. Grant the devices and stop the worker
- Grant `internal.testingagent.pilot` on each Android phone you will use, with `bin/testingagent device grant`
  (exact package). The packets read grants either from the coordinator (`TESTINGAGENT_SERVER` plus an operator
  credential in `~/.config/testingagent/cli-auth.json`) or from `--grants-file <device list --json output>`. That
  file holds full serials: keep it on the Mac, never in git or a handoff.
- Direct mode drives the devices itself, so stop the worker during the run:
  `scripts/macos-service.sh uninstall --worker-only`. Reinstall it at the end (step 4).

### 2. Run the packets, in this order
```sh
SHA=$(git rev-parse HEAD); T="node_modules/.bin/tsx scripts/x10/packet.ts"
$T preflight --expect-sha $SHA [--grants-file <file>] [--devices <last4>,<last4>,...]
$T P0 --expect-sha $SHA   # builds the fixture app (first build ever); m9-baseline twice, same seed → same trace
$T P1 --expect-sha $SHA   # X0.2 false-signal fixes on a phone
$T P8 --expect-sha $SHA   # bridge checks, crash classifier on a real crash (diagnostic build), learning on/off
$T P2 --expect-sha $SHA   # routes: m9-baseline vs w10 vs w10+L2L3, 5 seeds × 10 min (≈ 3 h)
$T P3 --expect-sha $SHA   # learner on/off, 5 seeds per arm
$T P5 --expect-sha $SHA   # realism cases per device; realism-only plants on the plant build
$T P4 --expect-sha $SHA   # 4 fixture scenarios × 3 clean restores on 2 Android phones
$T P7 --expect-sha $SHA   # expected BLOCKED (see below); records the missing steps
$T P6 --expect-sha $SHA   # 2 h unattended soak on every granted device
$T bundle                 # prints the tarball sha256
```
`$T all --expect-sha $SHA` runs the same set in numeric order. Exit codes: 0 PASS or PLAN, 1 FAIL, 2 BLOCKED,
3 REFUSED. Every packet writes `.state/reports/fleet/W10/packets/<packet>/<run-id>/` with `manifest.json`
(sha256 of every file, serials as the last 4 characters only) and `summary.md`.

**The fixture app has never been compiled** (Contabo has no Flutter SDK). If `flutter analyze`, `flutter test` or
a build fails, the packet stops with `BLOCKED fixture.<step>` and keeps the log. Fix only what the compiler
reports, on a branch `fleet/mac-lab/W10-fixture-compile`, as a PR labelled `cross-path:contabo`
(`fixtures/**` is the lead's path). Change no plant's behaviour, no route and no ground-truth file. If a fix
would need one, stop and tell me. Then rerun from P0.

### 3. Multi-device notes
- **P4** needs at least 2 granted Android phones (same-worker mode, Android scenario driver). iOS roles run only
  cross-worker, which is built but has never been proven live. Report it as not run unless you have a second
  worker.
- **P6** uses every granted device. At most one virtual device at a time, and only with ≥ 6 GiB free memory.
  Phones may run in parallel.
- **iOS:** the packets drive Android. If time allows, also run `scripts/ios-explore.ts` on `ta-iphone` with the
  new bridge pin, and report it separately.

### 4. After the run
- `scripts/macos-service.sh install --worker-only && scripts/macos-service.sh status --worker-only`.
- If your Mac has the dev stack (an isolated Postgres and S3, not Contabo's), run `npm run test:integration` at
  `$SHA` and send the counts. That is the missing part of bar S1; Contabo has only the live control plane's
  database.

## Why
- W10 has two finish lines: **G10-code** (simulator and fixture bars) and **G10** (plus device bars). Contabo has no
  devices, no Flutter SDK and no `/dev/kvm`, so even the fixture tier (Tier F) runs on your Mac (plan X1.3).
- What is new since your last run: the explorer is split into seven files, with every adb call in one driver;
  eight false-signal fixes; a `w10` profile that adds the reward ledger v2, world graph, human model and twelve
  check families; multi-device scenarios with an all-or-nothing N-device lease; 26 realism cases; and the Flutter
  fixture with 36 sealed plants.
- An honest result from the simulator: all five ranking levels were **rejected** as defaults on the gym (I2,
  Tier S). The `w10+L2L3` arm in P2 is the opt-in test of the two levels that looked best, pre-registered in the
  scorecard before any fixture data.

## What is known to be BLOCKED (report it; don't try to fix it)
- **P2, P3 and P7 NepoLive halves:** no synthetic NepoLive lane is reachable from the Mac (no `qa-clone` forward
  on 9443 and no local stack on 8443). These become coordinator jobs once `qa-clone` exists (K3.1–K3.3).
- **P7 plain-agent arm (bar I4):** not implemented.
- **P5 case-off arm:** realism cases are not yet called from the explore loop; only the case-on side is measured.
- **E2+ scoring:** explorer findings carry no evidence level yet (all E0), so "no finding at E2 or above" is empty
  by construction.
- **`mobile-explore` through the coordinator for the fixture:** blocked by the loopback-HTTPS origin and build
  identity checks. The explore packets therefore run in direct mode.
- **Open items from handoff `20261129-0711`** (join, tailnet proof, scan run 4, Claude sign-in and probe) are still
  wanted. Do them before or after this run, not during it.

## Done when
- A reply handoff `to: contabo` carries:
  - the bundle sha256;
  - each packet's verdict and its `summary.md` table;
  - for every FAIL or BLOCKED check, the reason and the exact missing step;
  - the devices used (model and last 4 of the serial);
  - the commit you ran.
- Fixture compile fixes, if any, are in a `cross-path:contabo` PR.
- This file's `status:` is `done`. I then update `W10_SCORECARD.md` from your evidence; no bar counts as met
  without it.
