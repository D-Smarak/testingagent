# Local Operations Runbook

Run commands from the repository root using `bin/testingagent`. For Mac mini setup and launchd, see [MACOS_OPERATIONS.md](MACOS_OPERATIONS.md).

## 1. Core startup, health & dashboard

```sh
bin/testingagent bootstrap
bin/testingagent up
bin/testingagent doctor --json
bin/testingagent auth            # Prints admin login token locally; never paste in chat or logs
bin/testingagent down            # Stops only TestingAgent compose + worker; preserves volumes
```

- **Dashboard:** `http://127.0.0.1:18401` (direct) or `http://127.0.0.1:18400` (via Caddy). Worker tokens cannot call admin APIs.
- **Containers & resources:** Podman is the default. Select Docker with `worker configure --container-engine docker` or `TESTINGAGENT_CONTAINER_ENGINE=docker`. Never run a global prune.
- **Worker host config:** `bin/testingagent worker configure --workspace NAME=/abs/dir --flutter-sdk 3.41.8=/abs/sdk` writes non-secret paths to `.state/worker-config.json` (`--show` inspects them).
- **Origins:** `TA_ALLOWED_ORIGINS` and `TA_PUBLIC_URL` configure coordinator origins at `up` time.
- **OpenBao:** Periodic 7-day app token renewed every 12 h by the coordinator; `doctor` reports seal state and remaining TTL. Rerun `up` (or `scripts/init-secrets.py`) to unseal after a host/container restart.
- **Migrations:** Versioned under `apps/coordinator/src/db/migrations/`, applied at startup under an advisory lock. Never edit an applied migration (checksum drift blocks startup). Always `pg_dump` and rehearse on a copy before new migrations.

## 2. Projects, environments & safety controls

- Register a `schemaVersion: 2` project manifest: `bin/testingagent project add --file /abs/path/project.json` (or scaffold one with `bin/testingagent init <repo-path>`).
- Environments declare `local | staging | production`. Local origins must be loopback; `settings.execution.productionEnabled` stays `false` in Phase A.
- Local NepoLive isolated stack (`nepolive-ta`, leaving the owner's `nepolive-infra_*` containers and volumes untouched): `bash targets/nepolive/local-stack.sh up|status|rebuild`.
- **Models & budget:** `budget.freeOnly` is enabled for hosted API calls (`testingagent models probe`, `testingagent models benchmark`, `testingagent models provider aistudio ...`, `testingagent models attest aistudio`). Subscription CLIs use bubblewrap on Linux and Seatbelt on macOS for the `verification` and `explorer` roles:
  ```sh
  npx tsx scripts/phase-a/subscription-probe.ts codex:gpt-6-luna claude:claude-sonnet-5-5
  ```
  Claude is refused until its probe passes (14-day window; `.state/subscription-cli/probes.json`). Claude needs a long-lived token: run `claude setup-token` yourself and save the token with `install -m 600 /dev/stdin ~/.config/testingagent/claude-oauth-token` (paste, then Ctrl-D). The interactive Claude login is never mounted.
- **Repeatable local fixtures (`nepolive-ta` only):**
  ```sh
  python3 -B targets/nepolive/fixtures/m1_fixtures.py seed            # idempotent; needs seed-local-accounts.py first
  python3 -B targets/nepolive/fixtures/m1_fixtures.py snapshot NAME   # pg_dump of nepolive_db/private_message/livechat_db + MinIO buckets, sha256 manifest
  python3 -B targets/nepolive/fixtures/m1_fixtures.py restore NAME    # pauses app containers, restores, flushes isolated Redis, re-applies current account hashes, verifies
  python3 -B targets/nepolive/fixtures/m1_fixtures.py verify|list
  ```
  Snapshots live in `.state/fixtures/nepolive/snapshots/`. `pre-m1-baseline` is the state before the first M1 seed; `m1-seed` is the seeded fixture state.

## 3. Android devices (physical devices + local development AVDs)

Physical Android devices are the priority for team QA; local `ta-*` AVDs are used during system development. Both go through the same package-scoped `DeviceBroker`.

- **Allowlisted packages (exact match + per-device grant):** `internal.testingagent.pilot`, `com.nepolive.nepo_live.dev`, `com.nepolive.nepo_live.stg`.
- **Manage grants:**
  ```sh
  bin/testingagent device list
  bin/testingagent device grant SERIAL --package com.nepolive.nepo_live.dev
  bin/testingagent device revoke-grant SERIAL --package com.nepolive.nepo_live.dev
  ```
- **Physical devices:** Must be USB-authorized and charged (≥ 5% battery). Never expose ADB publicly or restart a shared ADB server unnecessarily (a dropped USB link may need cable replug). Never clear unrelated packages or alter global phone settings.
- **Local development AVDs (`ta-small-phone`, `ta-large-phone`, `ta-foldable`, `ta-tablet`):**
  ```sh
  bin/testingagent device avd list
  bin/testingagent device avd create ta-small-phone
  bin/testingagent device avd start ta-small-phone
  bin/testingagent device avd stop ta-small-phone
  ```
  - System image: Android 35 Google APIs (`arm64-v8a` on ARM64 and `x86_64` on x64). The default GPU is `guest` on Linux and `host` on macOS. The worker requests ARM translation only for ARM-only Flutter APKs on an x86_64 emulator.
  - **Hard guard:** At most **one** AVD running at a time; boot is refused below **6 GiB available host RAM** (`TESTINGAGENT_AVD_MIN_FREE_MIB`).

## 4. Running tests, investigations, profiling & dossiers

```sh
# Flutter matrix, committed widget journeys, local APK build & mobile flows
bin/testingagent test nepolive --engine flutter-test --target nepolive-android --wait
bin/testingagent test nepolive --engine flutter-test --target nepolive-android --input '{"mode":"widget-journeys"}' --wait
bin/testingagent test nepolive --engine flutter-build --target nepolive-android --input '{"flavor":"dev","mode":"profile","pinnedSha256":"<sha256>"}' --wait
bin/testingagent test nepolive --engine android-profile --target nepolive-android --input '{"seconds":5,"operation":"cold-start"}' --wait

# Web, API, WebSocket & schema shards
bin/testingagent test nepolive --engine ws-scenario --target backend-api --input '{"scenario":"private-message-delivery"}' --wait
bin/testingagent run nepolive --suite schema-read-shards --json
bin/testingagent run nepolive --suite ci-gate --json

# Grounded diagnosis, visual UX review, investigations & reproduction
bin/testingagent test nepolive --engine diagnose --wait
bin/testingagent test nepolive --engine ux-review --wait
bin/testingagent investigate nepolive "Why does a sent message flip sent → delivered → sent?" --recipe message-status --wait
bin/testingagent reproduce <dossier-job-id> --wait

# Bug dossier, digest & retry
bin/testingagent report dossier --project nepolive --format html,sarif,json --out .state/reports/phase-a/dossier
bin/testingagent digest --days 7 --project nepolive
bin/testingagent retry <job-id> --wait
```

- **CI exit codes (`testingagent.run.v1`):** `0` no new P0/P1, `1` new P0/P1, `2` blocked/timed out, `3` policy refusal, `4` usage error.
- **Evidence & spool:** Stored under `.state/spool/<job>/<fence>/` and streamed to SeaweedFS with sha256 verification. Failed uploads retain a pending manifest and retry without re-running the job.

## 5. Schedules, breakers, lanes & retention

- **Schedules:** Declared in the project manifest (`smoke`, `regression`, `exploration`, `security`). Control via `testingagent scheduler on|off` and `testingagent schedule list|runs <id>|enable|disable|run-now <name>`.
- **Breakers (`testingagent breakers`):** `target:<env>` (health precheck backoff), `models` (3 consecutive no-free-model outcomes), `model:<id>` and `quota:<provider>` (cooldowns/quotas persisted across restarts).
- **Worker lanes:** One `heavy` job (devices, builds, Flutter SDK, containers, source; default 4096 MiB free RAM gate) and one `light` job (browser, HTTP, model analysis; default 1536 MiB free RAM gate) concurrently. Subprocesses run with `oom_score_adj=1000` and a local monotonic lease watchdog (~15 s before expiry).
- **Retention:** Always dry-run first (`testingagent retention plan --project nepolive --scheduled-only --days 7`), then `retention run`. Protected from pruning: open incident evidence (until closed + 30 d), `phase1-preserved`, newest finished job per engine, `flutter-build` APKs, and pending uploads.

## 6. Supporting profiles, backups & verification suites

- **Optional lean profiles:** `bin/testingagent up --profile health` (Gatus, 96 MiB), `--profile mail-test` (Mailpit, 64 MiB). Heavy profiles (`metrics`, `telemetry`, `sharing`, `resilience`, `scripts/infra.py signoz`) should be stopped after exercises.
- **Backups:** `bin/testingagent backup --restore-check` (local restic; off-site recovery is Phase 2).
- **Verification suites:**
  - `npm test` (unit tests + portability guard; no running services required)
  - `npm run test:integration` or `python3 -B scripts/phase-a/verify-isolated.py <log>` (isolated throwaway DB/bucket)
  - `bin/testingagent verify --scope core` and `scripts/queue-checks.ts`
  - Logs to check on trouble: `.state/logs/worker.log`, `.state/logs/container-up.log`, `podman logs testingagent-coordinator-1`.
