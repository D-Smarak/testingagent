# TestingAgent handover

This file explains TestingAgent to someone who has to run it, move it, or plug it into another workflow.
It is a map. The detail lives in the files it points to. Written 2026-12-06 (owner decision D-43 in
`docs/fleet/DECISIONS.md`).

Rules that always apply are in `AGENTS.md`. Read it first. Nothing here overrides it.

## 1. What TestingAgent is

TestingAgent is an internal QA system. It tests a mobile and web app the way a careful tester would.
It explores the app on real phones, emulators and simulators. It checks the backend API. It writes down
each problem it finds as a finding, with screenshots, steps and logs. It groups findings that share a root
cause. It sends a developer a short digest. It hands findings to a coding agent (T3 Code) as files or links.

The core is app-agnostic. Everything about one app lives under `targets/<project>/`. NepoLive is the main
target today (`targets/nepolive/`).

Safety is built in, not bolted on. Every job passes one policy gate. Devices only run allowlisted app
packages with a per-device grant. Production execution is off. Real tester data (Class 1) is kept out of
git, PRs and handoffs.

## 2. Components

| Part | Where | What it does |
|---|---|---|
| Coordinator | `apps/coordinator` | Fastify + TypeScript HTTP service. Owns the PostgreSQL job queue, policy, incidents, model gateway, schedules, digests, exports and shares. Serves the dashboard. Listens on loopback, port 18401. |
| Dashboard | `apps/dashboard` | React single-page app served by the coordinator. The main way to start runs, read findings, export and share. |
| Worker | `packages/worker` | Runs on each machine that has devices or tools. Polls the coordinator over HTTP (no inbound port). Runs the engines. Uploads evidence. |
| CLI | `packages/cli`, `bin/testingagent` | Local operations: bootstrap, up/down, doctor, projects, devices, test runs, digests, own bugs, worker pairing. |
| Contracts | `packages/contracts` | Pure shared types, schemas and rules (policy, engines, prompt plan, digest, export bundle, finding ranking). No I/O. Both coordinator and worker import it. |
| Engines | `packages/worker/src/engines`, `packages/worker/src/ios` | One engine per kind of test (see §7). |
| Integrations | `packages/integrations` | Developer MCP for coding agents and other connectors. |
| Infra | `scripts/infra.py`, `compose.yaml`, `infra/` | Generates and runs the container stack: PostgreSQL, SeaweedFS (evidence store), OpenBao (secrets), Caddy, the coordinator image, optional monitoring. |
| Targets | `targets/<project>/` | Project manifest (`project.json`), app memory (`MEMORY.md`), skills, scenarios, Flutter overlays, fixtures. |

The architecture in depth: `docs/ARCHITECTURE.md`. How to run it: `docs/OPERATIONS.md`.

## 3. How a run flows, end to end

1. **Prompt bar.** A person types a plain request in the dashboard ("Test messaging between two users on
   two emulators"). `POST /api/v1/projects/:name/prompt-runs` receives it
   (`apps/coordinator/src/routes/prompt-runs.ts`).
2. **Plan.** `planPrompt` (`packages/contracts/src/prompt-plan.ts`) turns the text into a plan: platform
   (web, Android, iOS), number of users and devices, app areas, environment and effort. It is deterministic.
   No model is called.
3. **Jobs.** `startPromptRun` (`apps/coordinator/src/services/prompt-runs.ts`) picks devices (a connected
   physical device first, else the Mac's own emulators or simulators), the newest passing build, and test
   accounts. It creates the jobs through the single creation path `createJob` (policy, data class,
   allowlist, grant). All or nothing. The jobs share a run id: `input.promptRun.id` and the idempotency key
   `prompt-run:<run id>:<n>`. An iOS prompt creates one `ios-explore` job. A two-user Android prompt creates
   one `mobile-explore` job per account, plus a `mobile-scenario` job when a reviewed scenario fits.
4. **Worker.** A worker leases a job it can run (right platform, owns the device, has the slot). Leases are
   fenced. Device jobs take an exclusive device lease. With device job slots
   (`TESTINGAGENT_DEVICE_JOB_CONCURRENCY`), the two accounts of one run start together.
5. **Engine.** The engine drives the app and records steps, screenshots, logs and traces. Deterministic
   check families (`packages/worker/src/engines/flutter/checks/`) look for problems. Models help explore and
   verify, inside a sandbox.
6. **Findings.** The worker reports assertions. The coordinator turns failures into incidents
   (`apps/coordinator/src/services/results.ts`, `incidents.ts`). The same problem seen again adds an
   occurrence instead of a new incident. Each finding gets an evidence level (E0 to E5), a severity and a
   root-cause cluster key (`packages/contracts/src/finding-rank.ts`).
7. **Server side.** For staging runs, a `log-correlate` follow-up job reads the server logs for the job's
   time window and labels each finding `backend`, `frontend` or `unknown`.
8. **Clusters.** Findings with the same cluster key are one root cause. The digest and the dashboard show
   them as one group.
9. **Digest.** Two kinds, both stored in `nightly_digests` and shown in the dashboard:
   - The **daily digest**, made every day at 10:00 Asia/Kathmandu by default (D-43). It covers the last
     24 hours of staging runs: new findings, repeat findings, server-side labels, TestingAgent's own issues,
     model use, and an appendix for accessibility and touch-target items.
   - The **run digest**, made a few minutes after every job of a prompt run has finished. It covers just
     that run. It is shown on the run page and listed with the daily ones.
   Code: `apps/coordinator/src/services/nightly-digest.ts`, `packages/contracts/src/nightly-digest.ts`.
10. **Export and share.** From a bug page, a run page or the findings table, a person downloads a bundle,
    saves it to the shared folder, or makes a read-only share link. T3 Code reads these on the same host.
    Bundle format and redaction: `packages/contracts/src/export-bundle.ts`. Details: `docs/OPERATIONS.md` §10.
11. **Own bugs.** When a job fails because of TestingAgent itself (not the app), the coordinator files a
    TestingAgent issue (`testingagent_issues`, classification `testingagent-issue`). A repeat merges. A
    repeat after a fix reopens it. The fleet lead works the queue (`bin/testingagent own-bugs`, dashboard
    Advanced → "TestingAgent's own bugs"). Code: `apps/coordinator/src/services/own-issues.ts`.
12. **Learning.** Each W10 `mobile-explore` run merges what it learned into exploration memory for the same
    app, lane and data class. The next run starts from it.

Runs can also start from the CLI (`bin/testingagent test …`, `run …`), from schedules in the project
manifest, or from campaigns.

## 4. Data classes and safety gates

- **Class 0 (synthetic):** `local` and `qa-clone` environments and fixtures. Any approved model may see it.
- **Class 1 (live):** `staging-live` and `production`, and anything built from their data. Only models the
  owner approved for Class 1 may see it (`docs/fleet/CONTRACTS.md` §6). It never goes into git, a PR, a
  handoff or a public link. The class comes from the environment, never from the job.
- **Policy gate:** `packages/contracts/src/policy.ts` (`decide()`). Checked at job creation, at lease time,
  and in the worker before any side effect. `settings.execution.productionEnabled=false` stays.
- **Engine classes:** each engine has a policy class (`observe`, `mutating`, `destructive`, `device`,
  `source`, `model`) in `packages/contracts/src/engines.ts`. Lanes allow some classes and not others
  (`docs/fleet/CONTRACTS.md` §4).
- **Devices:** Android goes only through `DeviceBroker` (`packages/worker/src/android/broker.ts`): exact
  package allowlist, per-device grant, ADB command allowlist, foreground check. iOS has the same idea
  (`packages/worker/src/ios/policy.ts`, `packages/contracts/src/ios-grants.ts`).
- **Staging rules:** test accounts only, rate limits per job and fleet-wide, a deny list for destructive or
  outward-facing controls, and no learning writes that are not allowed on staging.
- **Model sandbox:** subscription CLIs (Codex, Claude) run in bubblewrap (Linux) or Seatbelt (macOS) with a
  cleared environment and an isolated home.
- **Redaction:** logs, digests, exports and own-issue errors pass redaction (tokens, emails, phone numbers,
  IPs, tailnet names). Screenshots cannot be redacted, so Class 1 screenshots stay on the host.
- **Guards in CI:** `npm test` includes the portability guard (no app names in the core), the architecture
  guard (`npm run lint:arch`) and the target-knowledge hygiene guard.

## 5. Where state lives

| What | Where |
|---|---|
| Jobs, incidents, findings, clusters, digests, own issues, shares, settings, audit | PostgreSQL (container `postgres`, volume `postgres_data`). Schema: `apps/coordinator/src/db/migrations/` (applied at start, in order; never edit an applied one). |
| Evidence (screenshots, traces, logs, APKs) | SeaweedFS S3 bucket `testingagent-evidence`, via the local spool `.state/spool/` |
| Secrets (provider keys, test accounts, runtime tokens) | OpenBao, plus files in `.secrets/` (never read by agents, never in git) |
| Worker host config (workspaces, SDKs, site) | `.state/worker-config.json` |
| Logs | `.state/logs/` (worker, container start-up, services) |
| Reports and live evidence | `.state/reports/` (git-ignored) |
| Explorer learning (iOS and local) | `.state/learn/` |
| Fleet site marker | `.state/fleet/site` |
| Subscription CLI probes | `.state/subscription-cli/` |
| Shared folder for T3 Code | `/srv/testingagent-share` on the host (`TA_SHARE_DIR`) |
| App knowledge | `targets/<project>/MEMORY.md`, `targets/<project>/skills/` (in git) |

## 6. Run it on a new host

### Linux control plane (coordinator + stack + worker)

1. Make a service account. Install Git, Node 24, Python 3.12+, Podman (or Docker).
2. Clone the repository as that account.
3. `bin/testingagent bootstrap` installs pinned tools and creates local secrets.
4. `bin/testingagent up` builds and starts the stack and the worker. `bin/testingagent doctor --json`
   checks it.
5. For a supervised service: `scripts/linux-service.sh install` (systemd user units). As root, once:
   `scripts/linux-service.sh host-setup <user>` (linger and a resource ceiling).
6. `bin/testingagent auth` prints the admin login for the dashboard. Never paste it anywhere.
7. Register the app: `bin/testingagent project add --file targets/<project>/project.json`.
8. Optional: the shared folder for T3 Code (`sudo bash scripts/host/ta-share-setup.sh`, then `up` again).

### Mac worker (devices: Android emulators, iOS simulators, iPhones)

1. Follow `docs/MACOS_OPERATIONS.md` (Xcode, Android SDK, container engine).
2. On the coordinator: `bin/testingagent worker pair-code`.
3. On the Mac: `bin/testingagent worker configure --site mac-lab --workspace app=<path>`, then
   `bin/testingagent worker join --server <coordinator origin> --pair <code>`.
4. `scripts/macos-service.sh install --worker-only` runs it under launchd.
5. Grant each device the app package: `bin/testingagent device grant <serial> --package <id>` (Android) or
   the iOS tab / `scripts/ios-device.ts grant` (iOS simulators).

The worker reaches the coordinator over a private link. How the fleet does it is in
`docs/fleet/CONTRACTS.md` §5. Keep listeners on loopback.

## 7. Engines

The full list with policy classes is `ENGINE_POLICY` in `packages/contracts/src/engines.ts`. The main ones:

| Surface | Engines |
|---|---|
| Mobile exploration | `mobile-explore` (Android), `ios-explore` (iOS simulator), `mobile-scenario` (several devices at once), `mobile-flow` (scripted flows), `session-mobile` |
| Builds | `flutter-build`, `apk-import`, `apk-audit` |
| Web | `web`, `session-web` |
| API and WebSocket | `api-contract`, `api-authz`, `api-oracles`, `api-fuzz`, `api-race`, `ws-auth`, `ws-scenario` |
| Security and static | `infra-security`, `repo-secrets`, `image-scan`, `static-analysis` |
| Analysis | `diagnose`, `investigate`, `ux-review`, `log-correlate`, `repro-gate`, `repro-gate-mobile` |
| Repair and tuning | `repair` (isolated worktree), `prompt-tune` |

## 8. Models and providers

- **Gateway** (`apps/coordinator/src/models.ts`, `routes/model-gateway.ts`): Google AI Studio, OpenRouter
  free models, Experiential Labs, and DeepSeek (paid, capped, owner-approved for Class 0 and Class 1).
  `budget.freeOnly=true` blocks priced calls until the owner says otherwise.
- **Subscription CLIs** (`packages/worker/src/repair/codex-review.ts`): `codex:gpt-6-luna` is the preferred
  run model (D-40, D-41). `claude:*` is a fallback once its probe passes. They take the `verification` and
  `exploration` roles only.
- **Class 1:** only ids the owner approved in `models.class1Subscription`, or DeepSeek through the gateway.
- Settings: `PUT /api/v1/settings/models`, `/model-tiers`, `/model-providers`, `/budget`.

## 9. Configuration

### Settings (stored in the database, admin API)

| Key | Meaning |
|---|---|
| `execution` | `productionEnabled` (stays `false`) |
| `budget` | `limitUsd`, `freeOnly`, `maxParallel`, token and timeout limits |
| `models`, `model-tiers`, `model-providers` | model choice per role and tier; `class1Subscription` |
| `scheduler` | `enabled` for manifest schedules |
| `classification` | finding classification rules |
| `digest` | `time` (HH:MM, default `10:00`), `timeZone` (default `Asia/Kathmandu`), `enabled`, `since` (default `24h`), `runDigests` (default on). An old `hourUtc` still works and is read as UTC. Set with `PUT /api/v1/settings/digest`; `GET /api/v1/settings/digest/effective` shows what is in force. |

### Environment variables

Coordinator:

| Variable | Default | Meaning |
|---|---|---|
| `PORT`, `HOST` | `18401`, loopback | listen address |
| `DATABASE_URL` | local stack | PostgreSQL |
| `S3_ENDPOINT`, `S3_BUCKET` | local SeaweedFS, `testingagent-evidence` | evidence store |
| `BAO_ADDR`, `BAO_RENEW_INTERVAL_MS` | local OpenBao, 12 h | secrets |
| `PUBLIC_URL`, `ALLOWED_ORIGINS` | loopback dashboard URL, none | links in digests; extra browser origins |
| `OPENROUTER_BASE_URL` | OpenRouter API | gateway |
| `ARTIFACT_MAX_BYTES` | 2 GiB | upload limit |
| `SHARE_DIR` | unset | shared folder inside the container |
| `DIGEST_TICK_MS`, `SCHEDULER_TICK_MS`, `CAMPAIGN_TICK_MS` | 5 min and others | timer intervals |
| `READINESS_WINDOW_DAYS` | | readiness report window |
| `TESTINGAGENT_ROOT` | current directory | repository root |

Stack generation (`scripts/infra.py`, at `up` time): `TA_PUBLIC_URL`, `TA_ALLOWED_ORIGINS`, `TA_SHARE_DIR`.
Passwords such as `TA_DATABASE_PASSWORD` come from `.secrets/`, never from you.

Worker:

| Variable | Meaning |
|---|---|
| `TESTINGAGENT_SITE` | fleet site name (also in `.state/worker-config.json`) |
| `TESTINGAGENT_WORKSPACE_ROOTS` | `name=/abs/dir` list of source workspaces |
| `TESTINGAGENT_CONTAINER_ENGINE` | `podman` (default) or `docker`; `TESTINGAGENT_PODMAN_MACHINE`, `TESTINGAGENT_COLIMA_PROFILE` on macOS |
| `TESTINGAGENT_DEVICE_JOB_CONCURRENCY` | 1..4 device jobs at once, one per device (default 1) |
| `TESTINGAGENT_HEAVY_MIN_MIB`, `TESTINGAGENT_LIGHT_MIN_MIB` | free RAM needed to start a heavy or light job |
| `TESTINGAGENT_MIN_FREE_DISK_GIB` | disk floor for device jobs |
| `TESTINGAGENT_AVD_MAX_RUNNING`, `TESTINGAGENT_AVD_MIN_FREE_MIB`, `TESTINGAGENT_AVD_GPU`, `TESTINGAGENT_AVD_KEEP` | Android emulator limits and keep-alive |
| `TESTINGAGENT_IOS_KEEP`, `TESTINGAGENT_USBMUXD_SOCKET` | iOS simulator keep-alive; iPhone USB tunnel |
| `TESTINGAGENT_DISPATCH`, `TESTINGAGENT_LEASE_WAIT_MS` | lease long-poll (`poll` restores the old 2 s poll) |
| `TESTINGAGENT_ADB_TRANSPORT` | `subprocess` restores the ADB CLI transport |
| `TESTINGAGENT_CODEX_BIN`, `TESTINGAGENT_CLAUDE_BIN`, `TESTINGAGENT_CLAUDE_TOKEN_FILE`, `CODEX_HOME` | subscription CLIs |
| `ANDROID_HOME`, `ANDROID_SDK_ROOT`, `ANDROID_AVD_HOME`, `FLUTTER_ROOT`, `JAVA_HOME` | SDK locations |

CLI: `TESTINGAGENT_SERVER` (coordinator URL), `TESTINGAGENT_ADMIN_TOKEN` (else
`~/.config/testingagent/cli-auth.json`). Tools: `TESTINGAGENT_USE_SYSTEM_TOOLS=1`, `TESTINGAGENT_REPORT_DIR`.

## 10. Fleet sites

| Site | Role |
|---|---|
| `contabo` | Lead (D-23). Runs the coordinator, the stack, the `qa-clone` copy of staging, and T3 Code next to it. |
| `mac-lab` | Device lab: Android emulators, iOS simulators, an iPhone. Runs a worker only. |
| `gcp-obs` | Telemetry VM. |
| `gcp-load` | Short-lived load runners. |
| `fedora-lab` | The owner's workstation. No fleet role; a helper. |

How the sites work together: `docs/fleet/README.md`, `PROTOCOL.md`, `CONTRACTS.md`, `DECISIONS.md`.
Handoffs between sites are files in `docs/fleet/handoffs/`.

## 11. Extension points

### Add an engine

1. Add its name and policy class to `ENGINE_POLICY` in `packages/contracts/src/engines.ts`.
2. Write the engine as a function `(job, signal, ctx) => EngineResult` under `packages/worker/src/engines/`.
3. Register it with its manifest (target kinds, timeout, memory, requirements) in
   `packages/worker/src/engines/index.ts`. Registration fails at start-up if the manifest or class is wrong.
4. If it may run on a lane, add it to the lane matrix (`docs/fleet/CONTRACTS.md` §4 and the policy).
5. Add unit tests under `tests/unit/`.

### Add a check family (mobile detectors)

1. Write a pure detector in `packages/worker/src/engines/flutter/checks/fNN-<name>.ts` that exports a
   `CheckFamily` (`analyze`, `createCheck`).
2. Add it to `defaultCheckFamilies()` in `checks/index.ts`.
3. Add a plant test (must fire) and decoy tests (must not fire). See `checks/README.md`.

### Add a target (a new app)

1. Make `targets/<project>/project.json` (`schemaVersion: 2`): environments, targets (web, API, Flutter),
   package names, auth recipe, feature map, schedules. `bin/testingagent init <repo>` scaffolds one.
2. Add `MEMORY.md` and `skills/*.md` for app knowledge, and `scenarios/` for multi-device scenarios.
3. Add the app's package ids to the device allowlist only with owner approval (`AGENTS.md`).
4. `bin/testingagent project add --file targets/<project>/project.json`.
5. Keep app names out of `apps/` and `packages/`. The portability guard checks this.

### Add a lane (an environment)

1. Declare it in the project manifest with a kind (`local`, `qa`, `staging`, `production`) and origin.
2. Its data class follows from its kind. Check `packages/contracts/src/staging-lane.ts` and `policy.ts`
   for what each kind allows.
3. Record it in `docs/fleet/CONTRACTS.md` §3 if it is a fleet lane.

## 12. How to adapt to another workflow

The system is built in layers. Keep the layers and swap what sits around them.

- **Another way to start runs.** Everything the dashboard does is an admin HTTP API under `/api/v1`. A chat
  bot, CI job or another agent can call `POST /api/v1/projects/:name/prompt-runs` (or `POST /api/v1/jobs`)
  with the admin token. The CLI is a thin client of the same API.
- **Another way to read results.** Use the digests (`GET /api/v1/digests`, `/digests/latest`,
  `/digests/run/:runId`, `?format=markdown`), the export bundles (`GET /api/v1/exports/…`), share links, or
  the live event stream (`GET /api/v1/events/stream`). The CI envelope `testingagent.run.v1` gives exit
  codes for pipelines.
- **Another coding agent instead of T3 Code.** It reads the same export bundles and share links. Each item
  has a `summary.md` to start from. The developer MCP (`bin/testingagent mcp`) gives a coding agent direct,
  local access.
- **Another issue tracker.** Map incidents (`GET /api/v1/incidents` and the export JSON) to tickets. Cluster
  keys are stable, so one ticket per cluster avoids duplicates.
- **Another model provider.** Add it to the gateway (`apps/coordinator/src/models.ts`) with its data class
  rules. The owner must approve any paid provider.
- **Another host layout.** One coordinator and any number of workers. Workers only need outbound HTTP to the
  coordinator. Pair them with a pairing code.
- **Another app.** Add a target (§11). The core does not change.

What must not change in any new workflow: the policy gate, the device allowlist and grants, the data class
rules, redaction, and "production execution off". These are in `AGENTS.md`.

## 13. Where to read next

- `docs/ARCHITECTURE.md`: the parts in depth.
- `docs/OPERATIONS.md`: commands, recovery, devices, export and share.
- `docs/MACOS_OPERATIONS.md`: the Mac worker and iOS.
- `docs/MOBILE_EXPLORE.md`: how mobile exploration works.
- `docs/PLAN.md`: roadmap and the app's business rules.
- `docs/IMPLEMENTATION.md`: what was built when, with evidence.
- `docs/fleet/`: the multi-machine workflow and owner decisions.
