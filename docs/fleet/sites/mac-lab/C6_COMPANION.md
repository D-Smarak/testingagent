# C6: in-app companion, iOS driver and reward learning

Owner request (2026-11-28, mac-lab session): one companion for Android and iOS, more observation options for
exploration and screen tracking, a USB tunnel to the iPhone, exploration against `staging-live` (owner: "safe to
interact"), and reward-driven learning for both the explorer and the human-behaviour parameters.

## 1. Shape

```
 Mac (mac-lab worker)                                    Device (iPhone / simulator / Android)
 ┌──────────────────────────────┐                        ┌──────────────────────────────────────┐
 │ scripts/ios-explore.ts       │                        │ NepoLive (profile/debug build)       │
 │  └ ios/explore-ios.ts        │                        │  + testingagent_bridge.dart          │
 │     ScreenGraph, rule policy │                        │    ext.testingagent.*                │
 │     ActionValueLearner       │  VM service (JSON-RPC  │    stepSnapshot  tap  swipe  back    │
 │     BehaviourOptimizer       │  over WebSocket)       │    enterText  screenshot  logs       │
 │  └ FlutterBridge (shared) ───┼── 127.0.0.1:<port> ───►│    frames  info  navigate  uiHealth  │
 │  └ ios/session.ts (grants)   │   simulator: direct    │  prints TA_VM_SERVICE <uri>          │
 │  └ ios/usbmux.ts (tunnel) ───┼── physical: usbmuxd ──►│  (VM service on device loopback)     │
 └──────────────────────────────┘      over USB          └──────────────────────────────────────┘
```

- **Companion:** the existing in-app bridge gains pointer input, back, a PNG capture boundary, a log ring and a
  frame-timing ring, plus `info`. The same Dart file ships on Android and iOS. Android keeps adb for app
  lifecycle; iOS needs no XCUITest, WebDriverAgent or OS screenshot tool for Flutter screens.
- **Transport:** the app's own Dart VM service (auth code in the URI, device loopback only). A simulator shares
  the Mac loopback. A physical iPhone is reached through `usbmuxd`, the daemon Xcode uses: TestingAgent opens a
  127.0.0.1 listener and pipes each connection to the phone's port over USB. Nothing on the phone changes, and
  the app keeps its own network to `staging-live`.
- **Builds:** `ios-local-build.ts --overlay companion-staging` applies a SHA-256-pinned patch: bridge install,
  capture boundary and `X-TestingAgent-Run` header. It has no origin redirect, so the app keeps its own backend
  and Firebase. The `local` overlay (loopback origin, pinned cert) is listed for `qa-clone` but is not built
  yet.
- **Safety:** exact bundle allowlist plus a per-device grant (`scripts/ios-device.ts grant`), every call gated
  on "the granted app process is ours and alive", and the companion's `lifecycleResumed` check. The mobile
  target's deny list applies. On `staging-live` the explorer also blocks outward-facing or tester-visible
  actions: purchase, gift, send, report, follow, like, bookmark, comment, post, upload, go live and similar
  (`STAGING_EXTRA_DENY`). Text fields only get synthetic inputs; no real credentials are typed.

## 2. Learning (both platforms)

`packages/worker/src/engines/flutter/explore-learn.ts`, persisted in `.state/learn/<target>-<platform>[-lane].json`.
It makes no model calls and uses no tokens.

| Learner | Learns | Signal | Policy |
|---|---|---|---|
| `ActionValueLearner` | value of an *abstract* action: route pattern × kind × label tokens, independent of ids, coordinates and data | `stepReward`: +1 new state, +2 new route, +3 per new finding, +0.5 per new API op, −0.25 no change, −1 app left or crashed | UCB1 with an optimistic prior for unseen actions; evidence decays ×0.8 per run |
| `BehaviourOptimizer` | think time, tap hold, swipe duration, settle wait | +1 the step had an effect, +0.3 new state, −1 app left, −elapsed/4 s | UCB per parameter over discrete arms; tries every arm first |

Human-like input: the tap point is jittered inside the target box (bounded normal); swipes follow an eased
curved path with real timestamps, so flings and velocity behave as they do for a person. The jitter PRNG is
seeded, and the seed is in `summary.json` for replay.

- **iOS:** candidates are the rule policy's pick plus every enabled control on the screen, including ones
  already tried (the learned value decides whether a repeat is worth it). Relaunch has a 12-step cooldown.
- **Android** (`explore.ts`): opt-in with `explorer.learning: true` (on for the NepoLive target in this
  change). Only the rule-policy fallback is re-ranked; AI planner, missions and oracles are unchanged.

## 3. Results (2026-11-28, mac-lab)

| Check | Result |
|---|---|
| Physical companion build (`prod_phase1`, profile, signed, `companion-staging`) | ok, `local-mac-uSgZwP` |
| Simulator build, arm64 only (`FLUTTER_XCODE_ARCHS=arm64`) | ok, `local-mac-uMwwHX`; Xcode 27 `lipo` issue resolved |
| Companion smoke on the `ta-iphone` simulator (iPhone 17 Pro, iOS 27.2) | connect 2.8–7.6 s; `stepSnapshot` 1 RPC, 19–45 ms; screenshot 483×1049 PNG in 125–142 ms; logs and frames rings ok |
| Explorer run 1, empty learner (40 steps, `staging-live`) | 11 states, 5 routes, 8 findings, total reward 36.8, 1.2 min, 0 relaunches |
| Explorer run 2, learned from run 1 | **21 states**, 6 routes, 10 findings, total reward **58.2**, 1.3 min; skipped the dead carousel "Next" and reached the phone sign-up and password-reset routes |
| Physical iPhone 11 (iOS, …202E) over the USB tunnel, build `local-mac-uSgZwP` | connect 2.1–2.6 s; companion RPCs 1–2 ms; `stepSnapshot` 1 RPC, 42 ms; screenshot 332×717 PNG in 445 ms |
| Explorer run 3, **physical iPhone**, learner carried over from the simulator runs | 18 states, 4 routes, 14 findings, total reward **63.2**, 0.9 min; observation p50 17 ms / p90 26 ms; 2 of 2069 frames > 32 ms; went straight to the learned phone-login path |
| Safety audit, all three runs | 0 taps on denied labels; typed values were synthetic only (fictional `555…` number, test password) |

Run 2 against run 1 is one pair of runs with different seeds, not a statistical result. The comparison to make
next is ≥ 5 seeded runs per arm, learner on and off. Findings in these runs: small touch targets, clipped text
and a broken image. They are UI-quality signals, not confirmed defects, and nothing was filed. Evidence (steps,
screens, summaries, console tails) is in `.state/reports/fleet/W4/C6/` (git-ignored, may contain Class 1 UI
content).

## 4. Known gaps

1. A ≥ 10-minute soak on the phone. Cold start: a semantics snapshot requested before the first frame blocks, so
   launch waits on the cheap `info().route` instead (seen on the iPhone, not on the simulator). The phone shows a
   "Sign in with Face ID / saved session" button for the previous TestFlight user. It is denied on
   `staging-live` (biometric/saved-session terms), so the explorer never acts as a real account.
2. API-operation reward reads only log lines that carry `METHOD /path`. NepoLive's Dio does not log requests
   in profile builds, so the reward currently gets 0 API ops. A small interceptor in the companion overlay
   (operation shape only, no bodies) would fix it.
3. iOS runner gaps: no `open-link`, `ime-submit` or `double-tap`; no AI planner or missions yet (it reuses graph,
   rule policy and oracles only).
4. `qa-clone` on iOS needs the `local` overlay plus the M4.2 forward. The overlay is listed but not built.
5. Run 2 did not revisit `/home`: the learner exploits new auth-screen routes over the guest home. More runs and
   a per-route novelty term would balance this.
