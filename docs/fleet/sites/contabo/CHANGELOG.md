# contabo changelog

Append-only. One entry per change to this live machine: date (UTC), task ID, what, why, blast radius,
rollback command, result (PROTOCOL.md §3). The entry is written before the change; the result is added after.

## 2026-11-28 — K0.1 / K0.2 — no changes made

- **What:** read-only discovery, staging health baseline, GCP latency. **No change to the host:** no package, service, container, firewall, user or configuration was touched.
- **Files created (all inside `/home/ta-agent`):** `.state/fleet/site`, `.state/fleet/session.lock` (removed at session end), raw evidence under `.state/reports/fleet/W0/K0.1/`, and the committed files of this branch.
- **Traffic sent to `staging-live`:** 12 single probes to find health URLs, then 210 baseline requests and 18 script-check requests. All unauthenticated `GET`, response bodies discarded.
  - Honest note: 30 of those went to `/api/schema/`, which turned out to cost 4–12 s of API time each. No error followed (all 200, container stayed `healthy`), but it was more load than a probe should cause. That URL is removed from the baseline script.
- **Commands run as other users (read-only):** `git rev-parse`/`status`/`log` in the deployed checkouts and reachability tests (`sudo -n true`, `test -r`, loopback TCP connects) as `nepolive`. No file content, database row or log line of staging was read.
- **Blast radius:** none. **Rollback:** nothing to roll back.
- **Result:** done. Staging baseline after discovery: 6 URLs, 0 non-2xx.

## 2026-11-28 — O0.2 — tailnet join (done by the owner, recorded here)

- **What:** the owner ran `tailscale up` and signed `gh` in for `ta-agent` (about 17:00 UTC). The agent changed nothing.
- **Why:** pre-flight (README.md §3.2). **Blast radius:** a new `tailscale0` interface and MagicDNS on the host; no tag, no `tailscale serve`, no firewall change.
- **Rollback:** `sudo tailscale down` (owner).
- **Result:** staging check at 17:01 UTC with `infra/fleet/contabo/staging-baseline.sh 1 5`: 6 URLs, 0 non-2xx, medians 41–82 ms.

## 2026-11-28 — O1.1 (part) — tailnet node renamed (done by the owner, recorded here)

- **What:** the owner renamed this node in the Tailscale admin console to `contabo`. Its tailnet DNS name is now `contabo.tail27ad8b.ts.net`. The agent changed nothing. The operating-system hostname is unchanged.
- **Why:** owner's choice, told to the agent as "new name is contabo."
- **Blast radius:** the old name `vmi3696173.tail27ad8b.ts.net` no longer resolves. Nothing used it yet: there is no `tailscale serve` configuration and no client was set up with it. CONTRACTS.md §5 still names the old one in four places (handoff to `fedora-lab`).
- **Rollback:** rename the node back in the admin console (owner).
- **Result:** 19:21 UTC: the new name resolves, the old one does not; the node still has no tag. Staging check with `infra/fleet/contabo/staging-baseline.sh 1 5`: 6 URLs, 0 non-2xx, medians 45–69 ms.

## 2026-11-28 — K2.1 — Zone C: Podman, `ta-svc`, control plane (ahead of gate G1, on the owner's word)

Written before the change. The owner put the tailnet policy (O1.1) off ("lets not hassle over there now") and, asked how far K2.1 may go without G1, chose "Full setup now".

- **What, in this order:**
  1. `apt-get install podman uidmap` with `NEEDRESTART_MODE=l` (15 new packages, 0 upgraded, 0 removed in the simulation; no service restart).
  2. Create the user `ta-svc` (own home, no `sudo`, not in the `docker` group).
  3. `scripts/linux-service.sh host-setup ta-svc`: the ceiling drop-in for its user slice (8 CPUs, 20 GiB, no swap) and linger.
  4. Runtime checkout in `ta-svc`'s home at current `master`; `bin/testingagent bootstrap`; the C4 units.
  5. `tailscale serve` on tailnet port 443 → `127.0.0.1:18401`.
- **Why:** Zone C of CONTRACTS.md §2; proof of C4.
- **Blast radius:** new packages and one new user on the staging host. Nothing of staging or T3 is edited, restarted or reconfigured; Docker is not touched. Downloads and image builds use CPU and disk for some minutes; from step 3 on they run inside the ceiling. All new listeners are on loopback; the one tailnet listener is port 443 of this node.
- **Rollback (reverse order):**
  - `sudo tailscale serve --https=443 off`
  - as `ta-svc`: `scripts/linux-service.sh uninstall`, `bin/testingagent down`
  - `sudo scripts/linux-service.sh host-remove ta-svc --disable-linger`, then `sudo userdel --remove ta-svc`
  - `sudo apt-get remove --purge podman uidmap && sudo apt-get autoremove --purge` (only the packages this entry installed; the list is in `.state/reports/fleet/W2/K2.1/`)
- **Result:**
  - Step 1, 19:31 UTC: done. 15 packages installed, 0 upgraded, 0 removed; Podman 4.9.3. `needrestart` restarted nothing and deferred the same services as before. Same 22 containers, same PIDs and start times for `docker`, `containerd`, `t3code` and `nginx`. Staging check: 6 URLs, 0 non-2xx. The package also enabled the system units `podman.socket` (active, a root-only Unix socket), `podman-restart.service` and `podman-auto-update.timer`; no rootful container exists, so they do nothing. Left as installed.
  - Step 2, 19:32 UTC: done. `ta-svc` exists, password locked, no `sudo`, groups: only its own; home mode 0700; subordinate ID ranges allocated.
  - Step 3, 19:32 UTC: done. The slice shows `cpu.max` = 8 CPUs, `memory.max` = 20 GiB, `memory.high` = 18 GiB, `memory.swap.max` = 0, `cpu.weight` = 50; linger on. Staging service PIDs unchanged after `systemctl daemon-reload`.
  - Step 4, 19:33–19:47 UTC: done. Runtime checkout `/home/ta-svc/testingagent` at `master` `7bef53f`. `bash scripts/bootstrap` took 13 minutes inside the ceiling (`bin/testingagent bootstrap` cannot run on a fresh clone: it needs `node_modules`, which the bootstrap installs). TestingAgent runs on Podman 4.9.3: six containers, every listener on `127.0.0.1`, coordinator `/health` 200, containers in their own scopes under the `ta-svc` slice. The C4 units are installed and active; the local worker is paired and sends heartbeats. `doctor` misses only the model provider credentials (the owner's step) and, in the full check, Android tools, which this server does not have.
  - Restart proof, 19:53 UTC: `scripts/linux-service.sh restart` → both units active again, `/health` 200 after about 40 s. **Defect found:** each `up` recreates all six containers (data volumes are kept). Cause: Podman 4.9.3 reports the network name where Docker reports the network ID, so Compose 5.6.1 sees every container as changed. Not fixed yet.
  - **Defect found:** `TA_PUBLIC_URL` and `TA_ALLOWED_ORIGINS` never reach the coordinator through `bin/testingagent up` (the child environment allow-list drops them). Fix: PR #17. Until it is merged and deployed, the coordinator keeps the loopback origin.
  - Step 5, 19:56 UTC: **not done.** `tailscale serve` answers "Serve is not enabled on your tailnet". Enabling it is the owner's step in the Tailscale admin console. No serve configuration exists.
  - Peak use during the bootstrap: 10.8 GiB of the 20 GiB ceiling; the CPU limit was reached in 8 scheduling periods. Staging check at 19:58 UTC: 6 URLs, 180 requests, 0 non-2xx, medians 38–48 ms, p95 64–116 ms (baseline: 42–50 ms, 74–203 ms). Same staging containers; same PIDs and start times for `docker`, `containerd`, `t3code`, `nginx`.
  - **Not proven:** the units across a reboot. A reboot stops staging (Docker `live-restore` is off), so it waits for a maintenance window the owner or the NepoLive team picks.

## 2026-11-28 — K2.2 — daily backup with restore check

- **What:** two systemd user units for `ta-svc`, `testingagent-backup.service` and `.timer` (source: `infra/fleet/contabo/`), copied to `~/.config/systemd/user/` and enabled. Daily at 21:40 UTC (03:25 Asia/Kathmandu), `bin/testingagent backup --restore-check` (local restic repository in the runtime checkout).
- **Why:** K2.2. **Blast radius:** `ta-svc` only; one `pg_dump` and a temporary restore database inside TestingAgent's own Postgres.
- **Rollback:** as `ta-svc`: `systemctl --user disable --now testingagent-backup.timer`, then remove the two unit files.
- **Result:** 19:59 UTC, by hand and once through the unit: snapshot, integrity and restore all `true`; off-site `false` (K9.1). Old snapshots are not pruned yet.

## 2026-11-29 — K2.1 — runtime to current `master`, then `tailscale serve`

Written before the change. The owner, 2026-11-29: "https has been enabled along with tunnel. […] Lets wrap up the setup asap."

- **What, in this order:**
  1. Backup with restore check through `testingagent-backup.service`.
  2. Runtime checkout in `ta-svc`'s home from `7bef53f` to `master` `167df80` (PRs #17 to #28: coordinator origins, fleet routing, metrics, log reads, crash classifier, the Mac's C6 work). No migration and no dependency change between the two commits.
  3. `scripts/linux-service.sh restart` as `ta-svc` (coordinator and local worker upgrade together, as #24 needs).
  4. `sudo tailscale serve --bg --https=443 http://127.0.0.1:18401`. Serve only: reachable from the tailnet, not from the internet. Funnel is not used.
- **Why:** the last open step of K2.1; `ta-api` and `ta-dashboard` of CONTRACTS.md §5.
- **Blast radius:** TestingAgent only. The restart recreates its six containers (known defect), about 40 s without its API. One new tailnet listener: port 443 of this node. Until a tailnet policy exists (D-24), every device on the tailnet can reach it; the API asks for a token. Nothing of staging or T3 is touched.
- **Rollback:** `sudo tailscale serve --https=443 off`; as `ta-svc`: `git -C ~/testingagent checkout 7bef53f` and `scripts/linux-service.sh restart`; data from the step 1 snapshot (`bin/testingagent restore`).
- **Result:**
  - Step 1, 07:01 UTC: backup unit succeeded; snapshot, integrity and restore `true`, off-site `false`.
  - Step 2, 07:01 UTC: runtime checkout fast-forwarded to `167df80`. Its two local edits from the bootstrap (`compose.yaml`, `tools.lock.json`) are untouched.
  - Step 3, 07:02–07:04 UTC: `scripts/linux-service.sh restart`; both units active. The coordinator image was rebuilt and all six containers were recreated (known defect); `/health` answered 200 again at 07:04. Checked on the new build: the coordinator has the tailnet origin and the allowed-origin list (#17); `/metrics` has 15 metric families (was 2 with a help line); the local worker reports `site: contabo` and its `tools`.
  - Step 4, 07:04 UTC: `tailscale serve` on, "tailnet only"; Funnel off. The node holds a certificate for its tailnet name. **Not proven from here:** a request through the tailnet name. From this host itself a connection to that name reaches staging's web server, which listens on every address, so only another tailnet node can prove it (asked of `mac-lab`).
  - Staging check at 07:10 UTC: 6 URLs, 180 requests, 0 non-2xx, medians 50–72 ms, p95 89–220 ms (baseline 42–50 ms, 74–203 ms). The medians are above the baseline; the host load at that time came mostly from staging's own processes (TestingAgent used about half a core). Same 22 staging containers; `docker`, `containerd` and `t3code` have the same start times as before.

## 2026-11-29 — K2.1 — Claude Haiku as the subscription model for `verification` and `explorer`

Written before the change. The owner, 2026-11-29: "Change the operator from codex to claude haiku for now as it is already connected here. Ask for me for keys here, i'll write in cache. Skip deepseek for now."

- **What, in this order:**
  1. `apt-get install bubblewrap` with `NEEDRESTART_MODE=l` (1 new package, 0 upgraded, 0 removed in the simulation). The worker runs a subscription CLI only inside this sandbox.
  2. If the sandbox cannot start for `ta-svc` (Ubuntu 24.04 restricts unprivileged user namespaces): one AppArmor profile for `/usr/bin/bwrap` that allows it, the same way the Podman package does for `podman`.
  3. A copy of the Claude Code program for `ta-svc` in its own `~/.local/bin` (the one on this host sits in the agent account's home, which `ta-svc` cannot read).
  4. Role models on this coordinator: `verification` and `explorer` → `claude:claude-haiku-5-5`.
  5. The owner's steps, not the agent's: the long-lived sign-in file for `ta-svc`, and the provider keys. Then the agent runs the admission probe.
- **Why:** owner's instruction (D-29). Codex is not installed on this host; Claude is.
- **Blast radius:** one package, one profile file, one file in `ta-svc`'s home, two settings in TestingAgent's own database. Nothing of staging or T3 is touched. Until the sign-in file exists and the probe has passed, a `verification` step that needs the model fails with a clear message, and exploration falls back to the gateway.
- **Rollback:** as `ta-svc`: `bin/testingagent models set verification recursive/flint-v1.0:free`; remove the `explorer` role in the dashboard settings; `rm ~/.local/bin/claude`. `sudo apparmor_parser -R /etc/apparmor.d/bwrap && sudo rm /etc/apparmor.d/bwrap` (if step 2 was needed). `sudo apt-get remove --purge bubblewrap`.
- **Result:**
  - Step 1, 07:29 UTC: done. `bubblewrap` 0.9.0 installed, 0 upgraded, 0 removed. Same 22 staging containers; `docker`, `containerd` and `t3code` have the same start times.
  - Step 2: **not done.** The sandbox does not start for `ta-svc` without the profile, as expected. This session's permission check refused the profile; it is the owner's step (STATUS.md).
  - Step 3, 07:31 UTC: done. `ta-svc` has the Claude Code program, version 2.1.332, in `~/.local/bin`, which is on the worker's `PATH`.
  - Step 4: **not done.** The coordinator checks every role against the provider catalog when one role is saved, and the default role models of this fresh install are no longer in the catalog. The roles are set after the OpenRouter key is installed and the models are probed.
  - Step 5: waits for the owner.

## 2026-11-29 — K2.1 — model providers and pools on the Contabo coordinator

The owner installed the three provider keys and the sandbox profile ("all keys are set, check and ask for reamining work immediately").

- **What:** settings in TestingAgent's own database only: role models, tier pools, the two extra free providers. No host change.
- **Why:** the default role models of a fresh install were no longer in the provider catalog, so no role could be saved; D-29, D-30.
- **Rollback:** the previous values are in `.state/model-roles.json` in the runtime checkout (roles) and in the K2.1 entry above (pools were the install defaults).
- **Result (07:50–08:05 UTC):**
  - The sandbox starts for `ta-svc` (the owner installed the AppArmor profile). OpenRouter, Google AI Studio and ExpLabs keys are present; `doctor` has no failing check.
  - **Claude Haiku is not admitted yet:** the sign-in file for `ta-svc` exists but is empty, so the probe answers "not signed in with a subscription account". The owner has to save the token again.
  - OpenRouter: 10 free models in the catalog; 7 pass the live probe (1 of 3 with an image). Golden suite: `particle-ai/particle-1` 10 of 10, `baidu/ernie-5.5-flash-preview` 9 of 10; four others did not complete.
  - Google AI Studio: enabled, free-tier attestation passed (a paid-only model is refused with 429). ExpLabs: enabled with the three model IDs recorded in `docs/RADAR.md`.
  - Roles saved: `explorer` → `claude:claude-haiku-5-5` (falls back to the gateway until the probe passes); `verification` stays on a free model until then.

## 2026-12-04 — runtime to `master` `880e891` (W10 coordinator), fixture project registered

Under D-35 (owner, 2026-12-04: "do whatever you can … without asking me"). This upgrade had been waiting on the owner since 2026-12-03.

- **What:**
  1. Staging baseline before the change, at 11:36Z.
  2. `bin/testingagent backup --restore-check`, 11:36Z: snapshot, integrity and restore `true`; off-site `false`, as before.
  3. The runtime checkout fast-forwarded from `167df80` to `880e891`. The two local edits from the bootstrap (`compose.yaml`, `tools.lock.json`) are untouched, and there is no dependency change.
  4. `scripts/linux-service.sh restart` as `ta-svc`.
  5. `bin/testingagent project add --file targets/ta-bench-mobile/project.json`.
- **Why:** the coordinator gets the W10 routes, C3 lanes and data classes (migration 0016) and C1 developer tokens (0017). This unblocks cross-worker scenarios, iOS roles, and W10 data on the dashboard.
- **Blast radius:** `ta-svc` only. The six TestingAgent containers were recreated (known Podman 4.9.3 defect), and their volumes were kept.
- **Rollback:** `git checkout 167df80` in the runtime checkout, then restore the 11:36Z snapshot. Migrations 0012–0017 are additive.
- **Result:**
  - Coordinator log: "Applied database migrations: 12, 13, 14, 15, 16, 17"; `/health` 200; restart count 0.
  - The local worker heartbeats again (11:37:45Z).
  - Staging after the change: 6 URLs, 180 requests, 0 non-2xx, medians 49–76 ms, p95 105–295 ms. That is within the baseline taken at 11:36Z (medians 55–72 ms, p95 187–375 ms).

## 2026-12-04 — K3.1 / F3.1 — `qa-clone` brought up as `ta-svc`, tailnet TCP 9443, environment registered

- **What:**
  - Built and started the `nepolive-qa` Compose project (`targets/nepolive/qa-clone/up.sh`) as `ta-svc` in rootless Podman, from source SHAs server `2127acb8421a`, chat `1434c0522397`, messaging `8d1f6d17829a`, admin `4b3a8cf6eae3` and infra `7130ed18e1c9`.
  - Added `unqualified-search-registries = ["docker.io"]` to `ta-svc`'s `~/.config/containers/registries.conf`, so the short base-image names in the NepoLive Dockerfiles resolve.
  - Installed the `ta-svc` user unit `nepolive-qa-healthcheck.service`: Podman 4.9.3 creates no healthcheck timers for containers made through its API.
  - Ran `tailscale serve --bg --tcp 9443 tcp://127.0.0.1:9443`: tailnet only, no Funnel.
  - Added environment `qa-clone` (kind `qa`, class 0, `hostSite: contabo`, TLS pin `cb8d60f1…`) to `targets/nepolive/project.json`.
- **Why:** K3.1 and F3.1. The clone is the Class 0 QA lane, so full QA no longer needs `staging-live`.
- **Bring-up fixes to the recipe:** PR #52 (CMD-SHELL checks, `$(hostname)`), #53 (healthcheck driver), #54 (messaging beat on the DatabaseScheduler) and #55 (beat check timeout of 30 s, measured at 12.7 s).
- **Blast radius:**
  - Inside the `ta-svc` cgroup ceiling of 8 CPU and 20 GiB.
  - Listeners on `127.0.0.1:9443` and `127.0.0.1:19825` only.
  - App containers have no route out; `status.sh` checks this.
  - Staging was not touched.
- **Rollback:**
  - `sudo -u ta-svc -H targets/nepolive/qa-clone/down.sh`
  - `sudo tailscale serve --tcp=9443 off`
  - `systemctl --user disable --now nepolive-qa-healthcheck.service`, as `ta-svc`
- **Result:**
  - `status.sh` reports `qa-clone: healthy`: every service ok, both ports on 127.0.0.1, TLS pin matches, no egress.
  - From the Mac over the tailnet: same pin, `/nginx-health` 200.
  - Staging baseline after: 6 URLs, 0 non-2xx.
  - **Not yet done:**
    - synthetic `qa-clone` accounts in OpenBao (the `accounts` block is empty);
    - a `fixtures.restore` script.

## 2026-12-05 — W11 — runtime to `master` `8f75774` (staging device lane), `nepolive` project registered

Under D-36 (W11) and the owner's word of 2026-12-05 in the `contabo` session: "permission granted to merge pr and run sudo commands." Agreed with the W10 session on this host before the restart (its packet ran on the Mac without the coordinator).

- **What (written before the change):**
  1. Staging reading before, 12:20Z: 6 URLs, 5 requests each, 0 non-2xx, medians 51–89 ms.
  2. `bin/testingagent backup --restore-check`.
  3. The runtime checkout fast-forwards from `dfdb76b` to `8f75774` with `git merge --ff-only --autostash origin/master`. The two local edits from the bootstrap (`compose.yaml`, `tools.lock.json`) stay; no dependency, migration or Compose change is in the range.
  4. `scripts/linux-service.sh restart` as `ta-svc`.
  5. `bin/testingagent project add --file targets/nepolive/project.json`.
- **Why:** PR #85. The coordinator must know the `androidSdk` tool requirement of `apk-import` (the uploaded build has to land on the Mac worker) and the `nepolive` project with `staging-live` as kind `staging`, before the first W11 job.
- **Blast radius:** `ta-svc` only. The six TestingAgent containers are recreated (known Podman 4.9.3 defect), volumes kept; the API is away for one to two minutes. Staging and `qa-clone` are not touched.
- **Rollback:** `git checkout dfdb76b` in the runtime checkout and `scripts/linux-service.sh restart`. The range has no migration, so no snapshot restore is needed.
- **Result:**
  - No job was queued or running. Backup 12:23Z: snapshot, integrity and restore `true`; off-site `false`, as before.
  - Fast-forward to `8f75774` with the two local edits re-applied. Restart at 12:23:38Z; `/health` answered 200 again at 12:24:42Z, so the API was away for about 50 s. Coordinator, Postgres, OpenBao and SeaweedFS were recreated; Caddy and pilot-web kept running.
  - `env list`: `nepolive` now has `staging-live` (kind `staging`, class 1, six test-account references), `qa-clone` (kind `qa`) and `local`.
  - The Contabo worker heartbeats again (12:25:17Z) and reports the tools `modelGateway` and `containerEngine`, not `androidSdk`. So it does not lease `apk-import`; that job waits for the Mac worker.
  - Staging after, 12:31Z: 6 URLs, 5 requests each, 0 non-2xx, medians 56–136 ms; the staging containers' start times are unchanged.
  - **Not yet done:** the Mac worker moves to `23fd5e7` (PR #87, worker-side staging rules) after the W10 packet that runs on it; the `.stg` build does not exist yet.

## 2026-12-05 — W11 — coordinator prepared for the staging test accounts

- **What:**
  1. Between 11:27Z and 11:40Z: six secrets `testingagent/targets/nepolive/test-{user1,user2,host1,host2,seller1,seller2}` written to OpenBao with `bin/testingagent secret put … --stdin`, piped from the git-ignored accounts file inside the shell. No value was printed or read by a model; `secret check` answers `exists: true` for each.
  2. `device grant` of `com.nepolive.nepo_live.stg` to one `ta-*` emulator of the Mac worker. `emulator-5554` (the W10 session's) was not touched.
  3. 12:01Z: `podman stop` of two integration-test containers of user `ta-agent` (`ta-it-postgres`, `ta-it-seaweed`), left running since 2026-12-03. The session that had started them confirmed they were unused.
- **Why:** W11 Y0.1 (test accounts for `staging-live`), and host load: the server ran at a load of 14 to 18 on 12 CPUs while several sessions ran test suites, and staging medians rose to 178–262 ms on two URLs at 11:43Z. From then on every suite on this host runs as `nice -n 15 taskset -c 0-3`, one at a time.
- **Blast radius:** TestingAgent only. Staging was only read, with the baseline script.
- **Rollback:** delete the six secrets in OpenBao; `device revoke`; `podman start ta-it-postgres ta-it-seaweed` (containers and volumes were kept).
- **Result:** load 6 to 10 since 12:00Z; staging medians 38–141 ms in every reading since 11:46Z, 0 non-2xx.

## 2026-12-05 — W11 — runtime to `master` `31d50bc` (D-38 build), build imported, capacity record started

Recorded after the fact; each step was TestingAgent-only and agreed by message with the other two `contabo` sessions.

- **What:**
  1. 13:28Z: the runtime checkout fast-forwarded from `8f75774` to `31d50bc` (PR #92: flavor `prod_phase1` under the `.dev` package on the staging target, D-38). Only the Contabo worker unit was restarted; the stack and the coordinator image were not touched, because the range changed no coordinator code.
  2. `bin/testingagent project add --file targets/nepolive/project.json` again, so the coordinator knows the new flavor.
  3. `device grant` of `com.nepolive.nepo_live.dev` to the same `ta-*` emulator of the Mac worker that holds the `.stg` grant.
  4. `bin/testingagent build upload` of the `prod_phase1` build for `staging-live`. The file bundles the app's configuration, so it was kept at mode 600 under the git-ignored `.state/` of `ta-svc` and never printed or copied elsewhere.
  5. 13:47Z: a staging capacity record under D-39, one row every 15 minutes: six medians, failed requests, requests on the web server, device jobs running, host load. It only reads staging (the baseline URLs and the web server's log, counts only) and stops nothing by itself at night; it reports a real failure (CONTRACTS.md §4) to the session that runs the night.
- **Why:** D-38 (the owner: test the `prod_phase1` build against the staging server) and D-39 (record latency against the number of running device jobs).
- **Blast radius:** TestingAgent only. Staging was only read.
- **Rollback:** `git checkout 8f75774` in the runtime checkout and restart the worker unit; `device revoke`; the imported build stays in the coordinator's store until deleted there.
- **Result:**
  - Import job `83efcbd8-55e4-44a1-8783-004cc5e92eab` passed on the Mac worker at 13:56:11Z: package `com.nepolive.nepo_live.dev`, flavor `prod_phase1`, environment kind `staging`. The download from the coordinator to the Mac took 26.6 of the 30 minutes allowed; the coordinator was not the limit (its CPU stayed under 2%).
  - The Contabo copy of the build was deleted at 15:22:55Z, after the import had passed.
  - Staging 13:47Z–15:18Z, seven readings with no device job running: medians 36–136 ms, 0 failed requests.

## 2026-12-05 — W11 — runtime to `master` `f688e8a` with a rebuilt coordinator image (run pictures, exploration memory, self-care)

Under D-36 and D-39. Agreed by message with the other two `contabo` sessions: the restart happens before the night campaign starts, with no job open.

- **What (written before the change):**
  1. Staging reading before.
  2. Check that no job is queued or running.
  3. `bin/testingagent backup --restore-check`.
  4. The runtime checkout fast-forwards from `31d50bc` to current `master` with `git merge --ff-only --autostash origin/master`. The range has no dependency, Compose or migration change.
  5. `scripts/linux-service.sh restart` as `ta-svc`, which rebuilds the coordinator image; then restart the Contabo worker unit.
  6. Check `/health`, the new code in the running coordinator, and both workers' heartbeats.
- **Why:** the coordinator image is still the one built from `8f75774`. The restart carries PR #94 (the run page shows every uploaded picture and file), PR #95 (exploration memory between runs, a new worker endpoint), PR #96 (engine `log-correlate`) and PR #97 (self-care; its new error class `host-disk-low` must be known to the coordinator before a worker reports it).
- **Blast radius:** `ta-svc` only. The TestingAgent containers are recreated, volumes kept; the API is away for one to two minutes. Staging and `qa-clone` are not touched.
- **Rollback:** `git checkout 31d50bc` in the runtime checkout and `scripts/linux-service.sh restart`. No migration in the range, so no snapshot restore is needed.
- **Result:**
  - 15:40Z: no job was queued, leased or running. Staging before: 6 URLs, 5 requests each, 0 non-2xx, medians 46–81 ms. Backup 15:41Z: snapshot, integrity and restore `true`; off-site `false`, as before.
  - Fast-forward from `31d50bc` to `f688e8a` (PR #97, merged 15:40:17Z) with the two local edits re-applied. Restart at 15:41:29Z.
  - The restart recreated the coordinator twice: at 15:41:53Z with the old image, and at 15:43:29Z with the image built at 15:43:16Z. The API was away for under 30 s each time and `/health` answers 200 since 15:43:36Z. So a restart with an image rebuild needs about three minutes with no job open. The restart of 12:23Z must have done the same; only its first return was recorded then.
  - Verified at 15:48Z: the served dashboard bundle contains the run-pictures section; the exploration-memory route, `log-correlate` and `host-disk-low` are in the running container; all six TestingAgent containers are up and Postgres is healthy; both workers heartbeat (15:48:25Z), the Mac worker reports `androidSdk`, and two `ta-*` emulators are connected.
  - Staging after, 15:48Z: 6 URLs, 5 requests each, 0 non-2xx, medians 42–62 ms; the staging containers' uptimes are unchanged.
  - `log-correlate` does nothing on `staging-live` as registered: that environment declares no container logs and no host site, so no such job is queued. Turning it on needs a way for `ta-svc` to read the staging container logs on this host; that is the owner's decision and was not granted.
  - **Not in the image:** `606394f` (PR #98, merged after the restart began: worker-side explorer changes and a small change in the exploration-memory contract). The Mac worker runs it. The session that runs the night read the diff: the coordinator on `f688e8a` still merges and stores the memory. It goes into the image at the next gap of the night run.

## 2026-12-05 — W11 — second image rebuild: sign-in steps for the staging build, `project add`

Under D-36 and D-38. Agreed by message with the session that runs the night: no job is open, the campaign has not started.

- **What (written before the change):**
  1. Check that no job is queued, leased or running; staging reading before; `bin/testingagent backup --restore-check`.
  2. The runtime checkout fast-forwards from `f688e8a` to the merge commit of PR #100 (it also brings PR #98). Changed before the restart: the target became `ba2f9de`, the merge commit of PR #101, which fixes three more sign-in defects the second proof job showed.
  3. `scripts/linux-service.sh restart` as `ta-svc` (image rebuild; the coordinator is recreated twice, about three minutes in all).
  4. `bin/testingagent project add --file targets/nepolive/project.json`.
- **Why:** the first two proof jobs on `staging-live` could not sign in: the build's sign-in form exposes two text fields without any label. PR #100 lets a manifest sign-in step choose its field by position while the form's "Sign In" control is on screen. The coordinator validates the project file with a strict schema, so the image built from `f688e8a` would reject the two new step fields; it has to be rebuilt before `project add`.
- **Blast radius:** `ta-svc` only; the API is away twice for under 30 s. Staging and `qa-clone` are not touched.
- **Rollback:** `git checkout f688e8a` in the runtime checkout, `scripts/linux-service.sh restart`, and `project add` with the file of that commit. No migration in the range.
- **Result:**
  - 16:08Z: no job was queued, leased or running. Staging before: 6 URLs, 5 requests each, 0 non-2xx, medians 36–42 ms. Backup 16:09Z: snapshot, integrity and restore `true`; off-site `false`, as before.
  - Fast-forward from `f688e8a` to `ba2f9de` (PRs #98, #100, #101) with the two local edits re-applied. Restart at 16:09:28Z. The coordinator was recreated twice again; the image was built at 16:11:19Z and `/health` answers with the new code since 16:11:36Z.
  - `project add` at 16:11:54Z. Read back from the database: the staging target's sign-in steps carry `index` and `whenVisible`, and its deny pattern has the new signed-out entry points.
  - Both workers heartbeat (16:11:52Z and 16:12:01Z); two `ta-*` emulators are connected. Staging after, 16:12Z: medians 41–59 ms, 0 non-2xx; the staging containers' uptimes are unchanged.
  - The second proof job (15:49Z–16:00Z, before this change) could not sign in. The staging web server's log for that window shows no sign-in, guest or registration call at all, so the explorer's taps on the signed-out screens created nothing on staging.

## 2026-12-05 — W11 — second build imported: the same code with the TestingAgent bridge

Under D-36 and D-38. Agreed by message with the session that runs the night. TestingAgent only: one file in `ta-svc`'s runtime checkout and one upload into the coordinator's store. No restart, no change to the image, nothing on staging touched. This entry was written after the upload, not before it.

- **What:**
  1. The session that owns the Mac copied the build to the runtime checkout (owner `ta-svc`, mode 600). I checked owner, mode, size (638583245 bytes) and sha256 against the values that session sent, and that no job was open.
  2. `bin/testingagent build upload <file> --project nepolive --environment staging-live --wait`, as `ta-svc`.
  3. Delete the Contabo copy after the import passed.
- **Why:** the third proof job (16:13Z–16:24Z) showed that the explorer is nearly blind on the first build: every route read `/unknown`, and on screens that play video the UI dump waited for an idle state that never came. The job was reported `blocked` ("sign-in failed") although the staging web server had answered its sign-in call with 200 and served a signed-in session. The second build is the same `prod_phase1` code under package `com.nepolive.nepo_live.dev` plus the TestingAgent bridge, which reports routes and controls from inside the app (local NepoLive commit `2e459adc`, never pushed; `docs/NEPOLIVE_CHANGES.md` §3). The wrong verdict itself is fixed in PR #107.
- **Blast radius:** the coordinator's store grows by 638 MB. While the Mac worker downloads the build its heavy lane is busy, so no device job runs there.
- **Rollback:** the first build stays in the store; a run can name its import job (`83efcbd8-…`) again.
- **Result:**
  - Upload started 16:40:30Z. Import job `cab68230-527a-44bf-a652-e84cf8ad3571` ran on the Mac worker from 16:41:01Z and passed at 16:57:42Z: package `com.nepolive.nepo_live.dev` 2.0.0, flavor `prod_phase1`, environment kind `staging`, the same sha256 as the file. The download took 16.7 minutes, against 26.6 for the first build of the same size; the cause of the slow path is not found. PR #109 raised the worker's download bound from 30 to 90 minutes before this import.
  - The import's result has no field for the bridge, so the import does not prove that the bridge works. That is for the first device job on this build to show.
  - The Contabo copy was deleted at 16:58:03Z; no APK file is left in the runtime checkout.
  - The runtime checkout and the coordinator image stay on `ba2f9de`. PRs #107 and #109 change only worker code that runs on the Mac worker (on `a860f3a` since 16:39:48Z).
  - Staging, 16:50Z reading of the capacity record (during the import, no device job): 6 URLs, 0 non-2xx, medians 40–120 ms.

## 2026-12-05 — W11 — runtime checkout forward after the first three slots (no image rebuild), `project add`

Under D-36 and D-38. Agreed by message with the session that runs the night: the campaign is not running, no job is open.

- **What (written before the change):**
  1. Check that no job is queued, leased or running; staging reading before.
  2. The runtime checkout fast-forwards from `ba2f9de` to the merge commit of PR #111 (it also brings PRs #107, #109 and #110), with the two local edits re-applied.
  3. `bin/testingagent project add --file targets/nepolive/project.json`, then read the stored deny pattern back from the database.
  4. Restart the worker unit only (`systemctl --user restart testingagent-worker.service` as `ta-svc`), so that the Contabo worker runs the code of its checkout. The stack unit is not restarted and the coordinator image stays the one built from `ba2f9de`.
- **Why:** the first part of the night campaign (17:08Z–19:00Z, six jobs) showed three things to change before it goes on. PR #110 and PR #111 add labels to the staging target's deny pattern (a tap on a person's row in a followers list sent a follow call). PR #111 also stops the app after a staging job (left open on the video feed it went on calling the staging server, above the rate limit of CONTRACTS.md §4 in some minutes) and makes the night script wait out a slot in which every job was refused (the Mac's disk floor had refused 22 jobs in 25 minutes). The night script runs from this checkout, and the deny pattern is read from the project stored in the coordinator.
- **No rebuild needed:** the range changes worker code, the night script and one string in the project file; nothing in the coordinator, the contracts' schemas or the migrations.
- **Blast radius:** `ta-svc` only. The Contabo worker is away for a few seconds; the coordinator API stays up. Staging and `qa-clone` are not touched.
- **Rollback:** `git checkout ba2f9de` in the runtime checkout, `project add` with the file of that commit, restart the worker unit.
- **Result:**
  - 20:37Z: no job was queued, leased or running. Staging before: 6 URLs, 5 requests each, 0 failed, medians 36–50 ms.
  - PR #111 was merged at 20:36:53Z (`6cddc11`). Fast-forward of the runtime checkout from `ba2f9de` to `6cddc11` at 20:37:25Z with the two local edits re-applied (PRs #103 to #105 and #107 to #111; the range also brings the host helper's two files into the checkout, which installs nothing).
  - `project add` at 20:37:40Z, exit 0. Read back from the database: the staging target's deny pattern has 882 characters and ends with the entries of PR #111, the same as the file on `master`.
  - Worker unit restarted at 20:37:49Z; the Contabo worker heartbeats again (20:38:12Z), the Mac worker heartbeats (20:37:51Z). The stack unit was not restarted; `/health` answers 200.
  - Staging after, 20:38Z: 0 failed, medians 44–59 ms.
  - **Not in the image:** everything after `ba2f9de`. That is correct for this range (no coordinator, schema or migration change). PR #106 (container logs for `staging-live`) is not merged; it needs the owner's word on the exact helper rule, the helper's install and then an image rebuild.
  - **Repeated for PR #112 at 20:42Z** (on staging only the sign-in steps type into e-mail and password fields; "1 Follower" matched). This line was written after that second move, not before it; the steps and the rollback are the same. PR #112 merged at 20:42:06Z (`1a8c23c`); runtime checkout `6cddc11` to `1a8c23c` at 20:42:11Z; `project add` exit 0 at 20:42:15Z, stored pattern read back (883 characters); worker unit restarted at 20:42:15Z. No job was open.

## 2026-12-05 — W11 — campaign paused after a second follow; runtime checkout to the three fixes, `project add`

Under D-36 and D-38. Agreed by message with the session that runs the night: the campaign is stopped, no job is open.

- **What (written before the change):**
  1. Check that no job is queued, leased or running; staging reading before.
  2. The runtime checkout fast-forwards from `d3738f4` to the merge commit of PR #117 (`cdffbd9`; it also brings PRs #115, #116 and #118), with the two local edits re-applied.
  3. `bin/testingagent project add --file targets/nepolive/project.json`, then read the stored deny pattern back from the database.
  4. Restart the worker unit only (`systemctl --user restart testingagent-worker.service` as `ta-svc`). The stack unit is not restarted; the coordinator image stays the one built from `ba2f9de`.
- **Why:** at 21:37:49Z the staging server answered a follow call for an account that is not a test account, the second of the night; at 21:41:21Z a bookmark of a reel. The session that runs the night stopped the campaign at 21:41:45Z. Cause from its trace: in `human` input mode a tap is not sent to the centre of the chosen control, and the touch landed on the Follow control beside a creator's name. The fixes: PR #117 (on staging a tap and the focusing tap of a `type` step go to the exact centre, a tap is skipped when a control that is never tapped there would take the touch, a double tap is refused, the app is stopped after a cancelled job too), PR #116 (the deny pattern is tested against every text of a control, in full, with identifier shapes split into words), PR #118 (the pattern names a bookmark and a repost).
- **No rebuild needed:** worker code and one string in the project file; nothing in the coordinator, the contracts' schemas or the migrations. The Mac worker takes the same commit before the campaign goes on (the other session's step).
- **Blast radius:** `ta-svc` only. The Contabo worker is away for a few seconds; the coordinator API stays up. Staging and `qa-clone` are not touched.
- **Rollback:** `git checkout d3738f4` in the runtime checkout, `project add` with the file of that commit, restart the worker unit.
- **Result:**
  - 22:02Z: no job was queued, leased or running. Staging before (21:54Z): 6 URLs, 0 failed, medians 41–53 ms.
  - PR #116 merged at 21:49:45Z (`42a93f2`), PR #118 at 21:58:21Z (`93aa155`), PR #117 at 22:01:36Z (`cdffbd9`). Each ran the full suite on this host before its merge (878, 879 and 883 tests; 0 failed).
  - Fast-forward of the runtime checkout from `d3738f4` to `cdffbd9` at 22:02:25Z with the two local edits re-applied.
  - `project add` at 22:02:30Z, exit 0. Read back from the database: the staging target's deny pattern has 919 characters and ends with the entries of PR #118, the same as the file on `master`.
  - Worker unit restarted at 22:02:30Z; both units active; `/health` answers 200. The stack unit was not restarted.
  - **Not recorded before, written now:** a third move of this checkout at 20:47:56Z, from `1a8c23c` to `d3738f4` (PR #114: a control labelled only with a number is not tapped on staging), with `project add` at 20:47:59Z and no restart. No job was open. The steps and the rollback were the same as in the entry above.

## 2026-12-06 — W11 — end of the first staging night: what ran on this host and what is left

Under D-36, D-38 and D-39. No change to staging, `qa-clone` or any container; this entry records read-only work and the end state.

- **What ran on this host during the night (2026-12-05 13:47Z to 2026-12-06 00:42Z):**
  - The staging capacity record (started 13:47Z, see the entry above): one reading every 15 minutes.
  - From 20:46Z to 00:40Z a second read-only watch, every five minutes: the web server's log of the last five minutes (calls per minute, write calls by path) and the messaging service's log (conversation starts). It printed and stored counts only. It woke the lead twice: 21:31Z (143 API calls in a minute) and 21:37Z (a follow call), which led to the stop of the campaign and PRs #116 to #118.
  - Reads of the staging web server's and messaging service's logs by hand for each job's window (counts, methods, statuses and paths with every id and name masked). Tester data stays on this host (D-27); nothing of it is in git.
  - Full suite, typecheck and architecture lint for each code PR between #107 and #118, at low priority on four CPUs.
- **End state, checked 00:42Z:** runtime checkout `cdffbd9` (PR #117's merge commit) with the two local edits; coordinator image still the one built from `ba2f9de`; both units active; no job queued, leased or running; after 00:38:30Z the staging API received no call. PR #106 (container logs for `staging-live`) stays open and the host helper is not installed: the owner's OK on the exact rule is still missing.
- **Not done:** no image rebuild this night (nothing merged needed one). The second watch is stopped; its record and the capacity record are local files under `.state/reports/fleet/w11/` (git-ignored).
- **One slip, no effect outside this host:** at 22:13Z one of my log reads printed raw warning lines of the web server into my session's output instead of counting them (a wrong redirection). Nothing of it was written to a file, git or a message.

## 2026-12-06 — W11 / D-40 — staging-log helper install, PR #106, coordinator image rebuild

- **What:** install the two reviewed files from `master` (`scripts/host/ta-staging-logs` → `/usr/local/sbin/ta-staging-logs`, root 0755; `scripts/host/ta-svc-staging-logs.sudoers` → `/etc/sudoers.d/ta-svc-staging-logs`, root 0440; sha256 checked against the reviewed blobs, `visudo -c` before and after). Then merge #106, move the runtime checkout to `master`, rebuild the coordinator image while no job is open, `project add`.
- **Why:** owner's OK of 2026-12-06 (D-40 item 1). `log-correlate` on `staging-live` reads the named staging containers' logs through this helper only.
- **Blast radius:** TestingAgent only. Two new root-owned files; no staging container, config or service is touched; no staging downtime. The coordinator restart takes TestingAgent's API down for about a minute.
- **Rollback:** `sudo rm -f /etc/sudoers.d/ta-svc-staging-logs /usr/local/sbin/ta-staging-logs && sudo visudo -c`; runtime checkout back to `cdffbd9` and rebuild.
- **Result:**
  - 07:28:34Z helper installed by the reviewed script: both files root-owned (0755, 0440), hashes match the reviewed blobs, `visudo -c` passes. As `ta-svc`: sudo allows only the helper; a container not on the list and a window over two hours exit 65; any other command is refused; a five-minute window reads.
  - PR #106 merged (`f469682`) after a test merge onto master: its tests and the W11 tests 143/143, typecheck 0; the staging deny pattern of #118 is kept (919 characters).
  - 07:30:31Z runtime checkout `cdffbd9` → `f469682` (fast-forward, two local edits kept). 07:30:38Z `scripts/linux-service.sh restart` as `ta-svc`: the image was rebuilt at about 07:32:00Z and the coordinator recreated on it; `/health` 200 at 07:32:16Z. 07:32:50Z `project add` and worker unit restart; both units active. No job was open (checked 07:30:31Z).
  - 07:33Z staging check (`staging-baseline.sh 1 5`): six URLs, 0 failed, medians 37–56 ms.

## 2026-12-06 — D-41 — Codex as the run model on Contabo

- **What:** Codex CLI 0.174.0 installed for `ta-svc` (npm, in its home: `~/bin/codex`, `~/lib/node_modules/@openai/codex`; `~/.local/bin` is root-owned, so not there); the owner signed it in (device code). PR #129 (Class 1 gate admits `codex` under exact-id approval) merged; runtime checkout `75e714f`; coordinator image rebuilt by `python3 scripts/infra.py app` at 08:05Z (the stack restart alone did not rebuild it). `.state/linux-service.env` (backup `.bak-<UTC>` beside it) gains `TESTINGAGENT_CODEX_BIN` = the package's native musl binary: the `~/bin/codex` wrapper is a Node script and does not run inside the bubblewrap sandbox. Settings: roles `explorer` and `verification` = `codex:gpt-6-luna` (were `claude:claude-haiku-5-5`); `models.class1Subscription` = `codex:gpt-6-luna`, `claude:claude-haiku-5-5`. Worker unit restarted.
- **Why:** owner, D-40 and D-41 (save Claude tokens; Codex for all runs, staging included).
- **Blast radius:** TestingAgent only; coordinator away for under a minute at 08:05Z; no job was open.
- **Rollback:** `bin/testingagent models set explorer claude:claude-haiku-5-5` and the same for `verification` (as `ta-svc`); remove the env line and restart the worker.
- **Result:** live probe `codex:gpt-6-luna` in the sandbox at 08:06:04Z: subscription sign-in, structured answer, nonce, arithmetic and injection checks all pass. `/health` 200. Not yet exercised by a real job. No automatic fall-back to Haiku: if Codex fails, the rollback command switches back.


## 2026-12-07 — full off-site backup before the server is destroyed; one-command redeploy

The owner, 2026-12-07: "this server is gonna be destroyed soon, so lets back up everything … Later it should be one click to redeploy in new machine." Scope chosen by the owner: TestingAgent only. Data store: the owner's Fedora hard disk ("save in my fedora harddisk and not ssd").

- **What:** `infra/fleet/contabo/offsite-backup.sh` (new) ran once as the agent user: `bin/testingagent backup --restore-check`, export of the OpenBao and SeaweedFS volumes, then one GPG (AES-256) archive of everything that GitHub cannot rebuild. `infra/fleet/contabo/redeploy.sh` (new) rebuilds the site from that archive on a fresh Ubuntu 24.04 host. Instructions: `REDEPLOY.md`.
- **Blast radius:** read-only for the running stack: one restic snapshot, two volume exports, a temporary staging folder that was deleted. Nothing of staging or T3 was read or touched.
- **Rollback:** none needed; delete `~/offsite-backup/` once the owner has the copy.
- **Result:** 07:09Z, 2.9 GB archive; it decrypts, and its parts were listed: secrets, state, restic repository, database dump (restore check `true`), both volumes, user units, `qa-src`, Claude/Codex sign-ins and memory, and a git bundle of every local branch. **Not proven:** the redeploy on a fresh host.
