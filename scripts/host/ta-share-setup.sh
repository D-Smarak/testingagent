#!/bin/bash
# D-42 (owner, 2026-12-06): the shared folder T3 Code reads TestingAgent exports and handoffs from.
# HOST CHANGE: run by the fleet lead as root on contabo, under PROTOCOL.md §8. Idempotent: safe to run again.
#
#   sudo bash scripts/host/ta-share-setup.sh            # apply
#   sudo bash scripts/host/ta-share-setup.sh --check    # report only, change nothing
#
# Result:
#   /srv/testingagent-share            ta-svc:ta-share 2750: the gate. Only ta-svc and group ta-share may enter.
#     exports/  shares/  handoffs/     ta-svc:ta-share 2750
#   group ta-share = {nepolive}        T3 Code (user nepolive) reads; only ta-svc (the coordinator) writes.
#   What the coordinator writes inside is 0755 folders / 0644 files (it runs in a rootless container without the
#   ta-share group, so it relies on the closed top folder, not on group inheritance).
#   /etc/tmpfiles.d/testingagent-share.conf   exports and share-link files older than 14 days are removed.
# Others (no group) get nothing. Nothing here is reachable from the network: the folder is local; share links are
# served by the coordinator on 127.0.0.1:18401 only. Class 1 bundles (staging screenshots/log excerpts) stay on this host.
#
# Afterwards (as ta-svc, from the runtime checkout): `bin/testingagent up` (or `python3 scripts/infra.py app`) regenerates
# compose.yaml; scripts/infra.py mounts the folder into the coordinator container when it exists and sets
# TA_SHARE_DIR=/srv/testingagent-share. A running `nepolive` session gets the new group only after a re-login: restart
# t3code.service at a quiet moment.
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin

DIR=${TA_SHARE_DIR:-/srv/testingagent-share}
OWNER=ta-svc
GROUP=ta-share
READER=nepolive
CHECK=0
[ "${1:-}" = "--check" ] && CHECK=1

case "$DIR" in
  /srv/*|/var/lib/*) ;;
  *) echo "refusing: TA_SHARE_DIR must be under /srv or /var/lib (got $DIR)" >&2; exit 65 ;;
esac

say() { printf '%s\n' "$*"; }
ok=1
id "$OWNER" >/dev/null 2>&1 || { say "missing user $OWNER (the TestingAgent service user)"; exit 66; }
id "$READER" >/dev/null 2>&1 || { say "missing user $READER (T3 Code)"; exit 66; }

if [ "$CHECK" = 1 ]; then
  getent group "$GROUP" >/dev/null && say "group $GROUP: $(getent group "$GROUP" | cut -d: -f4)" || { say "group $GROUP: missing"; ok=0; }
  for d in "$DIR" "$DIR/exports" "$DIR/shares" "$DIR/handoffs"; do
    if [ -d "$d" ]; then say "$d: $(stat -c '%U:%G %a' "$d")"; else say "$d: missing"; ok=0; fi
  done
  [ -f /etc/tmpfiles.d/testingagent-share.conf ] && say "tmpfiles rule: present" || { say "tmpfiles rule: missing"; ok=0; }
  [ "$ok" = 1 ] && say "share folder: ready" || say "share folder: not ready (run without --check as root)"
  exit 0
fi

[ "$(id -u)" = 0 ] || { echo "run as root (sudo)" >&2; exit 77; }

getent group "$GROUP" >/dev/null || groupadd --system "$GROUP"
id -nG "$READER" | tr ' ' '\n' | grep -qx "$GROUP" || usermod -a -G "$GROUP" "$READER"

install -d -o "$OWNER" -g "$GROUP" -m 2750 "$DIR"
for sub in exports shares handoffs; do install -d -o "$OWNER" -g "$GROUP" -m 2750 "$DIR/$sub"; done

cat > /etc/tmpfiles.d/testingagent-share.conf <<EOF
# D-42: TestingAgent exports for T3 Code. Managed by scripts/host/ta-share-setup.sh in the TestingAgent repository.
d $DIR 2750 $OWNER $GROUP -
d $DIR/exports 2750 $OWNER $GROUP 14d
d $DIR/shares 2750 $OWNER $GROUP 14d
d $DIR/handoffs 2750 $OWNER $GROUP -
EOF
systemd-tmpfiles --create /etc/tmpfiles.d/testingagent-share.conf

say "share folder ready: $DIR (owner $OWNER, group $GROUP = $(getent group "$GROUP" | cut -d: -f4), mode 2750)"
say "restart t3code.service at a quiet moment so user $READER picks up group $GROUP"
