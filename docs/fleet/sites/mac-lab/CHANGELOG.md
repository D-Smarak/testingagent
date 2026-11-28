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
