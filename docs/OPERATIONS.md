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

Run `bin/testingagent guide` for the coding-agent workflow over CLI or local MCP. Use `project list --json` and `test-types --project APP --json` to choose a project, environment, target and test types. Run `test APP smoke --env ENV --target TARGET --dry-run --json` to preview the plan, then remove `--dry-run` to start it.

`test-runs show RUN --wait 30 --json` returns the latest state if the wait expires (exit 5). The run continues. Omit the seconds to follow until the run stops or finishes. `test-runs findings RUN --json` and the admin endpoint `GET /api/v1/test-runs/:id/findings` list distinct findings, total counted occurrences across job attempts, and tests without a full answer. An incident can be absent even when an assertion failed. A finding's incident history refers to the start of the run, while comparison verdicts refer to the version before the change.

The local stdio MCP offers `ta_list_projects`, `ta_list_tests`, `ta_plan_tests`, `ta_start_tests`, `ta_get_test_run`, `ta_get_findings`, `ta_stop_tests` and `ta_resume_tests`. Use a `waitSec` of at most 50. For findings, pass each `nextOffset` back as `offset` until it is null. Use the CLI or API for the full details if an MCP page marks details as truncated.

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

node fixtures/ta-bench-shop/server.mjs 18490 &                 # external benchmark fixture (loopback)
bin/testingagent project add --file targets/ta-bench-shop/project.json
npx tsx scripts/ta-bench/run.ts --suite B && npx tsx scripts/ta-bench/suite-a.ts && npx tsx scripts/ta-bench/record.ts

bin/testingagent worker configure --workspace ta-bench=$PWD/.state/bench   # once, before `up`; the folder must exist
bin/testingagent test-types bench                              # every test type on the planted bench and its clean twin: found, missed, false alarms
bin/testingagent test-types bench --types smoke,59             # only some; exit code 1 when a type is worse than fixtures/ta-bench-shop/baseline.json
bin/testingagent test-types bench --record                     # save a full run as the new baseline

npx tsx scripts/phase-a/m9-dispatch-bench.ts --arm <name>      # dispatch + dashboard lag A/B
npx tsx scripts/phase-a/m9-protocol-bench.ts --serial emulator-5554   # observe/transport A/B (refuses a device busy with a job)
npx tsx scripts/phase-a/m9-locator-bench.ts --surface web|mobile      # locator cache A/B through real sessions
npx tsx scripts/harness2/experiment-loop.ts --project ta-bench-shop --corpus locator-corpus-v2.json --cycles 3
npx tsx scripts/phase-a/m9-dashboard-check.ts
```

- Test type bench: `test-types bench` starts both shops itself (ports 18490 and 18491) and builds their code base in `.state/bench/`. The planted defects are in `fixtures/ta-bench-shop/defects.mjs`, each with a check; `tests/unit/bench-shop.test.ts` proves that every one exists in the planted version and none in the clean twin. After a change there, copy the output of `node fixtures/ta-bench-shop/defects.mjs` into `bench.defects` of `targets/ta-bench-shop/project.json`.
  The engines for load, faults and the project's own code are not part of this version yet, so the bench reports their 14 test types as not started.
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

## API test engines
Each engine can be started as a job with its `suite`; choosing by test type follows with the run selector.

**Written requirements as tests.** `scenarios` on an API target declares requirements that the `api-scenario` engine runs, one
suite per test type: `product`, `user-acceptance`, `business-rule`, `reporting-accuracy`, `audit-trail`,
`payment-reconciliation`, `time-expiry`, `notification`, and with a browser `sanity`, `ui-functional`, `end-to-end`,
`system`, `regression` and `multi-user`; for APIs `api-integration` and `background-job`; `negative`, `boundary-value`, `pairwise`,
`state-transition`, `form-validation`, `data-integrity`, `webhook`, `idempotency` and `concurrency` work their cases out (schema:
`packages/contracts/src/api-scenario.ts`; examples: `targets/ta-bench-shop/project.json`).

- `given` prepares, `when` acts, `then` looks, `checks` judge with a `rule` (once, or for `each` record of a list). `as` keeps an
  answer, `keep` single values, `compute` counts and sums from lists, in order. `{{name}}` puts a kept value into a request.
- A failed preparation, no answer, 429, a missing value or an empty list gives **no verdict**, never a pass. Reports and audit trails
  are judged by their checks only: a refused action there says nothing about the record.
- **Messages:** a `mail` step reads the environment's test mailbox (`fixtures.mailbox: {"mailpit": "http://127.0.0.1:<port>"}`) for
  messages that came since the scenario began: `{count, messages: [{subject, text, otp, links, params}]}`. It waits up to `within`
  seconds for the first one; `"all": true` waits the whole time, for "only once" and "none". Let a check judge `count`.
- **Time:** `{"advance": {"days": 31}}` lets time pass and signs everybody in again. **Other actions** a user cannot do, such as
  signing a payment message: `{"control": "<action>", "args": {}}`. Both call `fixtures.control`: a reviewed script under `targets/`
  (`<script> <action> <json>`, answers JSON) or an address of the app that takes
  `{action, ...}`. `advance` gets `seconds` and must answer `{"advanced": <seconds>}`. A script runs only in a test type job that
  has the app alone, so use it together with `fixtures.restore`. Local and qa environments only.
- **At the same moment:** `{"together": [<requests>], "times": 5, "as": "sent"}` sends requests at once in the middle of a chain; `{{nth}}`
  differs in each. The answer is `{succeeded, refused, crashed, answers: [{status, ok, body}]}`, and `checks` must judge what came of it.
  Needs `safety.allowRace`. An unanswered request or a 429 gives no verdict. The type `concurrency` is for one operation alone.
- **Background work:** `until: {"rule": "it.status == 'DONE'", "within": 60}` on a GET asks again until the rule holds.
- `untested` with a reason lists a requirement that no test can decide yet. It shows as not tested, never as met.
- The result is a table in `requirements-report.json`: requirement, source, result, requests with their ids, and the values used.
- Scenarios change data. They need `allowMutatingHttp` and never run on staging or production. Scenarios of one suite run in order
  and share the data, so put one that takes something away (an account, a shop) last.
- **Pages:** a `page` step works in a real browser: `open`, `click`, `fill`, `choose`, `tick`, `press`, `reload`, `back`, then `see`,
  `notSee`, `at` or `read`. Every person has an own window that stays open for the scenario; `role` signs in there, `window` names
  another one. `catch` keeps the answer of a call the page made. The API target names its web app in `pages`: the environment, the
  first-party origins and a sign-in script per role. An app without an API can declare an API target for this. Local and qa only.
- A page action that fails in `when` or `then` is a finding; in `given`, or without a browser or sign-in, there is no verdict.
  UI functional testing also reports what a page shows wrong by itself: script errors, technical text, or a success message although
  the server refused. In the other suites the report lists this as `noticed`.
- **Sanity:** `covers` names the files a check stands for. The job input `changed` lists the changed files, and only the
  checks that cover them run; when none does, the job is blocked and says so.
- **Regression:** one scenario per fixed bug, with the bug in `about` and the fix in `source`. Add one with every fix.
- **Types that work their cases out** (`packages/contracts/src/derived-tests.ts`): the scenario has `about` and `derive`, no `when`, `then`
  or `checks`. `given` prepares once, `before` (state transition: `create`) before every case; `{{case}}` is new in every case. The report
  lists every case with what was expected and what came.
  - `negative`: `wrong` requests that need a 4xx with a readable reason, no technical text, and no effect on the figures in `unchanged`.
  - `boundary-value`: `min`, `max` and `step` of a number or a text `length`; tries the limits and their neighbours, plus `accepted` and
    `refused` values. `{{value}}` is the value.
  - `pairwise`: `factors` (3 options or more); every pair of values occurs once or more. A wrong combination is narrowed down to the
    options that cause it. `null` leaves an option out; `allowed` says which combinations must work.
  - `state-transition`: `states` with a rule, `events` with `from` and `to`; tries every event in every state that allowed events reach.
  - `form-validation`: `fields` with a `valid` value, `required` and `wrong` values. The right values must work first; then each wrong one
    must be refused, with a reason, and without losing the other fields. Native browser messages count as a reason.
  - `data-integrity`: `rules` over lists that `given` fetched: `reference`, `unique`, `row` and `total`. The target needs a way to show its
    rows, for example a `control` action. A column that no row has, or a list without rows, gives no verdict.
  - `webhook`: `create` makes a new thing and its genuine, signed message (usually a `control` action), `deliver` sends it, `look` with the
    rules `waiting` and `done` shows its effect. Tried: the genuine message, no signature, a wrong one, the message changed after signing
    (`altered`), and a second delivery, which must leave the figures in `once` alone. `more` adds cases such as a late message.
  - `idempotency`: `request` with `{{key}}` is sent twice; `same` names the values that must be equal, `once` the figures that must not
    change again. `other` is another request with the same key (must be refused), `stranger` another person with it.
  - `concurrency`: `together` is sent `times` times at the same moment (`{{nth}}` differs in each). `atMost` and `atLeast` say how many may
    succeed; `after` and `checks` judge what is left (`succeeded`, `answers`). Needs `safety.allowRace`. A run without a finding does not
    prove that there is no race: `rounds` repeats the situation.
- **API integration:** a chain of requests; at least one needs a value that an earlier one kept.
- **Background jobs:** the job runs by itself (`until`, `mail`, after `advance`) or through a `control` action; `checks` judge its effect.
- **API response** testing (`api-coverage`) calls every declared operation once: server errors, the body of a successful answer against its
  schema, and reads that stay above 1.5 s three times in a row. A refused request passes nothing. An event stream is judged by its
  first event.
- **API fuzz** testing runs Schemathesis, then sends classic odd values one at a time to every parameter and body field. Only a server error
  that comes back counts there. Input: `role`, `includePathRegex`, `readOnly`, `maxExamples`, `maxOddRequests`; `fuzz.excludePathRegex` in the
  target keeps it away from sign-out and passwords. `allWrites: true` skips the random part and sends the odd values to every operation
  that changes something, also the excluded ones, removals, passwords and sign-out (those come last, and it signs in again up to 10
  times). It uses real ids from the lists, also of records it made itself, corrects fields a refusal names, and puts the saved state back at the end, so it runs only as
  a test type on a loopback environment with `fixtures.restore.beforeTestTypes`. `oddValues.tried` in the report gives, for each
  operation, the answer to right values (`right`) and how often each status came back; `depth` counts those that got past the input
  check, and `refused` lists operations that only answered 401 or 403 (they pass nothing). Use `includePathRegex` and one `role` per area; 600 requests a minute is the ceiling. Install without the mobile tools:
  `python3 scripts/install-tools.py --only uv`, then `.tools/bin/uv venv --python 3.12 .tools/artemis-venv` and
  `.tools/bin/uv pip install --require-hashes --python .tools/artemis-venv/bin/python -r requirements.fuzz.lock.txt`.
- **Smoke** testing runs on the web engine. A web target can name `health` addresses that must answer 2xx.
- **Security** testing (`api-security`, types 39, 42, 43, 45, 46) runs one suite per type against a loopback copy only (it needs
  `allowMutatingHttp` and `allowFuzz`, and refuses staging and production). It works the operations out from the schema; the rest is
  declared in the api target's `security`. The probes are harmless: they show a weakness and go no further, but they lock accounts and
  leave odd texts and files behind, so run it with `fixtures.restore`. Values a check finds are never written down, only field names.
  - **Authentication and session (39):** `session` names a read only a signed-in person may do, how to sign out (`signOut`, `{{refresh}}`),
    and optionally `refresh` and `signOutEverywhere`. It opens sessions of one account and checks that a forged or changed token, a token
    in the address, a refresh token used as an access token or used twice, and a session after sign-out are all refused; and that the
    session cookie is HttpOnly.
  - **Safe penetration (42):** the combined probe text goes into every address value (one at a time), every free body field (all at once
    per write) and the declared `pages`; `stored` text is written by one role and read on a `page` as another. It reports a quote that
    reaches the database (its error, a true/false condition, or a timed wait), a formula the server works out, text that becomes page
    code, a file of the server read through a path, an open redirect, and a request another site can make with cookies alone. Nothing is
    carried further. `excludePathRegex` keeps it off sign-out and passwords.
    `roles` lists the accounts that ask; an operation that refuses one is asked again as the next. After "too many requests" (429) this
    type and the next one wait and ask again; when more than one request in ten stays without an answer, the run is blocked, not passed.
  - **Sensitive data and privacy (43):** reads every operation a visitor and the declared `roles` can reach and reports personal data or a
    secret in the answer, one account seeing another's email, and a private answer a shared cache may keep. `intended` and `ownSecrets`
    name what is meant to be there, each with a reason.
  - **Rate limit and abuse (45):** sign-in abuse (enumeration and throttling, with the throwaway `bruteforce` account), then each declared
    `limits` request again and again (`{{n}}`) until the app stops it, and a check that a made-up sender address in a header does not get
    around the limit. Declare the `headers` the app's own page sends (such as `origin`) and `reachedBy`, the code of an ordinary wrong
    guess: tries that are refused before the guess give no verdict. `senderTrusted` leaves the last check out, with the reason.
  - **File upload (46):** sends each declared `uploads` its right file first, then a web page, a script picture and content under a false
    name; it reports a file a browser would run, content kept unchecked, an oversized file, a photo whose hidden place stays, and (with
    `private`) a file a stranger can open. `view`/`urlField`/`idField`/`linkField` say where the answer names the stored file.
- The engine does not read files such as CSV.

**Installation and deployment, monitoring and logging.** One engine, `operations`, does what an operator does with a local copy, and
puts the normal app back, also when the job is stopped. The api target declares it in `operations`
(`packages/contracts/src/api-operations.ts`). Local environments with `safety.allowFaultInjection` only.

- **Installation:** the control action `deploy {step}` does `install` (from nothing), `again` (the same once more), `previous` (an older
  version with data), `upgrade`, `rollback`, `setting` (start with a wrong or missing setting) and `end`. It answers
  `{started, says, checks}`. The control action `deploy-state` names every part of the data and every `setting <name>`; it is compared before and
  after. `upgrade.changes` lists parts a release changes on purpose, each with the reason.
- **Monitoring:** each event sends one request, if wanted `during` an outage. `logged` are texts that one line of the log must contain,
  `details` are what this line must say too, `trace` is the number of the answer that this line must carry too, `alert` is a message somebody must get. `secrets` names values that must
  never be in the log: fields of the body, `answer.<field>`, or `run` for the made-up part of an address. The sessions of the test
  accounts, signed tokens, authorization headers, private keys and passwords in addresses are always looked for.
- An event that did not happen, or a step the control could not do, gives no verdict.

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

## Test types, test runs and chat

The dashboard page **Test types** lists the 64 standard QA test types. Each has a state computed from job results: working, partial,
missing or not applicable. `POST /api/v1/jobs` accepts `testType` instead of `engine`.

**Test runs** choose what to test and run it one test after another. All addresses need the administrator:

| Request | What it does |
|---|---|
| `POST /api/v1/test-runs/plan` | The dry run: order, time, cost, and why a test is left out. Changes nothing. |
| `POST /api/v1/test-runs` | Starts the same request. |
| `GET /api/v1/test-runs/<id>`, `.../findings` | Progress, and what was found. |
| `POST /api/v1/test-runs/<id>/stop`, `.../resume` | Stops, or goes on with the tests that have no answer. |

```json
{"project": "my-app", "select": {"mode": "types", "types": ["smoke", "accessibility"]}}
```

- Other modes: `all`, `group`, `failed` (what did not pass last time), `changed` (from a list of changed files) and `next` (an order learned
  from earlier jobs). `environment` and `target` narrow a run; without `environment` only local environments are used.
- A test that no connected worker can run is left out with that reason. When no worker is connected at all, the test waits for one.
- A test answers only for its own type: findings of other types in the same job are mentioned, not counted. A job
  without any check of its type counts as no answer, not as passed.
- A run goes on by itself after a restart. `resume` continues a stopped run, or repeats only the tests without an answer.
  A project has at most one active run.
- If a local environment declares `fixtures.resetHttp`, it is called before each web or API test, so a test does not depend
  on the ones before it. Without it, tests that use something up (a coupon) may give no clear answer the second time.
- An app without such an address can declare `fixtures.restore` with `beforeTestTypes: true`: a reviewed script under
  `targets/` is called as `<script> restore <snapshot>` before each web or API test type. Such a job has the app alone, other
  jobs on the app wait (lease `fixture:<project>:<environment>`; environments with the same script count as one app). If
  the restore fails, the test is blocked, never run on unknown data.
- **Chat** (dashboard) plans a run from a sentence such as "is the login safe?". The answer is a plan with time and cost; nothing starts before
  you press Start or write "start". A model only turns the message into a plan request; the policy check and every result come from the
  coordinator. It uses the model of the role `explorer` when that is a subscription CLI on a worker. Without it, chat understands the names
  of test types and a few plain commands, and says so.
- **Chat on the command line:** `bin/testingagent chat <project> "is the login safe?"`. `bin/testingagent test-types` prints the list with each state.

**On the command line** every way to choose is one command. Tests run one after another, in the order
of the plan. `--dry-run` shows that plan first: order, time and model cost, and what cannot run with the reason.

```sh
bin/testingagent test <project> accessibility --wait              # one type, by short name, number or full name
bin/testingagent test <project> static-analysis 59 smoke --wait   # several, in this order
bin/testingagent test <project> --group api,security --wait       # all types of a group
bin/testingagent test <project> --all --dry-run                   # everything, e.g. the first full test
bin/testingagent test <project> --failed --wait                   # only what did not pass (add a run id for one run)
bin/testingagent test <project> --changed --repo <checkout> --base main --wait   # only what a change can affect
bin/testingagent test <project> --next 60 --wait                  # the most useful tests for the next 60 minutes
bin/testingagent test <project> --pr 12 --repo <checkout> --compare --wait       # a pull request; say which findings are new
bin/testingagent test-runs                                        # list; also: show <run> [--wait], stop <run>, resume <run>
```

- Without `--env`, only the local environments of the project are used; `--target` limits the run to one target.
- `--except <types>` leaves types out, for example `--all --except smoke,59`.
- Exit code with `--wait`: 0 passed, 1 findings, 2 no complete answer (a test was blocked, lost or stopped).
- `--changed` goes by file names (`affectedTestTypes` in `contracts/src/test-plan.ts`). Documentation selects nothing; an
  unknown file selects a basic check.
- **Testing a change.** The files come from the checkout (uncommitted, or with `--base` since that branch or commit), from
  `--base main --head topic` (any two commits or branches; also a worktree with `--repo`), or from `--pr` (a number, `owner/name#12`
  or the address; read with your own `gh` sign-in, nothing is written there). The plan names the parts of the web app the files
  belong to, by the words that file names and page addresses share. A web test runs only on those targets. When one
  of its files belongs to no known part, it runs on all of them; `--target` limits that.
- **New or old bugs: `--compare`.** What fails on the changed version runs on the version before it too. If something is missing there, both
  versions are asked a second time. *New*: found twice after the change and in neither try before it. *There before*: found on the
  version before at least once. *Comes and goes* and *not decided* are named with the reason and never blamed on the change.
  Exit code: 1 only for new findings, 2 when something is not decided or a test gave no answer, else 0.
  - `--compare <environment>`: the version before already runs in that local environment of the project.
  - `--compare` alone: the environment declares `fixtures.version`, a reviewed script that puts a commit on the test copy.
    The next normal test brings the normal version back; a job that only shares the app does
    not start before that. Findings on another commit open and close no bugs of the project; they are in the run.
  - An app that limits requests per minute leaves many checks without an answer. The result then says how many and why; raise the limit
    on the test copy and run that test again. Authorization testing is the first to show it.
  - With `--compare`, tests can also be named: `test <project> concurrency --pr 12 --compare`.
  - Tests that read the code or stored pictures are left out of a comparison and listed as not run.
- **A team test: `bin/testingagent team <project> [--goal "..."] [--target <id>]`.** A model picks test types and gives up to three
  explorers a task each; they run as normal jobs; then a second model call, which sees only the claim and its picture, tries to disprove
  every finding. Limits, never passed: `--steps` (24, all explorers together), `--tokens` (600000), `--minutes` (15, for the test
  types), `--explorers` (3), `--types` (10). The report lists what a program measured, what an explorer saw and the second look kept,
  what stayed undecided, and what was disproved with the reason. Leads never make a run fail; a person decides about them.
  Copy: `.state/reports/team/`. Exit code: 1 findings, 0 none, 2 something gave no answer.
  - The team command works on the machine of the worker, because it calls the sandboxed model itself. Without a usable model it follows a fixed plan and says so.
- **The most useful first: `--next [minutes]`.** The same tests as `--all`, in an order learned from the jobs of this project. Each
  test of a type on a target gets a worth: the new findings it brought per run (a known open bug is not new, one that came back is),
  mixed with what is known about its type and group; more when it never ran or did not run lately; times three when the files of
  `--changed`, `--base` or `--pr` touch it; divided by its time, and by the time that its dismissed findings cost. One smoke test stays
  first; the same type on a second target counts half, on a third a third; load and other disturbing tests stay last. With minutes only what fits runs, the rest is listed. Every line says why.
  - Dismiss false alarms: that is what it learns from. `--all`, groups and named types keep their fixed order.
- Times come from the last five jobs of a type on the project, then on other projects; a type that never ran shows a guess.

**In a CI pipeline.** `testingagent ci` is `test` for a pipeline: it registers the project, follows the run, stops at a time limit,
applies a quality gate and writes three files. It asks nothing and needs no dashboard.

```sh
bin/testingagent ci <project> smoke accessibility --project-file qa/project.json --max-minutes 20 --fail-on P2
docker build -f Containerfile.ci -t testingagent-ci .    # the same in one container that brings everything along
docker run --rm --init --network host -v "$PWD:/work" testingagent-ci <project> smoke --project-file qa/project.json
```

| Exit code | Meaning |
| --- | --- |
| 0 | Every chosen test has a complete answer, and no finding breaks the gate |
| 1 | Bugs found: at least one finding breaks the gate, also when other tests gave no answer |
| 2 | No complete answer: TestingAgent failed, the app did not answer, a test was blocked, or the time limit or a stop request came first |
| 4 | Wrong use: an unknown option or test type, a file that cannot be read |

- **Gate:** `--fail-on P0..P3` is the least severe finding that fails the check (default P3, so every finding). `--baseline <results.sarif>` takes
  the file of an earlier run: its findings are known and do not fail the check, unless one became more severe. Less severe and known findings stay in all files.
  A finding is the same one when place, screen size, kind and message are the same; it needs no database, so it holds in a new container.
- **Files** in `--out` (default `testingagent-results`): `junit.xml` (one case per test type and target; a finding that breaks the gate is a
  failure, no complete answer is an error), `results.sarif` (every finding, for code scanning), `summary.md` (one row per cause).
  When TestingAgent itself fails, `junit.xml` holds that error, so an empty list is never taken for a pass.
- With `--all` or a group, a type that does not fit the project is left out. One that policy refuses or that no worker can run counts as no
  complete answer; leave it out on purpose with `--except`.
- Before the first test it waits up to 30 seconds for the app of a local environment to accept connections, and says so when it does not.
- GitHub shows a SARIF result only with a file. A finding on a page points to the first line of the project file.
- **Sign-ins** of test accounts: the variable `TESTINGAGENT_CI_ACCOUNTS`, `{"bao:<path in the project file>": {"email": "...", "password": "..."}}`.
- **The image** (`Containerfile.ci`, about 1.9 GB) runs without root, also with `--cap-drop ALL`, and gets along with 2.5 GB of memory. The results folder must
  be writable for user 1000. Web (Chromium) and API types run in it. Types that need containers of their own (unit tests, scans of source code), other
  browsers or a model give no answer there, so exit code 2. It forgets everything at the end: no learned order, no incidents, no pictures.
- **GitHub Actions:** `examples/ci/testingagent.yml` is a reusable workflow, `examples/ci/pull-request.yml` calls it.
  Check a change of them with `actionlint` (it uses `shellcheck` when that is on the PATH).
