# mac-lab site report (M0.1 discovery)

- **Collected:** 2026-11-28T16:00Z–16:20Z, read-only (commands in AGENT.md §6 plus `df`, `diskutil apfs list`, `fdesetup status`, `dscl` group lookups, `du -sh` of home folders).
- **Raw evidence:** `.state/reports/fleet/W0/M0.1/` on the Mac (git-ignored; contains device names and full identifiers, so it stays local).
- **Changes made:** none to the machine's configuration. `adb devices` started the per-user ADB server on loopback `tcp:5037` (transient; logged in CHANGELOG).

## Host

| Item | Value |
|---|---|
| Model | Mac mini `Mac18,5`, Apple M6, 12 cores, arm64 |
| macOS | 27.2.1 (build 26B131) |
| Memory | 16 GiB unified |
| Internal SSD | APFS container 245.1 GB; **34.9 GB not allocated (~33 GiB available)**, 85.7% used. Below the 40 GB floor in AGENT.md §4.3. |
| Largest consumers in this account | `~/work` 64 GB (owner's other projects, not TestingAgent), `~/.gradle` 16 GB, `~/Library/Developer` 14 GB, `~/Library/Caches` 6.5 GB, Flutter/JDK 4.2 GB, Android SDK 4.0 GB, `~/.pub-cache` 2.4 GB. iOS 27.2 Simulator runtime image: 19.1 GB (separate disk image). |
| External 1 TB HDD | **Not attached** (`diskutil list external` shows only disk images). |
| FileVault | Off |
| Accounts | Agent runs as **`glonepa`** (member of `admin`). A `testingagent` user exists (created 2026-11-28) and is also in `admin`. |

## Toolchain

| Tool | Version / state |
|---|---|
| Xcode | 27.2 (27B52), selected at `/Applications/Xcode.app` |
| Homebrew | 7.0.17 |
| Node | v24.22.3 (`node@24`, Homebrew) |
| Python | `python3` on PATH = **3.9.6** (`/usr/bin`). Homebrew `python@3.12` is installed at `/opt/homebrew/bin/python3.12` but is not first on PATH. |
| JDK | Temurin-style OpenJDK 17.0.21.1 under `~/development/jdk`, `JAVA_HOME` set (not registered with `/usr/libexec/java_home`). |
| Flutter | 3.47.9, Dart 3.13.7 (checkout reports channel `[user-branch]`) |
| CocoaPods | installed (user gem) |
| Git / gh | 2.56.1 / 2.106.0; `gh` signed in (keyring) as the **owner's own GitHub account**, not a separate fleet account |
| Codex CLI | 0.172.0, "Logged in using ChatGPT" (second owner account, 2026-12-06). **Subscription probe PASS 2026-12-06T08:17Z** (`codex:gpt-6-luna`: auth chatgpt, structured, nonce, arithmetic, injection ignored), after the Seatbelt fix in PR #131. |
| Claude Code | 2.1.332 |
| Tailscale | 1.104.7 (app bundle; `tailscale` CLI not on PATH) |
| `socat` | not installed (only relevant for M4.2; tool choice is open) |

## iOS

- Runtime: iOS 27.2 (24B8117). One runtime image is listed as unavailable (`iOS-27-2-iPhone19-4`).
- Simulators (all shut down, Xcode defaults): iPhone 18 Pro, 18 Pro Max, 17e, Air, 17; five iPads. None created by TestingAgent.
- Physical devices known to `devicectl` (last 4 of UDID):

| Model | UDID …last4 | State |
|---|---|---|
| iPhone 11 (iPhone12,1) | …202E | available (paired) |
| iPad 9th gen (iPad12,1) | …202E | available (paired) |
| iPhone 14 Pro (iPhone15,2) | …C01E | unavailable (not connected) |
| iPhone 18 Pro Max (iPhone19,7) | …0036 | unavailable (not connected) |

The iOS bundle allowlist stays empty until OD-3; nothing was installed or launched.

## Android

- SDK at `~/Library/Android/sdk`: platforms 31, 33, 34, 35, 36; build-tools 35.0.0, 36.0.0; platform-tools (adb 37.0.3); cmdline-tools `latest`; NDK; CMake.
- **Missing:** the `emulator` package and any system image (no `system-images/`), so no AVD can boot yet. No AVDs exist.
- Phones: **none connected** (`adb devices -l` empty). No grants exist.

## Power

- `pmset` (AC): `sleep 1`, `displaysleep 10`, `disksleep 10`, `autorestart 0`, `womp 1`, `powernap 1`, `standby 0`, `tcpkeepalive 1`.
- **No UPS detected** (`pmset -g ups` reports nothing).
- With `sleep 1` and `autorestart 0` an unattended worker would sleep and would not return after a power cut. Fix is owner-run `sudo pmset` (MACOS_OPERATIONS.md), asked for at M4.3.

## Tailnet

- Node: `glonepas-mac-mini` (MagicDNS name under the tailnet's `ts.net` suffix), macOS, online, BackendState `Running`.
- Tags: **none** (expected before O1.1).
- Peers visible: **0** (no Contabo node is visible from here yet).
- Update 2026-11-28T17:00Z: one peer visible, `vmi3696173` (Linux, online, untagged; the name pattern suggests the Contabo VPS). M1.1 still waits for O1.1 (policy + tags).

## TestingAgent state

- No launchd agents for TestingAgent; no `node_modules`; no `.tools/`; no worker configured.

## Gaps vs. pre-flight (README.md §3, AGENT.md §3)

1. ~~**Wrong account.**~~ **Owner-accepted exception (2026-11-28): keep `glonepa`.** The agent and fleet worker run in `glonepa` (admin, also holds the owner's other work) instead of a dedicated non-admin user (README.md §3.3). The agent touches only TestingAgent's own files here, never `~/work`; `sudo` steps still go to the owner. The unused `testingagent` user is left as is. Handoff `20261128-1645-mac-lab-to-fedora-lab-account-exception` asks `fedora-lab` to record it in DECISIONS.md.
2. ~~**SSD below 40 GB free** (~33 GiB).~~ **Re-measured 2026-11-28T18:45Z: ~58 GiB available, above the 40 GB floor** (the owner freed space; contabo handoff 1751). Each iOS build briefly needs ~6 GB of DerivedData, which `ios-local-build` now removes.
3. **1 TB HDD not connected:** the owner attaches it later (D-21); cold archives stay on the SSD until then.
4. ~~**No UPS**~~ Closed: the Mac runs without a UPS (D-21).
5. **Python 3.12+ not first on PATH** (fix inside the account: PATH order, no install needed).
6. **Android emulator + arm64 system image not installed** (installable without `sudo` via `sdkmanager`; needed before an AVD boots, not for physical phones).
7. **No Android phone connected** yet.
8. **Tailnet tag missing and no peers visible** (expected until W1/O1.1; Contabo may not be joined yet).
9. ~~**`gh` uses the owner's own account**~~ Closed: intended (D-20).

## Surprises

- The `testingagent` user is an admin.
- Two paired iOS devices and two more known iPhones already exist on this Mac; nothing in the repo records which belong to the test lab.
- FileVault is off (makes unattended reboot login possible; weaker at-rest protection for the future worker's secrets).

## Proposed changes to CONTRACTS.md

- §1 `mac-lab` row: record "Apple M6, 12 cores, 16 GB, 256 GB SSD (~35 GB free at discovery)".
- §5: the Mac's node name is `glonepas-mac-mini`; suggest the owner renames it to `mac-lab` in the admin console before F0.3 records it, so configs do not carry a personal name.
