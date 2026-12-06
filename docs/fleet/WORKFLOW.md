# Fleet workflow: from one Fedora box to the 4-plane live-staging platform

This is the plan every agent follows. It says **what** happens, **in which order**, **on which site**, and
**how we know it is done**. How each task is carried out is decided by the site's agent (PROTOCOL.md).

## Gate status (updated only by the lead, `contabo` (D-23), on the owner's word)

| Gate | Status | Date | Evidence |
|---|---|---|---|
| G0 Baseline + discovery | **passed** | 2026-11-28 | Reports: PRs #3, #5. Contracts: PR #8. Owner answered the open findings (D-15 to D-21) and took the rest as read. |
| G1 Private network | open | | The owner wants no tailnet policy for now (D-24, D-26); the setup goes ahead without it. F1.2: scan run 3 saw only the five expected ports but could not verify 400 ports; run 4 is asked of `mac-lab`. |
| G2 Core + control plane | open | | |
| G3 `qa-clone` | open | | |
| G4 Mac device lab (Android) | open | | |
| G4b iOS | open | | |
| G5 Telemetry | open | | |
| G6 Developer loop | open | | |
| G7 Live triage | open | | |
| G8 Load | open | | |
| G9 Hardening | open | | |
| G10 Exploration intelligence (W10) | open | | Two finish lines: G10-code (simulator + fixture bars, `contabo`) and G10 (plus device bars, `mac-lab` proof packets). Scorecard: `W10_SCORECARD.md`. D-31. |

The **current wave** is the lowest wave whose gate is still open. A site may start a task from a later wave
when every dependency of that task is met; it must not skip a gate the task depends on.

## Target topology

```mermaid
flowchart TB
  subgraph Humans["People"]
    OWN["Owner"]
    DEV["Developers (T3 chat, TA dashboard)"]
    TF["Real TestFlight / Play Internal testers"]
  end
  subgraph Fedora["fedora-lab (Plane 0): owner's Fedora"]
    LEAD["Former lead, no fleet role since D-23 (the lead is contabo)"]
    LOCAL["Standalone TA + nepolive-ta (local lane)"]
  end
  subgraph Contabo["contabo (Plane 1): Contabo VPS"]
    A1["Zone A1: staging-live (real testers)"]
    A2["Zone A2: qa-clone (synthetic, 127.0.0.1:9443)"]
    B["Zone B: T3 Code (not isolated, D-16)"]
    C["Zone C: TA coordinator, dashboard, Postgres, SeaweedFS, OpenBao, light worker"]
    D["Zone D: shippers"]
  end
  subgraph Mac["mac-lab (Plane 2): Mac mini, worker-only"]
    MW["TA worker (launchd)"]
    FWD["127.0.0.1:9443 forward"]
    PH["Physical phones + 1 AVD or 1 iOS Simulator"]
  end
  subgraph Obs["gcp-obs (Plane 3): telemetry VM"]
    SEN["Sentry"]
    GRA["Grafana, Loki, Prometheus"]
  end
  subgraph Load["gcp-load (Plane 4): ephemeral runners"]
    K6["k6 + browser cohorts"]
  end
  OWN --> LEAD
  LEAD -->|"PRs, release tags (GitHub)"| C
  DEV -->|"HTTPS"| B
  DEV -->|"tailnet"| C
  TF -->|"public HTTPS"| A1
  B -->|"developer token only"| C
  C -->|"observe + canary only"| A1
  C -->|"full Class 0 QA"| A2
  MW <-->|"tailnet: leases, results"| C
  PH -->|"adb reverse"| FWD
  FWD -->|"tailnet TCP"| A2
  D -->|"OTLP"| GRA
  A1 -.->|"Sentry SDK (public ingest)"| SEN
  SEN -->|"signed webhook"| C
  C -->|"read-only queries"| Obs
  K6 -->|"tailnet, qa-clone only"| A2
  C -->|"start / abort"| K6
```

## Core invariants

1. **One control plane:** one coordinator, Postgres, SeaweedFS, OpenBao and dashboard, on Contabo. Every other site is a worker or a service, never a second coordinator. (`fedora-lab`'s standalone stack is a development copy, not part of the fleet.)
2. **Real testers are protected:** `staging-live` gets only what CONTRACTS.md §4 allows. Load, fuzz, race, restores and resets hit `qa-clone` only.
3. **Telemetry can fail without harm:** if `gcp-obs` is down, shippers drop data after a bounded buffer; staging and QA keep running.
4. **Isolation is enforced by the OS and the network,** not by prompts: users, cgroups, network rules and tokens. **One exception, by owner decision (D-16):** T3 Code is not isolated; its users can become root on the Contabo host (CONTRACTS.md §2).
5. **Data classes fail closed:** Class 1 data reaches only the owner-approved provider (DeepSeek, D-13) under its cap, never a free pool or subscription CLI, and never an agent's own context.
6. **Everything is code in git** (ACLs, Terraform, compose overrides, dashboards, alert rules), deployed by release tag.

## Task ID prefixes

`O` owner · `F` fedora-lab · `K` contabo · `M` mac-lab · `T` gcp-obs (telemetry) · `C` core code (built by `fedora-lab`
unless noted) · `X` W10 exploration intelligence (built by `contabo`, D-31). Task IDs never change once merged; a dropped task is marked "dropped" with a reason.

**Lead handover (D-23, 2026-11-28).** `contabo` is the lead. Every task below that names `fedora-lab` and is not
done belongs to `contabo` now; the IDs keep their `F` and `C` prefixes. Done by `fedora-lab` before the handover:
F0.1, F0.3, F1.1. Handed over unfinished: F1.2 (state in the handover handoff). Two tasks need a place that is not
the Contabo host itself, and `contabo` decides where: F1.2 scans Contabo from outside, and core code is tested
before it runs next to staging.

---

## W0 — Baseline and discovery (know every machine before changing anything)

| ID | Site | Task | Depends on | Done when |
|---|---|---|---|---|
| F0.1 | fedora-lab | Write `docs/fleet/` and the `AGENTS.md` amendment; open the PR to `master`. | — | PR open |
| O0.1 | owner | Merge F0.1. Set `master` as the default branch. Protect `master` (README.md §3). ~~Create the GitHub credential for site agents~~ (not wanted, D-20). | F0.1 | `gh repo view --json defaultBranchRef` shows `master` |
| O0.2 | owner | Pre-flight on each machine (README.md §3): users, Claude Code, GitHub sign-in, clone, site marker, Tailscale tag. | O0.1 | each site agent can run PROTOCOL.md §1 |
| K0.1 | contabo | Read-only discovery → `sites/contabo/SITE_REPORT.md`, including the **staging health baseline** (latency and error rate for a fixed list of URLs, measured 3 times). No changes. | O0.2 | report merged |
| M0.1 | mac-lab | Read-only discovery → `sites/mac-lab/SITE_REPORT.md`. | O0.2 | report merged |
| F0.2 | fedora-lab | GCP is empty (D-3), so nothing to discover: record the project ID and billing link (not secrets) in `sites/fedora-lab/SITE_REPORT.md` §GCP. Done as the first step of F5.1. | F5.1 | recorded |
| K0.2 | contabo | Measure round-trip time from Contabo to 4–6 GCP regions (region choice, D-14). | K0.1 | numbers in SITE_REPORT |
| F0.3 | fedora-lab | Merge the facts into CONTRACTS.md (real host names, real staging URL, cgroup ceiling, ports in use) and list new owner questions in DECISIONS.md. | K0.1, M0.1 | contract PR merged |

**G0 passes when:** the `contabo` and `mac-lab` reports are merged, CONTRACTS.md has no `<placeholder>` left for W1–W3, and
the owner has read the list of unexpected findings (public ports, users, services).

The findings to read: `sites/contabo/SITE_REPORT.md` ("Urgent" and "Surprises") and `sites/mac-lab/SITE_REPORT.md`
("Gaps vs. pre-flight" and "Surprises"). The owner answered the questions they raised on 2026-11-28 (D-15 to D-21 in DECISIONS.md)
and took the other findings as read or accepted. One finding is outside TestingAgent's scope: staging itself has no
scheduled backup (K2.2 and K9.1 back up TestingAgent, not staging).

## W1 — Private network

| ID | Site | Task | Depends on | Done when |
|---|---|---|---|---|
| F1.1 | fedora-lab | `infra/fleet/tailscale/policy.hujson` with groups, tags, rules and a `tests` section asserting every allow and deny in CONTRACTS.md §5. | G0 | PR merged |
| O1.1 | owner | Apply the policy in the Tailscale admin console; tag each node (`tag:contabo`, `tag:mac-worker`, later `tag:gcp-obs`, `tag:gcp-load`). | F1.1 | policy saved without test failures |
| K1.1 / M1.1 | contabo, mac-lab | From each node, prove every allow and every deny that starts there (`tailscale status`, `nc -vz <host> <port>`); save the output. | O1.1 | evidence in PR |
| F1.2 | fedora-lab | External TCP scan of Contabo's public address from outside the tailnet (full port range, moderate rate). Compare with the public surface in CONTRACTS.md §5. | G0 | scan in evidence |
| K1.2 | contabo | For each unexpected public port: find its purpose first. Close it only if nothing needs it (change protocol, window if staging/T3 could be affected); otherwise ask the owner. | F1.2 | rescan matches the public surface or the owner accepted each exception |

**G1 passes when:** the Tailscale `tests` pass, each node's allow/deny proof is recorded, and the external
scan shows only the public surface (or owner-accepted exceptions written in CONTRACTS.md).

## W2 — Fleet-ready core and the Contabo control plane

Core code tasks (`C`) are built and tested (unit + isolated integration) before any site deploys them; since D-23 the lead, `contabo`, does this or arranges where it happens.

| ID | Site | Task | Depends on | Done when |
|---|---|---|---|---|
| C1 | fedora-lab | **`developer` role:** a token kind that may read results, open bugs and coverage, start observe-class checks (and, after OD-10, mutating checks on `qa-clone`), and call `ta_verify_change`/`ta_reproduce_incident`. It may never change projects, environments, policy, schedules, grants, secrets, models or settings. Plus a **standalone MCP client mode**: `testingagent mcp --server <url> --token-file <path>` that does not import coordinator config (today `mcp.ts` imports `apps/coordinator/src/config.ts`, which creates `.secrets/runtime.json`). Tests: every admin route refuses a developer token. | G0 | merged, tests pass |
| C2 | fedora-lab | **Fleet lease routing:** use `matchesWorkerRequirements` (`packages/contracts/src/worker-routing.ts`) inside the lease transaction in `apps/coordinator/src/routes/workers.ts` (`tryLease`). The coordinator resolves requirements from the engine, environment and device: device jobs → the worker that owns the device; iOS → `darwin`; jobs that read container logs or restore `qa-clone` fixtures → site `contabo`. An ineligible job stays queued. Keep the lease-time policy and grant re-checks. Update the TLA+ lease spec if the lease rules change. | G0 | merged; a test proves an Android job never leases to a worker without that device |
| C3 | fedora-lab | **Lanes and data classes:** environment kind `qa` (loopback origin required, data class 0, `local`-like policy) and a data class on every environment (`staging`/`production` = 1). Enforce CONTRACTS.md §4 in `decide()` and §6 in the model gateway: a Class 1 job refuses free pools and subscription CLIs. Migration `0012` if the schema needs it. Negative tests for each refused cell. | G0 | merged, tests pass |
| C4 | contabo | **Linux service supervision:** `scripts/linux-service.sh` + `infra/linux/*.service` systemd **user** units for the stack and the worker (like `scripts/macos-service.sh`), using `loginctl enable-linger`. Includes the cgroup ceiling from CONTRACTS.md §2 on the user slice. | G0 | merged, proven on Contabo across a service restart |
| F2.1 | fedora-lab | Cut the first release tag `fleet-vYYYY.MM.DD-1` from `master` after C1–C4 merge. | C1–C4 | tag pushed |
| K2.1 | contabo | **Zone C:** install `podman` and `uidmap` first (K0.1: only Docker is on the host; CONTRACTS.md §2), then create user `ta-svc` (no sudo, rootless Podman, linger). Runtime checkout under `ta-svc` at the release tag (separate from the agent's working checkout). `bin/testingagent bootstrap` and `up`. `tailscale serve` for `ta-dashboard`/`ta-api`; set `TA_PUBLIC_URL` and `TA_ALLOWED_ORIGINS`. Pair a local light worker (site `contabo`). Install the C4 units. You may first deploy current `master` to prove the zone, then redeploy at F2.1. | G1, C4 (F2.1 for the final deploy) | `doctor --json` green; dashboard reachable from an owner device over the tailnet only |
| K2.2 | contabo | Backups: run `bin/testingagent backup --restore-check` on schedule (local restic). Off-site comes in W9. | K2.1 | a passing restore check in evidence |

**G2 passes when:** `doctor` is green on Contabo, the dashboard is reachable over the tailnet, the external
scan shows no new public port, the restore check passes, and C1–C3 tests pass at the deployed tag.

## W3 — `qa-clone` (the first remote Class 0 lane)

| ID | Site | Task | Depends on | Done when |
|---|---|---|---|---|
| K3.1 | contabo | **Zone A2:** compose project `nepolive-qa` under `ta-svc`, built from the isolated-stack recipe (`targets/nepolive/local-stack.sh` as the model; new files in `targets/nepolive/qa-clone/`) at the NepoLive Git SHAs that `staging-live` runs (from K0.1). Fresh volumes, the synthetic configuration the agent generates itself (D-9), inert push credentials, Mailpit for email, no SMS or payment credentials. Every listener on `127.0.0.1`; nginx on `127.0.0.1:9443` with a TestingAgent-generated `localhost` certificate. `tailscale serve --tcp` for `qa-clone-tailnet`. NepoLive source comes from read-only clones owned by `ta-svc`, at the staging SHAs of record; the `contabo` agent clones them from the local checkouts and worktrees (CONTRACTS.md §3, D-17). | G2 | stack healthy; no public port; staging health equal to baseline |
| K3.2 | contabo | Seed, snapshot and restore for `qa-clone` (adapt `targets/nepolive/fixtures/m1_fixtures.py` through a cross-path PR, or a wrapper in `targets/nepolive/qa-clone/`). Restores run only for a job holding the exclusive `fixture:` lease. | K3.1 | restore → verify passes 3/3 |
| F3.1 | fedora-lab | Register environment `qa-clone` (kind `qa`, pinned TLS, container log source, `fixtures.restore`) in `targets/nepolive/project.json`, using facts from a K3.1 handoff. | K3.1, C3 | merged; `project add` succeeds on Contabo |
| K3.3 | contabo | Run from the Contabo worker on `qa-clone`: `web`, `api-contract`, `api-coverage`, filtered `api-fuzz` shards, `infra-security`, a `repro-gate`. Measure staging health before, during and after. | F3.1 | runs complete; findings triaged; staging p95 within 10% of baseline during the runs |

| C11 | fedora-lab | **DeepSeek provider (D-13):** add `deepseek` to `scripts/set-provider-key.py`; enable the prepared `paidProviders.deepseek` adapter (`packages/contracts/src/models.ts`) as an owner-approved non-ZDR exception for Class 0 and Class 1, with a **$20/month** cap in settings and spend in the ledger. Class 1 calls: credential redaction, audit record, DeepSeek only. Tests: a Class 1 job never reaches a free pool or subscription CLI; spend stops at the cap; a Class 1 prompt contains no credential patterns. | C3 | merged, tests pass |
| K3.4 | contabo | Ask the owner to install the DeepSeek key in their own terminal (D-11, README.md §4), then prove one capped Class 0 DeepSeek call on `qa-clone` evidence. | C11 deployed, K2.1 | call recorded in the spend ledger |

**G3 passes when:** every K3.3 run completed with evidence, restore passed 3/3, and staging stayed within
10% of its baseline latency and error rate during the runs.

## W4 — Mac mini device lab

| ID | Site | Task | Depends on | Done when |
|---|---|---|---|---|
| M4.1 | mac-lab | Acceptance gate from `docs/MACOS_OPERATIONS.md` ("Verify the checkout before enabling launchd"), including the Codex subscription probe. | G0 | all commands pass; report saved |
| M4.2 | mac-lab | Supervised `127.0.0.1:9443` → `qa-clone-tailnet` TCP forward (launchd), restarted automatically. | G1, K3.1 | `curl --resolve` / `openssl s_client` to `127.0.0.1:9443` shows the pinned certificate |
| M4.3 | mac-lab | `worker configure --site mac-lab …`, owner-run pairing (README.md §4), `doctor --worker-only`, `scripts/macos-service.sh install --worker-only`. | G2, M4.1 | worker visible in `worker status --fleet` on Contabo |
| C5 | fedora-lab | **WAN-friendly evidence:** WebP step screenshots (< 80 KB typical) next to PNG where the oracles need lossless images; videos uploaded only for failed or requested runs. A/B the size and any oracle change before switching. | G0 | merged with measured sizes |
| M4.4 | mac-lab | Android on `qa-clone`: `flutter-build` (dev flavor, `TA_ORIGIN=https://localhost:9443`) on the Mac, install on a granted physical phone, `mobile-flow` + `mobile-explore`. Also close the open M9 physical-phone proofs (ADB socket transport, keyboard inset, Flutter locator cache, mobile clean-room gate). | M4.2, M4.3, F3.1, C2 | a job created on Contabo is routed to `mac-lab` and passes |
| M4.5 | mac-lab | iOS: once OD-3 is answered, `worker configure --ios-bundle-id …`, `scripts/ios-local-build.ts` (simulator), `scripts/ios-build-verify.ts`. | M4.1, OD-3 | verified local-mac build manifest |
| C6 | mac-lab | **iOS driver** (simulator first, then physical): a design note, then `packages/worker/src/ios/**` with the same safety model as `DeviceBroker` (bundle allowlist, per-device grant, foreground check). Engine/contract changes go to `fedora-lab` as cross-path PRs. | M4.5 | one `mobile-flow`-equivalent iOS run on `qa-clone` |
| M4.6 | mac-lab | Retire the temporary Codemagic helper (`scripts/ios-codemagic.mjs`, `providers/codemagic`) per `docs/PLAN.md` §5, once M4.5 passes. | M4.5 | removal PR merged |

**G4 passes when:** an Android job created on the Contabo dashboard ran on a physical phone at `mac-lab`
against `qa-clone` and passed, and the open M9 physical-phone proofs are recorded. **G4b** passes with M4.5 + C6.

## W5 — Telemetry (Sentry + Grafana, with clean lanes)

| ID | Site | Task | Depends on | Done when |
|---|---|---|---|---|
| F5.1 | fedora-lab | Terraform in `infra/fleet/gcp/terraform/obs/`: budget alert first (D-10: alerts at 50/90/100% of $120/month, informational), then the telemetry VM at the blueprint spec (D-14) (no public IP except for public ingest after OD-4), disk, firewall, Tailscale enrollment with an ephemeral auth key the owner supplies. `terraform plan` in the PR; `apply` only after the owner says yes. | G1 | VM up and tagged `tag:gcp-obs`; projected monthly cost recorded |
| O5.1 | owner | Pre-flight for `gcp-obs` (README.md §3). | F5.1 | agent session starts |
| T5.1 | gcp-obs | Sentry self-hosted (pinned release), Grafana, Loki, Prometheus or VictoriaMetrics, all as code in `infra/fleet/gcp-obs/`. Admin UIs tailnet-only. Retention 14 days. Sentry environments and Relay rules from CONTRACTS.md §7. | O5.1 | services healthy; configs in git |
| K5.1 / M5.1 | contabo, mac-lab | Shippers (OTel Collector or Grafana Alloy; check current docs, Promtail is believed end-of-life): host and container metrics, TestingAgent metrics, `qa-clone` logs. Staging **logs** are Class 1: ship them only to Loki with `env_lane=staging_live`; no agent reads them. Bounded buffer, drop when `gcp-obs` is down. | T5.1 | data visible in Grafana |
| F5.2 | fedora-lab | NepoLive tagging patches (server middleware for `traffic_source`/`env_lane`/`ta_run_id`; Flutter Sentry environment per flavor) on local `testingagent/phase-b-<topic>` branches, logged in `docs/NEPOLIVE_CHANGES.md`. Deployed to `qa-clone` by `contabo`; to staging only per OD-5. | G3 | patches logged; `qa-clone` events tagged |
| C7 | fedora-lab | Signed Sentry webhook route (`ta-webhook`, deduplicated by issue fingerprint) and read-only telemetry tools for `diagnose` (`get_sentry_issue`, `query_loki_logs`, `query_prom_metrics`), each marked Class 1 when it touches `staging-live`. | C3, T5.1 | merged; tests prove a Class 1 tool call refuses free models |
| T5.2 | gcp-obs | SaaS-exit runbook in `infra/fleet/gcp-obs/EXIT.md` (DSN swap, OTLP exporter swap, dashboard re-import), written and reviewed; rehearsed in W9. | T5.1 | merged |

**G5 passes when:** a synthetic error from `qa-clone` appears in Sentry `staging-qa` with all three tags,
host metrics from Contabo and the Mac appear in Grafana, and stopping `gcp-obs` for 10 minutes causes no
error in staging or `qa-clone` and the shippers recover by themselves.

## W6 — Developer loop (T3 → TestingAgent)

| ID | Site | Task | Depends on | Done when |
|---|---|---|---|---|
| K6.1 | contabo | **Dropped (D-16, 2026-11-28).** Was: Zone B isolation (T3 as an unprivileged user with no `sudo`, no container socket and network rules, with denial proofs). The owner decided: "Keep t3 access, no restriction." | — | dropped |
| K6.2 | contabo | Issue `developer` tokens (C1), install them for T3 as files the developers' agent can use but not print, register the standalone MCP client in T3 (how T3 registers MCP servers is found in K0.1). The token limits what T3 may ask TestingAgent to do; it is not a barrier against a T3 user, who can become root on the host (D-16). | G2, C1 | T3 calls `ta_get_open_bugs` successfully |
| C8 | fedora-lab + contabo | **Verify a branch on `qa-clone`:** `ta_verify_change` with a NepoLive branch SHA → a reviewed rebuild script (`targets/nepolive/qa-clone/rebuild.sh <service> <sha>`, by `contabo`) under the exclusive `fixture:` lease → the affected checks (Feature Map) → a verdict in T3. | K6.2, G3 | one full Loop A recorded |

**G6 passes when:** Loop A (below) ran end to end once. (The denial proofs from inside T3 went away with K6.1, D-16.)

## W7 — Live triage (Class 1 and canary on `staging-live`)

| ID | Site | Task | Depends on | Done when |
|---|---|---|---|---|
| O7.1 | owner | Answer OD-6 (canary accounts) and OD-4/OD-5 for real-tester error reports. (The Class 1 provider is decided: D-13.) | — | DECISIONS.md updated |
| F7.1 | fedora-lab | Register `staging-live` (kind `staging`, canary account refs, `requireCanaryAccounts`, ≤ 60 req/min) and the canary schedule. Class 1 routing to DeepSeek (C11). | O7.1, C3, C11 | merged |
| F7.2 | fedora-lab | Negative tests on the deployed tag: a Class 1 job with only free providers is refused; subscription CLIs are refused; credential redaction and an audit record happen for every Class 1 call; the $20 cap stops calls; every forbidden `staging-live` engine is refused at creation **and** lease. | F7.1 | evidence recorded |
| K7.1 | contabo | Run the canary schedule against `staging-live` for 48 hours; compare staging health with the baseline. | F7.2 | no measurable impact |
| C9 | fedora-lab | Loop B wiring: Sentry webhook → Class 1 `diagnose` → clean-room repro on `qa-clone` (Class 0) → confirmed card for T3. | C7, F7.1 | one full Loop B recorded |

**G7 passes when:** Loop B ran end to end once, F7.2 negative tests passed, and audit shows zero Class 1
payloads sent to any model other than DeepSeek.

## W8 — Realistic load (`qa-clone` only)

| ID | Site | Task | Depends on | Done when |
|---|---|---|---|---|
| F8.1 | fedora-lab | k6 cohort scenarios in `targets/nepolive/load/` (60% reels/WebSocket viewers, 20% shop/checkout, 15% private messaging, 5% vendor/admin; think times, token refresh, synthetic users `@sim.testingagent.invalid`, `traffic_source=gcp_load_sim`). Develop and run them first against the Fedora `local` lane at low VUs. | G3 | scenarios pass locally |
| C10 | fedora-lab | **`load` engine** (policy class destructive) + **watchdog** on the Contabo worker: hard 30-minute limit, VU cap, abort within 60 s if host CPU > 85% or available memory < 6 GiB for 30 s, or staging p95 rises above 1.5× baseline. Abort works even if the coordinator restarts. | F8.1, C3 | merged with tests |
| F8.2 | fedora-lab | Terraform for scale-to-zero runners in `infra/fleet/gcp/terraform/load/` (Spot VMs with ephemeral Tailscale keys `tag:gcp-load` are the default; check current docs before choosing Cloud Run). Created per run, destroyed after, by the `contabo` worker using a GCP service account limited to creating and deleting runner instances in one project and zone (key installed by the owner). The design note covers the dead-man switch and what happens if Contabo dies mid-run (runners stop and a GCP-side max run duration deletes them). | D-10, G1 | `plan` reviewed with projected cost; owner approved `apply` |
| K8.1 | contabo | **Abort drill first:** a small run with lowered thresholds; prove the abort fires and runners stop. Only then a stepped ramp (e.g. 50 → 200 → 500 → 1000 VUs), stopping at the first step that hurts staging. | C10, F8.2 | drill evidence; ramp scorecard |
| M8.1 | mac-lab | Paired run: a physical-phone journey + `android-profile` on `qa-clone` at the load plateau. | K8.1, G4 | frame and latency numbers in the scorecard |

**G8 passes when:** the abort drill passed, the ramp scorecard is recorded, and staging p95 stayed within
10% of baseline during every step that was kept.

## W9 — Hardening and exits

| ID | Site | Task |
|---|---|---|
| K9.1 | contabo | Encrypted off-site backups (restic to a GCS bucket created in `infra/fleet/gcp/terraform/`), with a full restore drill onto a fresh VM. |
| K9.2 | contabo + owner | OpenBao production key custody: unseal and recovery material held by the owner off-host; no unattended unseal secret on the same disk. |
| F9.1 | fedora-lab | Rebuild the restricted job image to clear the high/critical CVEs listed in `docs/PHASE2.md`. |
| T9.1 | gcp-obs | Rehearse the SaaS exit (T5.2) on `qa-clone` telemetry. |
| F9.2 | fedora-lab | Retire `docs/COLLAB.md` (M6/M7 coordination is over) and fold `docs/PHASE2.md` into this workflow. |

**G9 passes when** each task has evidence.

---

## W10 — Exploration intelligence (D-31)

Plan: `sites/fedora-lab/W10_EXPLORATION_INTELLIGENCE.md` (tasks X0.1–X8.3, appendices A–G). Scorecard, one row per
G10 bar: `W10_SCORECARD.md`. Built by `contabo` with subagents (D-25) in one continuous run; checkpoint PRs with the
scorecard replace the review stop after each milestone, for this wave only.

**D-43 (owner, 2026-12-06): "Yes use W10 on nepolive removing prev app."** W10 runs on NepoLive only. The bench fixture
app (`ta-bench-mobile`, its backend, ground truth and frozen matcher) and the direct-mode proof packets P0–P9 were
removed; the fixture results stay in the scorecard as history and no longer count for G10. Device bars now run as
coordinator jobs:
- on `staging-live` with the test accounts and the `prod_phase1` build as `com.nepolive.nepo_live.dev` (D-36, D-38),
  on the Mac emulators;
- on `qa-clone` where a bar needs Class 0 data, a clean restore (E2 replays), realism cases or a planted build.

The runner is `scripts/x10/nepolive.ts`, which runs arms and scenarios (runbook: `scripts/x10/README.md`). Campaign
bars use `scripts/w11/night.ts`. Bars that only made sense on the seeded fixture (B1, B2, M1, M2, H2) were replaced by
their closest NepoLive equivalent. Each is marked in the scorecard. Planted defects now need a NepoLive build made
through T3 Code (D-40).

| Track | Tasks | Site |
|---|---|---|
| X0 Foundations | scorecard and frozen `m9-baseline` arm; false-signal fixes; `ExploreDriver` seams; split of `explore.ts`; experiment statistics | contabo |
| X1 Measurement | `ta-gym` simulator; ~~fixture app and backend with sealed plants~~ (removed, D-43); headless runner; league table | contabo |
| X2 Routes | world graph across runs; return by recipe; route unlockers; campaign engine; throughput | contabo |
| X3 Reward | reward ledger v2; missing signals; ranking levels L0–L4; hypotheses; Intelligence Index | contabo |
| X4 Bugs | evidence ladder and rank score; twelve check families; release parity | contabo |
| X5 Multi-device | scenario contract; `mobile-scenario` engine and N-device lease; cross-device checks; NepoLive scenarios | contabo |
| X6 Human | human input on every driver; human model v1; realism catalogue; recorder; realism levels | contabo |
| X7 Tuning | tuning loop v3; parameter registry; dashboard and digest | contabo |
| X8 Close-out | ~~proof packets P0–P9~~ (removed, D-43); NepoLive bar runs as coordinator jobs (`scripts/x10/nepolive.ts`, `scripts/w11/night.ts`); docs and release tag | contabo, mac-lab |

**G10 passes when** every bar in `W10_SCORECARD.md` is `met` with NepoLive evidence, or the owner has changed it.
Only the owner changes a bar. The D-43 replacements are open to the owner's review.

## W11 — Real bugs from the real staging server (D-36)

Goal: a continuous, overnight, multi-device run of the real app (`.stg` build) against the real staging server,
with human-like input, that files real NepoLive bugs every night, each reproduced from a clean start. W10's
harness and checks are reused; W10's unmeasured parts (ranking levels, tuning loop, Intelligence Index) stay off.
Rules: one piece at a time, each merged only with a before/after number from a device or the staging lane; other
agents' runs are never interrupted; their findings are inputs.

| ID | Task | Site | Done when |
|---|---|---|---|
| Y0.1 | Test accounts on staging (OD-16) registered as `staging-live` canary refs; staging health guard every 15 min with automatic stop. | contabo | guard stops a dry-run job on a simulated slowdown |
| Y0.2 | Coordinator runtime upgraded from `167df80` to master; Mac worker paired; jobs reach the Mac with no session open. | contabo, mac-lab | one job queued on Contabo finishes on a Mac AVD unattended |
| Y0.3 | `.stg` APK built on the Mac from the NepoLive source of record (no source change), installed on 2–3 AVDs. | mac-lab | app signs in to staging with a test account on every AVD |
| Y1.1 | Overnight campaign engine: rotate accounts × feature areas × personas over all AVDs, human mode, 8 h; resume after any crash. | contabo | 3 nights in a row with ≥ 90% of slots finished or blocked with a named class |
| Y1.2 | Reach: in-app input with frame settle (no fixed sleeps), argument routes, return-by-recipe and route unlocker wired. | contabo | routes per 10-min slot ≥ 3× the M9 baseline on staging, 5 seeds |
| Y2.1 | Bug pipeline: every finding replayed 3 of 3 from a clean start, de-duplicated, ranked, with video/screens and steps; daily digest to the owner. | contabo | digest delivered 3 mornings in a row |
| Y2.2 | Oracles on staging: business-rule properties, role × operation × ownership matrix, wallet/stock audit between test accounts, session/token lifecycle, WebSocket message authorization. | contabo | each oracle has a planted-defect score on `qa-clone` and 0 false alarms on 3 staging nights |
| Y3.1 | Multi-device scenarios on real staging: chat delivery, follow counts, gifts and wallet, live room join/leave, cart and last item. | contabo, mac-lab | each passes or fails 3 of 3 on two AVDs |
| Y3.2 | Realistic disturbances: Nepali and hostile text, network shaping, rotation, background/foreground, permission revoke, kill mid-write. | contabo | each case fired ≥ 20 times on staging with its outcome recorded |
| Y4.1 | Observability: staging error and log signals joined to each finding (Sentry/Loki per W5), so a backend 500 links to the tap that caused it. | contabo, gcp-obs | ≥ 50% of server-side findings carry the server error |
| Y4.2 | Model use: free models first; Claude (owner sign-in) when a free model is limited; cheaper Claude models for bulk triage, the top model only for planning and hard cases. | contabo | per-night token and model log in the digest |

**G11 passes when** (owner may change any bar): 1) the campaign runs 7 nights unattended; 2) ≥ 100 distinct NepoLive
bugs at E2 (3 of 3 clean replays) reported, with the owner's triage of a 30-bug sample showing ≥ 70% real;
3) routes per slot ≥ 3× baseline; 4) 7 of the 10 known bugs re-detected; 5) no staging health stop caused by
TestingAgent after the first week.

---

## The three loops (what "done" looks like)

**Loop A — developer inner loop (W6).** A developer works in T3 on `code.nepolive.com` and pushes a branch
SHA → T3 calls `ta_verify_change` with its `developer` token → the coordinator rebuilds the affected
`qa-clone` service at that SHA (exclusive fixture lease) → web/API checks run on the Contabo worker, mobile
checks are routed to `mac-lab` → screenshots, verdict and replay link go back to T3.

**Loop B — live triage (W7).** A real tester hits a crash on `staging-live` → Sentry records it with
`traffic_source=real_testflight` → the signed webhook reaches the coordinator (deduplicated) → a Class 1
`diagnose` job (DeepSeek only, credentials redacted, D-13) cites `file:line` → a Class 0 clean-room repro runs on
`qa-clone` (and the Mac for mobile) → a confirmed card appears on the Kanban board for T3 to fix.

**Loop C — load plus mobile UX (W8).** `qa-clone` is restored to a clean fixture → runners ramp realistic
cohorts tagged `gcp_load_sim` → at the plateau the Mac runs a phone journey with profiling → the watchdog
protects staging throughout → k6, Grafana p95 and mobile frame numbers land in TestingAgent benchmarks →
runners are destroyed.
