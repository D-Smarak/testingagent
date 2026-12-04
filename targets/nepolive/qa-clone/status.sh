#!/usr/bin/env bash
# Health of qa-clone: container health, loopback-only ports, the pinned certificate, the health URLs, and that app
# containers have no egress. Prints names and results only. Exit 0 only if every check passes. Usage: status.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/common.sh"
[[ $# -eq 0 ]] || { echo "usage: $0" >&2; exit 2; }
fail=0
ok() { printf '  ok    %s\n' "$*"; }
bad() { printf '  FAIL  %s\n' "$*"; fail=1; }

echo "containers:"
mapfile -t names < <(qa_containers | sort)
[[ ${#names[@]} -gt 0 ]] || bad "no nepolive-qa containers (run up.sh)"
for c in "${names[@]}"; do
  if [[ "$c" == nepolive_qa_messaging_migrate ]]; then
    state="$(podman inspect --format '{{.State.Status}} {{.State.ExitCode}}' "$c")"
    if [[ "$state" == "exited 0" ]]; then ok "$c (one-shot, exited 0)"; else bad "$c ($state)"; fi
    continue
  fi
  h="$(qa_health "$c")"
  if [[ "$h" == healthy ]]; then ok "$c"; else bad "$c ($h)"; fi
done

echo "published ports (must all be 127.0.0.1):"
while read -r name ports; do
  [[ -z "$ports" ]] && continue
  for p in ${ports//,/ }; do
    if [[ "$p" == 127.0.0.1:* ]]; then ok "$name $p"; else bad "$name $p is not loopback"; fi
  done
done < <(podman ps --filter "label=com.docker.compose.project=$QA_PROJECT" --format '{{.Names}} {{.Ports}}')
for port in 9443 19825; do
  addrs="$(ss -ltnH "sport = :$port" | awk '{print $4}' | sort -u | tr '\n' ' ')"
  if [[ "$addrs" == "127.0.0.1:$port " ]]; then ok "listener :$port on $addrs"; else bad "listener :$port on '${addrs:-none}'"; fi
done

echo "TLS pin:"
pin_file="$QA_CONFIG_DIR/tls/pin.sha256"
served="$(openssl s_client -connect 127.0.0.1:9443 -servername localhost </dev/null 2>/dev/null \
  | openssl x509 -outform DER 2>/dev/null | sha256sum | cut -d' ' -f1)"
if [[ -s "$pin_file" && "$served" == "$(cat "$pin_file")" ]]; then ok "served certificate matches $served"
else bad "served certificate ${served:-none} does not match $pin_file"; fi

echo "health URLs:"
check_url() {  # name url [extra curl args]
  local name="$1" url="$2" code; shift 2
  code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 30 "$@" "$url" 2>/dev/null || true)"
  if [[ "$code" == 200 ]]; then ok "$name $url"; else bad "$name $url -> ${code:-no answer}"; fi
}
ca=(--cacert "$QA_CONFIG_DIR/tls/fullchain.pem")
check_url nginx "$QA_ORIGIN/nginx-health" "${ca[@]}"
check_url api "$QA_ORIGIN/api/schema/" "${ca[@]}"
check_url mailpit "$QA_MAILPIT/readyz"
if [[ -f "$QA_CONFIG_DIR/admin.enabled" ]]; then check_url admin "$QA_ORIGIN/superadmin/" "${ca[@]}"; fi

echo "egress from app containers (must be blocked):"
for c in nepolive_qa_api nepolive_qa_messaging; do
  podman container exists "$c" || continue
  if podman exec "$c" python -c "import socket; socket.create_connection(('1.1.1.1', 443), 3)" >/dev/null 2>&1; then
    bad "$c can reach the internet (is nepolive-qa_internal an internal network?)"
  else
    ok "$c has no route out"
  fi
done

manifest="$QA_CONFIG_DIR/build-manifest.json"
if [[ -f "$manifest" ]]; then
  echo "built from: $(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(" ".join(f"{k}={v[:12]}" for k,v in d["sha"].items()), "at", d["builtAt"])' "$manifest")"
fi
if [[ $fail == 0 ]]; then echo "qa-clone: healthy"; else echo "qa-clone: NOT healthy"; fi
exit $fail
