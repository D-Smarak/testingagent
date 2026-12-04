#!/usr/bin/env bash
# Wipe qa-clone data: remove its containers and every nepolive-qa_* volume (Postgres, Redis, RabbitMQ, MinIO,
# messaging media, chat SQLite, logs). Images, the TLS certificate (and so the pin) and flags.override are kept.
#   reset.sh --yes [--new-secrets]
#     --new-secrets  also discard the generated internal credentials; up.sh then makes new random ones
# Run up.sh afterwards for a fresh, empty stack. Touches nothing outside the nepolive-qa project.
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/common.sh"
yes=0 new_secrets=0
for arg in "$@"; do
  case "$arg" in
    --yes) yes=1 ;;
    --new-secrets) new_secrets=1 ;;
    *) echo "usage: $0 --yes [--new-secrets]" >&2; exit 2 ;;
  esac
done
[[ $yes == 1 ]] || { echo "this deletes all qa-clone data; re-run with --yes" >&2; exit 2; }
"${compose[@]}" --profile admin down --volumes --remove-orphans
# Anything left with the project prefix (for example from an older compose file) goes too; nothing else is touched.
mapfile -t leftover < <(podman volume ls -q --filter "name=^${QA_PROJECT}_")
if [[ ${#leftover[@]} -gt 0 ]]; then podman volume rm "${leftover[@]}" >/dev/null; fi
if [[ $new_secrets == 1 ]]; then
  rm -f "$QA_CONFIG_DIR"/{internal.json,postgres.env,rabbitmq.env,minio.env,server.env,messaging.env,chat.env,admin.credentials}
  echo "generated credentials discarded; up.sh will make new ones"
fi
echo "qa-clone data wiped; run $qa_here/up.sh"
