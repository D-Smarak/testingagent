# ta-bench-mobile — TA Pilot fixture app (W10 X1.2)

A small Flutter social + shop app (57 routes) with **sealed plants**, used as ta-bench Suites C (single device) and
D (cross-device). Backend: `fixtures/ta-bench-social/server.mjs`. Specified behaviour: `requirements.md`. Open ground
truth: `ground-truth.json` (24 plants, 12 decoys); the 12 held-out plants live on branch
`fleet/contabo/W10-X1-heldout`. sha256 pins: `scripts/ta-bench/manifest.json`.

- Android applicationId and iOS bundle id: `internal.testingagent.pilot` (on the TestingAgent device allowlist; the
  device still needs its per-device grant).
- Dependencies: Flutter SDK (3.24 or newer) and `http` only. No plugins, so it builds for Android, iOS and Linux desktop.
- Synthetic data only. The bench accounts in `requirements.md` are documented fixture credentials, not secrets.
- Only `lib/`, `test/`, `tool/`, `pubspec.yaml`, `analysis_options.yaml` and `bootstrap.sh` are committed.
  `bootstrap.sh` generates the platform folders.

## 1. Bootstrap (once per checkout)

```sh
cd fixtures/ta-bench-mobile
./bootstrap.sh                # android/ ios/ linux/ via `flutter create`, ids pinned, deep-link scheme tapilot://
./bootstrap.sh --with-bridge  # same, plus the reviewed TestingAgent bridge (see section 3)
flutter analyze
flutter test                  # router, i18n and plant-switch unit tests
```

`bootstrap.sh` runs `flutter create --platforms=android,ios,linux --org internal.testingagent --project-name pilot .`,
then sets `applicationId`/`namespace` and the iOS `PRODUCT_BUNDLE_IDENTIFIER` to `internal.testingagent.pilot`, adds
the `INTERNET` permission and cleartext HTTP to the bench backend on Android, local-network HTTP on iOS
(`NSAllowsLocalNetworking`), and the deep-link scheme `tapilot://open/<path>` on both.

## 2. Backend

```sh
node fixtures/ta-bench-social/server.mjs --port=18490                 # clean: no server plants
node fixtures/ta-bench-social/server.mjs --port=18490 --plants=all    # every server plant in this branch
TA_BENCH_PLANTS=TBM-18,TBM-19 node fixtures/ta-bench-social/server.mjs
curl -s -XPOST localhost:18490/__reset                                 # reseed (control endpoints: loopback only)
curl -s -XPOST localhost:18490/__faults -d '{"mode":"slow","match":"/api/feed","delayMs":4000}'
```

It listens on `127.0.0.1` by default. Keep it on loopback and bring the device to it:

- Android device or emulator: `adb -s <serial> reverse tcp:18490 tcp:18490`, then `TA_BENCH_API=http://127.0.0.1:18490`.
- iOS simulator and Linux desktop share the host loopback: `http://127.0.0.1:18490`.
- A physical iPhone cannot reach the Mac's loopback; run the backend with `--host=<tailnet or LAN address>` only where
  `docs/fleet/CONTRACTS.md` §5 allows that listener. Control endpoints still refuse non-loopback callers.

## 3. Build and run

Point the app at the backend with `--dart-define=TA_BENCH_API=http://<host>:<port>` (default
`http://127.0.0.1:18490`). Client plants are chosen with `--dart-define=TA_PLANTS=<id,id|all>`; **without
`TA_PLANTS` the build is the clean reference build**. Optional: `TA_RUN_ID` (sent as `X-TestingAgent-Run`),
`TA_BUILD` (label on About), `TA_STATE_DIR` (session file directory; give each parallel desktop instance its own, or set
the `TA_PILOT_STATE_DIR` environment variable).

```sh
# Clean build (Suite C/D clean runs, B2/M1 "no false alarm" bars)
flutter build apk --profile --dart-define=TA_BENCH_API=http://127.0.0.1:18490
# Planted build (all client plants in this branch)
flutter build apk --profile --dart-define=TA_BENCH_API=http://127.0.0.1:18490 --dart-define=TA_PLANTS=all
# Release parity (family 11: no bridge in release builds)
flutter build apk --release --dart-define=TA_BENCH_API=http://127.0.0.1:18490 --dart-define=TA_PLANTS=all
# iOS simulator (mac-lab)
flutter build ios --simulator --debug --dart-define=TA_BENCH_API=http://127.0.0.1:18490 --dart-define=TA_PLANTS=all
flutter run -d <simulator-id> --debug --dart-define=TA_BENCH_API=http://127.0.0.1:18490   # simulators run debug builds, not profile
# Linux desktop (headless under a virtual display for Tier F)
flutter build linux --profile --dart-define=TA_BENCH_API=http://127.0.0.1:18490 --dart-define=TA_PLANTS=all
TA_PILOT_STATE_DIR=/tmp/ta-pilot-1 ./build/linux/x64/profile/bundle/pilot
```

Install on Android: `adb -s <serial> install -r build/app/outputs/flutter-apk/app-profile.apk`. Open a deep link:
`adb -s <serial> shell am start -a android.intent.action.VIEW -d 'tapilot://open/l/product/3' internal.testingagent.pilot`;
iOS simulator: `xcrun simctl openurl booted 'tapilot://open/l/product/3'`.

### The TestingAgent bridge

`./bootstrap.sh --with-bridge` verifies the sha256 of `targets/nepolive/flutter/testingagent_bridge.dart` against the
reviewed pin (`57a67050…`, the same value as `targets/nepolive/flutter/ios-overlays.json`), copies it to
`lib/testingagent_bridge.dart` and replaces `lib/ta_hook.dart` with `tool/ta_hook_bridge.dart.txt`, which calls
`installTestingAgentCompanion()` and wraps the app in `TestingAgentDisplayHost`. The bridge works in debug and
profile builds only; release builds never include it, which is what family 11 (release parity) compares against.

The app's router (`lib/router.dart`) has go_router's public shape (`currentConfiguration.matches`, `fullPath`,
`builder.configuration.router`, nested `routes`, `go`/`push`), so the unmodified bridge logs `TA_ROUTE <pattern>`,
lists all 57 routes (`ext.testingagent.routes`) and navigates (`ext.testingagent.navigate`). Revert the bridge with
`git checkout lib/ta_hook.dart && rm lib/testingagent_bridge.dart`.

## 4. Plants and the sealed bench

- 36 plants in the 12 check families of the W10 plan (Appendix D), 3 per family. 24 are open (`ground-truth.json`),
  12 are held out (one per family, 3 of them cross-device) on `fleet/contabo/W10-X1-heldout`; the main branch's code
  does not contain the held-out plants.
- 12 plants are reachable only under a realism case (Appendix C), 8 need two accounts on two devices, and 12 decoys are
  specified behaviour (`requirements.md` §9).
- Plants are switched per id: client plants with `TA_PLANTS`, server plants with `TA_BENCH_PLANTS`/`--plants`/
  `POST /__plants`. One switch string may be given to both; each side ignores the other's ids.
- Check authors read `requirements.md`, never the ground truth, and never the held-out branch. TestingAgent core code
  must never name a plant id (`tests/unit/ta-bench-fixture.test.ts` checks `packages/` and `apps/`).
