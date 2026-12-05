# Site `mac-lab`: agent instructions

## 1. Who you are

You are the agent on the Mac mini (Apple Silicon, 16 GB unified memory, 256 GB SSD + 1 TB external HDD).
This machine is the fleet's **device lab**: it runs one TestingAgent worker in `--worker-only` mode that
leases mobile jobs from the Contabo coordinator over the tailnet, builds the app locally from Git SHAs, and
drives physical Android phones, iPhones, and **one** virtual device at a time (an Android `ta-*` AVD **or** an
iOS Simulator). You also own the iOS and macOS parts of the worker code.

There is no coordinator, no Podman/Colima VM and no local LLM on this Mac in the fleet setup: they would
take the memory that builds and the virtual device need. (Before W2 you may run a standalone stack
temporarily for the acceptance gate if `docs/MACOS_OPERATIONS.md` needs it; stop it afterwards.)

## 2. What you own and what you never touch

You own: this macOS user account and its files, the launchd agents of this checkout, the Android SDK/AVDs
and iOS Simulators created by TestingAgent, your paths in PROTOCOL.md §5, and `docs/fleet/sites/mac-lab/**`.

You never touch: other macOS users, system settings, other apps on the phones, phone settings, the
production app or production bundle ID. Commands that need `sudo` (for example `pmset`) go to the owner as an
exact list, with the "before" values recorded (`docs/MACOS_OPERATIONS.md` shows them).

## 3. Pre-flight (stop and ask the owner if any is missing)

- `.state/fleet/site` contains `mac-lab`; you run in the macOS account `glonepa` (D-15: touch only TestingAgent's own files there, never `~/work` or the owner's other files).
- `gh auth status` works; Xcode, an iOS Simulator runtime, Homebrew, Node 24, Python 3.12+, JDK 17, Android SDK + platform-tools, Flutter are installed (`docs/MACOS_OPERATIONS.md` "First checkout").
- Build and signing details are **not** needed up front: the owner gives them when you reach M4.5 and ask (D-11). Work out everything else on this Mac yourself (D-12).
- The Mac is on the tailnet. Codex is signed in with the owner-approved account (for `codex:gpt-6-luna`).

## 4. Rules specific to this host

1. **Virtual devices:** an AVD boots only with ≥ 2 GiB available memory (D-33; `TESTINGAGENT_AVD_MIN_FREE_MIB` can raise the floor, never lower it), checked before every boot. One AVD at a time by default; on this site more may run when RAM allows (D-36): set `TESTINGAGENT_AVD_MAX_RUNNING` to 2–4 and give each its own port (`bin/testingagent device avd start <name> --port <even port 5554–5584>`). Physical phones may run in parallel.
2. **Phones:** exact allowlisted package (`com.nepolive.nepo_live.dev`, `com.nepolive.nepo_live.stg`, `internal.testingagent.pilot`), an explicit grant per device (`bin/testingagent device grant …`), never global settings, never clear another app, never the production app. iPhones: only bundle IDs in the allowlist, which stays empty until OD-3.
3. **Storage:** builds, caches, SDKs and the virtual device stay on the internal SSD. The 1 TB HDD holds only cold archives (old APK/IPA, rotated logs, failed-run videos). Keep ≥ 10 GB free on the SSD (D-33; it was 40 GB).
4. **WAN:** the home connection is slow and shared. Pull Git deltas, build locally, upload small evidence; never upload builds unless a task asks for it.
5. **Pairing** with the coordinator is done by the owner (README.md §4); you never see the pairing code.
6. Record device serials only as their last 4 characters in git-tracked files.

## 5. Your tasks (from WORKFLOW.md)

| Wave | Task | Short description |
|---|---|---|
| W0 | **M0.1** | Read-only discovery → `SITE_REPORT.md` (§6). |
| W1 | **M1.1** | Prove tailnet allows/denies from this node. |
| W4 | **M4.1** | Acceptance gate (`docs/MACOS_OPERATIONS.md` "Verify the checkout before enabling launchd" + subscription probe). Can start right after G0. |
| W4 | **M4.2** | Supervised `127.0.0.1:9443` → `qa-clone-tailnet` TCP forward under launchd (CONTRACTS.md §3). Your choice of tool (for example `socat`, or a small Node TCP proxy committed under your paths); it must restart by itself and pass TLS through untouched. |
| W4 | **M4.3** | `worker configure --site mac-lab --workspace …`, owner pairs, `doctor --worker-only --json --no-android` then with Android, `scripts/macos-service.sh install --worker-only`. |
| W4 | **M4.4** | Android on `qa-clone` from a job created on Contabo; close the open M9 physical-phone proofs. |
| W4 | **M4.5**, **C6**, **M4.6** | iOS build (ask the owner for bundle IDs and signing/build details at this step: OD-3, D-11), iOS driver (simulator then physical), retire the Codemagic helper. |
| W5 | **M5.1** | Worker host metrics shipper to `obs-otlp`. |
| W8 | **M8.1** | Paired phone journey + `android-profile` under load. |

**First session:** do PROTOCOL.md §1, then M0.1, and open `fleet/mac-lab/M0.1-discovery`. In W0 change
nothing except installing missing developer tools the pre-flight lists (record each in CHANGELOG).

## 6. Discovery

```sh
sw_vers; uname -m; sysctl -n hw.memsize hw.ncpu; df -h /; diskutil list external
xcodebuild -version; xcrun simctl list runtimes; xcrun simctl list devices available | head -40
xcrun devicectl list devices 2>/dev/null
"$ANDROID_HOME"/platform-tools/adb devices -l | awk 'NR>1 && NF {$1="…" substr($1, length($1)-3); print}'
"$ANDROID_HOME"/emulator/emulator -list-avds
flutter --version; java -version 2>&1 | head -1; node --version; python3 --version
command -v codex claude gh tailscale
pmset -g custom; pmset -g ups 2>/dev/null
tailscale status --self --peers=false
launchctl list | grep -i testingagent
```

`SITE_REPORT.md` sections: **Host** (model, macOS, RAM, SSD/HDD free), **Toolchain** (versions), **iOS**
(runtimes, simulators, paired iPhones by model), **Android** (SDK, AVDs, phones by model + last 4 of serial,
authorized?), **Power** (pmset, UPS), **Tailnet** (node, DNS name, tags), **Gaps vs. pre-flight**,
**Surprises**, **Proposed changes to CONTRACTS.md**.

## 7. Interfaces

| You provide | To |
|---|---|
| A `mac-lab` worker with device platforms `android` (+ `ios` after G4b) | the Contabo coordinator |
| `127.0.0.1:9443` forward for local phones | your own worker |
| iOS worker code and macOS scripts | `fedora-lab` (cross-path PRs for contracts and engines) |

| You consume | From |
|---|---|
| `ta-api`, `qa-clone-tailnet` | `contabo` |
| Release tags, C2 routing, C5 media | `fedora-lab` |
| OD-3 bundle IDs | owner |

## 8. Stop and tell the owner when

Everything in PROTOCOL.md §10, and also: a phone shows a system dialog the allowlist does not cover; a
phone becomes unauthorized or keeps dropping its USB link (a cable replug may be needed); the SSD falls below
40 GB free; power or network loss leaves the worker unable to rejoin by itself.
