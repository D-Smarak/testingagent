#!/usr/bin/env bash
# Full off-site backup of TestingAgent's part of the contabo host, as one GPG-encrypted archive.
#
# Scope (owner, 2026-12-07): TestingAgent only. staging-live, T3 Code and the nepolive user are NOT included.
# Run as the admin user (ta-agent) with sudo:  infra/fleet/contabo/offsite-backup.sh [--send <tailnet-node>]
#
# What goes in (everything that cannot be rebuilt from GitHub):
#   ta-svc     runtime .secrets/, .state/ (fresh restic snapshot + database dump + artifacts), runtime local diff,
#              OpenBao and SeaweedFS volumes, ~/.config (user units, registries), ~/.claude*, ~/.codex,
#              /srv/testingagent-share, ~/qa-src (the NepoLive sources at staging's SHAs that qa-clone builds
#              from; some of those commits exist only on this host, D-17)
#   ta-agent   ~/.claude (memory, settings), ~/.claude.json, ~/.config/gh, ~/.ssh, ~/.gitconfig,
#              working checkout .state/, a git bundle of every local branch
#   host       ceiling drop-in, bwrap AppArmor profile, tailscale serve config, package list
# Rebuildable things stay out: container images, node_modules, .tools, upstreams, qa-clone volumes (synthetic,
# re-seeded by targets/nepolive/qa-clone/up.sh).
#
# The archive is encrypted with a random passphrase written next to it (mode 0600). Move the passphrase into a
# password manager and keep it apart from the archive. Never commit either file.
set -euo pipefail

SEND_TO=""
[[ "${1:-}" == "--send" ]] && SEND_TO="${2:?node name}"

RUNTIME_USER=ta-svc
RUNTIME_HOME=/home/$RUNTIME_USER
RUNTIME=$RUNTIME_HOME/testingagent
AGENT_HOME=${AGENT_HOME:-$HOME}
WORK=$AGENT_HOME/testingagent
OUT=${OUT:-$AGENT_HOME/offsite-backup}
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
NAME=contabo-testingagent-$STAMP
STAGE=$(mktemp -d /var/tmp/ta-offsite.XXXXXX)
trap 'sudo rm -rf "$STAGE"' EXIT
sudo chmod 700 "$STAGE"
mkdir -p "$OUT"; chmod 700 "$OUT"

as_svc() { sudo -iu "$RUNTIME_USER" bash -c "export XDG_RUNTIME_DIR=/run/user/\$(id -u); $1"; }
log() { printf '[%s] %s\n' "$(date -u +%H:%M:%S)" "$*"; }

log "1/6 fresh TestingAgent snapshot (database dump + artifacts, restore-checked)"
as_svc "cd $RUNTIME && bin/testingagent backup --restore-check"

log "2/6 OpenBao and SeaweedFS volumes"
sudo mkdir -p "$STAGE/svc/volumes"
for v in testingagent_bao_data testingagent_seaweed_data; do
  # podman cannot write to a piped /dev/stdout under sudo -i, so export to a file in ta-svc's home first.
  as_svc "podman volume export -o ~/.cache/offsite-$v.tar $v"
  sudo mv "$RUNTIME_HOME/.cache/offsite-$v.tar" "$STAGE/svc/volumes/$v.tar"
done

log "3/6 ta-svc files"
as_svc "cd $RUNTIME && git -c safe.directory='*' rev-parse HEAD" | sudo tee "$STAGE/svc/runtime-commit.txt" >/dev/null
as_svc "cd $RUNTIME && git -c safe.directory='*' diff" | sudo tee "$STAGE/svc/runtime-local.diff" >/dev/null
sudo tar -C / --ignore-failed-read -cf "$STAGE/svc/files.tar" \
  --exclude="${RUNTIME#/}/.state/restore-check" \
  "${RUNTIME#/}/.secrets" "${RUNTIME#/}/.state" \
  "${RUNTIME_HOME#/}/.config" "${RUNTIME_HOME#/}/.claude" "${RUNTIME_HOME#/}/.claude.json" "${RUNTIME_HOME#/}/.codex" \
  srv/testingagent-share \
  "${RUNTIME_HOME#/}/qa-src"

log "4/6 agent home and git"
sudo mkdir -p "$STAGE/agent"
git -C "$WORK" bundle create "$STAGE/agent.bundle" --all 2>/dev/null
sudo mv "$STAGE/agent.bundle" "$STAGE/agent/testingagent.bundle"
sudo tar -C / --ignore-failed-read -cf "$STAGE/agent/files.tar" \
  --exclude="${AGENT_HOME#/}/.claude/projects/*/tool-results" \
  "${AGENT_HOME#/}/.claude" "${AGENT_HOME#/}/.claude.json" "${AGENT_HOME#/}/.config/gh" \
  "${AGENT_HOME#/}/.ssh" "${AGENT_HOME#/}/.gitconfig" "${WORK#/}/.state"

log "5/6 host configuration"
sudo mkdir -p "$STAGE/host"
sudo cp /etc/systemd/system/user-*.slice.d/50-testingagent-ceiling.conf "$STAGE/host/" 2>/dev/null || true
sudo cp /etc/apparmor.d/bwrap "$STAGE/host/apparmor-bwrap" 2>/dev/null || true
sudo tailscale serve status --json | sudo tee "$STAGE/host/tailscale-serve.json" >/dev/null
dpkg-query -W -f='${Package}\n' | sudo tee "$STAGE/host/packages.txt" >/dev/null
id "$RUNTIME_USER" | sudo tee "$STAGE/host/ids.txt" >/dev/null
getent group ta-share | sudo tee -a "$STAGE/host/ids.txt" >/dev/null

log "6/6 encrypt"
PASS=$OUT/$NAME.passphrase
( umask 077; head -c 48 /dev/urandom | base64 -w0 > "$PASS" )
sudo tar -C "$STAGE" -cf - . | zstd -q -T2 -10 \
  | gpg --batch --yes --pinentry-mode loopback --symmetric --cipher-algo AES256 --passphrase-file "$PASS" \
        -o "$OUT/$NAME.tar.zst.gpg"
( cd "$OUT" && sha256sum "$NAME.tar.zst.gpg" > "$NAME.sha256" )
log "archive: $OUT/$NAME.tar.zst.gpg ($(du -h "$OUT/$NAME.tar.zst.gpg" | cut -f1))"

# Prove the archive decrypts and lists, without unpacking it.
gpg --batch --quiet --pinentry-mode loopback --passphrase-file "$PASS" -d "$OUT/$NAME.tar.zst.gpg" \
  | zstd -dq | tar -tf - > "$OUT/$NAME.contents.txt"
log "verified: $(wc -l < "$OUT/$NAME.contents.txt") entries decrypt and list"

if [[ -n "$SEND_TO" ]]; then
  log "sending to $SEND_TO over Taildrop"
  sudo tailscale file cp "$OUT/$NAME.tar.zst.gpg" "$OUT/$NAME.sha256" "$OUT/$NAME.passphrase" "$SEND_TO:"
fi
