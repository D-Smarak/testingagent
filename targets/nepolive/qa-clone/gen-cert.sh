#!/usr/bin/env bash
# TestingAgent-generated `localhost` certificate for qa-clone nginx (127.0.0.1:9443, CONTRACTS.md section 3).
# Writes $QA_CONFIG_DIR/tls/{fullchain.pem,privkey.pem,pin.sha256} and prints the SHA-256 of the certificate (DER),
# the value for targets/nepolive/project.json -> environments.qa-clone.tls.pinnedSha256.
# Idempotent: an existing valid certificate is kept (the pin must stay stable). --force makes a new one; every worker
# and Flutter build that pins the old value must then be updated.
# Usage: gen-cert.sh [--force]
set -euo pipefail
umask 077
config="${QA_CONFIG_DIR:-$HOME/.config/nepolive-qa}"
tls="$config/tls"
mkdir -p "$tls" && chmod 700 "$config" "$tls"
cert="$tls/fullchain.pem" key="$tls/privkey.pem"

valid() {
  [[ -s "$cert" && -s "$key" ]] || return 1
  openssl x509 -in "$cert" -noout -checkend $((30 * 86400)) >/dev/null || return 1
  local san; san="$(openssl x509 -in "$cert" -noout -ext subjectAltName 2>/dev/null)"
  [[ "$san" == *"DNS:localhost"* && "$san" == *"IP Address:127.0.0.1"* ]] || return 1
  # The key must belong to the certificate.
  [[ "$(openssl x509 -in "$cert" -noout -pubkey | openssl sha256)" == "$(openssl pkey -in "$key" -pubout | openssl sha256)" ]]
}

if [[ "${1:-}" == "--force" ]] || ! valid; then
  tmp="$(mktemp -d "$tls/.new.XXXXXX")"
  trap 'rm -rf "$tmp"' EXIT
  openssl req -x509 -newkey rsa:3072 -nodes -sha256 -days 825 \
    -keyout "$tmp/privkey.pem" -out "$tmp/fullchain.pem" \
    -subj "/CN=localhost/O=TestingAgent qa-clone" \
    -addext "subjectAltName=DNS:localhost,IP:127.0.0.1" \
    -addext "basicConstraints=critical,CA:FALSE" \
    -addext "keyUsage=critical,digitalSignature,keyEncipherment" \
    -addext "extendedKeyUsage=serverAuth" 2>/dev/null
  chmod 600 "$tmp/privkey.pem"; chmod 644 "$tmp/fullchain.pem"
  mv -f "$tmp/privkey.pem" "$key"; mv -f "$tmp/fullchain.pem" "$cert"
  echo "generated a new localhost certificate in $tls" >&2
else
  echo "kept the existing localhost certificate in $tls" >&2
fi
valid || { echo "certificate check failed" >&2; exit 1; }
pin="$(openssl x509 -in "$cert" -outform DER | sha256sum | cut -d' ' -f1)"
printf '%s\n' "$pin" > "$tls/pin.sha256"; chmod 644 "$tls/pin.sha256"
echo "not after: $(openssl x509 -in "$cert" -noout -enddate | cut -d= -f2)" >&2
echo "environments.qa-clone.tls.pinnedSha256:" >&2
echo "$pin"
