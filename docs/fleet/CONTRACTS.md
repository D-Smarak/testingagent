# Fleet contracts (cross-site interfaces)

Contract version: **v1.7 (2026-12-05; W11 staging health check records slowdowns and stops only on real failure, D-39; `prod_phase1` build under the `.dev` package, D-38)**. The things in this file are **what** every site must provide or respect.
**How** to build them is up to each site's agent. To change a contract, open a PR that edits this file and
label it `contract`. The lead (`contabo`, D-23) merges it, then every site adapts. Never "fix" a contract locally on one machine.

Words used here: a **site** is one machine or machine group with one agent. A **lane** is one NepoLive
backend that TestingAgent tests. A **zone** is a part of the Contabo host with one owner and one purpose (§2 says
which zones are isolated from each other).

## 1. Sites

| Site slug | Machine | Role | Resident agent | Autonomy (see PROTOCOL.md §7) |
|---|---|---|---|---|
| `fedora-lab` | Owner's Fedora workstation | **No fleet role since D-23.** It wrote the first version of this workflow (W0, F1.1). The owner may still run a helper agent or a standalone local stack there (Phase A rules); such an agent has no authority of its own and works through handoffs to `contabo`. | only when the owner starts one | Phase A rules + this file |
| `contabo` | Contabo VPS (12 vCPU, 47 GiB RAM, no swap, 400 GB disk, Ubuntu 24.04, in the Mumbai area) | **Lead (D-23):** core code (`apps/`, `packages/`), contracts, releases, GCP Terraform, k6 scenarios, NepoLive patches. Control plane (Zone C), `qa-clone` (Zone A2), shippers (Zone D). Shares the host with T3 Code (Zone B, not isolated: D-16). Protects `staging-live` (Zone A1). | yes | **full** (D-4), inside the never-list |
| `mac-lab` | Mac mini (Apple M6, 12 cores, 16 GB, 256 GB SSD) | `--worker-only` device lab: physical Android + iPhone, one AVD **or** one iOS Simulator; iOS/macOS worker code. | yes | free inside TestingAgent's own files in the macOS account `glonepa` (D-15); `sudo` steps go to the owner |
| `gcp-obs` | GCP telemetry VM (created in W5, region `asia-south1`, D-14) | Sentry, Grafana, Loki, Prometheus/VictoriaMetrics. | yes, once the VM exists | free on that VM; never creates billable resources |
| `gcp-load` | Ephemeral GCP runners (created per load run in W8) | k6 + browser load against `qa-clone` only. | **no** (operated by the lead's IaC and the coordinator) | n/a |

**Site marker:** each checkout has a git-ignored file `.state/fleet/site` containing exactly one slug from the
table. A worker's `--site` value (`bin/testingagent worker configure --site <slug>`) equals the slug.

`fedora-lab` stays standalone: it is **not** joined to the Contabo coordinator unless the owner decides so.

## 2. Contabo zones

| Zone | Name | Runs as | Owned by |
|---|---|---|---|
| A1 | `staging-live` | the `nepolive` user, on Docker: compose projects `nepolive-infra` and `nepolive-turn` (K0.1) | NepoLive team. TestingAgent only observes. |
| A2 | `qa-clone` | the `ta-svc` user (rootless Podman), compose project `nepolive-qa` | `contabo` site |
| B | T3 Code (`code.nepolive.com`) | the `nepolive` user, the same account as staging: systemd unit `t3code.service`, with passwordless `sudo` and the Docker socket (K0.1). **Not isolated, and it stays so by owner decision (D-16).** | NepoLive team |
| C | TestingAgent core | the `ta-svc` user (rootless Podman), runtime checkout at a release tag | `contabo` site |
| D | Shippers (OTel Collector / Grafana Alloy, exporters) | unprivileged service user, read-only | `contabo` site |

**Zone B is not isolated (D-16).** A T3 session has passwordless `sudo`, the Docker socket, the staging env
files and every staging datastore port (K0.1). The owner decided to keep it that way: "Keep t3 access, no
restriction." What follows for every site:
- Whoever can use T3 can become root on this host. So they can read or change everything `ta-svc` holds in
  Zones A2 and C: runtime secrets, the admin token, the DeepSeek key, job results and policy settings.
- The `developer` role (C1) limits what a **token** may do through the API. It does not limit a T3 user.
- TestingAgent's own rules do not change: `ta-svc` has no `sudo`, and TestingAgent sends `staging-live` only
  what §4 allows.

**Container runtime.** Only Docker is installed today, and it belongs to staging. Podman and `uidmap` are
missing. K2.1 installs them with `apt` under the change protocol (PROTOCOL.md §8). `ta-svc` never joins the
`docker` group and never uses staging's Docker daemon.

The whole `ta-svc` user slice (Zones A2 + C) runs under hard systemd cgroup limits, so TestingAgent and
`qa-clone` can never starve `staging-live`. Ceiling: **8 CPUs and 20 GiB memory**, confirmed by K0.1 (38.9 GiB
available; staging's own limits add up to about 15.3 GiB). The host has no swap, so the memory limit is a
hard `MemoryMax` with `MemoryHigh` 2 GiB below it and `MemorySwapMax=0`. These hard limits are what protect
staging. The CPU weight on the `ta-svc` slice is only a second line: it ranks `ta-svc` against other login
users, not against staging's containers, which live in `system.slice` (`infra/linux/README.md`). A site may
lower the ceiling. Raising it needs a contract PR.

## 3. Lanes (TestingAgent environments)

| Environment name | Kind | Data class | Origin seen by jobs | Built from |
|---|---|---|---|---|
| `local` | `local` | 0 (synthetic) | `https://localhost:8443` on a dev lab | `targets/nepolive/local-stack.sh` |
| `qa-clone` | `qa` (new, task C3) | 0 (synthetic) | **`https://localhost:9443` on every worker host** | the isolated-stack recipe, at the staging SHAs of record (below) |
| `staging-live` | `staging` | 1 (live) | `https://dev.nepolive.com` (K0.1) | untouched by TestingAgent |
| `production` | `production` | 1 (live) | registered for policy tests only | execution disabled (`productionEnabled=false`) |

How the `qa-clone` origin works everywhere:
- On Contabo, `qa-clone` nginx listens on `127.0.0.1:9443` with a TestingAgent-generated `localhost` certificate whose SHA-256 is pinned in the environment (`tls.pinnedSha256`), just like `local`.
- On every other worker host (`mac-lab`, optionally `fedora-lab`), a supervised **TCP (layer 4, TLS passthrough)** forward listens on `127.0.0.1:9443` and connects to the `qa-clone` tailnet endpoint (§5). TLS still terminates at `qa-clone` nginx, so the pin still holds.
- Android phones reach it the way they reach `local` today: the worker runs `adb reverse tcp:9443 tcp:9443` through `DeviceBroker` (`packages/worker/src/engines/flutter/mobile.ts`). No phone joins the tailnet and no phone setting changes.
- **iPhones: not defined yet.** An iOS Simulator shares the Mac's loopback, so `localhost:9443` works there. A physical iPhone has no counterpart to `adb reverse`, so `localhost` on the phone does not reach the Mac. Task C6 has to choose the path and bring it here as a contract PR. Until then no agent launches a NepoLive iOS build on a physical iPhone: the app's own origin is `staging-live`.
- Flutter builds for `qa-clone` bake `TA_ORIGIN=https://localhost:9443` (`targets/nepolive/flutter/local-origin.patch`).
- Port `9443` is reserved for `qa-clone` on every fleet host. Port `8443` stays reserved for `local`.

**Why `qa-clone` is synthetic.** It must behave like staging (same code, same Git SHAs) but must never touch real people or real money. Staging's configuration holds live credentials: with them, a fuzz or load test would send real emails, SMS and push notifications to real testers, call real payment and streaming providers, and could write to shared storage. Staging's data is real tester data (Class 1), which no agent or free model may see. So `qa-clone` gets fresh volumes, synthetic users and generated configuration (D-9): internal services get random credentials, email goes to Mailpit, every third-party provider is empty or inert. That is what lets destructive QA, resets and load run there freely.

**Staging SHAs of record.** Staging images carry no revision label. So the SHA of record for each service
group is the HEAD commit of its build context when the running image was built. The table is in
`sites/contabo/SITE_REPORT.md` ("staging-live", deployed commits), and `contabo` refreshes it before every
`qa-clone` rebuild. `qa-clone` is built from committed code only, from read-only clones owned by `ta-svc`:
uncommitted files in a staging build context are never copied, so `qa-clone` can differ from staging where
staging runs uncommitted changes (the report counts them). Today the API and chat commits of record exist
only on local worktree branches under the staging account. By owner decision (D-17) they are not pushed
and not mirrored: at K3.1 the `contabo` agent makes the read-only clones for `ta-svc` itself, from the local
checkouts and worktrees on the host, at the commits of record. A `git clone` carries committed objects only,
so no env file, no untracked file and no uncommitted change comes along.

Task C2 routes container-log reads (`logs.kind: container`) and exclusive `qa-clone` fixture restores to the
environment's `hostSite` when declared. A **device job** runs on the worker that owns its device. If that worker
is at a different site, it records `correlatedLogStatus: remote-host` and the job's execution window. The
coordinator queues one internal **`log-correlate`** follow-up for that completion. It inherits the source data
class and runs on `hostSite` without a device, target requests or model calls.

The host waits for the end of the 60-second margin and reads the configured containers with `--since` and
`--until`. With `logs.helper: ta-staging-logs`, the worker uses the owner-approved command
`sudo -n /usr/local/sbin/ta-staging-logs <container> <since> <until>` and requires both window bounds in RFC3339 UTC.
The window includes a 60-second margin on either side and is capped at the latest two hours. It keeps
lines with a job or build run ID, a recorded request path, a server error or an HTTP 4xx/5xx. It redacts the
lines before uploading `correlated-logs.txt` as evidence for the source job. The result details carry the capture status, window, follow-up ID,
artifact ID and deterministic `findingSides`. Each classification points to its source assertion or summary,
gives a short reason, and lists any supporting zero-based line indices in the artifact. An HTTP 5xx with
corroborating server evidence can yield `backend`. A Flutter error or crash with a complete read and no server
error can yield `frontend`. Ambiguous evidence yields `unknown`. **`flutter-build`** can run wherever the
required SDK is available.

## 4. Engine × lane matrix

Task C3 enforces this in `decide()` (`packages/contracts/src/policy.ts`). The `staging-live` column is fixed:
only a contract PR approved by the owner can loosen it. Per-environment `safety` flags may make any cell
stricter, never looser.

| Engine class (`ENGINE_POLICY`) | `local` | `qa-clone` | `staging-live` |
|---|---|---|---|
| **observe** (`web`, `api-contract`, `ws-auth`, `infra-security`, `repo-secrets`, `image-scan`, `static-analysis`, `flutter-test`, `apk-audit`, `apk-import`) | yes | yes | yes, ≤ 60 req/min, canary accounts only, read-only HTTP |
| **mutating** (`api-authz`, `api-coverage`, `api-oracles`, `ws-scenario`, `session-web`, `repro-gate`) | yes | yes | **no** |
| **destructive** (`api-fuzz`, `api-race`, `load`, `fault-injection`) | per safety flags | per safety flags | **never** |
| **device** (`mobile-flow`, `mobile-explore`, `android-profile`, `session-mobile`, `repro-gate-mobile`, `install`) | yes | yes | only a scripted canary `mobile-flow` with `clearState=false` and canary accounts |
| **source** (`flutter-build`, `repair`, `command`) | yes | `flutter-build` only | `flutter-build` only (it builds; it sends no traffic) |

**W11 amendment (owner, D-36, 2026-12-04).** For `staging-live` the rows above change as follows; every other cell stands.
- **device**: `mobile-explore`, `mobile-flow`, `session-mobile`, `repro-gate-mobile` and `install` run with the `.stg` build or the `prod_phase1` build under the package `com.nepolive.nepo_live.dev` (D-38), signed in only as a TestingAgent test account (OD-16), on AVDs (several at once when host RAM allows) and the lab phone. Human-like input (`human` mode) is the default.
- **mutating**: `api-authz`, `api-coverage`, `api-oracles`, `ws-scenario`, `session-web`, `repro-gate` run with test accounts only; writes touch only objects those accounts own or create.
- **destructive**: unchanged, never on `staging-live` (real testers use it); they run on `qa-clone`.
- Rate: ≤ 120 requests per minute per device, ≤ 600 per minute for the whole fleet; a staging health check every 15 minutes measures the medians against the baseline (`sites/contabo/STATUS.md`). **By day** (11:00–19:00 Asia/Kathmandu, when testers use staging) it stops all W11 jobs when medians exceed 3× the baseline. **At night and in the morning** (19:00–11:00 Asia/Kathmandu, 13:15–05:15 UTC; D-39) it records the medians together with the number of device runs in progress, as a capacity estimate, and stops all W11 jobs only on real failure: more than half of the requests to a URL not 2xx or timed out, or a median above 2 s, in two measurements 60 s apart.
- No real money, no store billing, no push or SMS to numbers the team does not own.
| **model** (`diagnose`, `investigate`, `ux-review`, `prompt-tune`) | Class 0 | Class 0 | `diagnose` only, as a Class 1 job |

`investigate` keeps its read-only probe rule. `qa-clone` defaults: `allowMutatingHttp=true`, `allowFuzz=true`,
`allowRace=true`, `allowLoad=false` until W8, `allowFaultInjection=false`, `allowClearState=true`, repair policy `report`.

## 5. Network contract (Tailscale)

The tailnet already exists. The policy file lives in git at `infra/fleet/tailscale/policy.hujson` (task F1.1)
and uses Tailscale's built-in `tests` section to assert every allow **and** every deny below.

| Tag / group | May reach | Must be denied |
|---|---|---|
| `group:owner` (owner's devices) | everything below; SSH to fleet nodes | — |
| `group:developers` | `ta-dashboard` only | everything else |
| `tag:contabo` | `tag:gcp-obs` (OTLP, Sentry ingest, read-only query ports); `tag:gcp-load` control port only (`load-control`); `tag:mac-worker` SSH (22) only (D-34) | every other `tag:mac-worker` port, every other `tag:gcp-load` port |
| `tag:mac-worker` | `ta-api`, `qa-clone-tailnet`, `tag:gcp-obs` OTLP | Contabo SSH, Postgres, OpenBao, SeaweedFS, `tag:gcp-load` |
| `tag:gcp-obs` | `ta-webhook` only | `tag:mac-worker`, every other Contabo port |
| `tag:gcp-load` | `qa-clone-tailnet`, `tag:gcp-obs` metrics write | `ta-api`, `ta-webhook`, `tag:mac-worker`, every other Contabo port |
| `tag:fedora-lab` (if it joins) | same as `group:owner` | — |

The exact ports for each row are in `infra/fleet/tailscale/policy.hujson`. In its first version, "read-only query
ports" on `gcp-obs` means `obs-sentry` (443) and `obs-grafana` (3000), and "metrics write" means `obs-otlp`
(4317, 4318). Other query ports are added by a contract PR when T5.1 needs them.

Because Tailscale rules work per host and port, each Contabo service gets its **own tailnet port** through
`tailscale serve`. Endpoint registry (logical name → value). Configs and code always use the logical name's
value from here, never a raw IP. The Contabo node is `host.example-tailnet.ts.net` (the owner renamed it on 2026-11-28; the name from K0.1, `vmi3696173…`, no longer resolves). Two placeholders
are left on purpose, because those machines do not exist yet: `<gcp-obs-node>` (filled in W5) and `<runner>`
(one per load run, W8). No fleet service listens on the Mac. Since D-34 its SSH (Remote Login, key-only for the lead's key, `from=` tailnet addresses) is reached only by `contabo`, by node name `glonepas-mac-mini`; it is not a service, so it is not part of this registry.

| Logical name | Value | Backed by |
|---|---|---|
| `ta-dashboard` / `ta-api` | `https://host.example-tailnet.ts.net` (port 443) | `tailscale serve` → `127.0.0.1:18401` |
| `ta-webhook` | `https://host.example-tailnet.ts.net:8446`, only the path `/api/v1/hooks/sentry` | `tailscale serve` with a path mount → coordinator (task C8) |
| `qa-clone-tailnet` | `host.example-tailnet.ts.net:9443` (TCP) | `tailscale serve --tcp` → `127.0.0.1:9443` |
| `obs-sentry` | `https://<gcp-obs-node>.example-tailnet.ts.net` | Sentry web + tailnet ingest |
| `obs-otlp` | `<gcp-obs-node>.example-tailnet.ts.net:4317` / `:4318` | OTel Collector / Alloy receiver |
| `obs-grafana` | `https://<gcp-obs-node>.example-tailnet.ts.net:3000` | Grafana |
| `obs-sentry-public-ingest` | an owner-chosen public hostname (OD-4) | Sentry Relay ingest only |
| `load-control` | `<runner>.example-tailnet.ts.net:6565` (k6 REST API default; F8.2 may change it) | start, heartbeat and abort for one load runner, called only by the `contabo` worker |

The coordinator must list `ta-dashboard` in `TA_ALLOWED_ORIGINS` and use it as `TA_PUBLIC_URL`, or the
dashboard's CSRF origin check refuses browser writes.

**Public surface (the only things reachable from the internet).** On Contabo, from K0.1 (listeners and
firewall rules; the external scan F1.2 still has to confirm it):

| What | Ports | Belongs to |
|---|---|---|
| `staging-live` web: `dev.`, `app.` and `admin.nepolive.com` | 80, 443 TCP | staging (Zone A1) |
| `code.nepolive.com` (T3 Code behind basic auth) | 443 TCP | Zone B |
| TURN (`turn.nepolive.com`) | 3478 TCP+UDP, 5349 TCP, 49160–49259 UDP | staging (Zone A1) |
| SSH | 22 TCP | host administration. Stays as it is by owner decision (D-18); no agent changes it. |
| Tailscale (WireGuard) | 41641 UDP | the tailnet itself |

After OD-4, Sentry ingest becomes public on `gcp-obs`, not on Contabo. TestingAgent adds nothing to this
list: everything it runs is loopback or tailnet. Docker publishes ports around `ufw`, so a port is closed
only when an **external scan** shows it closed.

## 6. Model data classes

| Class | Which jobs | Allowed models |
|---|---|---|
| **0 — synthetic** | any job on `local` or `qa-clone`, or on fixtures | free gateway pools (`aistudio`, `explabs`, `openrouter` free), the sandboxed subscription CLIs (`codex:gpt-6-luna`; `claude:*` after its probe passes), and **DeepSeek** (paid, not ZDR) under its monthly USD cap once task C11 is deployed and the owner has installed the key (D-11) |
| **1 — live** | any job on `staging-live` or `production`, and any job whose input includes staging logs, live Sentry events or real tester sessions | **DeepSeek only** (D-13): no personal-data redaction, but credential/token redaction always runs, every call is audited, and all DeepSeek use shares the $20/month cap. Free pools are **refused**. Subscription CLIs are refused unless the owner approved the exact id in the admin setting `models.class1Subscription`: `claude:*` (D-30) and, since D-41 (2026-12-06), `codex:*`. A zero-data-retention provider may be added later by the owner. |

The class comes from the environment, not from the job's own claim, and inherits: a job built from Class 1
evidence is Class 1. Until C11 is deployed and the owner has installed the DeepSeek key, every DeepSeek call (so every Class 1
model call) fails closed and `budget.freeOnly=true` stays on. The agents themselves are a separate matter: their own context
must never receive Class 1 data (PROTOCOL.md §6), whatever the gateway allows; the owner's exceptions, for now, are D-27 (agents on Contabo) and D-28 (`mac-lab`, iOS).

## 7. Telemetry tags

Every request, log line, metric and Sentry event that TestingAgent or the load runners cause carries:

| Tag | Values |
|---|---|
| `traffic_source` | `real_testflight` (default when absent), `ta_automated`, `gcp_load_sim` |
| `env_lane` | `staging_live`, `staging_qa_clone` |
| `ta_run_id` | the job UUID, from the `X-TestingAgent-Run` header |

Sentry environments: `staging-live`, `staging-qa`, `staging-load`. Tags are set at the source first (app
build flavor, server middleware, k6 headers); Relay inbound rules are only the second line. NepoLive code
changes needed for this follow `docs/NEPOLIVE_CHANGES.md` (OD-5).

## 8. Releases and upgrades

- Sites deploy only an annotated release tag cut from `master`: `fleet-vYYYY.MM.DD-N` (task owner: the lead, `contabo`).
- Upgrade order: Contabo coordinator first, then every worker, all to the same tag. A coordinator must keep serving workers one tag older (N-1) until they upgrade.
- Migrations are forward-only and numbered from `0012`. Before a coordinator upgrade that adds one, run `pg_dump` and the rehearsal in `docs/OPERATIONS.md` §1.
- A failed upgrade is rolled back by checking out the previous tag and restoring the pre-upgrade dump. That rollback command is written in the site CHANGELOG **before** upgrading.

## 9. Secrets

- Secret **values** never enter git, PRs, handoffs, chat, prompts, screenshots or reports. Only names and locations do.
- TestingAgent runtime secrets live in OpenBao and `.secrets/` of the runtime checkout, owned by `ta-svc` (mode 0600).
- Values that must cross machines (pairing codes, developer tokens, DSNs, auth keys) are moved **by the owner**, in a terminal the agent does not read. A pairing code is valid for 5 minutes.
- An agent may **use** a credential through a tool that never prints it (for example `sudo -u ta-svc bin/testingagent project add …`), but may never print it.
