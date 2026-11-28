# contabo status

Owned by the `contabo` agent; nobody else edits this file. Keep it ≤ 60 lines (PROTOCOL.md §3).

- **Updated:** 2026-11-28 18:15 UTC (sixth `contabo` session)
- **Release tag deployed:** none
- **Now:** W0 work is merged (K0.1, K0.2) and F0.3 folded it into the contracts (v1.1, D-14 to D-17). Waiting for the owner to declare G0. C4 code is on `master`, **not proven yet** (K2.1).
- **Next:**
  1. Owner: tell `fedora-lab` that G0 passed (then F1.1 policy file and F1.2 external scan start); later apply the policy and tags (O1.1). Still open on the owner's side: OD-11 (SSH), the GitHub credential, Tailscale key expiry.
  2. `fedora-lab`: F1.1, F1.2 after G0.
  3. This site after G0 + O1.1 + F1.2: K1.1 (allow/deny proofs), K1.2 (public ports; asks OD-11).
  4. K2.1 (after G1 and a release tag or current `master`): create `ta-svc`, install Podman, prove C4 across a service restart and a reboot.
  5. K6.1 is dropped (D-16). K6.2 stays (after G2 and C1).
- **Blocked:**
  - K2.1 prep (read-only, 2026-11-28): `apt-get install --simulate podman uidmap` = 15 new packages, 0 upgraded, 0 removed, no Docker package touched; Ubuntu ships Podman 4.9.3 (risk: TestingAgent was built against a newer Podman on Fedora; first thing K2.1 proves). Installs must use `NEEDRESTART_MODE=l` (AGENT.md §4 rule 8).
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
- **Open PRs:** `fleet/contabo/K0.1-agent-md-d16` (AGENT.md follows D-16/D-17; this status).
- **Open handoffs sent:** to `fedora-lab`: `20261128-1750-…-owner-answers.md` (answered by #8; status flips in its next session); to `mac-lab`: `20261128-1751-…-storage-freed.md`.
