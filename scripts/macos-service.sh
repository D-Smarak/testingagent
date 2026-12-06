#!/usr/bin/env bash
# User LaunchAgents for a local stack and a single foreground worker.
set -euo pipefail
[[ "$(uname -s)" == Darwin ]] || { echo 'This service manager requires macOS.' >&2; exit 2; }
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$root"
export TESTINGAGENT_ROOT="$root"
export PATH="${HOME}/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:${PATH}"
state="$root/.state"
agent_dir="$HOME/Library/LaunchAgents"
domain="gui/$(id -u)"

label() { printf 'com.testingagent.%s\n' "$1"; }
plist() { printf '%s/%s.plist\n' "$agent_dir" "$(label "$1")"; }
target() { printf '%s/%s\n' "$domain" "$(label "$1")"; }

managed() {
  local file
  file="$(plist "$1")"
  [[ -f "$file" ]] && [[ "$(/usr/libexec/PlistBuddy -c 'Print :WorkingDirectory' "$file" 2>/dev/null)" == "$root" ]]
}

require_owned() {
  if [[ -f "$(plist "$1")" ]] && ! managed "$1"; then
    echo "LaunchAgent $(label "$1") belongs to another checkout." >&2
    exit 2
  fi
}

render() {
  local role="$1" mode="$2"
  python3 - "$root" "$role" "$mode" "$(plist "$role")" <<'PY'
import os
import plistlib
import sys
from pathlib import Path
from tempfile import NamedTemporaryFile

root, role, mode, destination = sys.argv[1:]
root = Path(root)
name = f'com.testingagent.{role}'
template = root / 'infra' / 'macos' / f'{name}.plist.template'
with template.open('rb') as source:
    value = plistlib.load(source)
env_keys = ('PATH', 'JAVA_HOME', 'DOCKER_HOST', 'DOCKER_CONTEXT', 'ANDROID_HOME', 'ANDROID_SDK_ROOT', 'ADB_PATH', 'DEVELOPER_DIR',
            'HOMEBREW_PREFIX', 'FLUTTER_ROOT', 'CP_HOME_DIR', 'TESTINGAGENT_CONTAINER_ENGINE', 'TESTINGAGENT_SITE',
            'TESTINGAGENT_PODMAN_MACHINE', 'TESTINGAGENT_COLIMA_PROFILE', 'TESTINGAGENT_CODEX_BIN',
            'TESTINGAGENT_WORKSPACE_ROOTS', 'TESTINGAGENT_HEAVY_MIN_MIB', 'TESTINGAGENT_LIGHT_MIN_MIB',
            'TESTINGAGENT_AVD_KEEP', 'TESTINGAGENT_AVD_MAX_RUNNING', 'TESTINGAGENT_AVD_MIN_FREE_MIB',
            'TESTINGAGENT_MIN_FREE_DISK_GIB', 'TESTINGAGENT_IOS_KEEP', 'TESTINGAGENT_KEEP_AWAKE')
env = {key: os.environ[key] for key in env_keys if key in os.environ}
if 'DOCKER_HOST' in env and not env['DOCKER_HOST'].startswith('unix:///'):
    raise SystemExit('LaunchAgents require a local Unix container socket')
env['TESTINGAGENT_ROOT'] = str(root)
value.update({
    'WorkingDirectory': str(root),
    'EnvironmentVariables': env,
    'ProgramArguments': ['/bin/bash', str(root / 'scripts/macos-service.sh'), 'run-' + role, mode],
    'StandardOutPath': str(root / '.state/logs' / (name + '.log')),
    'StandardErrorPath': str(root / '.state/logs' / (name + '.error.log')),
})
with NamedTemporaryFile(dir=Path(destination).parent, delete=False) as staged:
    plistlib.dump(value, staged)
os.replace(staged.name, destination)
PY
  plutil -lint "$(plist "$role")" >/dev/null
}

bootout() {
  if launchctl print "$(target "$1")" >/dev/null 2>&1; then launchctl bootout "$(target "$1")"; fi
}

ensure_engine() {
  local engine machine profile
  engine="$(python3 scripts/platform_utils.py engine)"
  if [[ "$engine" == podman ]]; then
    machine="${TESTINGAGENT_PODMAN_MACHINE:-}"
    if [[ -n "$machine" ]]; then
      case "$("$engine" machine inspect "$machine" --format '{{.State}}')" in
        running) ;;
        *) "$engine" machine start "$machine" ;;
      esac
      export CONTAINER_CONNECTION="$machine"
    elif ! "$engine" info >/dev/null 2>&1; then
      "$engine" machine start
    fi
  elif [[ -n "${TESTINGAGENT_COLIMA_PROFILE:-}" ]]; then
    profile="$TESTINGAGENT_COLIMA_PROFILE"
    colima status --profile "$profile" >/dev/null 2>&1 || colima start --profile "$profile"
    if [[ -z "${DOCKER_HOST:-}${DOCKER_CONTEXT:-}" ]]; then
      if [[ "$profile" == default ]]; then export DOCKER_CONTEXT=colima; else export DOCKER_CONTEXT="colima-$profile"; fi
    fi
  elif ! "$engine" info >/dev/null 2>&1 && command -v colima >/dev/null; then
    colima status >/dev/null 2>&1 || colima start
  fi
  "$engine" info >/dev/null
}

# Run diagnostics without placing credentials in the service log. Reconcile only service failures.
healthy_stack() {
  local result="$state/logs/macos-stack-doctor.json"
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

action="${1:-status}"
mode="${2:---standalone}"
[[ $# -le 2 && ( "$mode" == --standalone || "$mode" == --worker-only ) ]] || {
  echo 'Usage: scripts/macos-service.sh install|uninstall|status|restart [--worker-only]' >&2
  exit 2
}
case "$action" in
  install)
    umask 077
    mkdir -p "$agent_dir" "$state/logs"
    for role in stack worker; do require_owned "$role"; done
    [[ -x node_modules/.bin/tsx ]] || { echo 'Run npm ci first.' >&2; exit 2; }
    if [[ "$mode" == --worker-only && ! -f "$root/.secrets/worker.json" ]]; then
      echo 'Pair this worker before installing its LaunchAgent.' >&2
      exit 2
    fi
    # Refuse a duplicate worker. A LaunchAgent-managed worker is replaced by bootout below.
    status="$(bin/testingagent worker status)"
    if ! launchctl print "$(target worker)" >/dev/null 2>&1 &&
       printf '%s\n' "$status" | python3 -c 'import json,sys; raise SystemExit(not json.load(sys.stdin)["running"])'; then
      echo 'Stop the existing TestingAgent worker with bin/testingagent worker stop first.' >&2
      exit 2
    fi
    for role in worker stack; do
      if managed "$role"; then bootout "$role"; fi
    done
    if [[ "$mode" == --standalone ]]; then
      render stack "$mode"
      launchctl bootstrap "$domain" "$(plist stack)"
    elif managed stack; then
      rm "$(plist stack)"
    fi
    render worker "$mode"
    launchctl bootstrap "$domain" "$(plist worker)"
    ;;
  uninstall)
    for role in worker stack; do
      if [[ "$mode" == --worker-only && "$role" == stack ]]; then continue; fi
      if managed "$role"; then
        bootout "$role"
        rm "$(plist "$role")"
      fi
    done
    ;;
  restart|status)
    for role in stack worker; do
      if [[ "$mode" == --worker-only && "$role" == stack ]]; then continue; fi
      if managed "$role"; then
        if [[ "$action" == restart ]]; then launchctl kickstart -k "$(target "$role")"; fi
        launchctl print "$(target "$role")" | awk '/state =|pid =|last exit code =/'
      else
        printf '%s is not installed for this checkout\n' "$(label "$role")"
      fi
    done
    ;;
  run-stack)
    umask 077
    while true; do
      ensure_engine
      bin/testingagent up --no-worker
      while healthy_stack; do sleep 60; done
      sleep 20
    done
    ;;
  run-worker)
    umask 077
    if [[ "$mode" == --worker-only && -n "${TESTINGAGENT_PODMAN_MACHINE:-}${TESTINGAGENT_COLIMA_PROFILE:-}" ]]; then ensure_engine; fi
    if [[ -n "${TESTINGAGENT_PODMAN_MACHINE:-}" ]]; then export CONTAINER_CONNECTION="$TESTINGAGENT_PODMAN_MACHINE"; fi
    if [[ -n "${TESTINGAGENT_COLIMA_PROFILE:-}" && -z "${DOCKER_HOST:-}${DOCKER_CONTEXT:-}" ]]; then
      if [[ "$TESTINGAGENT_COLIMA_PROFILE" == default ]]; then export DOCKER_CONTEXT=colima;
      else export DOCKER_CONTEXT="colima-$TESTINGAGENT_COLIMA_PROFILE"; fi
    fi
    [[ -f "$root/.secrets/worker.json" ]] || { echo 'Waiting for standalone pairing.' >&2; exit 1; }
    bin/testingagent doctor --worker-only --no-android --json > "$state/logs/macos-worker-doctor.json"
    if [[ "$mode" == --worker-only && "${TESTINGAGENT_KEEP_AWAKE:-}" == 1 ]]; then
      /usr/bin/caffeinate -is -w "$$" &
    fi
    exec node --import tsx packages/worker/src/index.ts
    ;;
  *)
    echo 'Usage: scripts/macos-service.sh install|uninstall|status|restart [--worker-only]' >&2
    exit 2
    ;;
esac
