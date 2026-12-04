#!/usr/bin/env bash
# Stop and remove the qa-clone containers (compose project nepolive-qa). Volumes, images and config are kept,
# so up.sh brings the same data back. Idempotent. Usage: down.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/common.sh"
[[ $# -eq 0 ]] || { echo "usage: $0" >&2; exit 2; }
# Always include the admin profile so its container goes too, whatever was last enabled.
"${compose[@]}" --profile admin down --remove-orphans
echo "qa-clone stopped; volumes kept ($(podman volume ls -q --filter "name=^${QA_PROJECT}_" | wc -l) nepolive-qa_* volumes)"
