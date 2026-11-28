# contabo changelog

Append-only. One entry per change to this live machine: date (UTC), task ID, what, why, blast radius,
rollback command, result (PROTOCOL.md §3). The entry is written before the change; the result is added after.

## 2026-11-28 — K0.1 / K0.2 — no changes made

- **What:** read-only discovery, staging health baseline, GCP latency. **No change to the host:** no package, service, container, firewall, user or configuration was touched.
- **Files created (all inside `/home/ta-agent`):** `.state/fleet/site`, `.state/fleet/session.lock` (removed at session end), raw evidence under `.state/reports/fleet/W0/K0.1/`, and the committed files of this branch.
- **Traffic sent to `staging-live`:** 12 single probes to find health URLs, then 210 baseline requests and 18 script-check requests. All unauthenticated `GET`, response bodies discarded.
  - Honest note: 30 of those went to `/api/schema/`, which turned out to cost 4–12 s of API time each. No error followed (all 200, container stayed `healthy`), but it was more load than a probe should cause. That URL is removed from the baseline script.
- **Commands run as other users (read-only):** `git rev-parse`/`status`/`log` in the deployed checkouts and reachability tests (`sudo -n true`, `test -r`, loopback TCP connects) as `nepolive`. No file content, database row or log line of staging was read.
- **Blast radius:** none. **Rollback:** nothing to roll back.
- **Result:** done. Staging baseline after discovery: 6 URLs, 0 non-2xx.
