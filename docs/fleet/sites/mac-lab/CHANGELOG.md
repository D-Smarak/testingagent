# mac-lab changelog

Append-only. One entry per change to this machine (PROTOCOL.md §3). Times are UTC.

## 2026-11-28T16:05Z · M0.1 · ADB server started by discovery
- **What:** `adb devices -l` started the per-user ADB server (loopback `tcp:5037`).
- **Why:** AGENT.md §6 discovery command; not a configuration change.
- **Blast radius:** this user only; loopback listener.
- **Rollback:** `"$ANDROID_HOME"/platform-tools/adb kill-server`
- **Result:** server running; no devices listed. No other change made in M0.1.

## 2026-11-28T17:10Z · M4.5 · iOS dev build prerequisites (owner request in session)
- **What:** (1) `npm ci --ignore-scripts` in the TestingAgent checkout; (2) TestingAgent-owned workspace `~/ta-workspace/` with a local, hardlinked clone of the NepoLive Flutter app at `origin/main` (c97c121b), push URL disabled; (3) local NepoLive branch `testingagent/phase-b-ios-bundle-ids` setting the iOS `dev` configurations to `com.nepolive.nepoLive.dev`; (4) `worker configure --workspace app=… --ios-bundle-id com.nepolive.nepoLive.dev com.nepolive.nepoLive.stg`.
- **Why:** owner asked to build iOS on the connected iPhone; owner answered OD-3 (`.dev`/`.stg` suffixes) and approved automatic signing + install on the iPhone 11 (…202E).
- **Blast radius:** this account's TestingAgent files and `~/ta-workspace/` only. The owner's checkout `~/work/misc/Nepolive-Flutter` is read, never written.
- **Rollback:** `rm -rf node_modules ~/ta-workspace`; `bin/testingagent worker configure --clear-ios-bundle-ids`.
- **Result:** done. `npm ci` ok; clone at c97c121b + local commit `d7c11a57` (6 build configurations: Runner `*-dev` → `com.nepolive.nepoLive.dev`, RunnerTests `*-dev` → `com.nepolive.nepoLive.dev.RunnerTests`; prod/prod_phase1 untouched). **Path change 2026-11-28T18:45Z:** the clone moved to `.state/worktrees/nepolive-flutter-ios-bundle-ids` (NEPOLIVE_CHANGES.md rule) and the `app` workspace now points at `.state/worktrees`. Rollback now: `rm -rf .state/worktrees/nepolive-flutter-ios-bundle-ids`.

## 2026-11-28T17:35Z · M4.5 · Flutter 3.41.8 for the NepoLive app
- **What:** shallow clone of Flutter tag `3.41.8` into `~/ta-workspace/sdk/flutter-3.41.8`, `flutter precache --ios`, `worker configure --flutter-sdk 3.41.8=…`; pub cache hydrated with `flutter pub get --enforce-lockfile` (locked versions only).
- **Why:** the app pins Flutter 3.41.8 (`.fvmrc`); its `pubspec.lock` cannot be satisfied by the host's Flutter 3.47.9, so the offline locked build failed ("Could not hydrate locked Flutter dependencies").
- **Blast radius:** `~/ta-workspace/sdk/` and `~/.pub-cache` (additive). The existing Flutter 3.47.9 is untouched.
- **Rollback:** `rm -rf ~/ta-workspace/sdk/flutter-3.41.8`; re-run `worker configure` without `--flutter-sdk`.
- **Result:** done (1.8 GB). Also ran `flutter config --no-analytics`, which turns Flutter analytics off for this whole user (rollback: `flutter config --analytics`). Signed device build passed; the **simulator build still fails**: Xcode 27.2 `lipo -verify_arch` rejects two architectures in one call, which Flutter 3.41.8 uses for the universal simulator slice. Cleanup: deleted only the three DerivedData folders my builds created (~19 GB, matched by WorkspacePath under `.state/`) and the debug staging copy.

## 2026-11-28T18:40Z · M4.5 · Install `com.nepolive.nepoLive.dev` on iPhone 11 (…202E)
- **What:** `xcrun devicectl device install app` of build `local-mac-etJNRE` (signed, team …446N, sha256 `9daa2c58…`). Install only; the app is **not launched** (all its flavors call `dev.nepolive.com`, presumed `staging-live`).
- **Why:** owner asked for an iOS build on the connected phone and approved automatic signing + install on this device in session (stands in for the iOS per-device grant, which arrives with C6).
- **Blast radius:** one new app on that phone. Other apps (including any production NepoLive app, `com.nepolive.nepoLive`) are untouched; no phone settings changed.
- **Rollback:** `xcrun devicectl device uninstall app --device <iPhone 11 UDID> com.nepolive.nepoLive.dev`
- **Result:** installed: "[DEV] Nepo Live" 2.0.0 (35), `com.nepolive.nepoLive.dev`, on iPhone 11 (…202E). Not launched.

## 2026-11-28T19:05Z · M4.5 · Owner override: production iOS bundle ID on iPhone 11, launched against staging-live
- **What:** add `com.nepolive.nepoLive` to the worker's iOS allowlist; build NepoLive `main` `c97c121b` unmodified, flavor **`prod_phase1`** (owner, mid-session: "use prod phase 1 for build"), **profile** mode, signed; install it on iPhone 11 (…202E) over the TestFlight app (build 39); launch it. It talks to `dev.nepolive.com` (`staging-live`).
- **Why:** owner, 2026-11-28 (UTC), in session: "use prod id, no risk", then, shown the effects (build 39 replaced on that phone; the build takes over its login and data), chose "Use prod id and launch live server". Overrides never-list items 1 and 9 for this phone (README.md §1 order); handoff to `fedora-lab` to record it.
- **Blast radius:** the NepoLive app on that one phone (replaced, keeping its data container); normal app traffic from one phone to `staging-live`. Owner then granted Class 1 reading ("Read of data and logs are acceptable … Permission granted"): the agent reads only what the task needs, redacts secrets, and keeps Class 1 data out of git (D-19).
- **Rollback:** reinstall NepoLive from TestFlight on the phone; `bin/testingagent worker configure --ios-bundle-id com.nepolive.nepoLive.dev com.nepolive.nepoLive.stg` (drops the production ID).
- **Result:** done 2026-11-28T19:30Z. Build `local-mac-dAOUpl` (prod_phase1, profile, `c97c121b` unmodified, team …446N) passed `ios-build-verify` and `codesign --verify --strict`; installed over build 39 ("Nepo Live" 2.0.0 (35)); launched; ran 60 s without a crash and was left running. Two failed attempts first: (1) the manifest schema allowed only `dev`/`stg` (added `prod_phase1` in `packages/contracts/src/ios-build.ts`, cross-path to `fedora-lab`); (2) the synthetic Firebase plist made Firebase Installations abort at launch, so the NepoLive app on that phone was briefly broken (2 builds); fixed with `--firebase-config committed`, which copies the repo's committed plist as raw bytes (the `run()` helper's secret redaction had rewritten its key on the first try). Known log errors: Tencent live room-engine login "invalid parameter" (no user signed in to live rooms). Raw console logs: `.state/reports/fleet/W4/M4.5/launch-console*.log` (git-ignored).
