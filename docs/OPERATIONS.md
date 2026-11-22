# Local operation

Run commands from `/home/dabs/coding/testingagent`. The project-local entry point is `bin/testingagent`; add its absolute `bin` directory to PATH if desired. No shell profile changes are required.

```
bin/testingagent bootstrap
bin/testingagent up
bin/testingagent doctor --json
bin/testingagent device attach --android auto
bin/testingagent pilot init
bin/testingagent pilot start
bin/testingagent pilot register
bin/testingagent test pilot-web --wait
bin/testingagent test pilot-android --wait
bin/testingagent test pilot-android --engine artemis --wait
bin/testingagent incident show INCIDENT_ID --evidence
bin/testingagent repair INCIDENT_ID --wait
bin/testingagent budget --limit 10 --parallel 2
bin/testingagent backup --restore-check
bin/testingagent verify --scope core
```

The dashboard is at http://127.0.0.1:18401. `bin/testingagent auth` intentionally displays the private administrator token for interactive login; do not put its output in logs or chat. Caddy forwards the same authenticated API at http://127.0.0.1:18400. Worker tokens cannot read administrator APIs. Pairing codes expire and worker identities can be revoked in the dashboard.

`up` starts the core and application containers and the outbound host worker. The physical Android worker stays on the host to reuse the existing ADB server. `down` stops only this Compose project and the recorded TestingAgent native processes. Named volumes persist. Never use global Podman prune commands.

Project registration accepts a JSON manifest through `bin/testingagent project add --file /absolute/path/project.json`. Example:

```json
{
  "name": "disposable-project",
  "baseUrl": "http://127.0.0.1:18510",
  "sourcePath": "/home/dabs/coding/disposable-project",
  "writablePaths": ["src"],
  "testCommand": ["npm", "test"],
  "startCommand": ["npm", "start"],
  "requirements": "Describe intended application behavior and invariants",
  "browserTest": "/absolute/path/to/external-browser-check.mjs",
  "repairPolicy": "branch",
  "autoRepair": false
}
```

Browser checks export `async function check(page, baseUrl)`. Acceptance files must live outside agent-writable paths. `report` rejects source editing, `branch` preserves a verified branch, and `integrate` permits a clean unchanged destination to fast-forward. `autoRepair: true` queues bounded repairs after a failed test. This is trusted internal project onboarding: administrator-specified build/test code must be reviewed before execution. External production deployment and remote pushes are excluded.

Android packages are restricted to an exact allowlist (`internal.testingagent.pilot`, `com.nepolive.nepo_live.dev`, `com.nepolive.nepo_live.stg`) and each device needs an explicit grant: `bin/testingagent device grant SERIAL --package PACKAGE` (`device list`, `device revoke-grant`). Existing devices keep their pilot grant. All adb side effects pass through a command allowlist (no settings, wm, svc, reboot, logcat clearing or other packages). ADB reverse forwards the pilot API port for the pilot. The device must be authorized and charged. Do not expose ADB on the public internet. A future remote host uses an outbound worker beside its USB device; pairing interfaces exist, but internet TLS, packaging, and reconnect acceptance are Phase 2 work.

Evidence stays under `.state/spool/JOB/FENCE/` and is uploaded to SeaweedFS. Failed uploads retain a pending manifest and retry. Original attempts use separate directories. Access evidence through the authenticated dashboard/API. A run with pending evidence cannot resolve a repair incident.

Recovery: rerun `up` after host/container restart. It unseals the existing OpenBao instance using private MVP recovery material. Expired job leases reconcile with bounded retries; previously completed jobs stay completed. An interrupted repair's worktree and branch are preserved for investigation. Do not delete a worktree containing unreviewed changes. Check `.state/logs/worker.log`, `.state/logs/container-up.log`, and `podman logs testingagent-coordinator-1`.

Supporting profiles: `bin/testingagent up --profile metrics`, `telemetry`, `sharing`, or `resilience`. SigNoz uses `python3 scripts/infra.py signoz`, adapted from the recorded Foundry source. Stop heavy profiles after their exercises. Local restic restore checks are not off-site disaster recovery. Never commit `.secrets`, downloaded tools, state, private keys, or upstream clones.

Readiness is generated at `.state/reports/readiness.html` and `.json`. Missing exercises remain unverified. Phase 2 cannot begin before MVP review.

Free-only operation is enabled following the user's execution update. The budget display separates settled usage from conservative reservations. Existing paid demonstration records remain visible. `testingagent models set ROLE MODEL_ID` changes an alias, but the gateway continues to reject priced models while free-only policy is enabled. No automatic paid fallback is permitted. Free provider rate limits can leave a model task blocked.

For a failed/interrupted job with attempts remaining, `testingagent retry JOB_ID --wait` preserves the original attempt and evidence. A physical USB reconnection may require unplugging/reconnecting the cable; only the authorized device transport is targeted, never a shared ADB server restart. The pilot installer itself uses a queued exclusive device lease and validates the APK manifest's package before installation.

## Phase A additions (milestone A1)

- Schema changes are versioned migrations in `apps/coordinator/src/db/migrations/`, applied at coordinator start under an advisory lock. Editing an applied migration stops startup (checksum drift).
- Phase A projects use `schemaVersion: 2` manifests with named environments (`local | staging | production`). A `local` origin must be loopback. Production jobs are rejected while `settings.execution.productionEnabled` is false.
- `bin/testingagent worker configure --workspace NAME=/abs/dir --flutter-sdk 3.41.8=/abs/sdk` writes non-secret worker paths to `.state/worker-config.json`; `--show` prints the resolved values.
- `ALLOWED_ORIGINS` / `PUBLIC_URL` for the coordinator come from `TA_ALLOWED_ORIGINS` / `TA_PUBLIC_URL` at `up` time (defaults unchanged).
- The OpenBao app token is periodic (7-day period) and renewed every 12 h by the coordinator; `doctor` reports the remaining TTL.
- The worker stops side effects ~15 s before its lease could expire if the coordinator is unreachable; such attempts are reported as blocked, never as test outcomes.
- Tests: `npm test` (unit, no services), `npm run test:integration` (throwaway database and bucket on the running core).

## 24/7 operation (Phase A, A5)

- **Schedules** are declared in the project manifest (`schedules`: `smoke` 5–120 min, `regression` 1–12 h, `exploration` 6–48 h, `security` 6 h–7 days). Registering the project syncs them; dropped ones are disabled, not deleted. `testingagent scheduler on|off` switches the coordinator scheduler (off by default). Other commands: `testingagent schedule list|runs <id>|enable|disable|run-now <name>`.
- **Breakers** are listed by `testingagent breakers`:
  - `target:<env>` opens when the worker's health precheck (`environment.healthPath`) finds the target down. The scheduler skips the environment and backs off 1→60 min; no product incident is filed.
  - `models` opens after 3 consecutive "no free model" outcomes. Model-driven jobs are deferred while deterministic jobs continue.
  - `model:<id>` and `quota:<provider>` hold gateway cooldowns and account quotas. They survive coordinator restarts.
- **Lanes.** The host worker runs one `heavy` job (devices, builds, Flutter SDK, containers, source) and one `light` job (browser, HTTP, model analysis) at a time. A lane leases only while enough memory is available (defaults: 4096 MiB heavy, 1536 MiB light; `TESTINGAGENT_HEAVY_MIN_MIB` / `TESTINGAGENT_LIGHT_MIN_MIB`). Job processes and emulators run with `oom_score_adj=1000`, so under memory pressure the kernel kills test processes before desktop applications.
- **Retention.** Run `testingagent retention plan [--project] [--days N] [--scheduled-only]` first as a dry run, then `retention run …`. Passing, non-incident evidence older than 7 days is pruned: the object is deleted and the row is kept as `pruned`. These are never pruned:
  - evidence of open incidents (kept until the incident closes, plus 30 days)
  - `phase1-preserved` artifacts
  - the newest finished job per engine
  - flutter-build outputs
  - evidence pending upload
- **CI.** `testingagent run <project> --suite <name> --json` prints `testingagent.run.v1`. Exit codes: 0 means no new P0/P1, 1 means new P0/P1, 2 means blocked or timed out, 3 is a policy refusal, 4 is a usage error. Existing findings do not fail the gate.
- **Tier 2 emulators.** `testingagent device avd create|start|stop|list` manages TestingAgent-owned `ta-*` AVDs (android-35 google_apis x86_64). Only one runs at a time, and a start is refused unless 6 GiB is available (`TESTINGAGENT_AVD_MIN_FREE_MIB`). Grant the dev package with `device grant emulator-5554 --package com.nepolive.nepo_live.dev`; emulator grants count only while a `ta-*` AVD runs. ARM-only Flutter builds are installed with `--abi arm64-v8a` and run through the image's ARM translation. Rendering is `-gpu guest`; `swiftshader_indirect` crashed QEMU on this host.

## Local investigations and focused coverage

Use the new commands after the coordinator and worker have been updated and the local project manifest has been registered.

```bash
bin/testingagent investigate nepolive "Why does a sent message flip sent → delivered → sent?" --recipe message-status --wait
bin/testingagent investigate nepolive "Why does a reel take so long to load?" --recipe reel-latency --deterministic-only --wait
bin/testingagent test nepolive --engine flutter-test --target nepolive-android --input '{"mode":"widget-journeys"}' --wait
bin/testingagent test nepolive --engine ws-scenario --target backend-api --input '{"scenario":"private-message-delivery"}' --wait
bin/testingagent run nepolive --suite schema-read-shards --json
bin/testingagent reproduce <dossier-job-id> --wait
```

Investigation jobs persist `investigation-probes.json` before synthesis. An exit code for a blocked job is compatible with useful deterministic measurements. The dossier event has its own product verdict and probe boundaries. It can also cite a recent WebSocket scenario with the same project and environment. The WebSocket scenario sends exactly one synthetic message using the approved local roles and disables queue retries. The schema read suite runs GET-only shards with the existing examples and rate limit. The worker filters operation exclusions into a private local schema before invoking Schemathesis. A shard blocks when its schema or configured synthetic sign-in is unavailable. Dossier reproduction starts a new local read-only job from its recorded input after rechecking current policy. The original job and its evidence remain available.

Choose `{"mode":"profile"}` on an explicitly queued `flutter-build` to stage the profile APK. The existing build command accepts the loopback HTTPS certificate fingerprint. Run an approved flow on a TestingAgent-owned AVD with the profile APK hash, then observe the granted package in the foreground with `android-profile` and `{"seconds":5}`. Use `{"seconds":5,"operation":"cold-start"}` to relaunch the installed package. The profile result needs frame activity, proportional set size and a CPU sample. The frame artifact records build, raster and total duration per entry. Offsets use each record's log timestamp and the device clock reading taken before observation. Flutter can log groups of frame records together. The artifact reports rows omitted by the evidence cap. The CPU figure is one package-scoped sample. The staged Gradle invocation runs offline and closes its daemon after the build. The scheduled latest-build selector uses debug builds. `TESTINGAGENT_AVD_MIN_FREE_MIB` can raise the 6 GiB startup floor.

The handoff fixture verifier uses three disposable loopback containers and a fresh runtime credential set. It opens no live credential files. Use `python3 -B scripts/phase-a/verify-isolated.py <new-report.log>` for integration, or add `--unit-only` for the unit suite. The live core and queue checks have their own operating scope.
