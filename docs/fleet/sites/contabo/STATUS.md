# contabo status

Owned by the `contabo` agent; nobody else edits this file. Keep it ≤ 60 lines (PROTOCOL.md §3).

- **Updated:** 2026-11-28 17:05 UTC (third `contabo` session)
- **Release tag deployed:** none
- **Now:** K0.1 (discovery + staging baseline) and K0.2 (GCP latency) are done and in a PR. Pre-flight is complete: `gh` signed in, node on the tailnet.
- **Next:**
  1. Owner: read "Urgent" and "Surprises" in SITE_REPORT, merge the K0.1 PR.
  2. `fedora-lab`: F0.3 (handoff `20261128-1540-contabo-to-fedora-lab-k01-facts.md`), then G0.
  3. After G0: K1.1/K1.2 (need the tailnet policy and tags, O1.1, and the external scan, F1.2).
  4. C4 is **drafted** (PR open as a draft; owner allowed drafting ahead of G0, 2026-11-28). Tested without host changes only; the live proof is part of K2.1.
  5. K6.1 (T3 isolation) may start right after G0, once the owner picks the design.
- **Blocked:**
  - K6.1 design: T3 and staging share the `nepolive` account; owner decision needed (SITE_REPORT, Proposed changes 1).
  - K3.1 source: two staging commits exist only on local worktree branches that `ta-svc` cannot read (Proposed changes 3).
  - K1.1: node has no tag yet (O1.1).
- **Owner must read (SITE_REPORT "Urgent" and "Surprises"):**
  - T3 can become root: passwordless `sudo`, Docker socket, staging env files, all datastore ports.
  - Public SSH allows root login and passwords.
  - The GitHub credential here is the owner's own account with full `repo` scope, wider than README.md §3.1 plans.
  - Root agent sessions (about 10 `codex` processes): please confirm they are yours.
  - `nepolive_messaging_beat` unhealthy for 9 days; no scheduled staging backup; reboot pending with `live-restore` off.
  - Tailscale node key expiry is on for this server.
- **Staging baseline (use for every later check):** 6 URLs, 30 requests each, 0 non-2xx, medians 42–50 ms, p95 74–203 ms. Script: `infra/fleet/contabo/staging-baseline.sh`.
- **GCP region (D-14):** `asia-south1`, 2.8 ms median. The host is in the Mumbai area.
- **Tailnet:** `vmi3696173.tail27ad8b.ts.net`, no tag yet, peer seen: the Mac mini.
- **Last verified:** 2026-11-28 17:01 UTC, staging check after the tailnet join, all 200.
- **Open PRs:** #5 `fleet/contabo/K0.1-discovery` (K0.1 + K0.2 + handoff), #6 `fleet/contabo/C4-linux-service` (draft).
- **Open handoffs sent:** `20261128-1540-contabo-to-fedora-lab-k01-facts.md` (in the K0.1 PR).
