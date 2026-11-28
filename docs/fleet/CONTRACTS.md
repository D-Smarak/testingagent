# Fleet contracts (cross-site interfaces)

Contract version: **v1 (2026-11-28)**. The things in this file are **what** every site must provide or respect.
**How** to build them is up to each site's agent. To change a contract, open a PR that edits this file and
label it `contract`. The owner merges it, then every site adapts. Never "fix" a contract locally on one machine.

Words used here: a **site** is one machine or machine group with one agent. A **lane** is one NepoLive
backend that TestingAgent tests. A **zone** is an isolated part of the Contabo host.

## 1. Sites

| Site slug | Machine | Role | Resident agent | Autonomy (see PROTOCOL.md §7) |
|---|---|---|---|---|
| `fedora-lab` | Owner's Fedora workstation | **Lead.** Core code (`apps/`, `packages/`), contracts, releases, GCP Terraform, k6 scenarios, NepoLive patches. Keeps its own standalone local stack (Phase A). | yes | Phase A rules + this file |
| `contabo` | Contabo VPS (12 vCPU, 48 GB, 400 GB) | Control plane (Zone C), `qa-clone` (Zone A2), T3 sandbox (Zone B), shippers (Zone D). Protects `staging-live` (Zone A1). | yes | **full** (D-4), inside the never-list |
| `mac-lab` | Mac mini (Apple Silicon, 16 GB) | `--worker-only` device lab: physical Android + iPhone, one AVD **or** one iOS Simulator; iOS/macOS worker code. | yes | free inside its own macOS user; `sudo` steps go to the owner |
| `gcp-obs` | GCP telemetry VM (created in W5) | Sentry, Grafana, Loki, Prometheus/VictoriaMetrics. | yes, once the VM exists | free on that VM; never creates billable resources |
| `gcp-load` | Ephemeral GCP runners (created per load run in W8) | k6 + browser load against `qa-clone` only. | **no** (operated by `fedora-lab` IaC and the coordinator) | n/a |

**Site marker:** each checkout has a git-ignored file `.state/fleet/site` containing exactly one slug from the
table. A worker's `--site` value (`bin/testingagent worker configure --site <slug>`) equals the slug.

`fedora-lab` stays standalone: it is **not** joined to the Contabo coordinator unless the owner decides so.

## 2. Contabo zones

| Zone | Name | Runs as | Owned by |
|---|---|---|---|
| A1 | `staging-live` | whatever runs it today (found in discovery) | NepoLive team. TestingAgent only observes. |
| A2 | `qa-clone` | the `ta-svc` user (rootless Podman), compose project `nepolive-qa` | `contabo` site |
| B | T3 Code (`code.nepolive.com`) | its own unprivileged user/container (found in discovery, hardened in W6) | NepoLive team; isolation by `contabo` site |
| C | TestingAgent core | the `ta-svc` user (rootless Podman), runtime checkout at a release tag | `contabo` site |
| D | Shippers (OTel Collector / Grafana Alloy, exporters) | unprivileged service user, read-only | `contabo` site |

The whole `ta-svc` user slice (Zones A2 + C) runs under hard systemd cgroup limits, so TestingAgent and
`qa-clone` can never starve `staging-live`. Default ceiling: **8 CPUs and 20 GiB memory**, with a lower CPU
weight than staging. Discovery (W0) may lower these numbers. Raising them needs a contract PR.

## 3. Lanes (TestingAgent environments)

| Environment name | Kind | Data class | Origin seen by jobs | Built from |
|---|---|---|---|---|
| `local` | `local` | 0 (synthetic) | `https://localhost:8443` on a dev lab | `targets/nepolive/local-stack.sh` |
| `qa-clone` | `qa` (new, task C3) | 0 (synthetic) | **`https://localhost:9443` on every worker host** | the isolated-stack recipe, at the same NepoLive Git SHAs as `staging-live` |
| `staging-live` | `staging` | 1 (live) | the existing public staging URL (found in discovery) | untouched by TestingAgent |
| `production` | `production` | 1 (live) | registered for policy tests only | execution disabled (`productionEnabled=false`) |

How the `qa-clone` origin works everywhere:
- On Contabo, `qa-clone` nginx listens on `127.0.0.1:9443` with a TestingAgent-generated `localhost` certificate whose SHA-256 is pinned in the environment (`tls.pinnedSha256`), just like `local`.
- On every other worker host (`mac-lab`, optionally `fedora-lab`), a supervised **TCP (layer 4, TLS passthrough)** forward listens on `127.0.0.1:9443` and connects to the `qa-clone` tailnet endpoint (§5). TLS still terminates at `qa-clone` nginx, so the pin still holds.
- Phones reach it the way they reach `local` today: the worker runs `adb reverse tcp:9443 tcp:9443` through `DeviceBroker` (`packages/worker/src/engines/flutter/mobile.ts`). No phone joins the tailnet and no phone setting changes.
- Flutter builds for `qa-clone` bake `TA_ORIGIN=https://localhost:9443` (`targets/nepolive/flutter/local-origin.patch`).
- Port `9443` is reserved for `qa-clone` on every fleet host. Port `8443` stays reserved for `local`.

**Why `qa-clone` is synthetic.** It must behave like staging (same code, same Git SHAs) but must never touch real people or real money. Staging's configuration holds live credentials: with them, a fuzz or load test would send real emails, SMS and push notifications to real testers, call real payment and streaming providers, and could write to shared storage. Staging's data is real tester data (Class 1), which no agent or free model may see. So `qa-clone` gets fresh volumes, synthetic users and generated configuration (D-9): internal services get random credentials, email goes to Mailpit, every third-party provider is empty or inert. That is what lets destructive QA, resets and load run there freely.

Jobs that read backend container logs (`logs.kind: container`) or restore `qa-clone` fixtures must run on a
`contabo` worker, because only that host can see the containers. Task C2 routes them there.

## 4. Engine × lane matrix

Task C3 enforces this in `decide()` (`packages/contracts/src/policy.ts`). The `staging-live` column is fixed:
only a contract PR approved by the owner can loosen it. Per-environment `safety` flags may make any cell
stricter, never looser.

| Engine class (`ENGINE_POLICY`) | `local` | `qa-clone` | `staging-live` |
|---|---|---|---|
| **observe** (`web`, `api-contract`, `ws-auth`, `infra-security`, `repo-secrets`, `image-scan`, `static-analysis`, `flutter-test`, `apk-audit`, `apk-import`) | yes | yes | yes, ≤ 60 req/min, canary accounts only, read-only HTTP |
| **mutating** (`api-authz`, `api-coverage`, `ws-scenario`, `session-web`, `repro-gate`) | yes | yes | **no** |
| **destructive** (`api-fuzz`, `api-race`, `load`, `fault-injection`) | per safety flags | per safety flags | **never** |
| **device** (`mobile-flow`, `mobile-explore`, `android-profile`, `session-mobile`, `repro-gate-mobile`, `install`) | yes | yes | only a scripted canary `mobile-flow` with `clearState=false` and canary accounts |
| **source** (`flutter-build`, `repair`, `command`) | yes | `flutter-build` only | `flutter-build` only (it builds; it sends no traffic) |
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
| `tag:contabo` | `tag:gcp-obs` (OTLP, Sentry ingest, read-only query ports); `tag:gcp-load` control port only (`load-control`) | `tag:mac-worker` (all ports), every other `tag:gcp-load` port |
| `tag:mac-worker` | `ta-api`, `qa-clone-tailnet`, `tag:gcp-obs` OTLP | Contabo SSH, Postgres, OpenBao, SeaweedFS, `tag:gcp-load` |
| `tag:gcp-obs` | `ta-webhook` only | `tag:mac-worker`, every other Contabo port |
| `tag:gcp-load` | `qa-clone-tailnet`, `tag:gcp-obs` metrics write | `ta-api`, `ta-webhook`, `tag:mac-worker`, every other Contabo port |
| `tag:fedora-lab` (if it joins) | same as `group:owner` | — |

Because Tailscale rules work per host and port, each Contabo service gets its **own tailnet port** through
`tailscale serve`. Endpoint registry (logical name → default). W1 fills in the real host names. Configs and
code always use the logical name's value from here, never a raw IP.

| Logical name | Default | Backed by |
|---|---|---|
| `ta-dashboard` / `ta-api` | `https://<contabo-node>.<tailnet>.ts.net` (port 443) | `tailscale serve` → `127.0.0.1:18401` |
| `ta-webhook` | `https://<contabo-node>.<tailnet>.ts.net:8446`, only the path `/api/v1/hooks/sentry` | `tailscale serve` with a path mount → coordinator (task C8) |
| `qa-clone-tailnet` | `<contabo-node>.<tailnet>.ts.net:9443` (TCP) | `tailscale serve --tcp` → `127.0.0.1:9443` |
| `obs-sentry` | `https://<gcp-obs-node>.<tailnet>.ts.net` | Sentry web + tailnet ingest |
| `obs-otlp` | `<gcp-obs-node>.<tailnet>.ts.net:4317` / `:4318` | OTel Collector / Alloy receiver |
| `obs-grafana` | `https://<gcp-obs-node>.<tailnet>.ts.net:3000` | Grafana |
| `obs-sentry-public-ingest` | an owner-chosen public hostname (OD-4) | Sentry Relay ingest only |
| `load-control` | `<runner>.<tailnet>.ts.net:6565` (k6 REST API default; F8.2 may change it) | start, heartbeat and abort for one load runner, called only by the `contabo` worker |

The coordinator must list `ta-dashboard` in `TA_ALLOWED_ORIGINS` and use it as `TA_PUBLIC_URL`, or the
dashboard's CSRF origin check refuses browser writes.

**Public surface (the only things reachable from the internet):** the existing `staging-live` HTTPS, the
existing `code.nepolive.com`, and (after OD-4) Sentry ingest. Everything else is loopback or tailnet. Docker
publishes ports around `ufw`, so a port is closed only when an **external scan** shows it closed.

## 6. Model data classes

| Class | Which jobs | Allowed models |
|---|---|---|
| **0 — synthetic** | any job on `local` or `qa-clone`, or on fixtures | free gateway pools (`aistudio`, `explabs`, `openrouter` free), the sandboxed subscription CLIs (`codex:gpt-6-luna`; `claude:*` after its probe passes), and **DeepSeek** (paid, not ZDR) under its monthly USD cap once task C11 is deployed and the owner has installed the key (D-11) |
| **1 — live** | any job on `staging-live` or `production`, and any job whose input includes staging logs, live Sentry events or real tester sessions | **DeepSeek only** (D-13): no personal-data redaction, but credential/token redaction always runs, every call is audited, and all DeepSeek use shares the $20/month cap. Free pools and subscription CLIs are **refused**. A zero-data-retention provider may be added later by the owner. |

The class comes from the environment, not from the job's own claim, and inherits: a job built from Class 1
evidence is Class 1. Until C11 is deployed and the owner has installed the DeepSeek key, every DeepSeek call (so every Class 1
model call) fails closed and `budget.freeOnly=true` stays on. The agents themselves are a separate matter: their own context
must never receive Class 1 data (PROTOCOL.md §6), whatever the gateway allows.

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

- Sites deploy only an annotated release tag cut from `master`: `fleet-vYYYY.MM.DD-N` (task owner: `fedora-lab`).
- Upgrade order: Contabo coordinator first, then every worker, all to the same tag. A coordinator must keep serving workers one tag older (N-1) until they upgrade.
- Migrations are forward-only and numbered from `0012`. Before a coordinator upgrade that adds one, run `pg_dump` and the rehearsal in `docs/OPERATIONS.md` §1.
- A failed upgrade is rolled back by checking out the previous tag and restoring the pre-upgrade dump. That rollback command is written in the site CHANGELOG **before** upgrading.

## 9. Secrets

- Secret **values** never enter git, PRs, handoffs, chat, prompts, screenshots or reports. Only names and locations do.
- TestingAgent runtime secrets live in OpenBao and `.secrets/` of the runtime checkout, owned by `ta-svc` (mode 0600).
- Values that must cross machines (pairing codes, developer tokens, DSNs, auth keys) are moved **by the owner**, in a terminal the agent does not read. A pairing code is valid for 5 minutes.
- An agent may **use** a credential through a tool that never prints it (for example `sudo -u ta-svc bin/testingagent project add …`), but may never print it.
