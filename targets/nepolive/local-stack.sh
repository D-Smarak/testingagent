#!/usr/bin/env bash
# Run an isolated local NepoLive dev stack for TestingAgent (rootless Podman, loopback-only ports,
# fresh nepolive-ta_* volumes). Compose itself reads nepolive-infra/.env.dev; this script never does.
# Usage: targets/nepolive/local-stack.sh up|rebuild <service...>|ps|logs <service>|stop|config-check
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ta_root="$(cd "$here/../.." && pwd)"
infra="${NEPOLIVE_INFRA_DIR:-$(dirname "$ta_root")/NepoLive/nepolive-infra}"
[[ -f "$infra/docker-compose.dev.yaml" ]] || { echo "nepolive-infra not found at $infra (set NEPOLIVE_INFRA_DIR)" >&2; exit 2; }
export DOCKER_HOST="unix://${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/podman/podman.sock"
# Fresh, TestingAgent-only data volumes (the defaults point at the owner's existing nepolive-infra_* volumes).
export NEPOLIVE_RESTORED_VOLUMES_EXTERNAL=false
for v in POSTGRES REDIS RABBITMQ MINIO MESSAGING_MEDIA; do
  export "NEPOLIVE_${v}_VOLUME=nepolive-ta_$(echo "$v" | tr 'A-Z' 'a-z')_data"
done
# Loopback-only host ports, offset from the defaults so the owner's own stack and TestingAgent's Mailpit never collide.
# (The compose file already binds the datastores to 127.0.0.1; nginx needs the address in the variable.)
export NEPOLIVE_POSTGRES_HOST_PORT=55442 NEPOLIVE_REDIS_HOST_PORT=56389
export NEPOLIVE_RABBITMQ_HOST_PORT=55682 NEPOLIVE_RABBITMQ_MANAGEMENT_HOST_PORT=15683
export NEPOLIVE_MINIO_API_HOST_PORT=9010 NEPOLIVE_MINIO_CONSOLE_HOST_PORT=9011
export NEPOLIVE_MAILPIT_SMTP_HOST_PORT=11035 NEPOLIVE_MAILPIT_UI_HOST_PORT=18035
export NEPOLIVE_HTTP_HOST_PORT=127.0.0.1:8088 NEPOLIVE_HTTPS_HOST_PORT=127.0.0.1:8443
export PUBLIC_HOST=localhost APP_HOST=app.localhost ADMIN_HOST=admin.localhost CODE_HOST=code.localhost
export TA_NEPOLIVE_ADMIN_DIR="${TA_NEPOLIVE_ADMIN_DIR:-$(dirname "$infra")/NepoLive-Admin}"
# NepoLiveServer build source. Owner-approved local changes live on testingagent/phase-a-<topic> branches in
# TestingAgent-owned worktrees (see docs/NEPOLIVE_CHANGES.md); the newest such worktree is used when present.
ta_server_worktree="$ta_root/.state/worktrees/nepolive-server-correlation"
if [[ -z "${TA_NEPOLIVE_SERVER_DIR:-}" && -d "$ta_server_worktree/Nepolive" ]]; then TA_NEPOLIVE_SERVER_DIR="$ta_server_worktree"; fi
export TA_NEPOLIVE_SERVER_DIR="${TA_NEPOLIVE_SERVER_DIR:-$infra/NepoLiveServer}"
export TA_LETSENCRYPT_DIR="$ta_root/.state/targets/nepolive/letsencrypt"
export TA_CHAT_DATA="$ta_root/.state/targets/nepolive/chat-data"
mkdir -p "$TA_CHAT_DATA"
mkdir -p "$TA_LETSENCRYPT_DIR"
# The server mounts real push credentials (Firebase, APNs) from OPS_SECRETS_DIR. Locally we mount inert
# placeholders instead, so tests can never send real push notifications.
export OPS_SECRETS_DIR="$ta_root/.state/targets/nepolive/ops-placeholders"
mkdir -p "$OPS_SECRETS_DIR" && chmod 700 "$OPS_SECRETS_DIR"
[[ -f "$OPS_SECRETS_DIR/firebase-service-account.json" ]] || printf '{}\n' > "$OPS_SECRETS_DIR/firebase-service-account.json"
[[ -f "$OPS_SECRETS_DIR/AuthKey_9F8FMNZK3J.p8" ]] || : > "$OPS_SECRETS_DIR/AuthKey_9F8FMNZK3J.p8"
[[ -f "$OPS_SECRETS_DIR/bichitras.htpasswd" ]] || printf 'disabled:!\n' > "$OPS_SECRETS_DIR/bichitras.htpasswd"
# Repo files that the compose file bind-mounts are copied into a TestingAgent-owned directory, so they can be
# SELinux-labelled without relabelling the owner's repository.
export TA_MOUNTS="$ta_root/.state/targets/nepolive/mounts"
mkdir -p "$TA_MOUNTS"
cp -f "$infra/scripts/init-db.sh" "$infra/rabbitmq/rabbitmq.conf" "$infra/nginx/dev.conf" "$infra/nginx/05-bootstrap-tls.envsh" "$TA_MOUNTS/"
rm -rf "$TA_MOUNTS/deeplink" && cp -r "$infra/nginx/deeplink" "$TA_MOUNTS/deeplink"
if [[ "$(cat /sys/fs/selinux/enforce 2>/dev/null)" == 1 ]]; then export TA_SELINUX_LABEL=",z"; else export TA_SELINUX_LABEL=""; fi
compose=(docker-compose --project-name nepolive-ta --env-file "$infra/.env.dev" -f "$infra/docker-compose.dev.yaml" -f "$here/compose.ta-local.override.yaml")
case "${1:-ps}" in
  # Sequential builds: parallel Podman builds of the shared Dockerfiles hit API EOFs and DNS failures.
  # Build each distinct image once with the podman CLI (heavy parallel builds through the API socket failed).
  up) echo "NepoLiveServer build source: $TA_NEPOLIVE_SERVER_DIR ($(git -C "$TA_NEPOLIVE_SERVER_DIR" rev-parse --abbrev-ref HEAD 2>/dev/null) $(git -C "$TA_NEPOLIVE_SERVER_DIR" rev-parse --short HEAD 2>/dev/null))" >&2
      "${compose[@]}" config --format json | python3 "$here/build-images.py" nepolive-ta && "${compose[@]}" up -d --no-build ;;
  # Rebuild and recreate only the named services (others, and their source trees, are left alone).
  rebuild) shift; [[ $# -gt 0 ]] || { echo "usage: $0 rebuild <service...>" >&2; exit 2; }
      echo "NepoLiveServer build source: $TA_NEPOLIVE_SERVER_DIR ($(git -C "$TA_NEPOLIVE_SERVER_DIR" rev-parse --abbrev-ref HEAD 2>/dev/null) $(git -C "$TA_NEPOLIVE_SERVER_DIR" rev-parse --short HEAD 2>/dev/null))" >&2
      "${compose[@]}" config --format json | python3 "$here/build-images.py" nepolive-ta "$@" && "${compose[@]}" up -d --no-build --no-deps "$@" \
        && { "${compose[@]}" exec -T nginx nginx -s reload >/dev/null 2>&1 || true; } ;;  # nginx caches upstream IPs
  ps) "${compose[@]}" ps ;;
  logs) "${compose[@]}" logs --no-color --tail="${3:-200}" "$2" ;;
  stop) "${compose[@]}" stop ;;
  config-check) "${compose[@]}" config --quiet && echo "compose config valid" ;;
  # Prints only container names, published ports and data volume names (never environment values).
  config-summary) "${compose[@]}" config --format json | python3 -c '
import json,sys
c=json.load(sys.stdin)
print("volumes:", sorted(v.get("name") for v in c["volumes"].values()))
for svc in c["services"].values():
    ports=[str(p.get("host_ip","0.0.0.0"))+":"+str(p.get("published")) for p in svc.get("ports",[])]
    build=svc.get("build",{}).get("context","")
    flag=(svc.get("environment") or {}).get("TESTINGAGENT_CORRELATION_LOGGING")
    print(svc.get("container_name"), ports, ("build=" + build.rstrip("/").split("/")[-1]) if build else "", ("correlation=" + flag) if flag else "")' ;;
  *) echo "usage: $0 up|rebuild <service...>|ps|logs <service>|stop|config-check|config-summary" >&2; exit 2 ;;
esac
