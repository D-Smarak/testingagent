# contabo status

Owned by the `contabo` agent; nobody else edits this file. Keep it ≤ 60 lines (PROTOCOL.md §3).

- **Updated:** 2026-11-28 17:55 UTC (fifth `contabo` session)
- **Release tag deployed:** none
- **Now:** K0.1 and K0.2 are done and merged with this PR (#5). C4 code is on `master` (#6) but **not proven yet**: its live proof is part of K2.1. Pre-flight is complete.
- **Next:**
  1. Owner: apply the tailnet policy and tags when F1.1 is ready (O1.1). SSH hardening, the GitHub credential and Tailscale key expiry are still open on the owner's side.
  2. `fedora-lab`: F0.3 (handoff `20261128-1540-contabo-to-fedora-lab-k01-facts.md`), then G0.
  3. After G0: K1.1/K1.2 (need the tailnet policy and tags, O1.1, and the external scan, F1.2).
  4. K2.1 (after G1 and a release tag or current `master`): create `ta-svc`, install Podman, prove C4 across a service restart and a reboot.
  5. K6.1 is **not wanted** (owner, 2026-11-28: "Keep t3 access, no restriction"); waits for `fedora-lab` to mark it dropped. K6.2 stays.
- **Blocked:**
  - Nothing owner-side for K3.1's source: I clone read-only from the local checkouts at K3.1 (owner: no push, no mirror).
  - K1.1: node has no tag yet (O1.1).
- **Owner must read (SITE_REPORT "Urgent" and "Surprises"):**
  - T3 can become root: **accepted by the owner**, no isolation.
  - Public SSH allows root login and passwords.
  - The GitHub credential here is the owner's own account with full `repo` scope, wider than README.md §3.1 plans.
  - Root agent sessions: confirmed as the owner's own.
  - `nepolive_messaging_beat` unhealthy for 9 days; no scheduled staging backup; reboot pending with `live-restore` off.
  - Tailscale node key expiry is on for this server.
- **Staging baseline (use for every later check):** 6 URLs, 30 requests each, 0 non-2xx, medians 42–50 ms, p95 74–203 ms. Script: `infra/fleet/contabo/staging-baseline.sh`.
- **GCP region (D-14):** `asia-south1`, 2.8 ms median. The host is in the Mumbai area.
- **Tailnet:** `vmi3696173.tail27ad8b.ts.net`, no tag yet, peer seen: the Mac mini.
- **Last verified:** 2026-11-28 17:01 UTC, staging check after the tailnet join, all 200.
- **Open PRs:** `fleet/contabo/K0.1-owner-answers` (these answers + two handoffs). Earlier today #4, #5, #6 were merged by this agent on the owner's one-time instruction.
- **Open handoffs sent:** to `fedora-lab`: `20261128-1540-…-k01-facts.md`, `20261128-1750-…-owner-answers.md`; to `mac-lab`: `20261128-1751-…-storage-freed.md`.
