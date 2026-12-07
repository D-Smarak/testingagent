#!/usr/bin/env bash
# One-command redeploy of TestingAgent's contabo site on a fresh Ubuntu 24.04 host, from the encrypted archive
# made by infra/fleet/contabo/offsite-backup.sh.
#
#   git clone https://github.com/D-Smarak/testingagent.git && cd testingagent
#   infra/fleet/contabo/redeploy.sh /path/contabo-testingagent-<stamp>.tar.zst.gpg /path/<stamp>.passphrase
#
# Run as the admin user (with sudo), not root. Optional: TS_AUTHKEY=<key> joins the tailnet without a browser
# login. Every step is idempotent, so the script can be run again after a failure.
# Restores: ta-svc + its secrets + OpenBao/SeaweedFS data + the coordinator database + user units + the
# ceiling + tailscale serve + qa-clone, and the admin user's Claude memory, gh login and git branches.
set -euo pipefail

ARCHIVE=$(readlink -f "${1:?usage: redeploy.sh <archive.tar.zst.gpg> <passphrase-file>}")
PASS=$(readlink -f "${2:?passphrase file}")
REPO=$(cd "$(dirname "$0")/../../.." && pwd)
RUNTIME_USER=ta-svc
RUNTIME_HOME=/home/$RUNTIME_USER
RUNTIME=$RUNTIME_HOME/testingagent
ORIGIN=https://github.com/D-Smarak/testingagent.git
[[ $EUID -ne 0 ]] || { echo "run as the admin user with sudo, not root" >&2; exit 1; }

log() { printf '\n[%s] == %s\n' "$(date -u +%H:%M:%S)" "$*"; }
as_svc() { sudo -iu "$RUNTIME_USER" bash -c "export XDG_RUNTIME_DIR=/run/user/\$(id -u); $1"; }

log "1/10 verify and unpack the archive"
SUM=${ARCHIVE%.tar.zst.gpg}.sha256
[[ -f "$SUM" ]] && (cd "$(dirname "$ARCHIVE")" && sha256sum -c "$(basename "$SUM")")
X=$(sudo mktemp -d /var/tmp/ta-restore.XXXXXX)
trap 'sudo rm -rf "$X"' EXIT
gpg --batch --quiet --pinentry-mode loopback --passphrase-file "$PASS" -d "$ARCHIVE" | zstd -dq | sudo tar -C "$X" -xf -

log "2/10 packages (Podman, sandbox, tools)"
export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l
sudo -E apt-get update -q
sudo -E apt-get install -y -q podman uidmap bubblewrap docker-compose-v2 git zstd gpg curl python3 python3-venv \
  build-essential ca-certificates
if ! command -v node >/dev/null || [[ $(node -p 'process.versions.node.split(".")[0]') -lt 22 ]]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
  sudo -E apt-get install -y -q nodejs
fi
command -v tailscale >/dev/null || curl -fsSL https://tailscale.com/install.sh | sh

log "3/10 tailnet"
if ! tailscale status >/dev/null 2>&1; then
  if [[ -n "${TS_AUTHKEY:-}" ]]; then sudo tailscale up --authkey "$TS_AUTHKEY" --hostname contabo
  else sudo tailscale up --hostname contabo; fi   # prints a login URL for the owner
fi

log "4/10 service user, share group, sandbox profile, ceiling"
id "$RUNTIME_USER" >/dev/null 2>&1 || sudo useradd --create-home --shell /bin/bash "$RUNTIME_USER"
sudo passwd -l "$RUNTIME_USER" >/dev/null
sudo chmod 700 "$RUNTIME_HOME"
getent group ta-share >/dev/null || sudo groupadd --system ta-share
sudo usermod -aG ta-share "$RUNTIME_USER"
[[ -f "$X/host/apparmor-bwrap" ]] && { sudo install -m 644 "$X/host/apparmor-bwrap" /etc/apparmor.d/bwrap; sudo apparmor_parser -r /etc/apparmor.d/bwrap; }
sudo bash "$REPO/scripts/linux-service.sh" host-setup "$RUNTIME_USER"

log "5/10 runtime checkout at the backed-up commit"
COMMIT=$(sudo cat "$X/svc/runtime-commit.txt")
[[ -d "$RUNTIME/.git" ]] || as_svc "git clone -q $ORIGIN $RUNTIME"
as_svc "cd $RUNTIME && git fetch -q origin && git checkout -q $COMMIT"
# Local edits of the old host: SELinux relabel flags dropped (Ubuntu has no SELinux) and the share mount.
sudo install -o "$RUNTIME_USER" -m 600 "$X/svc/runtime-local.diff" "$RUNTIME_HOME/runtime-local.diff"
as_svc "cd $RUNTIME && (git apply --check --include=compose.yaml ~/runtime-local.diff 2>/dev/null && git apply --include=compose.yaml ~/runtime-local.diff) || echo 'compose.yaml edit already applied or not needed'"

log "6/10 secrets, state, configs, share folder, qa-clone sources"
sudo tar -C / -xpf "$X/svc/files.tar" --no-same-owner
SVC_UID=$(id -u "$RUNTIME_USER"); SVC_GID=$(id -g "$RUNTIME_USER")
for p in "$RUNTIME/.secrets" "$RUNTIME/.state" "$RUNTIME_HOME/.config" "$RUNTIME_HOME/.claude" \
         "$RUNTIME_HOME/.claude.json" "$RUNTIME_HOME/.codex" "$RUNTIME_HOME/qa-src"; do
  [[ -e "$p" ]] && sudo chown -R "$SVC_UID:$SVC_GID" "$p"
done
sudo chmod 700 "$RUNTIME/.secrets"
sudo rm -f "$RUNTIME"/.state/*.pid   # pid files of the old host's processes
sudo chown -R "$RUNTIME_USER:ta-share" /srv/testingagent-share; sudo chmod 2750 /srv/testingagent-share

log "7/10 OpenBao and SeaweedFS volumes (before the stack starts, so init-secrets finds them initialized)"
sudo loginctl enable-linger "$RUNTIME_USER"
for v in testingagent_bao_data testingagent_seaweed_data; do
  f="$X/svc/volumes/$v.tar"; [[ -f "$f" ]] || continue
  sudo install -o "$RUNTIME_USER" -m 600 "$f" "$RUNTIME_HOME/$v.tar"
  as_svc "podman volume exists $v || { podman volume create $v >/dev/null && podman volume import $v ~/$v.tar; }; rm -f ~/$v.tar"
done

log "8/10 bootstrap (dependencies, tools, images, stack) and the coordinator database"
as_svc "cd $RUNTIME && bash scripts/bootstrap"
DUMP=$RUNTIME/.state/backup-stage/database.sql
if [[ -f "$DUMP" ]]; then
  as_svc "cd $RUNTIME && python3 - <<'PY'
import subprocess,sys
sys.path.insert(0,'scripts')
from platform_utils import compose_command, compose_env
pg=[*compose_command(),'--project-name','testingagent','--env-file','.secrets/compose.env','-f','compose.yaml','exec','-T','postgres']
with open('.state/backup-stage/database.sql','rb') as f:
    subprocess.run([*pg,'psql','-q','-U','testingagent','-d','testingagent','-v','ON_ERROR_STOP=1'],stdin=f,stdout=subprocess.DEVNULL,check=True,env=compose_env())
PY"
fi

log "9/10 user units, model CLIs, qa-clone, tailscale serve"
as_svc "cd $RUNTIME && scripts/linux-service.sh install"
as_svc "systemctl --user daemon-reload; systemctl --user enable --now testingagent-backup.timer nepolive-qa-healthcheck.service 2>/dev/null || true"
as_svc "mkdir -p ~/.local/bin ~/lib && npm install -g --prefix ~/lib @openai/codex >/dev/null && ln -sf ~/lib/bin/codex ~/bin/codex 2>/dev/null || true"
as_svc "command -v claude >/dev/null || curl -fsSL https://claude.ai/install.sh | bash"
as_svc "cd $RUNTIME && targets/nepolive/qa-clone/up.sh" || echo "qa-clone did not come up; see targets/nepolive/qa-clone/README.md"
sudo tailscale serve --bg 18401
sudo tailscale serve --bg --tcp 9443 tcp://127.0.0.1:9443

log "10/10 admin user: Claude memory, gh login, git branches"
sudo tar -C "$X" -xf "$X/agent/files.tar"
OLD_HOME=$(sudo find "$X/home" -mindepth 1 -maxdepth 1 -type d | head -1)
for p in .claude .claude.json .config/gh .ssh .gitconfig; do
  [[ -e "$OLD_HOME/$p" && ! -e "$HOME/$p" ]] && { mkdir -p "$(dirname "$HOME/$p")"; sudo cp -a "$OLD_HOME/$p" "$HOME/$p"; sudo chown -R "$(id -u):$(id -g)" "$HOME/$p"; }
done
# Claude keeps per-project memory under the checkout's path; map the old path to this one.
OLD_KEY=$(basename "$(sudo find "$OLD_HOME/.claude/projects" -mindepth 1 -maxdepth 1 -type d -name '*testingagent' | head -1)")
NEW_KEY=$(echo "$REPO" | sed 's#[/.]#-#g')
[[ -n "$OLD_KEY" && "$OLD_KEY" != "$NEW_KEY" && ! -e "$HOME/.claude/projects/$NEW_KEY" ]] && cp -a "$HOME/.claude/projects/$OLD_KEY" "$HOME/.claude/projects/$NEW_KEY"
[[ -d "$OLD_HOME/testingagent/.state" ]] && cp -an "$OLD_HOME/testingagent/.state/." "$REPO/.state/" 2>/dev/null; sudo chown -R "$(id -u):$(id -g)" "$REPO/.state"
sudo cp "$X/agent/testingagent.bundle" "$REPO/.state/contabo-branches.bundle"; sudo chown "$(id -u)" "$REPO/.state/contabo-branches.bundle"
git -C "$REPO" fetch -q "$REPO/.state/contabo-branches.bundle" 'refs/heads/*:refs/remotes/contabo-backup/*' || true

log "done: health check"
as_svc "cd $RUNTIME && bin/testingagent doctor --json" | tail -5 || true
curl -fsS -o /dev/null -w 'coordinator /health %{http_code}\n' http://127.0.0.1:18401/health || true
cat <<EOF

Redeploy finished. Still the owner's steps (they need a person):
  - Tailscale admin console: if the new node got a different name, rename it to "contabo" (tailnet URLs depend on it).
  - Re-check the Claude/Codex sign-in for ta-svc: bin/testingagent doctor; the restored sign-in may need a refresh.
  - Mac and other workers re-pair only if the coordinator URL changed.
Record the redeploy in docs/fleet/sites/contabo/CHANGELOG.md.
EOF
