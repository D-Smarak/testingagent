# TestingAgent on an Apple Silicon Mac mini

Use a dedicated macOS user and an isolated dev/stg stack. Keep coordinator and datastore listeners on loopback. Preserve `execution.productionEnabled=false`, `budget.freeOnly=true`, and the exact Android package and per-device grants from [OPERATIONS.md](OPERATIONS.md). Phase B/C and remote execution remain disabled.

## First checkout

Run from the TestingAgent checkout as the service user. Install Xcode Command Line Tools, a supported Node 24 release, Python 3.12 or newer, and Git. Full Xcode with an iOS Simulator runtime is required for iOS inventory and building. Select that Xcode installation with `DEVELOPER_DIR` when it differs from the host default. Install Flutter and CocoaPods for projects that require them.

Choose one local container engine. Start with 4 VM CPUs, 6 GiB VM RAM and 60 GiB VM disk on a Mac with at least 16 GiB host RAM. The host also needs room for Xcode, Flutter and the worker. An Android AVD boots only with at least 2 GiB of available host memory (DECISIONS.md D-33).

### Podman Machine

```sh
brew install podman docker-compose
podman machine init --cpus 4 --memory 6144 --disk-size 60 testingagent
podman machine start testingagent
export TESTINGAGENT_PODMAN_MACHINE=testingagent
export CONTAINER_CONNECTION=testingagent
export TESTINGAGENT_CONTAINER_ENGINE=podman
podman info
```

The machine initialization is a one-time step. The scripts use the selected machine's forwarded socket for Compose when needed. Keep the connection rootless. [Podman Machine options](https://docs.podman.io/en/latest/markdown/podman-machine-init.1.html)

### Docker with Colima or OrbStack

```sh
brew install colima docker docker-compose
colima start --profile testingagent --runtime docker --vm-type vz --cpus 4 --memory 6 --disk 60
export TESTINGAGENT_COLIMA_PROFILE=testingagent
export DOCKER_CONTEXT=colima-testingagent
export TESTINGAGENT_CONTAINER_ENGINE=docker
docker info
```

For OrbStack, start OrbStack and set `DOCKER_CONTEXT` to the local context shown by `docker context ls`. Set the engine to `docker` and leave `TESTINGAGENT_COLIMA_PROFILE` unset. The installer captures the selected local connection for launchd. [Colima configuration](https://github.com/abiosoft/colima/blob/main/embedded/defaults/colima.yaml)

## Verify the checkout before enabling launchd

These commands run the source and isolation gates without requiring an existing coordinator or model credentials. Reuse a new report filename on subsequent runs.

```sh
npm ci --ignore-scripts
mkdir -p .state/reports
python3 -B scripts/install-tools.py --prefer-system
.tools/bin/uv venv --python 3.12 .tools/artemis-venv
.tools/bin/uv pip install --python .tools/artemis-venv/bin/python 'schemathesis==4.32.5'
.tools/bin/uv venv --python 3.12 .tools/static-venv
.tools/bin/uv pip install --python .tools/static-venv/bin/python \
  'ruff==0.17.6' 'bandit==1.9.4' 'semgrep==1.186.0'
PLAYWRIGHT_BROWSERS_PATH="$PWD/.tools/playwright" node_modules/.bin/playwright install chromium
npm run typecheck && npm run lint:arch && npm test && npm run build
python3 -B scripts/phase-a/verify-isolated.py .state/reports/macos-first-checkout-isolated.log
.tools/bin/gitleaks git --redact --log-opts='3549e82..HEAD' .
```

The unit suite runs the real `sandbox-exec` isolation test on macOS. Run this acceptance probe after signing into the owner-approved Codex ChatGPT subscription and placing the trusted native executable on the system or Homebrew path. Seatbelt stages a private copy of the file-based ChatGPT sign-in, so the operator should use a dedicated CLI login and refresh it if the probe reports expired credentials.

```sh
node_modules/.bin/tsx scripts/phase-a/subscription-probe.ts codex:gpt-6-luna
```

If the worker will use Android, install Android 35, SDK build-tools and platform-tools. Point `worker configure --android-sdk` and `--java-home` to the local SDK and JDK 17. TestingAgent selects the `arm64-v8a` system image and `host` GPU on an Apple Silicon Mac. Physical Android phones still require an exact package grant.

## Run continuously with launchd

For a standalone system, prepare its local credentials as in [OPERATIONS.md](OPERATIONS.md), then start the stack once and verify health. Set the chosen engine and workspace paths before installing the agents.

```sh
bin/testingagent worker configure --container-engine "$TESTINGAGENT_CONTAINER_ENGINE" --site mac-lab
python3 -B scripts/build-job-image.py
bin/testingagent up --no-worker
bin/testingagent doctor --json --no-android
scripts/macos-service.sh install
scripts/macos-service.sh status
bin/testingagent worker status --fleet
```

If an existing worker is running under the CLI, stop it with `bin/testingagent worker stop` before installing. The stack agent starts the configured VM when needed, reconciles services with `testingagent up`, and uses that same path to unseal OpenBao after a restart. The worker agent runs one foreground worker. Use `restart` to recycle agents and `uninstall` to unload them. For worker-only use, add `--worker-only` to each service command after pairing. Uninstalling the agents preserves the containers and data volumes. Service logs and doctor reports are under `.state/logs/`.

From the Mac console, record the original power settings, then configure the headless service account's host power behavior if the owner approves.

```sh
pmset -g custom
sudo pmset -c sleep 0
sudo pmset -a autorestart 1
pmset -g custom
```

LaunchAgents start when the service user logs in. Verify console login and unlock after a cold boot, including after a power loss with FileVault enabled. Keep enough free disk for container volumes, Xcode artifacts and evidence. Check `.state/logs/` during maintenance and rotate service logs during a controlled restart. [Apple power recovery guidance](https://support.apple.com/en-gb/125517)

## Bring the isolated NepoLive inputs across

Export the approved correlation patch on Fedora and securely transfer the patch as a local file. On the Mac, the server checkout must have the base commit recorded in the patch. Applying it creates a dedicated TestingAgent-owned worktree and the approved local branch.

```sh
scripts/phase-a/export-nepolive-worktree-patch.sh export "$SERVER_REPO" "$PATCH_FILE"
# On the Mac, from the TestingAgent checkout
scripts/phase-a/export-nepolive-worktree-patch.sh apply "$SERVER_REPO" "$PATCH_FILE"
export NEPOLIVE_INFRA_DIR="$LOCAL_INFRA_CHECKOUT"
export TA_NEPOLIVE_ENV_FILE="$OWNER_PREPARED_ISOLATED_ENV_FILE"
targets/nepolive/local-stack.sh config-check
targets/nepolive/local-stack.sh up
```

Use synthetic local configuration and loopback ports for the `nepolive-ta` project. Review the original owner approval and deployment notes in [NEPOLIVE_CHANGES.md](NEPOLIVE_CHANGES.md).

## Local Flutter iOS build

Xcode discovery reports available iOS simulators and paired physical iOS devices into worker heartbeats. Inventory is read-only. Configure exact dev/stg bundle IDs only after the owner supplies them. The default allowlist is empty.

```sh
xcrun simctl list devices --json
xcrun devicectl list devices
bin/testingagent worker configure --workspace "app=$APP_WORKSPACE" \
  --ios-bundle-id "$IOS_DEV_BUNDLE_ID" "$IOS_STG_BUNDLE_ID"
build_dir="$(node_modules/.bin/tsx scripts/ios-local-build.ts \
  --source "$APP_CHECKOUT" --flavor dev --bundle-id "$IOS_DEV_BUNDLE_ID" \
  --entrypoint "$IOS_DEV_ENTRYPOINT")"
node_modules/.bin/tsx scripts/ios-build-verify.ts "$build_dir"
```

The builder uses a snapshot of committed Flutter files, a synthetic bundle ID dotenv, and the locked pub cache. The Xcode flavor scheme must already produce the approved identifier. The default is a simulator app. `--physical-unsigned` produces a device-targeted app without signing. The producer-neutral M7 manifest records `producer: local-mac`, the source commit, SHA-256 and byte count. The builder checks the packaged Info.plist for the expected bundle ID and platform before it publishes the artifact. The standalone verifier checks the manifest, file integrity and configured allowlist. Use `worker configure --clear-ios-bundle-ids` to disable builds again.

Since C6 the builder also takes `--physical-signed` (automatic signing with the Xcode project team), `--build-mode debug|profile|release` (iOS opens only profile/release builds from the home screen), `--firebase-config synthetic|committed`, `--overlay <name>` and `--dart-define KEY=VALUE`. Overlays come from `targets/nepolive/flutter/ios-overlays.json`. Every patch and file there is SHA-256 pinned, and only the overlay's listed dart-define keys are accepted. Simulator builds are arm64-only: they pass `FLUTTER_XCODE_ARCHS=arm64` because Xcode 27's `lipo -verify_arch` takes one architecture per call.

## iOS companion and explorer (C6)

The in-app companion (`ext.testingagent.*` in `targets/nepolive/flutter/testingagent_bridge.dart`) gives the host the same control on iOS as on Android: semantics snapshot, tap, swipe, back, text entry, PNG screenshot, log ring and frame-timing ring. The app prints `TA_VM_SERVICE <uri>` at start. A simulator shares the Mac's loopback. A physical iPhone is reached through a loopback listener that `usbmuxd` tunnels over USB (`packages/worker/src/ios/usbmux.ts`), so the phone needs a cable, not Wi-Fi. The design note is `docs/fleet/sites/mac-lab/C6_COMPANION.md`.

```sh
# Build with the companion (staging-live lane: the app keeps its own backend).
node_modules/.bin/tsx scripts/ios-local-build.ts --source "$APP_CHECKOUT" --flavor prod_phase1 \
  --bundle-id com.nepolive.nepoLive --entrypoint lib/main_prod_phase1.dart --flutter "$FLUTTER_3_41_8" \
  --firebase-config committed --overlay companion-staging --dart-define TA_RUN_ID=<run-id> \
  [--physical-signed --build-mode profile]
# Grant one bundle on one device (exact allowlist + per-device grant, like Android).
node_modules/.bin/tsx scripts/ios-device.ts grant <udid> --bundle-id com.nepolive.nepoLive --kind simulator|physical
# Explore (evidence under .state/reports/fleet/W4/C6/; learning under .state/learn/).
node_modules/.bin/tsx scripts/ios-explore.ts --udid <udid> --bundle-id com.nepolive.nepoLive \
  --kind simulator|physical --lane staging-live --steps 40 --minutes 6
```

TestingAgent simulators are named `ta-*` (`ensureTaSimulator`). By default one virtual device, an AVD or a simulator, runs at a time. On `mac-lab` more than one AVD may run when RAM allows (D-36): set `TESTINGAGENT_AVD_MAX_RUNNING` to 2–4; every boot still needs 2 GiB available. For unattended nights set `TESTINGAGENT_AVD_KEEP=<ta-name>:<port>,…` (the worker restarts a listed AVD that went down, on the same port) and, if needed, `TESTINGAGENT_MIN_FREE_DISK_GIB` (default 10 here); see OPERATIONS.md, AVD section. Shut a simulator down with `xcrun simctl shutdown <udid>` and delete it with `xcrun simctl delete <udid>`. `ios-device.ts revoke` removes a grant.

## Fleet handoff after the owner enables remote execution

The current Linux and Mac worker registrations report OS, architecture, lanes, workspaces, site and device platforms. Integrate [worker-routing.ts](../packages/contracts/src/worker-routing.ts) into the M9 lease transaction before assigning jobs across the fleet. In the queued-job query, filter on the coordinator-resolved host or device platform, named workspace and site. Keep the device owner, connection freshness and resource lock predicates inside the same transaction. Apply the shared matcher before claiming the selected job, and preserve the existing policy and package grant recheck. An ineligible job stays queued for a matching worker.

When integrating M9, use `emulatorNeedsArmTranslation()` from `packages/worker/src/android/emulator-abi.ts` in the Flutter explorer and resolve `auto` log engines through `containerEngine()` in its log oracle. Keep the producer-neutral iOS verifier and combine the M9 architecture rules with the portability checks during the rebase.

A future GCP deployment can run the coordinator and an optional Android worker on a private Compute Engine VM. Keep public ingress closed, use a tagged node in the private tailnet, and permit only the enrolled Mac worker and operators through Tailscale access rules. Keep the coordinator bound to loopback and use an SSH local forward over the tailnet or a private HTTPS proxy. The Mac retains its Xcode workspace and local devices. Supervise the transport before enabling the worker. [Tailscale SSH](https://tailscale.com/docs/features/tailscale-ssh)

After the owner enables that phase, run the local forward in its own supervised session on the Mac when using SSH. The destination is the coordinator's allowed SSH user and tailnet hostname.

```sh
ssh -NT -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 \
  -L 127.0.0.1:18411:127.0.0.1:18401 "$TAILNET_COORDINATOR"
```

Create a short-lived pairing code on the coordinator with `bin/testingagent worker pair-code`. Set `PRIVATE_COORDINATOR_ORIGIN` to `http://127.0.0.1:18411` for the forward or your private HTTPS proxy origin. Pair the Mac using the code.

```sh
bin/testingagent worker configure --site mac-lab --workspace "app=$APP_WORKSPACE"
bin/testingagent worker join --server "$PRIVATE_COORDINATOR_ORIGIN" --pair "$PAIR_CODE"
bin/testingagent doctor --worker-only --json --no-android
scripts/macos-service.sh install --worker-only
scripts/macos-service.sh status --worker-only
```

Use an HTTPS origin or a loopback HTTP origin for the forwarded connection. The worker stores its own credential locally. For an operator CLI, admin auth resolves from `TESTINGAGENT_ADMIN_TOKEN`, then `~/.config/testingagent/cli-auth.json` containing `adminToken`, then an existing standalone runtime credential. Store operator credentials with mode 0600. Keep production execution disabled and the hosted API budget free-only.
