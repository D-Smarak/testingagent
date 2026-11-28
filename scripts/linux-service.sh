#!/usr/bin/env bash
# systemd user units for a TestingAgent stack and a single foreground worker (Linux).
# The Linux counterpart of scripts/macos-service.sh.
#
# As the service user, from its checkout:
#   scripts/linux-service.sh install|uninstall|status|restart [--worker-only]
# As root, once per service user (linger + the cgroup ceiling of docs/fleet/CONTRACTS.md §2):
#   scripts/linux-service.sh host-setup  <user> [--cpus N] [--memory-gib N] [--cpu-weight N] [--dry-run]
#   scripts/linux-service.sh host-remove <user> [--disable-linger] [--dry-run]
set -euo pipefail
[[ "$(uname -s)" == Linux ]] || { echo 'This service manager requires Linux.' >&2; exit 2; }
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$root"
export TESTINGAGENT_ROOT="$root"
state="$root/.state"
env_file="$state/linux-service.env"

# The ceiling may be lowered per host. Raising it needs a contract PR (CONTRACTS.md §2).
readonly CONTRACT_MAX_CPUS=8 CONTRACT_MAX_MEMORY_GIB=20 MIN_MEMORY_GIB=4

usage() {
  sed -n '5,9p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//' >&2
  exit 2
}

unit() { printf 'testingagent-%s.service\n' "$1"; }
unit_dir() { printf '%s/systemd/user\n' "${XDG_CONFIG_HOME:-$HOME/.config}"; }
unit_file() { printf '%s/%s\n' "$(unit_dir)" "$(unit "$1")"; }
uctl() { systemctl --user "$@"; }

# `sudo -iu <user>` and cron give no XDG_RUNTIME_DIR. With linger the user manager still runs.
need_user_manager() {
  export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
  uctl show-environment >/dev/null 2>&1 || {
    echo "No systemd user manager for $(id -un). An administrator runs: scripts/linux-service.sh host-setup $(id -un)" >&2
    exit 2
  }
}

managed() {
  local file
  file="$(unit_file "$1")"
  [[ -f "$file" ]] && grep -qxF "WorkingDirectory=$root" "$file"
}

require_owned() {
  if [[ -f "$(unit_file "$1")" ]] && ! managed "$1"; then
    echo "$(unit "$1") belongs to another checkout." >&2
    exit 2
  fi
}

render() {
  local role="$1" mode="$2" staged
  staged="$(mktemp "$(unit_dir)/.$(unit "$role").XXXXXX")"
  sed -e "s|@ROOT@|$root|g" -e "s|@MODE@|$mode|g" "$root/infra/linux/$(unit "$role").template" > "$staged"
  chmod 0644 "$staged"
  mv -f "$staged" "$(unit_file "$role")"
  # systemd-analyze exits 0 for an unknown key and only prints a warning, so any line about this unit fails the install.
  local report
  report="$(systemd-analyze --user verify "$(unit_file "$role")" 2>&1)" || { printf '%s\n' "$report" >&2; exit 2; }
  if grep -F "$(unit "$role")" <<<"$report" >&2; then
    echo "systemd reported a problem in $(unit_file "$role")" >&2
    exit 2
  fi
}

# Carry the operator's tool locations and coordinator origins into the units. No secret belongs here.
write_env_file() {
  python3 - "$env_file" <<'PY'
import os
import sys
from pathlib import Path
from tempfile import NamedTemporaryFile

destination = Path(sys.argv[1])
env_keys = ('PATH', 'JAVA_HOME', 'DOCKER_HOST', 'DOCKER_CONTEXT', 'ANDROID_HOME', 'ANDROID_SDK_ROOT', 'ADB_PATH', 'FLUTTER_ROOT',
            'TESTINGAGENT_CONTAINER_ENGINE', 'TESTINGAGENT_SITE', 'TESTINGAGENT_CODEX_BIN', 'TESTINGAGENT_WORKSPACE_ROOTS',
            'TESTINGAGENT_HEAVY_MIN_MIB', 'TESTINGAGENT_LIGHT_MIN_MIB', 'TA_PUBLIC_URL', 'TA_ALLOWED_ORIGINS')
env = {key: os.environ[key] for key in env_keys if os.environ.get(key)}
if 'DOCKER_HOST' in env and not env['DOCKER_HOST'].startswith('unix:///'):
    raise SystemExit('Service units require a local Unix container socket')
lines = []
for key, value in env.items():
    if any(ch in value for ch in '\n\r\0'):
        raise SystemExit(f'{key} contains a line break')
    lines.append('{}="{}"\n'.format(key, value.replace('\\', '\\\\').replace('"', '\\"')))
with NamedTemporaryFile('w', dir=destination.parent, delete=False) as staged:
    os.fchmod(staged.fileno(), 0o600)
    staged.writelines(lines)
os.replace(staged.name, destination)
PY
}

ensure_engine() {
  local engine
  engine="$(python3 scripts/platform_utils.py engine)"
  # Compose talks to rootless Podman through its user socket.
  if [[ "$engine" == podman ]] && uctl cat podman.socket >/dev/null 2>&1; then uctl start podman.socket; fi
  "$engine" info >/dev/null
}

# Run diagnostics without placing credentials in the journal. Reconcile only service failures.
healthy_stack() {
  local result="$state/logs/linux-stack-doctor.json"
  bin/testingagent doctor --json --no-android > "$result" || true
  python3 - "$result" <<'PY'
import json
import sys
try:
    with open(sys.argv[1]) as report:
        checks = {item['name']: item['available'] for item in json.load(report)['checks']}
except (OSError, ValueError, KeyError, TypeError):
    raise SystemExit(1)
needed = {'coordinator', 'openbao-unsealed', 'compose'} | ({'podman', 'docker'} & checks.keys())
raise SystemExit(0 if all(checks.get(name) for name in needed) else 1)
PY
}

show_ceiling() {
  local slice="/sys/fs/cgroup/user.slice/user-$1.slice" name
  for name in cpu.max cpu.weight memory.high memory.max; do
    if [[ -r "$slice/$name" ]]; then printf '%s=%s\n' "$name" "$(tr '\n' ' ' < "$slice/$name")"; fi
  done
}

host_action() {
  local action="$1" user="${2:-}" cpus="$CONTRACT_MAX_CPUS" memory="$CONTRACT_MAX_MEMORY_GIB" weight=50 dry='' linger='' uid dropin high
  [[ -n "$user" && "$user" != --* ]] || usage
  shift 2
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --cpus) cpus="${2:-}"; shift 2 ;;
      --memory-gib) memory="${2:-}"; shift 2 ;;
      --cpu-weight) weight="${2:-}"; shift 2 ;;
      --dry-run) dry=1; shift ;;
      --disable-linger) linger=1; shift ;;
      *) usage ;;
    esac
  done
  [[ "$cpus" =~ ^[1-9][0-9]*$ && "$memory" =~ ^[1-9][0-9]*$ && "$weight" =~ ^[1-9][0-9]*$ ]] || usage
  if (( cpus > CONTRACT_MAX_CPUS || memory > CONTRACT_MAX_MEMORY_GIB )); then
    echo "The ceiling is at most $CONTRACT_MAX_CPUS CPUs and $CONTRACT_MAX_MEMORY_GIB GiB (docs/fleet/CONTRACTS.md §2). Raising it needs a contract PR." >&2
    exit 2
  fi
  (( memory >= MIN_MEMORY_GIB && weight <= 100 )) || { echo "Use at least $MIN_MEMORY_GIB GiB and a CPU weight of 1-100 (100 is the system default)." >&2; exit 2; }
  uid="$(id -u "$user" 2>/dev/null)" || { echo "No such user: $user" >&2; exit 2; }
  (( uid >= 1000 )) || { echo "$user is a system account; use a dedicated service user." >&2; exit 2; }
  [[ -n "$dry" || "$(id -u)" == 0 ]] || { echo "$action changes system configuration; run it as root (or add --dry-run)." >&2; exit 2; }
  dropin="/etc/systemd/system/user-$uid.slice.d/50-testingagent-ceiling.conf"
  high=$(( memory >= 10 ? memory - 2 : memory - 1 ))
  run() { if [[ -n "$dry" ]]; then printf 'would run: %s\n' "$*"; else "$@"; fi; }
  backup() { if [[ -f "$dropin" ]]; then run cp -a "$dropin" "$dropin.bak-$(date -u +%Y%m%dT%H%M%SZ)"; fi; }

  if [[ "$action" == host-setup ]]; then
    local rendered
    rendered="$(sed -e "s|@CPU_QUOTA@|$(( cpus * 100 ))|" -e "s|@CPU_WEIGHT@|$weight|g" \
      -e "s|@MEMORY_HIGH@|$high|" -e "s|@MEMORY_MAX@|$memory|" "$root/infra/linux/testingagent-ceiling.conf.template")"
    if [[ -n "$dry" ]]; then
      printf 'would write %s:\n%s\n' "$dropin" "$rendered"
    else
      install -d -m 0755 "$(dirname "$dropin")"
      backup
      printf '%s\n' "$rendered" | install -m 0644 /dev/stdin "$dropin"
    fi
    run systemctl daemon-reload
    run loginctl enable-linger "$user"
    echo "Rollback: scripts/linux-service.sh host-remove $user --disable-linger"
  else
    backup
    run rm -f "$dropin"
    run rmdir --ignore-fail-on-non-empty "$(dirname "$dropin")"
    run systemctl daemon-reload
    if [[ -n "$linger" ]]; then run loginctl disable-linger "$user"; fi
  fi
  if [[ -z "$dry" ]]; then
    printf 'linger=%s\n' "$(loginctl show-user "$user" -p Linger --value 2>/dev/null || echo no)"
    show_ceiling "$uid"
  fi
}

action="${1:-status}"
case "$action" in
  host-setup|host-remove) host_action "$@"; exit 0 ;;
esac
mode="${2:---standalone}"
[[ $# -le 2 && ( "$mode" == --standalone || "$mode" == --worker-only ) ]] || usage
[[ "$(id -u)" != 0 ]] || { echo 'Run this as the service user, not as root.' >&2; exit 2; }
export PATH="${HOME}/.local/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:${PATH}"

case "$action" in
  install)
    umask 077
    [[ "$root" =~ ^[A-Za-z0-9_./-]+$ ]] || { echo 'The checkout path may contain only letters, digits, and _ . / -' >&2; exit 2; }
    need_user_manager
    [[ "$(loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null)" == yes ]] || {
      echo "Linger is off for $(id -un), so the units would stop at logout and not start at boot." >&2
      echo "An administrator runs: scripts/linux-service.sh host-setup $(id -un)" >&2
      exit 2
    }
    mkdir -p "$(unit_dir)" "$state/logs"
    for role in stack worker; do require_owned "$role"; done
    [[ -x node_modules/.bin/tsx ]] || { echo 'Run npm ci first.' >&2; exit 2; }
    if [[ "$mode" == --worker-only && ! -f "$root/.secrets/worker.json" ]]; then
      echo 'Pair this worker before installing its service unit.' >&2
      exit 2
    fi
    # Refuse a duplicate worker. A unit-managed worker is replaced below.
    status="$(bin/testingagent worker status)"
    if ! uctl is-active --quiet "$(unit worker)" &&
       printf '%s\n' "$status" | python3 -c 'import json,sys; raise SystemExit(not json.load(sys.stdin)["running"])'; then
      echo 'Stop the existing TestingAgent worker with bin/testingagent worker stop first.' >&2
      exit 2
    fi
    for role in worker stack; do
      if managed "$role"; then uctl disable --now "$(unit "$role")"; fi
    done
    write_env_file
    if [[ "$mode" == --standalone ]]; then
      render stack "$mode"
    elif managed stack; then
      rm "$(unit_file stack)"
    fi
    render worker "$mode"
    uctl daemon-reload
    if [[ "$mode" == --standalone ]]; then uctl enable --now "$(unit stack)"; fi
    uctl enable --now "$(unit worker)"
    ;;
  uninstall)
    need_user_manager
    for role in worker stack; do
      if [[ "$mode" == --worker-only && "$role" == stack ]]; then continue; fi
      if managed "$role"; then
        uctl disable --now "$(unit "$role")"
        rm "$(unit_file "$role")"
      fi
    done
    uctl daemon-reload
    ;;
  restart|status)
    need_user_manager
    for role in stack worker; do
      if [[ "$mode" == --worker-only && "$role" == stack ]]; then continue; fi
      if managed "$role"; then
        if [[ "$action" == restart ]]; then uctl restart "$(unit "$role")"; fi
        printf '%s: ' "$(unit "$role")"
        uctl show "$(unit "$role")" -p ActiveState -p SubState -p MainPID -p ExecMainStatus -p NRestarts | tr '\n' ' '
        echo
      else
        printf '%s is not installed for this checkout\n' "$(unit "$role")"
      fi
    done
    printf 'linger=%s\n' "$(loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null || echo no)"
    show_ceiling "$(id -u)"
    ;;
  run-stack)
    umask 077
    need_user_manager
    mkdir -p "$state/logs"
    # The unit stops only this loop (KillMode=process). Take the step in flight with it,
    # so a restart never leaves a second `up` running next to the new one.
    child=''
    trap 'if [[ -n "$child" ]]; then kill "$child" 2>/dev/null || true; fi; exit 0' TERM INT
    step() { "$@" & child=$!; wait "$child"; }
    while true; do
      ensure_engine
      step bin/testingagent up --no-worker
      while healthy_stack; do step sleep 60; done
      step sleep 20
    done
    ;;
  run-worker)
    umask 077
    mkdir -p "$state/logs"
    [[ -f "$root/.secrets/worker.json" ]] || { echo 'Waiting for standalone pairing.' >&2; exit 1; }
    bin/testingagent doctor --worker-only --no-android --json > "$state/logs/linux-worker-doctor.json"
    exec node --import tsx packages/worker/src/index.ts
    ;;
  *)
    usage
    ;;
esac
