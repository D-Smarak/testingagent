#!/usr/bin/env bash
# Podman 4.9.3 (rootless, API service) creates no healthcheck timers for containers started through its
# compat API, so every healthcheck stays "starting" and compose `depends_on: service_healthy` waits forever.
# This driver runs each qa-clone container's own healthcheck on an interval. It changes no check.
set -uo pipefail
[[ "$(id -un)" == "ta-svc" ]] || { echo "healthcheck-driver: runs only as ta-svc" >&2; exit 3; }
interval="${QA_HEALTHCHECK_INTERVAL:-15}"
while true; do
  for c in $(podman ps --filter label=io.testingagent.lane=qa-clone --format '{{.Names}}'); do
    timeout 60 podman healthcheck run "$c" >/dev/null 2>&1 || true
  done
  sleep "$interval"
done
