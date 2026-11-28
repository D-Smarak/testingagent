#!/usr/bin/env bash
# Staging health baseline for site `contabo` (task K0.1, PROTOCOL.md §8 step 4).
# Read-only: unauthenticated GET requests, response bodies discarded (no Class 1 data is read).
# Usage: staging-baseline.sh [rounds=3] [requests=10] [gap_seconds=2] [round_pause=20]
# Not included on purpose: /api/schema/ (4-12 s per request on the API container; too heavy for a probe).
# Output: one line per request "round url http_code time_total", then a summary table.
set -euo pipefail
ROUNDS="${1:-3}"; REQS="${2:-10}"; GAP="${3:-2}"; PAUSE="${4:-20}"
URLS=(
  "https://dev.nepolive.com/nginx-health"
  "https://dev.nepolive.com/superadmin/"
  "https://dev.nepolive.com/api/docs/"
  "https://app.nepolive.com/health"
  "https://admin.nepolive.com/nginx-health"
  "https://code.nepolive.com/nginx-health"
)
RAW="$(mktemp)"; trap 'rm -f "$RAW"' EXIT
for r in $(seq 1 "$ROUNDS"); do
  for _ in $(seq 1 "$REQS"); do
    for u in "${URLS[@]}"; do
      printf '%s %s ' "$r" "$u"
      curl -s -o /dev/null -m 15 -w '%{http_code} %{time_total}\n' "$u" || echo "000 15.0"
    done
    sleep "$GAP"
  done
  if [ "$r" -lt "$ROUNDS" ]; then sleep "$PAUSE"; fi
done | tee "$RAW"
echo "--- summary (UTC $(date -u +%Y-%m-%dT%H:%MZ)) url n non2xx median_ms p95_ms max_ms"
python3 - "$RAW" <<'PY'
import sys, collections, statistics
d = collections.defaultdict(list); bad = collections.Counter()
for line in open(sys.argv[1]):
    p = line.split()
    if len(p) != 4: continue
    _, url, code, t = p
    d[url].append(float(t) * 1000)
    if not code.startswith("2"): bad[url] += 1
for url, ts in d.items():
    ts.sort(); p95 = ts[min(len(ts) - 1, int(round(0.95 * len(ts))) - 1)]
    print(f"{url} {len(ts)} {bad[url]} {statistics.median(ts):.0f} {p95:.0f} {ts[-1]:.0f}")
PY
