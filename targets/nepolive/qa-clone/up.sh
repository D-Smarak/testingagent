#!/usr/bin/env bash
# Bring up qa-clone (compose project nepolive-qa) as ta-svc. Idempotent: run it again at any time.
#   up.sh [--admin | --no-admin] [--rebuild]
#     --admin / --no-admin  turn the optional NepoLive-Admin SPA on or off (remembered in $QA_CONFIG_DIR/admin.enabled)
#     --rebuild             rebuild every nepolive-qa-* image even if the source SHAs did not change
# Steps: preflight -> synthetic config (gen-config.py) -> localhost certificate (gen-cert.sh) -> images -> compose up
#        -> wait for health -> MinIO buckets -> migration check -> synthetic superadmin. Prints names, never values.
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/common.sh"

# Healthcheck driver (see healthcheck-driver.sh): installed and started once as a systemd user unit.
unit_dir="$HOME/.config/systemd/user"
if ! systemctl --user is-active --quiet nepolive-qa-healthcheck.service; then
  mkdir -p "$unit_dir"
  install -m 644 "$qa_here/systemd/nepolive-qa-healthcheck.service" "$unit_dir/"
  systemctl --user daemon-reload
  systemctl --user enable --now nepolive-qa-healthcheck.service
fi

rebuild=0
for arg in "$@"; do
  case "$arg" in
    --admin) mkdir -p "$QA_CONFIG_DIR" && : > "$QA_CONFIG_DIR/admin.enabled" ;;
    --no-admin) rm -f "$QA_CONFIG_DIR/admin.enabled" ;;
    --rebuild) rebuild=1 ;;
    *) echo "usage: $0 [--admin|--no-admin] [--rebuild]" >&2; exit 2 ;;
  esac
done
qa_profiles=(); admin=0
if [[ -f "$QA_CONFIG_DIR/admin.enabled" ]]; then qa_profiles=(--profile admin); admin=1; fi

# --- preflight ---------------------------------------------------------------------------------------------------
for tool in podman python3 openssl git curl; do command -v "$tool" >/dev/null || { echo "missing tool: $tool" >&2; exit 2; }; done
[[ "$(podman info --format '{{.Host.Security.Rootless}}')" == "true" ]] || { echo "podman is not rootless for $(id -un)" >&2; exit 2; }
controllers="/sys/fs/cgroup/user.slice/user-$(id -u).slice/user@$(id -u).service/cgroup.controllers"
if [[ -r "$controllers" ]] && ! grep -qw cpu "$controllers"; then
  echo "warning: the cpu cgroup controller is not delegated to $(id -un); per-service CPU limits will fail (task C4)" >&2
fi
declare -A sha=()
for repo in "${QA_REPOS[@]}"; do
  dir="$QA_SRC/$repo"
  git -C "$dir" rev-parse --is-inside-work-tree >/dev/null 2>&1 || { echo "not a git clone: $dir" >&2; exit 2; }
  # Committed code only (CONTRACTS.md section 3): no modified or untracked files in the read-only clones.
  if [[ -n "$(git -C "$dir" status --porcelain)" ]]; then echo "uncommitted changes in $dir; refusing to build" >&2; exit 2; fi
  sha[$repo]="$(git -C "$dir" rev-parse HEAD)"
done
# The Django apps call load_dotenv(override=True) and three of the four Dockerfiles copy the whole context: a `.env`
# in a build context would ship inside the image and override the synthetic config. Its presence is checked by name
# only; the file is never opened.
for repo in server chat messaging admin; do
  if [[ -e "$QA_SRC/$repo/.env" ]]; then echo "found $QA_SRC/$repo/.env; refusing to build (remove it from the clone)" >&2; exit 2; fi
done
grep -q '^image=nepolive-minio:7aac2a2-77f82e1$' "$QA_SRC/infra/scripts/build-minio.sh" || {
  echo "staging's MinIO pin changed (infra/scripts/build-minio.sh); update build_minio in $0 and compose.yaml" >&2; exit 2; }

# --- configuration and certificate -------------------------------------------------------------------------------
python3 "$qa_here/gen-config.py" >/dev/null
python3 "$qa_here/gen-config.py" --check
pin="$("$qa_here/gen-cert.sh" 2>/dev/null)"
nginx_conf="$(python3 "$qa_here/gen-config.py" render-nginx $([[ $admin == 1 ]] && echo --admin))"

# --- images ------------------------------------------------------------------------------------------------------
manifest="$QA_CONFIG_DIR/build-manifest.json"
current="$(for repo in "${QA_REPOS[@]}"; do printf '%s=%s\n' "$repo" "${sha[$repo]}"; done)"
built="$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print("\n".join(f"{k}={v}" for k,v in d["sha"].items()))' "$manifest" 2>/dev/null || true)"
need_build=$rebuild
[[ "$current" == "$built" ]] || need_build=1
for image in nepolive-qa-server:qa nepolive-qa-messaging:qa nepolive-qa-chat:qa nepolive-qa-nginx:qa; do
  podman image exists "$image" || need_build=1
done
if [[ $admin == 1 ]] && ! podman image exists nepolive-qa-admin:qa; then need_build=1; fi

build_minio() {  # same official sources and Dockerfile as staging's infra/scripts/build-minio.sh, without sudo/Docker
  local image=nepolive-qa-minio:7aac2a2-77f82e1 work spec repo dest commit
  if [[ $rebuild == 0 ]] && podman image exists "$image"; then return 0; fi
  work="$(mktemp -d)"
  for spec in 'minio:server:7aac2a2c5b7c882e68c1ce017d8256be2feea27f' 'mc:client:77f82e18b5401a65958f1619df6ebb994634bd88'; do
    IFS=: read -r repo dest commit <<< "$spec"
    git init -q "$work/$dest"
    git -C "$work/$dest" remote add origin "https://github.com/minio/$repo.git"
    git -C "$work/$dest" fetch -q --depth 1 origin "$commit"
    git -C "$work/$dest" checkout -q --detach FETCH_HEAD
    [[ "$(git -C "$work/$dest" rev-parse HEAD)" == "$commit" ]] || { echo "MinIO source mismatch for $repo" >&2; rm -rf "$work"; return 1; }
  done
  cp "$QA_SRC/infra/minio/Dockerfile" "$work/Dockerfile"
  echo "building nepolive-qa-minio from pinned sources" >&2
  podman build --quiet --tag "$image" "$work" >/dev/null || { rm -rf "$work"; return 1; }
  rm -rf "$work"
}
build_minio
if [[ $need_build == 1 ]]; then
  # compose config resolves env files into its JSON: it goes straight into the builder on a pipe, never to the terminal.
  "${compose[@]}" "${qa_profiles[@]}" config --format json | python3 "$ta_root/targets/nepolive/build-images.py" "$QA_PROJECT"
  python3 - "$manifest" <<PY
import json, os, sys, datetime
sha = dict(line.split('=', 1) for line in """$current""".split())
path = sys.argv[1]
fd = os.open(path + '.tmp', os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
with os.fdopen(fd, 'w') as f:
    json.dump({'builtAt': datetime.datetime.now(datetime.timezone.utc).isoformat(timespec='seconds'), 'sha': sha}, f, indent=2)
os.replace(path + '.tmp', path)
PY
else
  echo "images are current for these source SHAs (use --rebuild to force)"
fi

# --- start -------------------------------------------------------------------------------------------------------
"${compose[@]}" "${qa_profiles[@]}" up -d --no-build
if [[ $admin == 0 ]] && podman container exists nepolive_qa_admin; then "${compose[@]}" --profile admin rm -s -f nepolive_admin; fi
# nginx renders its template only at start: recreate it when the template changed (admin profile switched).
if [[ "$nginx_conf" == "changed" ]]; then "${compose[@]}" "${qa_profiles[@]}" up -d --no-build --no-deps --force-recreate nginx; fi

deadline=$(( $(date +%s) + ${QA_WAIT_SECONDS:-1200} ))
while :; do
  pending=()
  for c in $(qa_containers); do
    if [[ "$c" == nepolive_qa_messaging_migrate ]]; then
      [[ "$(podman inspect --format '{{.State.Status}} {{.State.ExitCode}}' "$c")" == "exited 0" ]] || pending+=("$c")
      continue
    fi
    [[ "$(qa_health "$c")" == healthy ]] || pending+=("$c($(qa_health "$c"))")
  done
  [[ ${#pending[@]} -eq 0 ]] && break
  if (( $(date +%s) > deadline )); then echo "not healthy in time: ${pending[*]}" >&2; exit 1; fi
  echo "waiting for: ${pending[*]}"
  sleep 15
done

# --- post-start (idempotent) -------------------------------------------------------------------------------------
# Buckets: public-read media (served by nginx /media/), private music (signed URLs). mc reads MC_HOST_qa from minio.env.
podman exec nepolive_qa_minio mc mb --ignore-existing qa/nepolive-media qa/nepolive-music >/dev/null
podman exec nepolive_qa_minio mc anonymous set download qa/nepolive-media >/dev/null
# The API container migrates at start; this fails loudly if any migration is still unapplied.
podman exec nepolive_qa_api python manage.py migrate --check --noinput >/dev/null
# Synthetic superadmin (reserved .invalid domain), with staging's own idempotent bootstrap script.
( set -a; source "$QA_CONFIG_DIR/admin.credentials"; set +a
  podman exec -i -e ADMIN_EMAIL -e ADMIN_USERNAME -e ADMIN_PASSWORD nepolive_qa_api python manage.py shell \
    < "$QA_SRC/infra/scripts/bootstrap_admin.py" )

echo
echo "qa-clone is up: $QA_ORIGIN (Mailpit UI $QA_MAILPIT)"
echo "source SHAs: $(for repo in "${QA_REPOS[@]}"; do printf '%s=%.12s ' "$repo" "${sha[$repo]}"; done)"
echo "tls.pinnedSha256: $pin"
echo "superadmin credentials: $QA_CONFIG_DIR/admin.credentials (mode 0600; not printed)"
echo "next: $qa_here/status.sh"
