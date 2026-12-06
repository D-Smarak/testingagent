# contabo site report (updated 2026-11-28 17:05 UTC, tasks K0.1 + K0.2)

Read-only discovery. No change was made to the host. Raw evidence: `.state/reports/fleet/W0/K0.1/` (git-ignored).
IP addresses, key file names and account emails are left out on purpose (PROTOCOL.md §3).

## Urgent

1. **T3 Code is not isolated at all.** `t3code.service` runs as the user `nepolive`, which is also the account that owns and runs `staging-live`. Tested as that user, read-only:
   - passwordless `sudo` works (`/etc/sudoers.d/nepolive`: `NOPASSWD:ALL`);
   - the Docker socket is readable and writable (member of the `docker` group);
   - the staging env file `nepolive-infra/.env.dev` and the `ops/secrets` directory are readable;
   - every staging datastore port on loopback accepts a connection (Postgres, Redis, RabbitMQ + its management UI, MinIO API + console, Mailpit).

   Anything typed into T3 on `code.nepolive.com` (protected by nginx basic auth and a rate limit only) can become root on this host.

   **Owner decision, 2026-11-28: "Keep t3 access, no restriction."** T3 stays as it is and K6.1 (isolation) is not wanted. Consequence, accepted with that decision: a T3 user can also read everything TestingAgent will keep under `ta-svc` (its secrets and admin token included), so the `developer` token role limits a token, not a T3 user.
2. **SSH on the public port 22 allows root login and password authentication** (`sshd -T`: `permitrootlogin yes`, `passwordauthentication yes`). `root` has 4 authorized keys. Recommended: keys only, no root login. Not changed (not mine; owner decides).
3. **GitHub credential is wider than planned.** `gh` on this machine is signed in as the owner's own account with the `repo` and `workflow` scopes, not the limited machine account or fine-grained token of README.md §3.1 step 4. So "only the owner merges" and "never push `master`" are rules this agent follows, backed only by the branch protection on `master`. Recommended: replace it with the fine-grained token when convenient.

## Host

| Item | Value |
|---|---|
| OS / kernel | Ubuntu 24.04.5 LTS, kernel 6.8.0-147, KVM guest, uptime 33 days |
| CPU / RAM | 12 vCPU, 47 GiB RAM, **no swap** |
| Disk | one 400 GB disk; `/` 387 GB ext4, 84 GB used (22%), 304 GB free |
| Timezone | `Europe/Berlin` (the window in D-8 is Asia/Kathmandu: always convert explicitly) |
| Location | Network distance says the Mumbai area (2–4 ms to Mumbai regions of two clouds), not Europe |
| Unattended upgrades | **Enabled** (package lists + unattended-upgrade daily). Origins: Ubuntu, Ubuntu security, ESM. Docker packages come from Docker's own repository, which is **not** in the allowed origins, so the daemon is not upgraded automatically (installed 29.9.2, candidate 29.10.1). `needrestart` is installed and its config excludes `docker` from automatic restarts. `Automatic-Reboot` is not set. **A reboot is pending** (`/var/run/reboot-required`). |
| Docker | 29.9.2, overlayfs, cgroup v2 (systemd), **`live-restore=false`**: a daemon restart stops every staging container |
| Podman | **not installed**; `newuidmap` (package `uidmap`) is missing too |
| Other tools | Node 24.22.3, Python 3.12.3, `gh` 2.106.0, Tailscale 1.104.7; no `restic`/`borg`/`rclone` |

## Users

| User | UID | sudo | docker group | Notes |
|---|---|---|---|---|
| `root` | 0 | — | — | 4 authorized keys; 4 interactive sessions open during discovery |
| `ubuntu` | 1000 | `NOPASSWD:ALL` (cloud-init) + `sudo`, `adm`, `lxd` groups | no | no authorized keys; looks unused |
| `nepolive` | 1001 | `NOPASSWD:ALL` | **yes** | runs staging **and** T3; no authorized keys (reached through `root` or T3) |
| `ta-agent` | 1002 | `NOPASSWD:ALL` + `sudo` group | no | this agent; 2 authorized keys; home is mode 750 (not readable by `nepolive`) |

No `podman` or `wheel` group. No user has systemd lingering. No user crontab has entries.

## Services

Running units that matter: `docker`, `containerd`, `t3code` (T3 Code), `tailscaled`, `ssh`, `cron`, `unattended-upgrades`, `rsyslog`. There is **no host nginx**: the web front is the container `nepolive_nginx`.

Timers that matter: `certbot` (TLS renewal), `apt-daily`, `apt-daily-upgrade`, `logrotate`, `fstrim`, `sysstat-*`. `/etc/cron.d`: `certbot`, `e2scrub_all`, `staticroute`, `sysstat`.

Also running, not from any service: about 10 `codex` processes and a VS Code remote server, all as `root` (see Surprises).

## Containers

Docker only. 26 containers (22 running), 32 images, 14 volumes, 5 networks. No container is privileged. No CPU limits anywhere; memory limits as listed.

**Compose project `nepolive-infra`** (staging-live; working directory `/home/nepolive/nepolive-infra`; config `docker-compose.dev.yaml` plus an override in `/home/nepolive/ops/party-live/` and one in `/tmp`):

| Container | Image | Restart | Memory limit / used | Published |
|---|---|---|---|---|
| `nepolive_nginx` | `nepolive-nginx:dev` | on-failure | 256 MiB / 12 MiB | **0.0.0.0:80, 0.0.0.0:443** (+ IPv6) |
| `nepolive_api` | `nepolive-infra-nepolive_api` | on-failure | 3 GiB / **2.6 GiB** | — |
| `nepolive_celery_worker`, `nepolive_celery_beat`, `nepolive_user_data_consumer` | same server build | on-failure | 1 GiB, 512 MiB, 512 MiB | — |
| `nepolive_chat`, `nepolive_chat_events` | chat build | on-failure / unless-stopped | 768 MiB, 256 MiB | — |
| `nepolive_messaging`, `_celery`, `_beat`, `_outbox`, `_event_consumer` | messaging build (user `messaging`) | on-failure | 768, 768, 384, 384, 384 MiB | — |
| `nepolive_admin` | admin build | on-failure | 256 MiB | — |
| `nepolive_postgres` | `postgres:16-alpine` | on-failure | 1 GiB / 351 MiB | 127.0.0.1:55432 |
| `nepolive_redis` | `redis:7-alpine` | on-failure | 512 MiB | 127.0.0.1:56379 |
| `nepolive_rabbitmq` | `rabbitmq:3.13-management-alpine` | on-failure | 768 MiB | 127.0.0.1:55672, 127.0.0.1:15673 |
| `nepolive_minio` | `nepolive-minio:<tag>` | on-failure | 512 MiB / 347 MiB | 127.0.0.1:9000, 127.0.0.1:9001 |
| `nepolive_mailpit` | `axllent/mailpit:latest` | on-failure | 128 MiB | 127.0.0.1:11025, 127.0.0.1:18025 |
| `nepolive-infra-inbox_benchmark_postgres-1` | `postgres:16-alpine` | no | 3 GiB / 252 MiB | — (compose file in `/tmp`) |

**Compose project `nepolive-turn`:** `nepolive_turn` (`coturn/coturn:4.17.2-r0`, host network, user `nobody`, 256 MiB).

**Outside any compose project** (left from a migration on 2026-10-26): `nepolive-migration-pg` and `nepolive-migration-minio` are still **running** with no memory limit and no network; three more are stopped (`nepolive-rollback-rehearsal-pg-20261026`, `nepolive_restore_pg_20261026`, `nepolive-restore-minio-20261026`).

Volumes: the live staging data is in volumes named `nepolive_restore_{pg,redis,rabbitmq,minio,messaging}_20261026`, not in the compose default names (`nepolive-infra_*_data`), which also exist. Bind mounts into staging containers come from `/home/nepolive/nepolive-infra`, `/home/nepolive/ops` (push credentials and TLS material, read-only) and `/etc/letsencrypt` (read-only).

Docker disk use: images 14 GB, volumes 6.2 GB, **build cache 30 GB**. Not mine; nothing pruned.

## Listeners

| Address : port | Process | Public? |
|---|---|---|
| all : 22 | `sshd` | **yes** |
| all : 80, 443 | `docker-proxy` → `nepolive_nginx` | **yes** |
| public address : 3478 (TCP+UDP), 5349 (TCP) | `turnserver` (coturn) | **yes** |
| UDP 49160–49259 | coturn relay range (allowed in `ufw`) | **yes** |
| all : 41641/UDP | `tailscaled` | yes (WireGuard; normal) |
| Docker bridge gateway : 3773 | `node` (T3 Code) | no (bridge only) |
| 127.0.0.1 : 55432, 56379, 55672, 15673, 9000, 9001, 11025, 18025 | `docker-proxy` (staging datastores) | no |
| 127.0.0.1 : three high ports | `claude`, `codex`, VS Code server (agent sessions) | no |
| 127.0.0.53/54 : 53 | `systemd-resolved` | no |

An external scan (F1.2) has not been done; "public" here means bound to a public address **and** allowed by the firewall.

## Firewall

`ufw` is active: default deny incoming, allow outgoing, deny routed. Allowed in: 22/tcp, 80/tcp, 443/tcp, 3478/tcp+udp, 5349/tcp, 49160–49259/udp (comment "nepolive turn"), and TCP 3773 on the Docker bridge gateway from the bridge subnet only (nginx → T3). The Docker NAT chain publishes only 80 and 443 to all addresses; every other published port is bound to 127.0.0.1. So today Docker bypasses `ufw` only for 80/443, which are meant to be public. `DOCKER-USER` exists and is empty.

## Web front

`nepolive_nginx` (template `nepolive-infra/nginx/dev.conf`). One Let's Encrypt certificate covers `dev`, `app`, `admin`, `code` and the apex of `nepolive.com` (expires 2027-01-24); a second covers `turn.nepolive.com` (expires 2027-01-30).

| Host | Routes |
|---|---|
| `dev.nepolive.com` | `/api/`, `/admin/`, `/schema/`, `/docs/` → API; `/msg/`, `/chat/api/…`, `/ws/chat/` → messaging; `/ws/`, `/chat/` → chat; `/superadmin/` → admin UI; `/media/`, `/nepolive-music/` → MinIO; `/nginx-health` |
| `app.nepolive.com` | deep links (`/.well-known/…`, `/reel/` → API, store redirects), `/health` |
| `admin.nepolive.com` | `/superadmin/` → admin UI, `/api/` → API, `/media/` → MinIO, `/nginx-health` |
| `code.nepolive.com` | basic auth + request rate limit → T3 Code on the bridge gateway port 3773; `/nginx-health` without auth |
| port 80 | ACME challenge, `/nginx-health`, otherwise redirect to HTTPS |

## staging-live

- **Public URL:** `https://dev.nepolive.com` (given by the owner; confirmed by the certificate and DNS). Also `app.` and `admin.nepolive.com`.
- **Compose project:** `nepolive-infra`, run by user `nepolive`.
- **Deployed commits.** Images carry no revision label, so these are the HEADs of the build contexts, compared with image build times:

| Service group | Build context | Branch | Commit | Uncommitted files |
|---|---|---|---|---|
| API, Celery worker/beat, user-data consumer (built 2026-11-27) | `worktrees/party-live-server` | `work/vip-privileges` | `e77dbe6bb5a6` | 0 |
| chat, chat events (built 2026-11-27) | `worktrees/party-live-chat` | `work/vip-privileges` | `c8e88ce6cc14` | 0 |
| messaging ×5 (built 2026-11-19) | `nepolive-infra/Nepolive-Private-Messaging` | `master` | `8d1f6d17829a` | 4 |
| admin (built 2026-11-27) | `nepolive-infra/NepoLive-Admin` | `master` | `5c6b2da4c494` | 0 |
| infra (compose, nginx) | `nepolive-infra` | `main` | `ac34ded849cb` | 13 |

  The two `work/vip-privileges` commits are **not** in the history of the main checkouts (`NepoLiveServer` `main` at `0ab6a756f73b`, `Nepo-Live-Chat` `master` at `0bda43940dbe`). Staging does not run "main". The Flutter checkout is at `383e526b749e` (`main`, 14 uncommitted files).
- **Health baseline** (2026-11-28 15:10–15:15 UTC, 3 rounds × 10 requests per URL, 2 s apart; `infra/fleet/contabo/staging-baseline.sh`):

| URL | Requests | Non-2xx | Median ms (rounds 1/2/3) | Median | p95 | Max |
|---|---|---|---|---|---|---|
| `dev…/nginx-health` | 30 | 0 | 50 / 42 / 47 | 45 | 125 | 225 |
| `dev…/superadmin/` | 30 | 0 | 50 / 48 / 44 | 46 | 126 | 191 |
| `dev…/api/docs/` | 30 | 0 | 52 / 59 / 45 | 50 | 74 | 121 |
| `app…/health` | 30 | 0 | 44 / 45 / 40 | 42 | 88 | 144 |
| `admin…/nginx-health` | 30 | 0 | 54 / 49 / 42 | 48 | 203 | 482 |
| `code…/nginx-health` | 30 | 0 | 50 / 52 / 39 | 47 | 98 | 201 |

  These six URLs are the fixed list for every later "staging unaffected" check. They are measured from the host itself, so they show service health, not internet latency.
- **Measured once and then dropped:** `dev…/api/schema/` answered 200 every time but took **5.2 s median, 12.3 s max** (30 requests). It is too heavy for a probe, and it is also what the API container's own health check calls.
- Container health at discovery: all `healthy` except **`nepolive_messaging_beat`: `unhealthy`**, failing streak 18 613, for about 9 days.

## T3 Code

| Item | Finding |
|---|---|
| Deployment | systemd unit `t3code.service` (`t3 serve --mode web`, T3 v0.0.45), `Restart=always`, no hardening options, no resource limits |
| User | `nepolive` (the staging account) |
| Listens on | Docker bridge gateway, port 3773; reached only through `nepolive_nginx` (`code.nepolive.com`, basic auth) |
| Worktrees | `/home/nepolive/worktrees` (62), `/home/nepolive/nepolive-infra/worktrees` (13), `~/.t3/worktrees` |
| `sudo` | **works without a password** |
| Container socket | **read/write** (`docker` group) |
| Staging env and secret files | **readable** |
| Staging datastores | **all 7 loopback ports open** |
| `ta-agent` home | not readable |
| Providers | T3 has no MCP registry of its own. It drives agent CLIs as "provider instances" (`~/.t3/userdata/settings.json`). Enabled today: one managed Codex instance (the default model selection is a Codex model), three Claude Code instances (one per developer sign-in, two with their own home folder), opencode, and one more provider with its own API key. |
| MCP registration | Per provider instance, in that CLI's own config: managed Codex → `[mcp_servers.<name>]` in `~/.t3/userdata/providers/codex/<instance>/shadow/config.toml`; Claude Code → `mcpServers` in each Claude home's `.claude.json`; opencode → `mcp` in `~/.config/opencode/opencode.jsonc`. **No MCP server is registered in any of them today** (checked by name only). Open for K6.2: whether T3 rebuilds the Codex `shadow` config from `~/.codex/config.toml` (then the entry belongs there). |

## Backups

No scheduled backup of staging was found: no cron entry, no timer, no backup tool installed. What exists is manual: migration and restore folders and volumes dated 2026-10-26, and a few `*backup*` folders under `/home/nepolive/ops`. `/var/backups` holds only the OS package-state copies.

## Free capacity

- Steady state during discovery: CPU about 7% busy of 12 vCPU (load average 2.3–2.7; the API container uses about one full core all the time), memory 7.7 GiB used, **38.9 GiB available**.
- Staging memory limits add up to about 15.3 GiB; real use is about 5.5 GiB. T3, the root agent sessions and the two leftover migration containers have no limit.
- **Proposed `ta-svc` ceiling: keep the contract default, 8 CPUs and 20 GiB,** with a CPU weight below the default 100. That leaves about 27 GiB for staging's limits (15.3 GiB) and everything else. Because there is no swap, the memory limit must be a hard `MemoryMax`, with `MemoryHigh` about 2 GiB below it.

## Ports

Free on loopback: `9443`, `8443`, `18400`–`18405`, `19400`, `19417`, `19418`, `8446`, `3000`, `4317`, `4318`.
Taken by staging on loopback: `9000`, `9001`, `55432`, `56379`, `55672`, `15673`, `11025`, `18025`. No conflict with the `9443` or `18401` families.

## Tailnet

Joined by the owner on 2026-11-28 (about 17:00 UTC). Staging check right after: 6 URLs, 0 non-2xx.

| Item | Value |
|---|---|
| Node name | `contabo` in the tailnet (renamed by the owner in the admin console, 2026-11-28; it was `vmi3696173`). The operating-system hostname is still `vmi3696173`. |
| DNS name (`<contabo-node>.<tailnet>.ts.net`) | `host.example-tailnet.ts.net`. The old name `vmi3696173.example-tailnet.ts.net` no longer resolves (checked 2026-11-28 19:21 UTC). |
| Tags | **none yet** (`tag:contabo` comes with O1.1) |
| Peers visible | 1: the Mac mini (macOS, online, no tag yet) |
| MagicDNS | enabled |
| `tailscale serve` | no configuration yet (K2.1, K3.1) |
| Node key expiry | **set** (the default). For a server the owner should disable key expiry in the admin console, or tagging it in O1.1 does that; otherwise the node drops off the tailnet when the key expires. |

## GCP latency

K0.2. TCP connect time from this host to each region's regional Cloud Storage endpoint (`storage.<region>.rep.googleapis.com`), 5 samples each, DNS time subtracted:

| Region | Median ms | Min | Max |
|---|---|---|---|
| **`asia-south1` (Mumbai)** | **2.8** | 2.5 | 9.5 |
| `asia-south2` (Delhi) | 25.8 | 20.7 | 46.8 |
| `asia-southeast1` (Singapore) | 55.7 | 55.5 | 57.8 |
| `asia-east1` (Taiwan) | 103.2 | 99.1 | 125.4 |
| `us-central1` | 242.6 | 237.5 | 245.9 |
| `europe-west1` / `west3` / `west4` | 252.7 / 256.5 / 264.7 | 247.9 | 285.0 |

**Recommendation for D-14: `asia-south1`.** The method suggested in AGENT.md (`<region>-run.googleapis.com`) does not work: those names answer from Google's nearest edge, so every region showed 6–19 ms. I corrected the AGENT.md row. A second cloud's regional endpoints confirm the picture (Mumbai 2–4 ms, Frankfurt about 135 ms).

## Surprises

1. `nepolive` (staging + T3) has passwordless `sudo` and the `docker` group (Urgent 1).
2. Root SSH login and password authentication are enabled on the public port (Urgent 2).
3. Four `root` sessions were open and about 10 `codex` processes plus a VS Code remote server run as `root`. **Confirmed by the owner on 2026-11-28: they are the owner's own.**
4. `ubuntu` (cloud image default) still has passwordless `sudo`; it has no keys.
5. Staging runs feature-branch builds (`work/vip-privileges`), not the main branches, and the images have no commit label.
6. The staging compose project includes a benchmark Postgres started from a compose file in `/tmp`, with a 3 GiB limit, on the staging network.
7. Two migration containers from 2026-10-26 still run without limits; three more are stopped but kept.
8. `nepolive_messaging_beat` has been `unhealthy` for about 9 days. Its check says the periodic outbox-publish task is not running on time. This looks like a real staging defect for the NepoLive team.
9. `nepolive_api` sits at about 100% of one core and 87% of its 3 GiB limit while idle traffic is low; its own health check calls the 5-second `/schema/` endpoint.
10. No scheduled staging backups (see Backups).
11. A reboot is pending, and `live-restore` is off, so any daemon restart or reboot is full staging downtime (window only).
12. Docker build cache is 30 GB. Disk is fine (78% free).
13. The host clock zone is `Europe/Berlin`, while the machine is in the Mumbai area.

## Proposed changes to CONTRACTS.md

1. **§1 / §2 Zone B:** T3 is not "its own unprivileged user"; it shares the staging account. **Decided by the owner (2026-11-28): no isolation.** The Zone B row, K6.1 and gate G6 need to say so.
2. **§2 Zones A2 + C ("rootless Podman"):** Podman and `uidmap` are not installed. K2.1 must install them (an `apt` install; TestingAgent-only, but it happens on the staging host, so it follows the change protocol).
3. **§3 `qa-clone` "same Git SHAs as staging":** define the SHA of record as the build-context commit of each running image (table above). Two of them exist only on local `work/vip-privileges` worktree branches under `/home/nepolive`. **Owner (2026-11-28): no push and no mirror ("let it stay").** So at K3.1 the `contabo` agent makes the read-only clones for `ta-svc` from the local checkouts and worktrees on this host.
4. **§3 `staging-live` origin:** `https://dev.nepolive.com`.
5. **§5 public surface:** add what is public today and belongs to staging: `app.` and `admin.nepolive.com` (same 443), TURN on 3478 TCP/UDP, 5349 TCP and UDP 49160–49259 (`turn.nepolive.com`), and SSH 22.
6. **§5 endpoint registry:** `<contabo-node>.<tailnet>.ts.net` = `host.example-tailnet.ts.net` (after the owner's rename on 2026-11-28; F0.3 recorded the old name `vmi3696173.example-tailnet.ts.net`, which is dead now).
7. **§2 ceiling:** keep 8 CPUs / 20 GiB; add "hard `MemoryMax`, no swap on this host".
8. **D-14 region:** `asia-south1`.
9. **WORKFLOW K2.2 / K9.1:** staging itself has no scheduled backup. Out of TestingAgent's scope, but the owner should know.
