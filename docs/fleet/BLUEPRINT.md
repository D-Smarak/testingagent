> **Reference only — lowest precedence in `docs/fleet/`.** This is the owner's Antigravity blueprint (v2, 2026-11-27),
> imported unchanged except that one local `file://` link was made relative. Where it disagrees with
> [WORKFLOW.md](WORKFLOW.md), [CONTRACTS.md](CONTRACTS.md), [PROTOCOL.md](PROTOCOL.md) or [DECISIONS.md](DECISIONS.md), those files win.
>
> **Corrections checked against the code on 2026-11-27 (HEAD `ebb0521`):**
> 1. GitHub's default branch was `feat/macos-portability-fleet` (stale). `master` becomes the default and integration branch (D-1).
> 2. `feat/macos-portability-fleet` is already merged (`9fa8478`); no rebase is needed. `matchesWorkerRequirements` exists but is not used by the lease query yet (task C2).
> 3. Migrations `0009`–`0011` already exist. The next migration number is `0012`.
> 4. Provider cooldowns and account quotas are already persisted (`circuit_breakers`). Only leftover in-memory counters need checking.
> 5. `qa-clone` cannot be registered today: kind `local` needs a loopback origin and kind `staging` refuses `ws-scenario`, `investigate` and `android-profile`. A new lane contract is needed (task C3).
> 6. No `developer` role exists (roles are `admin`, `worker`, `model`), and `testingagent mcp` uses the admin token and is local-only (task C1).
> 7. There is no Linux boot supervision (only macOS launchd). Contabo needs systemd units (task C4).
> 8. Screenshots are PNG everywhere (WebP is new work); `load` is only a policy class with no engine; iOS has inventory and an allowlist only, no driver.
> 9. Real TestFlight phones are not on the tailnet, so Sentry ingest must be public while the Sentry UI stays private. The mobile DSN is compiled into the app, so a provider swap needs a stable owner-controlled ingest hostname or a new build.
> 10. Loopback is not a boundary between Linux users: a `t3-svc` user can still connect to `127.0.0.1` ports. The T3 sandbox needs network isolation, proven from inside.
> 11. `qa-clone` must be built from the isolated-stack recipe (fresh volumes, synthetic env, inert push credentials, Mailpit), never from staging's env or data.
> 12. A 30-second watchdog alone is not enough: TestingAgent's whole zone also gets hard cgroup CPU/memory limits.
> 13. DeepSeek's public API is registered `zdr:false`. The owner chose it anyway for Class 0 and Class 1, unredacted except for credentials, capped at $20/month (D-13); task C11 enables it.
> 14. Promtail is believed end-of-life; use Grafana Alloy or the OTel Collector. Cloud Run Jobs on a tailnet may be throughput-limited. Verify both against current docs.
> 15. `docs/RADAR.md` lists always-on observability stacks as Skip; each new tool still passes the 5-line admission gate.
> 16. The Fedora dev lab is missing from the topology; it stays as the place core code is built and verified (site `fedora-lab`).
> 17. `AGENTS.md` forbade all remote work; it was amended with this import.
> 18. Phones reach the backend through `adb reverse` to the worker's loopback, so `qa-clone` uses one loopback origin on every worker host (see CONTRACTS.md §3).
> 19. GCP: $120/month is only an alert threshold (D-10); telemetry follows the blueprint spec (D-14).

# TestingAgent Distributed Live-Staging Architecture (v2 — Hardened Blueprint)

**Purpose:** Target architecture specification for moving TestingAgent from Phase A (local loopback synthetic debugging) into a hardened **4-Plane Live-Staging QA, Observability, and Realistic-User Simulation Platform**. Hand this document to Claude to produce a concrete, phased implementation plan.

---

## 1. High-Level 4-Plane Topology

```mermaid
flowchart TB
  subgraph Humans["Human Entry Surfaces (Single Pane)"]
    DEV["Developers (code.nepolive.com T3 Chat & TA Dashboard)"]
    TF["Real TestFlight / Play Internal Testers"]
  end

  subgraph Models["Data-Class Model Gateway (Fail-Closed)"]
    M0["Class 0 Synthetic/QA: Free APIs + Codex/Claude Sub"]
    M1["Class 1 Live Staging/PII: Verified ZDR Paid API Only"]
  end

  subgraph Contabo["Plane 1: Contabo VPS (12 vCPU / 48 GB RAM / 400 GB SSD)"]
    STG_LIVE["Zone A1: nepolive-staging (Protected Real-Tester Stack)"]
    STG_QA["Zone A2: nepolive-qa-clone (Isolated QA & Load Stack)"]
    T3["Zone B: T3 Code (t3-svc, NepoLive app repos only)"]
    TA_CTRL["Zone C: TestingAgent Coordinator + Dashboard + PG + SeaweedFS + OpenBao + Light Worker"]
    OTEL_C["Thin OTel + Promtail Shipper (~250 MB)"]
  end

  subgraph Mac["Plane 2: Mac mini Lab (Apple Silicon / 16 GB / 256 GB SSD + 1 TB HDD)"]
    MAC_W["TestingAgent --worker-only (launchd, Tailscale outbound)"]
    MAC_V["1 Active Virtual Device (AVD XOR iOS Sim)"]
    MAC_P["Physical USB Phones (Android + iPhone / TestFlight)"]
  end

  subgraph GcpObs["Plane 3: GCP Telemetry VM (Temp Weeks -> Zero-Edit SaaS Seam)"]
    SENTRY["Self-Hosted Sentry (ClickHouse/Kafka/Relay/Snuba)"]
    GRAF["Grafana + Prometheus/VictoriaMetrics + Loki"]
  end

  subgraph GcpSim["Plane 4: GCP Ephemeral User Simulation (Scale-to-Zero)"]
    K6["Tier 1: Stateful k6 + WebSocket Realistic Cohorts"]
    PW["Tier 2: Distributed Real-Browser Playwright Personas"]
  end

  DEV -->|"HTTPS (SSO/VPN)"| T3
  DEV -->|"HTTPS (Tailscale/SSO)"| TA_CTRL
  TF -->|"Public HTTPS"| STG_LIVE

  T3 -->|"Loopback MCP (developer token)"| TA_CTRL
  TA_CTRL -->|"Class 0/1 Policy Gate"| M0
  TA_CTRL -->|"Class 1 Redacted Only"| M1
  TA_CTRL -->|"Non-destructive canary only"| STG_LIVE
  TA_CTRL -->|"Fuzz / Race / Full QA"| STG_QA

  TA_CTRL <-->|"Tailscale Private Mesh (Jobs <-> WebP/Events)"| MAC_W
  MAC_W --> MAC_V
  MAC_W --> MAC_P
  MAC_V -.->|"App API traffic (WAN)"| STG_QA
  MAC_P -.->|"Staging / QA API"| STG_LIVE

  OTEL_C -->|"OTLP / Sentry DSN (via *.obs.internal)"| GcpObs
  SENTRY -->|"Alert Webhook (deduped)"| TA_CTRL
  TA_CTRL -->|"Read-only Telemetry MCP (Diagnose)"| GcpObs

  GcpSim -->|"Realistic User Storms (QA-Clone Only)"| STG_QA
  GcpSim -->|"k6 Metrics Remote-Write"| GRAF
```

### Core Architectural Invariants (Non-Negotiable)
1. **Single Control Plane:** Only ONE TestingAgent Coordinator, Postgres, SeaweedFS, OpenBao, and Dashboard exists — on **Contabo**. The Mac mini runs strictly `--worker-only`. Developers never SSH into the Mac mini or GCP.
2. **Real-Tester Blast-Radius Isolation:** Real TestFlight testers hit `nepolive-staging` (Zone A1). High-load GCP simulations, `api-fuzz`, and `api-race` hit `nepolive-qa-clone` (Zone A2) ONLY — never the live TestFlight database.
3. **Observability Offloaded & Migration-Safe:** Heavy self-hosted Sentry + Grafana/Loki/Prometheus live on a **dedicated GCP Telemetry VM** (Plane 3), isolated from both Contabo and GCP load runners, behind stable internal DNS + stock SDK/OTLP boundaries so moving to Sentry SaaS / GlitchTip / Grafana Cloud in a few weeks is a zero-code env swap.
4. **OS-Enforced Permission Hierarchy:** T3 Code (`code.nepolive.com`) is isolated at the Linux/container layer, not by system prompts.
5. **Fail-Closed ZDR Data Classification:** Non-ZDR free APIs never see real-tester staging logs, real credentials, or Sentry PII.

---

## 2. Plane-by-Plane Engineering Specification

### Plane 1 — Contabo VPS (`12 vCPU · 48 GB RAM · 400 GB SSD`)
With telemetry moved to GCP, Contabo stays comfortably at **~24–30 GB peak RAM** (~18+ GB free headroom for Postgres page cache and load bursts).

| Zone | Service User / Isolation | Responsibilities | Strict Limits |
|---|---|---|---|
| **A1: `nepolive-staging`** | Dedicated rootless/compose project | Live staging backend (Django, PG, Redis, WS, MinIO, Nginx) serving real TestFlight testers | TA policy: `allowFuzz=false`, `allowRace=false`, `allowLoad=false`, canary accounts only |
| **A2: `nepolive-qa-clone`** | Separate compose project + separate PG/MinIO volumes | Ephemeral/resettable clone seeded with synthetic fixtures for destructive QA & GCP behavioral load | Spun up on demand or kept warm; resettable via snapshot script; guarded by host watchdog |
| **B: `t3-svc` (`code.nepolive.com`)** | Unprivileged Linux user/container | Coding agent chat UI + Git worktrees of NepoLive app repos (Server, Flutter, Admin) | **Denied:** `sudo`, Docker/Podman socket, `nepolive-infra` host configs, TA Postgres/OpenBao/`.secrets`. Talks to TA **only** over loopback `testingagent mcp` with a `developer` token |
| **C: `ta-svc` (TestingAgent Core)** | Rootless Podman stack + loopback listeners | Coordinator, Postgres (queue + persisted quotas), SeaweedFS, OpenBao, Dashboard, Light Worker (`web`, `api-*`, `static-analysis`, `diagnose`, `ux-review`) | Public ingress closed; Dashboard behind SSO/Tailscale; `productionEnabled=false` until explicit Phase C unlock |
| **D: Thin Shippers** | Read-only collectors (~250 MB) | OTel Collector + Promtail + Node/cAdvisor exporters forwarding to `*.obs.internal` | Bounded local retry buffer; non-blocking drop if GCP Telemetry VM is down |

---

### Plane 2 — Mac mini Device Lab (`Apple Silicon · 16 GB Unified RAM · 256 GB SSD + 1 TB External HDD`)
- **Mode:** Strictly **`--worker-only`** under `launchd` (`scripts/macos-service.sh install --worker-only`), outbound over Tailscale (`testingagent worker join`), zero open inbound ports. Connected to a small UPS with `pmset -c sleep 0` and `pmset -a autorestart 1`.
- **RAM Budget (~8.5 GB active / 7.5 GB free):**
  - Dropped: Local Coordinator, local Podman VM, and local LLMs/Ollama (would cause SSD swap and corrupt frame-timing measurements on 16 GB unified RAM).
  - Concurrency policy: **Max 1 active virtual device by default** (`1 Android ta-* AVD XOR 1 iOS Simulator`; 2 GiB free RAM before every boot, D-33; on `mac-lab` up to 4 AVDs when configured, D-36) + **parallel physical USB phones** (Android + iPhones, ~200 MB host RAM each).
- **Storage Split:**
  - **256 GB Internal SSD:** macOS, Xcode, 1 iOS Simulator runtime, Android SDK, 1 AVD image, active Flutter/CocoaPods/Gradle caches (~135–160 GB). Never place active builds/emulators on a spinning HDD.
  - **1 TB External HDD:** Cold archived IPAs/APKs, rotated logs, failed-run video spool, local cache backups. *(Optional upgrade: replace HDD with a USB4 NVMe SSD if storing multiple Xcode/iOS runtimes.)*
- **Zero-WAN-Bottleneck Execution:**
  - Pulls tiny **Git SHA deltas** and builds Debug/Profile APKs/IPAs locally on the Mac mini SSD — never transfers 700 MB binaries over home ISP WAN.
  - Tight M9 loops (ADB smart-socket `159 ms`, Flutter VM bridge `stepSnapshot`, intent locator cache `18 ms`) stay 100% local on the Mac mini.
  - Uploads WebP-compressed step screenshots (`<80 KB` each) and uploads full video recordings **only on failed/requested runs**.
- **Two-Track Mobile Testing Strategy (Apple TestFlight Reality):**
  - **Track A — Deep Automated QA:** Mac-built Debug/Profile builds (exact same Git SHA as TestFlight) containing TestingAgent's SHA-256-pinned Dart VM bridge (`ext.testingagent.*`) for `mobile-explore`, `uiHealth`, locator healing, temporal invariants, and 3/3 clean-room repros.
  - **Track B — Real TestFlight Verification:** Actual signed Release TestFlight / Play Internal builds on dedicated physical devices for human QA, light black-box XCUITest/accessibility smoke, and real-user Sentry crash telemetry (since Apple strips the Dart VM service from Release TestFlight IPAs).

---

### Plane 3 — GCP Dedicated Telemetry & Observability VM (*Temporary Multi-Week Host → Zero-Code SaaS Exit*)
- **Recommended Spec:** Dedicated GCP VM (`e2-standard-8` or `n2-standard-8`: **8 vCPU / 32 GB RAM / 200+ GB SSD**). **Must NOT co-host load generators.**
- **Hosted Stack:**
  - **Self-Hosted Sentry** (ClickHouse, Kafka, Relay, Snuba, Symbolicator, Postgres, Redis — ~18 GB RAM) receiving Flutter (TestFlight + QA), Django, and Admin Web errors + performance traces + dSYM/ProGuard/Flutter debug symbols.
  - **Grafana + Prometheus (or VictoriaMetrics) + Loki** (~3.5 GB RAM, 14-day retention) unifying Contabo host/container health, NepoLive API SLOs, TestingAgent job/benchmark trends, and GCP load-test dashboards.
- **Telemetry Provenance & Pollution Prevention Contract:**
  - Every API request, log line, and Sentry event carries mandatory tags:
    - `traffic_source`: `real_testflight` | `ta_automated` | `gcp_load_sim`
    - `env_lane`: `staging_live` | `staging_qa_clone`
    - `ta_run_id`: propagated from `X-TestingAgent-Run`
  - Sentry Relay inbound rules automatically isolate `ta_automated` and `gcp_load_sim` into separate environments (`staging-qa`, `staging-load`) so real TestFlight crash-free rates (`staging-live`) stay 100% clean.
- **Closed-Loop Triage Integration with TestingAgent:**
  - High-priority Sentry issues on `staging-live` fire a signed webhook to Contabo Coordinator (deduped by Sentry issue fingerprint).
  - TestingAgent `diagnose` gets read-only **Telemetry MCP tools** (`get_sentry_issue`, `query_loki_logs`, `query_prom_metrics`), strips PII, invokes a **Class 1 ZDR model** to ground exact `file:line` root causes, triggers a clean-room repro on `qa-clone`/Mac mini, and surfaces a confirmed Kanban card for T3.
- **Zero-Lock-In Migration Seam (when the GCP VM ends):**
  1. All clients target stable Tailscale/private DNS names (`sentry.obs.internal`, `otel.obs.internal`, `logs.obs.internal`, `metrics.obs.internal`) — never raw GCP IPs.
  2. Apps use stock Sentry SDKs (migrating to Sentry SaaS or self-hosted GlitchTip = swapping one `SENTRY_DSN` secret in OpenBao).
  3. Contabo & Mac mini emit standard OTLP via local OTel Collectors (migrating to Grafana Cloud / BetterStack = editing 4 lines of exporter config).
  4. All Grafana dashboards, alert rules, and Sentry Relay configs live in Git (`nepolive-infra/qa-ops/`) as code.

---

### Plane 4 — GCP Ephemeral Realistic-User Simulation & Load Plane (*Scale-to-Zero*)
- **Compute Model:** Ephemeral **Cloud Run Jobs** or **Preemptible/Spot Managed Instance Group (MIG)** in the GCP region closest to the Contabo datacenter (10–40 ms RTT). Costs ~\$0 when idle.
- **Two Simulation Tiers:**
  1. **Tier 1 — Behavioral Protocol Virtual Users (`k6` + WebSocket):**
     - Models realistic NepoLive user cohorts (not flat endpoint pounding): e.g., 60% live/reel viewers maintaining WebSocket connections + feed pagination, 20% e-commerce browsers/cart/VAT-checkout flows, 15% two-peer private messaging, 5% vendor/admin operations — with realistic think times, JWT refreshes, and synthetic user pools (`@sim.testingagent.invalid`).
     - Supports soak, spike, breakpoint, and A/B latency comparison profiles.
  2. **Tier 2 — Real-Browser Behavioral Simulation (`k6 browser` / Playwright workers on GCP):**
     - Smaller concurrent cohort (10–50 real headless Chromium sessions) measuring Admin Web / web client LCP, CLS, JS errors, and hydration speed while the backend is under Tier 1 load.
- **Paired "Loaded Mobile UX" Test Pattern:**
  - Contabo Coordinator orchestrates a paired run: GCP ramps realistic user cohorts against `nepolive-qa-clone` while the **Mac mini** simultaneously executes a real physical-device mobile journey + `android-profile` / iOS frame profiling against `nepolive-qa-clone`. This catches real-world mobile jank, optimistic-UI glitches, and WebSocket drops under concurrency.
- **Hard Guardrails (Preventing Self-DDoS):**
  - **Never targets Mac mini** (avoids benchmarking home ISP/NAT).
  - **Primary target:** `nepolive-qa-clone` only. Optional `staging-live` canary simulation is hard-capped at `<= 5 VUs` and requires explicit opt-in.
  - **Automated Contabo Watchdog Circuit Breaker:** Hard 30-minute job timeout + VU cap; if Contabo host CPU `> 85%` or available RAM `< 6 GB` for 30 s, Coordinator sends immediate abort to GCP job so real TestFlight users on `staging-live` are never impacted.

---

## 3. Security, Network Fabric & Data-Class Routing

### Tailscale Private Mesh ACLs
| Source Identity | Permitted Targets & Ports | Explicitly Denied |
|---|---|---|
| `tag:mac-worker` | `tag:contabo-ta:18401` (HTTPS/proxy), `staging`/`qa-clone` HTTPS, `tag:gcp-obs` OTLP | Contabo SSH, Postgres, OpenBao, `tag:gcp-load` |
| `tag:gcp-load` | Contabo `qa-clone` HTTPS, `tag:gcp-obs` metrics remote-write | Mac mini, TA Coordinator DB/OpenBao, `staging-live` (except gated canary) |
| `tag:gcp-obs` | Contabo TA Sentry-webhook route only | Mac mini, NepoLive DBs, T3 sandbox |
| `t3-svc` (Contabo local) | NepoLive app repo worktrees + loopback TA MCP (`developer` token) | `sudo`, Docker/Podman socket, `nepolive-infra`, TA DB/OpenBao/policies |

### Data-Class Model Routing Policy
- **Class 0 (`synthetic`):** Runs on `nepolive-qa-clone` or local fixtures with synthetic accounts → Free gateway pools (`aistudio`, `explabs`, `openrouter`) first + sandboxed `codex:gpt-6-luna` / `claude` subscription.
- **Class 1 (`live-staging`):** Any job touching `staging-live` logs, real TestFlight Sentry issues, or non-synthetic staging data → **Fail-closed refusal of non-ZDR free tiers**. Mandatory PII/credential redaction + routed exclusively to configured **ZDR Paid Providers** (`paidProviders`) with hard USD caps.

---

## 4. Repository & Config Isolation Strategy

Do **not** fragment TestingAgent into multiple micro-repos. Use a clean 2-repo boundary (plus existing NepoLive app repos):
1. **`testingagent` (1 core app-agnostic repo):** Coordinator, Dashboard, Worker, MCP, CLI, Contracts all version together (guarded by `portability-guard.test.ts` and `npm run lint:arch`).
2. **`nepolive-infra` (existing infra repo, e.g., `qa-ops/` folder):** Contabo compose overrides (`staging-live` vs `qa-clone`), Tailscale ACL JSON, GCP Terraform (Telemetry VM + ephemeral Load Cloud Run/MIG), `k6/` behavioral scenarios, Sentry Relay filters, and Grafana dashboards-as-code. *(Bonus: `t3-svc` already has no write access to `nepolive-infra`!)*
3. **`targets/nepolive/`:** Keep inside `testingagent` for now; extract to a private `nepolive-qa-target` repo only when onboarding a second product or splitting QA vs platform RBAC.

---

## 5. Concrete Engineering Workstreams (Input for Claude's Implementation Plan)

These are the exact gaps between the current `feat/phase-a-nepolive` codebase (M1–M9) and this target architecture, ordered by dependency:

1. **Workstream 1 — Phase A Stabilization & Branch Consolidation:**
   - Review/commit dirty working-tree changes on `feat/phase-a-nepolive`, run physical Android phone proof for M9 (ADB socket, Flutter locator cache, clean-room repro gate), and rebase/merge `feat/macos-portability-fleet`.
2. **Workstream 2 — Coordinator RBAC, Fleet Routing & Persistent Quotas:**
   - Add scoped `developer` API/MCP token role (read/trigger/verify only; no policy/admin/OpenBao mutations) for T3 Code (`code.nepolive.com`).
   - Integrate `packages/contracts/src/worker-routing.ts` into the M9 Postgres lease query (`site`, `platform`, `workspace`, device serial).
   - Persist model provider cooldowns/quotas in Postgres (migration `0009`) + enforce Class 0 vs. Class 1 ZDR routing gate.
3. **Workstream 3 — WAN-Efficient Mac mini `--worker-only` & iOS Parity:**
   - Complete the Apple Silicon acceptance gate ([MACOS_OPERATIONS.md](../MACOS_OPERATIONS.md)), populate `IOS_ALLOWED_BUNDLE_IDS`, add iOS Simulator/physical driver parity alongside Android `DeviceBroker`, add WebP step screenshot compression (`<80 KB`) and failure-only video upload, and ensure local Git-SHA builds on SSD.
4. **Workstream 4 — Contabo Zone Hardening (`staging-live` vs `qa-clone` + T3 OS Sandbox):**
   - Stand up isolated `nepolive-qa-clone` compose/snapshot workflow, isolate `t3-svc` Linux user/container with read/write limited to NepoLive app repos + loopback `testingagent mcp`, deploy thin OTel/Promtail shippers, and configure encrypted off-site `restic` backups to GCS + job-image CVE rebuild.
5. **Workstream 5 — GCP Dedicated Telemetry Plane (with SaaS Migration Seam):**
   - Provision GCP 32 GB Telemetry VM over Tailscale (`*.obs.internal`), deploy Self-Hosted Sentry + Grafana/Prometheus/Loki + Relay traffic-source filters, add Sentry webhook ingestion + read-only Telemetry MCP tools (`get_sentry_issue`, `query_loki_logs`, `query_prom_metrics`) to TestingAgent `diagnose`, and document/test the 1-env-var SaaS/GlitchTip cutover runbook.
6. **Workstream 6 — GCP Ephemeral Realistic-User Simulation (`load-sim` Engine):**
   - Build scale-to-zero GCP Cloud Run Jobs / Spot MIG Terraform + behavioral `k6` (HTTP+WS cohorts) and real-browser Playwright persona scripts in `nepolive-infra/qa-ops/`, add TestingAgent `load-sim` engine + Contabo host CPU/RAM circuit-breaker watchdog, and wire paired **GCP Load + Mac mini Mobile UX** orchestration.

---

## 6. Open Decisions to Confirm Before Claude Plans
1. **ZDR Paid Model Provider for Class 1 (Live Staging / Sentry):** Direct ZDR DeepSeek, Enterprise Gemini, or Anthropic API (and monthly hard USD cap)?
2. **GCP Region & Billing Guard:** Which GCP region is closest to your Contabo datacenter (e.g., `europe-west3` Frankfurt vs `asia-south1` Mumbai vs `us-central1`), and what monthly budget alert should cap GCP Telemetry + Load Jobs?
3. **T3 Code Deployment Form:** Is T3 on `code.nepolive.com` running as a Docker/Podman container or systemd Node process today (determines exact Linux sandbox recipe)?
4. **Target iOS Bundle IDs:** Exact `dev` and `stg` bundle identifiers to add to `IOS_ALLOWED_BUNDLE_IDS` (leaving production bundle ID permanently excluded).
