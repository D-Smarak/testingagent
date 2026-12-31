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
- **Docker with a root daemon (Linux):** the coordinator then runs as the owner of its bind mounts, and `infra.py core` hands the OpenBao volume to its unprivileged user. If containers on the default bridge have no outbound route, set `TESTINGAGENT_BUILD_NETWORK=host` for image builds only.
- **Fewer tools:** `python3 scripts/install-tools.py --only <tool>...` installs just the named tools, for example on a host without mobile work.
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
  bin/testingagent device avd create ta-small-phone --name ta-small-2   # extra AVD of the same profile
  bin/testingagent device avd start ta-small-2 --port 5556
  ```
  - System image: Android 35 Google APIs (`arm64-v8a` on ARM64 and `x86_64` on x64). The default GPU is `guest` on Linux and `host` on macOS. The worker requests ARM translation only for ARM-only Flutter APKs on an x86_64 emulator.
  - **Hard guard:** At most **one** AVD running at a time (only on `mac-lab` may `TESTINGAGENT_AVD_MAX_RUNNING`=2..4 allow more, D-36); each boot is refused below **2 GiB available host RAM** (D-33; `TESTINGAGENT_AVD_MIN_FREE_MIB` can only raise it); each AVD gets its own even console port 5554-5584 (`--port`, default first free).
  - **Keep-alive (W11 self-care, `mac-lab` only):** `TESTINGAGENT_AVD_KEEP=ta-large-phone:5556,ta-small-phone:5554` (worker environment; `ta-*` names, even ports 5554-5584, at most `TESTINGAGENT_AVD_MAX_RUNNING` entries) makes the worker start a listed AVD that is not running, on its own port, at most once every 2 minutes, never while its emulator process is still booting, through `avdStart` (RAM floor, max-running, port checks, `oom-first.py`). 3 failed starts within 30 minutes pause that AVD for 30 minutes. It never stops, wipes, recreates or reconfigures an AVD. Every attempt is one `avd-keep` line in the worker log (no coordinator field).
  - **Device job slots (D-42):** `TESTINGAGENT_DEVICE_JOB_CONCURRENCY` (worker environment, 1..4, default 1 = the old one-heavy-job-at-a-time loop; `mac-lab`: 2) lets the heavy lane run one device job per device at the same time. Host-heavy jobs (builds, SDKs, containers, source) still run alone; two jobs never share a device (exclusive `device:` lease plus the worker's `busyDevices`, so a device still tearing down is not reused). Every new lease still passes the heavy-lane memory admission (`TESTINGAGENT_HEAVY_MIN_MIB`), the disk floor and the device grant; each job keeps its own ≤ 120 req/min limiter, and the coordinator starts at most 5 staging device jobs fleet-wide (600 req/min). The worker reports `deviceJobConcurrency`; a two-user prompt run on a worker with 2 slots starts both accounts together (`promptRun.together`), otherwise one after another.
  - **Host disk floor:** before a device-class Flutter job (`mobile-explore`, `mobile-flow`, …) the worker checks free disk on the volume of `.state`; below `TESTINGAGENT_MIN_FREE_DISK_GIB` (default 10 on `mac-lab`, D-33; unset elsewhere = no check) the job ends `blocked` with `errorClass: host-disk-low` and the numbers. Nothing is deleted.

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
bin/testingagent digest --since 24h          # daily digest of the staging runs, made now (stored; Overview → Digest)
bin/testingagent digest --run <prompt-run-id> # the stored run digest of one dashboard prompt run
bin/testingagent digest --days 7 --project nepolive   # weekly signal digest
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

## 7. M7 knowledge, System One, Harness², display matrix and iOS seam

```sh
# Grade System One on the frozen golden suite (0 output tokens, $0); a new coordinator image also serves the CLI route
npx tsx scripts/phase-a/m7-clef-golden.ts
bin/testingagent models benchmark-decision explabs/clef

# mobile-explore extras (raw job input): systemOne mode, AVD-only display override, decision-point corpus, Harness² guidance
#   {"systemOne":{"mode":"shadow"|"act"|"off"}, "displayOverride":"persona"|"off"|{"fontScale":"2.0","night":true},
#    "recordDecisionPoints":true, "guidanceOverride":"- rule\n- rule"}
npx tsx scripts/phase-a/m2-pilot.ts --build-job <id> --build-sha256 <sha> --arms ai --report-subdir reports/phase-a/M7/<name> \
  --extra-input '{"model":"explabs/deepseek-v4.1-flash","systemOne":{"mode":"shadow"}}'

# Harness² offline tutor (writes only .state/harness2/<runId>/; refuses if locked files are uncommitted unless --allow-dirty-lock)
npx tsx scripts/harness2/tutor.ts --project nepolive --corpus .state/reports/phase-a/M7 [--dry-run]

# iOS build artifacts (producer-neutral; empty bundle allowlist = fail closed until the owner names bundle ids)
node scripts/ios-codemagic.mjs download <buildId> --bundle-id <id> --flavor dev
npx tsx scripts/ios-build-verify.ts .state/ios-builds/<buildId>
```

- **Knowledge:** edit `targets/<app>/skills/*.md` and the human sections of `MEMORY.md` in Git; `npm test` runs the hygiene guard. The Dashboard **Projects** view shows the SkillTree, audit chips, and Learned lessons with a prune button (sha256-checked; human sections never change).
- **Display overrides** touch only `ta-*` AVDs and are restored after the run. If a worker dies mid-run, the next run on that AVD restores from `.state/avd-display/<avd>.json` first.

## 8. M8 AST guardrails, Feature Map drift, Statecharts & formal model checking

```sh
# Deterministic AST architecture & boundary linter (layer imports, DeviceBroker ADB chokepoint, eval/XSS/secrets)
npm run lint:arch
npx tsx scripts/arch-guard.ts --json

# Run M8 unit checks (AST guard, Feature Map + skill drift, Statechart + temporal invariants, exhaustive BFS formal model checker)
npx tsx --test tests/unit/architecture-guard.test.ts tests/unit/target-knowledge-hygiene.test.ts tests/unit/m8-statechart-temporal.test.ts tests/unit/formal-model-check.test.ts

# Sync updated Feature Map & monotonic rules into the running coordinator
bin/testingagent project add --file targets/nepolive/project.json
```

- **Dashboard views:** Open `Projects` → **Target knowledge & Feature Map** to inspect Feature Map coverage and skill-catalog drift warnings; open `Replay Inspector` → **Statechart** tab to navigate discovered routes/states interactively (click any node or transition to jump directly to its step and screenshot, or export Mermaid `.mmd`).
- **Formal TLA+ specs:** `specs/formal/CoordinatorLifecycle.{tla,cfg}` and `specs/formal/PrivateMessagingMonotonicity.{tla,cfg}` are verified on every `npm test` run via the deterministic exhaustive BFS model checker in `tests/unit/formal-model-check.test.ts`.

## 9. M9 fast protocols, sessions, MCP, benchmarks and experiments

```sh
bin/testingagent events --types job.updated,job.step          # live SSE event tail
bin/testingagent mcp --project nepolive                        # stdio developer MCP for coding agents (local only)
bin/testingagent skills --target claude-code --dir /path/to/repo
bin/testingagent init --quick --url http://127.0.0.1:3000 --name my-app   # scaffold + register a running local app

node fixtures/ta-bench-shop/server.mjs 18480 &                 # external benchmark fixture (loopback)
bin/testingagent project add --file targets/ta-bench-shop/project.json
npx tsx scripts/ta-bench/run.ts --suite B && npx tsx scripts/ta-bench/suite-a.ts && npx tsx scripts/ta-bench/record.ts

npx tsx scripts/phase-a/m9-dispatch-bench.ts --arm <name>      # dispatch + dashboard lag A/B
npx tsx scripts/phase-a/m9-protocol-bench.ts --serial emulator-5554   # observe/transport A/B (refuses a device busy with a job)
npx tsx scripts/phase-a/m9-locator-bench.ts --surface web|mobile      # locator cache A/B through real sessions
npx tsx scripts/harness2/experiment-loop.ts --project ta-bench-shop --corpus locator-corpus-v2.json --cycles 3
npx tsx scripts/phase-a/m9-dashboard-check.ts
```

- Worker dispatch: `TESTINGAGENT_DISPATCH=poll` restores the M8 2 s poll; `TESTINGAGENT_LEASE_WAIT_MS` (≤ 25 000). ADB: `TESTINGAGENT_ADB_TRANSPORT=subprocess` restores the CLI transport.
- Restart the worker only when no job is queued or running (other operators may be using devices).
- Experiments and owner verdicts: dashboard **Benchmarks & Experiments**, or `GET /api/v1/experiments` / `POST /api/v1/experiments/:id/verdict`.

## 10. D-42 export and share (dashboard → T3 Code)

T3 Code (user `nepolive`, `t3code.service`) runs on the same Contabo host as the coordinator. It reads TestingAgent findings,
runs, screenshots, traces and handoffs three ways. Everything stays on the host: share links answer only callers on the
host (loopback Host header, no proxy headers, so `tailscale serve` is refused), and the shared folder is local.

**Dashboard.** A bug page, a run page and the detail drawer have *Download bundle*, *Save to shared folder*, *Share with
T3 Code* and *Copy summary (Markdown)*. **Findings (table)** has checkboxes for a batch. **More → Export & share** exports by
filter (project, run, classification, severity, status, data class, dates), lists share links (status, reads) with *Revoke*,
and copies the fleet handoffs to the shared folder.

**Bundle layout** (`.tar.gz` or plain files): `INDEX.md`, `index.json`, then per item
`findings/<sev>-<id8>-<title>/` or `runs/<id8>-<engine>/` holding `summary.md` (start here), `finding.json`/`run.json`,
`screenshots/` (finding: only its screen, ≤ 6; run: ≤ 30; ≤ 4 MB each), `trace/` (stored trace JSON, `steps.json` from job
events) and `logs/` (excerpts of stored logs, ≤ 48 KB each). Limits: 200 items, 48 MB of screenshots per item, 256 MB per
archive; what is left out is listed under "Not included". Text and JSON pass `exportRedact`/`exportRedactDeep`
(`packages/contracts/src/export-bundle.ts`): credentials, tokens, IPs, tailnet names, emails and phone numbers are removed,
secret-bearing keys dropped. Screenshots cannot be redacted: a Class 1 (staging) bundle says so on top and never goes into
git, a PR, a handoff or a public link.

**For T3 Code** (on the host):

```sh
cat /srv/testingagent-share/shares/*.txt                       # links the dashboard wrote for T3 (when ticked)
curl -s 'http://127.0.0.1:18401/share/v1/<token>?format=md'    # index of a share
curl -s -o share.tar.gz http://127.0.0.1:18401/share/v1/<token>/bundle.tar.gz
curl -s http://127.0.0.1:18401/share/v1/<token>/findings/<id>/summary.md
curl -s http://127.0.0.1:18401/share/v1/<token>/handoffs       # when the share includes handoffs
ls /srv/testingagent-share/exports/ /srv/testingagent-share/handoffs/
```

Handoffs: `docs/fleet/handoffs/` is public repository text (never Class 1). T3 reads it from the shared-folder mirror
(refreshed on every drop and by *Copy handoffs to shared folder*), through a share link with "Also the fleet handoffs"
(≤ 7 days), or from a clone of the public repository.

**Share tokens** (`tas_…`): read-only, frozen scope (ids resolved at creation), expiry 1 hour to 7 days, revocable, stored
as sha256 only, shown once, never logged (the request log masks `/share/v1/<token>`). Unknown → 404, expired or revoked →
410, off-host or proxied → 403, any `Authorization` header or dashboard cookie → 403. Admin API: `POST /api/v1/shares`,
`GET /api/v1/shares`, `POST /api/v1/shares/:id/revoke`; exports: `GET /api/v1/exports/incidents/:id`,
`GET /api/v1/exports/jobs/:id` (`?format=md` for the summary only), `POST /api/v1/exports/{preview,batch,drop,handoffs-sync}`,
`GET /api/v1/exports/status`.

**Host setup (once, fleet lead, change protocol).** `sudo bash scripts/host/ta-share-setup.sh` creates
`/srv/testingagent-share` (`ta-svc:ta-share 2750`, subfolders `exports/ shares/ handoffs/`), group `ta-share` with
`nepolive`, and a tmpfiles rule removing exports and link files after 14 days; `--check` reports only. Then, as `ta-svc`,
`bin/testingagent up` regenerates `compose.yaml`: `scripts/infra.py` mounts the folder into the coordinator container when
it exists (`TA_SHARE_DIR=/srv/testingagent-share`) and always mounts `docs/fleet/handoffs` read-only. Restart
`t3code.service` at a quiet moment so `nepolive` gets the group. Until then the dashboard shows "not set up" and only
downloads and share links work.

## 11. D-42 / D-43 prompt runs, digests, own bugs and iOS jobs

**Prompt runs.** The dashboard prompt bar (*New test*) is the normal way to start a run. It calls
`POST /api/v1/projects/:name/prompt-runs` with `{text, platformHint?, effort?, dryRun?}`. `dryRun: true` shows the plan
and the chosen devices without creating jobs. A refusal names the reason and the fix (for example: grant the package on
a device, start a simulator, upload a build). Jobs of one run are linked; the run page lists all parts.

**Digests (D-43).** The coordinator makes the daily digest once a day at 10:00 Asia/Kathmandu (04:15 UTC) by default,
and a run digest a few minutes after every job of a prompt run has finished. Both appear on *Overview → Digest* (recent
list) and the run digest also on the run page. Change the time or turn parts off:

```sh
curl -s -X PUT -H "Authorization: Bearer $ADMIN" -H 'Content-Type: application/json' \
  -d '{"time":"10:00","timeZone":"Asia/Kathmandu","since":"24h","runDigests":true}' \
  http://127.0.0.1:18401/api/v1/settings/digest
curl -s -H "Authorization: Bearer $ADMIN" http://127.0.0.1:18401/api/v1/settings/digest/effective
```

`enabled: false` stops both. A setting written before D-43 with only `hourUtc` keeps working (read as UTC). The timer
checks every 5 minutes (`DIGEST_TICK_MS`). A scheduled digest is stored at most once per local day; a run digest at most
once per run. Migration `0022_run_digests` adds the `run` trigger and `prompt_run_id`.

**Own bugs (D-42).** Jobs that fail because of TestingAgent itself are filed automatically.

```sh
bin/testingagent own-bugs --open
bin/testingagent own-bug <id> --state labelled --label <label>
bin/testingagent own-bug <id> --state fixed --commit <sha>    # fixed needs the commit
```

The same queue is in the dashboard under *Advanced → TestingAgent's own bugs*.

**iOS jobs (D-42).** An iOS prompt creates one `ios-explore` job on a granted `ta-*` simulator of the Mac worker (the
D-28 build, staging environment, rule walker). Allow the build on the simulator from the dashboard iOS tab or the
Devices page. The command-line explorer for manual runs is in `docs/MACOS_OPERATIONS.md`.

## Web pages compared, and protected hosts
**Visual regression, cross-browser, localization.** One engine, `web-compare`, looks at the same page in another way. The web
target declares it in `compare` (`packages/contracts/src/web-compare.ts`).
- *Visual regression* compares `compare.visual.pages` with approved pictures in `targets/<name>/visual`. The first run gives no verdict.
  Look at its pictures, then `bin/testingagent visual approve <job> [--pages /,/cart]`. Hide parts that change by themselves with `mask`;
  `clock` fixes the time the page believes in. Another Chromium version draws differently, so its pictures need a new approval.
- *Cross-browser* opens the pages in Chromium, Firefox and WebKit and reports only what the others do worse, seen twice. Without root,
  unpack the missing system libraries in a user folder and point `PLAYWRIGHT_FIREFOX_EXECUTABLE_PATH` and `PLAYWRIGHT_WEBKIT_EXECUTABLE_PATH`
  at a small start script there. Firefox runs at desktop size only.
- *Localization* opens the pages in each of `compare.languages` (`storage` chooses the language) and reports text keys, unfilled places,
  garbled letters, a wrong language mark, cut-off text and text left in Latin letters. Texts the server sent are not judged; names go into `keep`.

**Protected hosts.** `bin/testingagent protect-host example.com 127.0.0.1:8000` refuses every project and job on this install that targets or
allows one of these hosts. The list only grows. A forbidden host always wins over an allowed one.
