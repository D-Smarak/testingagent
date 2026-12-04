# Shared by up.sh, down.sh, status.sh and reset.sh (sourced, not executed).
# Zone A2 runs only as `ta-svc` (rootless Podman, CONTRACTS.md section 2). Nothing here uses sudo, Docker or staging.
set -euo pipefail
if [[ "$(id -un)" != "ta-svc" ]]; then
  echo "qa-clone: refusing to run as $(id -un); this recipe runs only as ta-svc (Zone A2)" >&2
  exit 3
fi
qa_here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ta_root="$(cd "$qa_here/../../.." && pwd)"
export QA_SRC="${QA_SRC:-$HOME/qa-src}"
export QA_CONFIG_DIR="${QA_CONFIG_DIR:-$HOME/.config/nepolive-qa}"
export TESTINGAGENT_CONTAINER_ENGINE=podman
[[ "$(uname -s)" == Linux ]] || { echo 'qa-clone: rootless Podman on a Linux host only (Contabo, Zone A2)' >&2; exit 2; }
# Rootless Podman runs healthchecks through systemd user timers; without the session bus (for example under
# `sudo -u ta-svc`) no timer is created and every healthcheck stays "starting" forever, so compose waits.
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
if [[ -z "${DBUS_SESSION_BUS_ADDRESS:-}" && -S "$XDG_RUNTIME_DIR/bus" ]]; then
  export DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus"
fi
QA_PROJECT=nepolive-qa
QA_ORIGIN=https://localhost:9443
QA_MAILPIT=http://127.0.0.1:19825
QA_REPOS=(server chat messaging admin infra)
compose=(python3 "$ta_root/scripts/platform_utils.py" compose --project-name "$QA_PROJECT" -f "$qa_here/compose.yaml")
# The admin profile is remembered so every script sees the same set of services.
qa_profiles=()
if [[ -f "$QA_CONFIG_DIR/admin.enabled" ]]; then qa_profiles=(--profile admin); fi

# Containers of this project only (label set by compose).
qa_containers() { podman ps -a --filter "label=com.docker.compose.project=$QA_PROJECT" --format '{{.Names}}'; }
qa_health() { podman inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$1" 2>/dev/null || echo missing; }
