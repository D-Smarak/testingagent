# Owner decision register

Only the owner decides these. Agents read this file at every session start. When the owner answers an open
decision, `fedora-lab` moves it to **Decided** in a PR, with the date and the exact wording. Until then,
every agent uses the **safe default** and works on the tasks the decision does not block.

**Standing principle (D-12):** every site has its own agent. It finds out what it needs on its own machine
and fills gaps itself. It asks the owner only for secrets, money, and the decisions listed here, and only
when the task that needs them is next.

## Decided

| # | Date | Decision |
|---|---|---|
| D-1 | 2026-11-27 | GitHub `origin` is the hub. `master` is the integration and default branch. Site agents push only `fleet/<site>/…` branches and open PRs. ~~Only the owner merges.~~ (Merging changed by D-20.) This replaces "no remote pushes" for this repository only. NepoLive repositories are still never pushed. |
| D-2 | 2026-11-27 | Fleet infrastructure-as-code lives in this repository (`infra/fleet/`, `infra/linux/`, and `targets/nepolive/{qa-clone,staging,load}/`). NepoLive repositories stay read-only inputs. |
| D-3 | 2026-11-27 | Contabo (staging, T3 and the owner's other services) and the Tailscale tailnet exist. The Mac mini is on site. The GCP project with billing exists and is **empty** (no resources, confirmed 2026-11-28). |
| D-4 | 2026-11-27 | The Contabo agent has **full autonomy**: `sudo`, no per-change approval, report afterwards. It is still bound by the never-list, the change protocol and the maintenance window (PROTOCOL.md §7–§9). |
| D-5 | 2026-11-21 | `codex:gpt-6-luna` through the owner's Codex sign-in (sandboxed) is approved for `verification` and `exploration`. Class 0 only (CONTRACTS.md §6). |
| D-6 | 2026-11-21 | App-side NepoLive changes are allowed only on local TestingAgent branches, logged in `docs/NEPOLIVE_CHANGES.md`, never pushed. Phase B uses the branch prefix `testingagent/phase-b-<topic>`. |
| D-7 | 2026-11-21 | Capability over lean resource budgets: do not reject a useful tool for RAM or disk reasons. Safety gates and the admission gate still apply. |
| D-8 | 2026-11-28 | **Maintenance window: mornings, 06:00–09:00 Asia/Kathmandu.** The Contabo agent tells the owner before the first change that uses it. |
| D-9 | 2026-11-28 | The **Contabo agent prepares the synthetic `qa-clone` configuration itself** (why: CONTRACTS.md §3). It takes variable **names** from NepoLive code and compose files (never from any `.env*` file), generates random values for internal services (database, Redis, MinIO, Django secret), points email at Mailpit, and leaves every third-party provider (SMS, push, payments, streaming, OAuth) empty or inert. The file is mode 0600, owned by `ta-svc`, and never printed. |
| D-10 | 2026-11-28 | **GCP spending: $120 per month is an alert threshold, not a design limit** (owner: "ignore the budget"). A budget alert at 50%, 90% and 100% of $120 exists before the first resource is created, so the owner sees spend; nothing is shut down or downsized because of it. |
| D-11 | 2026-11-28 | Device-specific details (iOS bundle IDs, signing and build details) and the **DeepSeek API key** are given by the owner during that machine's setup, when its agent asks. No agent asks for them earlier. |
| D-12 | 2026-11-28 | Standing principle above: site agents fill gaps themselves; they ask only for secrets, money and listed decisions. |
| D-13 | 2026-11-28 | **DeepSeek is the model provider for Class 0 and Class 1** (owner chose "real data as is", knowing DeepSeek's public API is not zero-data-retention). Class 1 data goes to DeepSeek **without personal-data redaction**. Still always applied: credential/token/key redaction (the AGENTS.md "no secrets in prompts" rule), the untrusted-evidence wrapping, and an audit record of every Class 1 call. Free pools and subscription CLIs remain **refused** for Class 1. The agents themselves still never read Class 1 data (PROTOCOL.md §6). **Cap: $20 per month** for all DeepSeek calls; the gateway stops at the cap and only the owner raises it. |
| D-14 | 2026-11-28 | **Telemetry follows the blueprint spec:** self-hosted Sentry + Grafana, Loki and Prometheus/VictoriaMetrics on one dedicated, on-demand GCP VM (8 vCPU / 32 GB / ≥ 200 GB SSD, e.g. `e2-standard-8`). Region: the lowest measured latency from Contabo (K0.2); `fedora-lab` records the choice. **Recorded 2026-11-28: `asia-south1` (Mumbai),** 2.8 ms median from Contabo; the next best was `asia-south2` at 25.8 ms and Europe was about 250 ms (`sites/contabo/SITE_REPORT.md`, "GCP latency"). |
| D-15 | 2026-11-28 | **The `mac-lab` agent and fleet worker run in the existing macOS account `glonepa`** (an admin account that also holds the owner's other work), not in a dedicated non-admin user. Owner's words to the `mac-lab` agent: "Keep glonepa". This is an exception for this Mac to README.md §3.3. How the agent applies it (its own proposal, in the M0.1 handoff): it touches only TestingAgent's own files there (the checkout, `.tools/`, `.state/`, its launchd agents, the AVDs and Simulators it creates) and never `~/work` or the owner's other files; `sudo` steps still go to the owner as exact command lists; worker secrets stay in the checkout's `.secrets/` (mode 0600). |
| D-16 | 2026-11-28 | **T3 Code stays as it is: no isolation.** Owner's words to the `contabo` agent: "Keep t3 access, no restriction." T3 keeps running as `nepolive`, the staging account, with `sudo`, the Docker socket and access to the staging datastores. Task K6.1 is dropped and gate G6 no longer asks for denial proofs. Consequence, written down with the decision: a T3 user can become root on the host and so can read or change everything TestingAgent keeps under `ta-svc` (CONTRACTS.md §2); the `developer` token role limits a token, not a T3 user. |
| D-17 | 2026-11-28 | **The staging commits that exist only on local worktree branches stay local: no push, no mirror.** Owner's words to the `contabo` agent: "no need, let it stay." The `contabo` agent's reading, which it follows at K3.1 unless the owner corrects it: it makes the read-only clones for `ta-svc` itself, from the local checkouts and worktrees on the host, at the build-context commit of each running image (CONTRACTS.md §3). |
| D-18 | 2026-11-28 | **SSH on Contabo stays as it is** (owner chose "Leave as is" for the K0.1 finding). No agent changes SSH or user accounts on that host. Port 22 is part of the known public surface (CONTRACTS.md §5). |
| D-19 | 2026-11-28 | **This repository is public, on purpose** (owner: "Public is intended"). What is already in git stays. From now on no site writes a weakness of a live host into git, a PR or a handoff; it goes to the git-ignored evidence folder and the PR only says that a finding exists and where (PROTOCOL.md §3). |
| D-20 | 2026-11-28 | **Site agents may merge.** Owner's words, asked for the merging rule: "merge with full access". The agents keep using the owner's own GitHub account on each machine; the narrower credential of README.md §3.1 step 4 is not wanted. `fedora-lab`'s reading, which every site follows unless the owner corrects it: an agent merges its own PRs into `master` when the checks in PROTOCOL.md §5 hold; a cross-path PR after the owning site agreed in the PR; a `contract` PR is merged by `fedora-lab`. Unchanged: no direct push to `master`, no force-push of shared branches, no deleting other sites' branches, NepoLive repositories are never pushed. A PR that records an owner decision quotes the owner's words. |
| D-21 | 2026-11-28 | **Mac mini hardware:** it runs **without a UPS** (accepted), and the owner attaches the 1 TB HDD later (owner chose "HDD yes, UPS no"). Until the HDD is there, cold archives stay on the SSD and the 40 GB free floor still applies. |

## Open

| # | Decision needed | Safe default until answered | Who asks, and when |
|---|---|---|---|
| OD-3 | iOS `dev`/`stg` bundle IDs, which one TestFlight uses, signing details (D-11). | iOS allowlist empty; iOS refused. | `mac-lab`, at M4.5 |
| OD-4 | Public hostname for error-report ingest from real TestFlight phones (they are not on the tailnet). | Only server and `qa-clone` telemetry, over the tailnet. | `gcp-obs`, at T5.1 |
| OD-5 | Who adopts TestingAgent-prepared NepoLive patches (telemetry tags, correlation logging) into staging, and how. | Patches stay on local `testingagent/phase-b-<topic>` branches; deployed to `qa-clone` only. | `fedora-lab`, at F5.2 |
| OD-6 | Canary accounts on `staging-live`: who creates them, how many, which roles. | No authenticated TestingAgent checks on `staging-live`. | `fedora-lab`, at F7.1 |
| OD-8 | Optional canary load (≤ 5 virtual users) on `staging-live`. | Prohibited. | nobody asks; owner may raise it |
| OD-10 | May T3 developers trigger mutating checks on `qa-clone` with their `developer` token, or only read and verify? | Read, verify and observe-class checks only. | `contabo`, at K6.2 |
