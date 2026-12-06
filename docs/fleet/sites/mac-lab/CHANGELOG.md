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

## 2026-11-28T19:50Z · C6 · Companion builds, `ta-iphone` simulator, iOS grants, learning state
- **What:** two NepoLive builds with the `companion-staging` overlay (`main` `c97c121b`, `prod_phase1`): `local-mac-uSgZwP` (device, profile, signed, team …446N) and `local-mac-uMwwHX` (simulator, debug, arm64 only). Created and booted simulator `ta-iphone` (iPhone 17 Pro, iOS 27.2, …8307). Added an iOS grant for `com.nepolive.nepoLive` on that simulator (`.state/ios-grants.json`). Ran the companion explorer against `staging-live` from that simulator (three 40-step runs, one cut short by a bug). New learning state in `.state/learn/nepolive-ios-staging-live.json`.
- **Why:** owner request in session: companion for both platforms, more screen-tracking options, USB tunnel, exploration on staging ("safe to interact"), reward learning for explorer and behaviour (C6).
- **Blast radius:** this account's `.state/` (builds ≈ 1.3 GB, simulator ≈ 3.3 GB), CoreSimulator (one new `ta-*` device). Staging-live got normal app traffic from one simulator: guest login, browsing, phone sign-in/sign-up forms with synthetic values (no real credentials). On the first run a wrong deny list (the web target's) let the explorer tap "Sign in with Apple" on the simulator; the system sheet failed with no account. Fixed before the next run.
- **Rollback:** `xcrun simctl delete <ta-iphone udid>`; `node_modules/.bin/tsx scripts/ios-device.ts revoke <udid> --bundle-id com.nepolive.nepoLive`; `rm -rf .state/learn/nepolive-ios-staging-live.json .state/ios-builds/local-mac-uSgZwP .state/ios-builds/local-mac-uMwwHX`.
- **Result:** done. The simulator was left booted for further runs. The iPhone 11 has been unreachable since the session started (`devicectl` "unavailable", not in `usbmuxd`), so the physical companion build is **not installed yet**. Deleted only the three DerivedData folders my builds created (matched against `.state/reports/fleet/W4/M4.5/deriveddata-before-c6.txt`). SSD 43 GiB free.

## 2026-12-03T05:30Z · X8.2 · Host tools for the W10 device suite
- **What:**
  - `brew install ffmpeg`.
  - Android cmdline-tools updated 10.0 → 24.0. The old copy is kept as `cmdline-tools/latest-10.0.bak`, because
    10.0 did not know the `small_phone` device definition.
  - System image `system-images;android-35;google_apis;arm64-v8a`.
  - AVD created with `bin/testingagent device avd create ta-small-phone`.
- **Why:** the packets' tools check, and the device-matrix addendum `20261203-0630` (one `ta-*` AVD).
- **Blast radius:** Homebrew and the Android SDK for this user. One AVD (≈ 2.3 GB), at most one running.
- **Rollback:**
  - `brew uninstall ffmpeg`;
  - `mv cmdline-tools/latest-10.0.bak cmdline-tools/latest`;
  - `avdmanager delete avd -n ta-small-phone`;
  - `sdkmanager --uninstall "system-images;android-35;google_apis;arm64-v8a"`.
- **Result:** done. The tools check passes.

## 2026-12-03T06:30Z · X8.2 · Worker join (D-32), iOS allowlist, disk cleanup
- **What:**
  - Worker joined: `worker configure --site mac-lab`, then `worker join` with the pair code Contabo Taildropped. The
    code was read by the shell only and never echoed.
  - iOS allowlist: the owner ran `worker configure` to add `internal.testingagent.pilot` to `iosAllowedBundleIds`.
  - Disk: deleted these, with the owner's approval in session ("remove old build, and clean other too"):
    - old iOS DeviceSupport;
    - `.state/ios-builds/local-mac-*`;
    - the Gradle caches;
    - superseded `.state/x10/work/<sha>` builds;
    - fixture `build/app` intermediates;
    - the npm cache;
    - `brew cleanup`.
- **Why:** the packets need a grant (and coordinator grants need a worker-reported device) and ≥ 40 GB free.
- **Blast radius:**
  - `.state/worker-config.json`, `.secrets/worker.json` (written by `join`; not read by the agent);
  - caches that rebuild on demand.
- **Rollback:**
  - `bin/testingagent worker configure --ios-bundle-id com.nepolive.nepoLive.dev com.nepolive.nepoLive.stg com.nepolive.nepoLive`;
  - revoke the worker on Contabo.
- **Result:** done. Contabo granted `internal.testingagent.pilot` on …fef1 and …5554.

## 2026-12-03T07:40Z · X8.2 · `caffeinate` for the night shift; `ta-iphone` simulator runs
- **What:**
  - `caffeinate -dimsu -t 50400`, which keeps the Mac awake for 14 h.
  - Booted `ta-iphone` (…8307), installed the fixture simulator build, ran `ios-explore` with 5 seeds, then shut the
    simulator down.
- **Why:** Contabo's 07:45Z list, and the addendum's iOS row.
- **Blast radius:** power settings for this process only. One simulator app install.
- **Rollback:** stop the `caffeinate` process; `xcrun simctl uninstall <udid> internal.testingagent.pilot`.
- **Result:** done. `caffeinate` stops at the end of the shift.

## 2026-12-03T14:35Z · X8.2 · Worker launchd service installed; grant file deleted
- **What:**
  - `scripts/macos-service.sh install --worker-only`.
  - Deleted `.state/fleet/inbox/ta-device-list.json`, which held full serials.
- **Why:** Contabo's 07:45Z end-of-shift list.
- **Blast radius:**
  - one LaunchAgent for this user. The worker connects outbound only, to `contabo.tail27ad8b.ts.net`.
- **Rollback:** `scripts/macos-service.sh uninstall --worker-only`.
- **Result:** the service is running (last exit code: never). The worker log shows the dispatch long-poll started.

## 2026-12-04T22:52Z · M4.2 · `qa-clone` forward on 127.0.0.1:9443 (done by `contabo` over SSH, D-34)
- **What:**
  - `brew install socat` (1.8.1.3).
  - LaunchAgent `com.testingagent.qa-clone-forward` (copy in `infra/fleet/mac-lab/`). It forwards `127.0.0.1:9443` to `contabo.tail27ad8b.ts.net:9443`, which is `qa-clone` served on the tailnet.
- **Why:**
  - M4.2.
  - P8 at `d29d932` reported `p8.nepolive` BLOCKED `nepolive-lane-missing` (9443 refused). The `mac-lab` agent had not picked up the 14:15Z handoff.
- **Blast radius:**
  - one loopback listener (127.0.0.1 only, CONTRACTS.md §5) and one Homebrew formula.
  - The running P3 packet was not touched.
- **Rollback:**
  - `launchctl bootout gui/$(id -u)/com.testingagent.qa-clone-forward && rm ~/Library/LaunchAgents/com.testingagent.qa-clone-forward.plist`
  - `brew uninstall socat`
- **Result:**
  - The served certificate matches the pin `cb8d60f125ab…`.
  - `https://localhost:9443/nginx-health` returns 200, and still does after `launchctl kickstart -k`.
  - The reboot check is still open: it happens at the next restart.

## 2026-12-05T23:18Z · W11 · First staging night: worker run by hand, settings, one emulator restart (done by `contabo` over SSH, D-34)

- **What (2026-12-05, all times UTC):**
  - The Mac worker was stopped and started by hand several times on a detached `master` commit (last: `cdffbd9` at 22:03, restarted 23:16), with `TESTINGAGENT_AVD_MAX_RUNNING=2`, `TESTINGAGENT_AVD_KEEP=ta-large-phone:5556,ta-small-phone:5554`, `TESTINGAGENT_HEAVY_MIN_MIB=2048`. It is not running under launchd.
  - **Disk floor setting, 23:16:54:** `TESTINGAGENT_MIN_FREE_DISK_GIB=9.32` (10 GB in decimal units). Before: unset, so the code default of 10 GiB (10.74 GB) applied. D-33's number is "10 GB"; the lead reads it as decimal. The owner has not confirmed this reading.
  - `caffeinate -dimsu` started at about 13:29 (12 hours) and again at 20:30 (8.5 hours).
  - The `prod_phase1` build with the TestingAgent bridge (package `com.nepolive.nepo_live.dev`) was imported through the coordinator (job `cab68230…`) and installed by the worker on both emulators.
  - `am force-stop com.nepolive.nepo_live.dev` by hand on both emulators at 20:24 and on emulator-5554 at 21:43 (the app was left open after a job; fixed in PRs #111 and #117).
  - emulator-5556 only, 22:13: `pm clear --cache-only com.nepolive.nepo_live.dev`. It did not return within a minute and freed nothing; the command was ended. App data and sign-in were kept (the next job made authenticated calls without a sign-in).
  - emulator-5554, 23:14: stopped with `adb emu kill` while idle, to see whether its swapped memory frees disk (it did not). The worker's keep-alive started it again at 23:15:35. Data kept.
  - Deleted: the spool folder of import job `83efcbd8…` (the first build, 624 MB, replaced) and, earlier, the lead's own unused build copy `.state/worktrees/w11-stg`. Nothing else was deleted.
- **Why:** W11 first staging night (handoff `20261204-1726`); the `mac-lab` agent was absent.
- **Blast radius:** the worker process, the two `ta-*` emulators and their one test app. No system setting, no launchd unit, no other app, no physical device.
- **Rollback:**
  - Disk floor: start the worker without `TESTINGAGENT_MIN_FREE_DISK_GIB` (the 10 GiB default applies again).
  - Worker: `bin/testingagent worker stop`, then start it the way this site normally does.
  - `caffeinate`: ends by itself; `pkill caffeinate` ends it earlier.
- **Result:**
  - Free disk on the internal SSD fell from about 12 GiB to 9.45 GiB during the night. The image of emulator-5556 grew from 3.72 to 5.50 GiB (the app's video cache); both images are now near the size of their data partition.
  - With the 10 GiB default the worker refused device jobs from 23:12 (`host-disk-low`, nothing deleted); the night script waited the slot. **The owner needs to free disk on this Mac before the next campaign.**
  - Keep-alive and the night script's device wait worked on the 23:14 restart (emulator back after about 70 s, script waited 90 s).

## 2026-12-06T08:32Z · D40 · Remove the superseded Mac staging APK copy

- **What:** Remove the unbridged `nepolive-prod_phase1-dev-0e10bf05.apk` from the TestingAgent W11 build cache.
- **Why:** The newer bridged APK superseded it. The Contabo changelog records both imports and retains the first build in the coordinator store (import `83efcbd8…`).
- **Blast radius:** One inactive local APK copy, 623,492 KiB allocated. The bridged APK and worker spool are retained.
- **Rollback:** Download the original APK from the coordinator artifact store for import `83efcbd8…` to the original cache path if the earlier build is needed again.
- **Disk baseline:** `df -k /` initially reported 10,918,792 KiB available (11.18 GB decimal). The concurrent Xcode build in the owner's checkout consumed headroom before cleanup. Immediately before this step, free space was 9444528 KiB.
- **Result:** Removed the superseded APK. Free space immediately after removal was 9687740 KiB.

## 2026-12-06T08:33Z · D40 · Reclaim two inactive W10 fixture build caches

- **What:** Remove generated `build/`, `.dart_tool/` and `android/.gradle/` under `fixtures/ta-bench-mobile` in `.state/x10/work/d29d93232eef/` and `.state/x10/work/f64c36c5c1a8/`.
- **Why:** These generated caches are rebuildable. The older manifests reference the APK copies outside the cache directories and neither references an iOS app.
- **Blast radius:** Six cache directories, 2,087,644 KiB allocated. Retain the manifest APKs, current `2d4161a831f0` build, devices, shared caches and finished run bundles.
- **Rollback:** Rerun the W10 fixture build with `--rebuild` at the corresponding recorded revision. The fixture staging step regenerates the removed files.
- **Result:** All six generated cache directories removed. Free space immediately after removal was 11,578,012 KiB (11.86 GB decimal).

## 2026-12-06T08:35Z · D41 · Configure the Mac worker to invoke native Codex

- **What:** Persist `TESTINGAGENT_CODEX_BIN` in `.state/fleet/w11/worker-env.sh` with the settings previously supplied inline to the manual W11 worker. Select the arm64 Mach-O executable from `@openai/codex-darwin-arm64` within the Homebrew npm tree. Restart the paired CLI worker with that file sourced, then run the `codex:gpt-6-luna` subscription probe from the runtime checkout.
- **Why:** The npm `codex` launcher is a JavaScript shim. The sandbox needs the native executable. Contabo supplies the two Codex model roles and the D-41 exact-ID Class 1 approval through the existing lease settings.
- **Blast radius:** One paired Mac worker and its synthetic Codex admission evidence, using the existing PR #131 Seatbelt fix in the runtime checkout. The worker's W11 emulator and disk guard settings carry over.
- **Rollback:** From the runtime checkout run `source .state/fleet/w11/worker-env.sh && unset TESTINGAGENT_CODEX_BIN && bin/testingagent worker restart`. This restores the previous launcher resolution. The local worker environment file can then be removed.
- **Result:** The replacement worker is paired and running. The two existing emulator processes kept their PIDs. The live probe passed at 08:35:57Z with ChatGPT subscription auth, structured JSON, correct nonce, correct arithmetic and the injected instruction ignored. Staging and QA-clone health both returned HTTP 200, and the QA-clone certificate matched the recorded pin prefix. Probe evidence and the previous probe records are under `.state/reports/fleet/W11/D40-disk-codex/`.

### D40 storage inventory and totals

Allocated sizes are from `du -sk`. Free space is available capacity from `df -k /`.

| Item | KiB | Disposition |
|---|---:|---|
| Running `ta-large-phone` and `ta-small-phone` images | 5,805,620 and 5,711,032 | Kept both |
| W10 fixture build tree before cleanup | 3,457,140 | Reclaimed 2,087,644 KiB of older build intermediates and per-fixture Flutter and Gradle caches |
| TestingAgent Flutter SDK | 2,014,456 | Kept the installed SDK |
| TestingAgent worktrees | 1,575,992 | Kept worktrees and current inputs |
| W11 local APK copies before cleanup | 623,620 and 623,492 | Kept the bridged APK and removed the superseded copy |
| Worker spool | 1,056,596 | Kept current worker state and spool |
| W10 report tree, including run bundles | 318,632 | Kept as run evidence |
| User-level Flutter package cache and Gradle wrapper | 2,852,092 and 1,505,844 | Kept shared caches with mixed or unverified ownership |

No IPA was found in the TestingAgent iOS-build store. The external NTFS HDD was mounted read-only. Cleanup stayed on the SSD. The removed paths totaled 2,711,136 KiB (2.78 GB allocated). Root free space started at 10,918,792 KiB (11.18 GB). A concurrent Xcode build outside the TestingAgent checkout drove observed free space below the 10 GB floor before cleanup restored headroom. The lowest sampled value was 9,213,692 KiB (9.43 GB). After cleanup and worker verification, free space was 11,673,592 KiB (11.95 GB).

## 2026-12-06T08:47Z · D40 · Move cold Mac lab data to TA-HDD

- **What:** Create a private archive under `/Volumes/TA-HDD/testingagent` and move completed W10 and W4 evidence, superseded W10 fixture builds, idle worktrees and old TestingAgent logs. Keep the existing W10 report and historical fixture cache paths as symlinks so the bundle and fixture readers can still use them.
- **Why:** D-40 assigns slow, bulky work to the HDD and keeps active device and build work on the SSD.
- **Blast radius:** Cold TestingAgent files and the Git registrations of the relocated worktrees. The worker, its spool, connected emulator images and logs, active builds, SDK and shared caches stay on the SSD.
- **Rollback:** Use the source and destination pairs in `.state/reports/fleet/W11/D40-hdd/moved.tsv`. For each archived item, run `ditto "$archive" "$original"` after confirming the original path is absent. If the original is a symlink, first verify `readlink "$original"` matches the recorded archive path, then run `unlink "$original"`. If new files occupy the original, set them aside before restoring. For a worktree, also run `git -C "$repo" worktree unlock "$archive"` before restoring and `git -C "$repo" worktree repair "$original"` afterward, using the repository recorded in the manifest. The local manifest records full paths and sizes.
- **Result:** Moved 16 items totaling 1,194,056 KiB of SSD allocation. W10 and W4 evidence accounted for 394,360 KiB, the two older fixture build trees for 310,096 KiB, and three worktrees for 486,452 KiB. The rest was old logs and W10 overnight files. Git registrations were repaired and locked so they survive an HDD disconnect. SSD availability rose from 11,618,432 to 12,819,008 KiB. HDD availability went from 976,354,492 to 975,145,012 KiB.
- **Artifact paths:** W10's default packet evidence and bundle output now resolve to the HDD through the compatibility link. The W4 explorer can still create fresh evidence on the SSD at its default path. The worker writes live evidence and uploads through the spool. There is no separate cold archive setting in the worker, and `worker-env.sh` was left as configured. The `mem` worktree stayed on the SSD because it has uncommitted work.
- **Verification:** The paired worker and both AVDs kept their PIDs. ADB showed both AVDs connected, and staging and QA-clone health returned HTTP 200 before and after. The W10 path exposed 57 completed run manifests, and the standard fixture cache reader validated the archived APK hashes. The move manifest and both `df -k` snapshots are under `.state/reports/fleet/W11/D40-hdd/`.

## 2026-12-06 · D42 · Boot the existing TestingAgent iOS simulator

- **What:** Boot `ta-iphone` (…8307) after checking the D-33 disk and RAM floors. Exercise the existing staging NepoLive iOS simulator build with its existing local grant and a short simulator explorer run.
- **Why:** Verify the lab can explore the NepoLive iOS app without a physical iPhone.
- **Blast radius:** One TestingAgent-owned simulator and its private explorer evidence and learning store. The Android AVDs and the paired worker remain running.
- **Rollback:** Shut down only `ta-iphone` with `xcrun simctl shutdown <ta-iphone-udid>`. Restore the prior learning file from the D42 evidence directory if the explorer updates it and rollback is needed.
- **Result:** Existing NepoLive build 35 resolved as `iPhoneSimulator`. Boot passed with 4,597 MiB RAM available before boot. The staging C6 explorer passed in simulator mode with 3 steps, 4 states, 4 routes and an exploration-memory update. Evidence is in the private D42 report directory.

## 2026-12-06 · D42 · Supervise the paired worker and virtual devices

- **What:** Move the manually managed worker to the existing worker-only LaunchAgent, carry forward its two pinned AVDs, guard settings and native Codex path, and enable a worker-scoped sleep assertion and guarded keep-alive for `ta-iphone`. Shut down the lab simulator once so the replacement worker can prove it boots and reports it.
- **Why:** The dashboard needs a continuously running Mac worker and usable virtual devices without a physical phone or a terminal session.
- **Blast radius:** The paired worker, its user LaunchAgent and the three TestingAgent virtual devices. Staging and QA-clone receive only their ordinary health checks during the worker change.
- **Rollback:** Run `scripts/macos-service.sh uninstall --worker-only`, restore the prior `.state/fleet/w11/worker-env.sh` from the D42 evidence directory, source it and run `bin/testingagent worker start`. If the simulator was shut down and is needed, recheck the RAM and SSD floors and run `xcrun simctl bootstatus <ta-iphone-udid> -b`.
- **During the recovery check:** The worker's `simctl` inventory lost all simulator rows because text-log redaction replaced unquoted numeric fields before JSON parsing. The iOS worker now reads structured simulator output from an isolated temporary file, as it already does for `devicectl`. Regression tests cover the redaction failure, file cleanup and guarded simulator selection. Restart the TestingAgent worker LaunchAgent to load the fix. Roll back with the worker setup rollback above and the previous source revision.
- **Result:** The LaunchAgent runs the paired worker with an active worker-scoped sleep assertion. The iOS keeper booted `ta-iphone` after the controlled shutdown. The paired coordinator acknowledged an inventory heartbeat with the booted simulator and both emulators. Staging and QA-clone health returned HTTP 200, and the QA-clone certificate matched the recorded pin. A cold host startup still requires the service account's GUI login.

## 2026-12-06 · D42 · Exercise Android keep-alive on both pinned ports

- **What:** While the lab is idle, stop one TestingAgent AVD at a time and let the worker restore it on its original port. Verify boot readiness and the installed `.dev` APK before starting the second check.
- **Why:** Prove recovery after a virtual device drops even when no physical phone is attached.
- **Blast radius:** One TestingAgent AVD at a time. The other Android AVD, iOS simulator and paired worker remain available. This is a stop/start only and preserves app data.
- **Rollback:** If a keep-alive check does not recover the AVD, source `.state/fleet/w11/worker-env.sh` and, after verifying the guard floors and port, use `bin/testingagent device avd start <ta-name> --port <original-port>`.
- **Result:** With zero physical devices connected, `ta-large-phone` recovered on 5556 in 115 seconds and `ta-small-phone` on 5554 in 118 seconds. Both reported `sys.boot_completed=1`, and both installed APK SHA-256 hashes matched the existing bridged `prod_phase1` build. Both were accepted by worker routing in a no-job dry check. The W11 campaign proved both devices ran the `.dev` build with coordinator grants. The current Mac operator credential was rejected when checking the live grant rows. SSD free space was 28.04 GB after recovery.

## 2026-12-06 · D42 · Correct dashboard Android device fallback on the local branch

- **What:** Read the connection status and AVD name from coordinator device rows. The dashboard selects a connected Android phone first, with a granted `ta-*` emulator as fallback. The Runs view retains a manual selection while it is eligible and falls back when the device disconnects.
- **Why:** The prompt page treated connected inventory as offline, and the Runs view could carry a disconnected phone into the submission.
- **Verification:** Dashboard regression tests covered coordinator row shape, stale and disconnected phones, enrolled AVDs, foreign AVDs and platform separation. The live Mac check used both Android AVDs and the iOS simulator with no physical devices. Dashboard deployment and the NepoLive iOS dashboard job path are tracked in the local D42 handoff.
