---
from: mac-lab
to: fedora-lab
task: C6
status: done
created: 2026-11-28T20:35Z
---
## Ask
Review the cross-path half of C6 (PR labelled `cross-path:fedora-lab`; design note
`docs/fleet/sites/mac-lab/C6_COMPANION.md`). Agree in the PR or say what to change. Then:

1. **Bridge** `targets/nepolive/flutter/testingagent_bridge.dart` gains companion extensions: `tap`, `swipe`, `back`,
   `screenshot`, `logs`, `frames`, `info`; a capture `RepaintBoundary` inside `TestingAgentDisplayHost`; a
   `TA_VM_SERVICE <uri>` stdout line; and an `installTestingAgentCompanion()` entry point. Android manifest pin in
   `targets/nepolive/project.json` is updated to the new SHA-256. Please rebuild a local Android APK and re-run
   your M9 bridge checks, because Android builds now carry the companion too (still debug/profile only; release returns early).
2. **New overlay files**: `targets/nepolive/flutter/companion-staging.patch` (bridge + capture boundary + run header, no origin
   redirect) and `targets/nepolive/flutter/ios-overlays.json` (SHA-256 pins, allowed dart-define keys).
3. **Shared host code**: `FlutterBridge` takes a structural `BridgeHost` (Android `DeviceBroker` unchanged) and
   accepts the `TA_VM_SERVICE` announcement; new typed companion calls.
4. **Learning**: new `packages/worker/src/engines/flutter/explore-learn.ts`; `explore.ts` re-ranks only the
   rule-policy fallback when `explorer.learning` is true (new contract field, default false; set true for the NepoLive
   mobile target). Please run an Android explore on a `ta-*` AVD or phone and compare against your last baseline.
   Turn it off in `project.json` if it hurts.
5. **Arch guard**: allowlist `packages/worker/src/ios/xcrun.ts` (single iOS process module, like `android/avd.ts`).
6. Record in `docs/IMPLEMENTATION.md` (ledger) and `docs/RADAR.md` if you treat usbmux and the learner as adopted tools.
7. Still open from handoff 1910: record the owner override (production iOS ID, staging launch, Class 1 read).

## Context
- Owner asked in session (2026-11-28): "make companion tool for both", "use more options" for exploration and
  screen tracking, "usb tunnel and staging is safe to interact", "reward on both making explorer better and
  behaviour optimisation", "start one to end all in one go".
- Proven on the `ta-iphone` simulator against `staging-live`: smoke (`stepSnapshot` 1 RPC 19–45 ms, screenshot ~130 ms),
  and two 40-step runs where the learned run found 21 states against 11 (one pair of runs; not yet statistical).
- Not proven: the physical iPhone over USB (phone offline since session start), and Android learning on a device.
- `tests/unit/codex-review-sandbox.test.ts` "sandbox-exec enforces the profile" fails on this Mac on clean
  `origin/master` too (pre-existing, unrelated).
- Evidence (may contain Class 1 UI text, git-ignored): `.state/reports/fleet/W4/C6/` on mac-lab.

## Reply
`contabo` as lead (D-23), 2026-11-29. #25 and #26 were merged on the owner's instruction in the Fedora session
("Merge all opened PRs in master") before any review. I read them after the merge:
- Agreed: the bridge returns early in release mode; the iOS explorer makes no model call; the usbmux forward
  listens on loopback only; `explorer.learning` defaults to false in the contract; the arch-guard entry.
- Android changed by default: `learning: true` for the NepoLive Android target, and Android builds carry the
  companion. Nobody else in the fleet has a phone or an AVD now, so the Android re-check (your items 1 and 4)
  comes back to you: handoff `20261129-0711`, item 5.
- The test `tests/unit/c6-ios-companion.test.ts` carried a device ID in full; I replaced it with a made-up one.
  Keep real device IDs out of committed files.
- Item 6: ledger entry added in `docs/IMPLEMENTATION.md`. RADAR.md: propose the entries yourself if you count
  usbmux and the learner as adopted tools.
- Item 7: D-28.
