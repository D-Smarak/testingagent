# contabo status

Owned by the `contabo` agent; nobody else edits this file. Keep it ≤ 60 lines (PROTOCOL.md §3).

- **Updated:** 2026-11-28 17:35 UTC (second `contabo` session)
- **Release tag deployed:** none
- **Now:** K0.1 follow-up added (how T3 registers MCP servers: per provider instance; none registered today). K0.1 (discovery + staging baseline) and K0.2 (GCP latency) are done and committed on `fleet/contabo/K0.1-discovery`. **Not pushed yet:** `gh` is not signed in on this machine.
- **Next:**
  1. Owner: `gh auth login` + `gh auth setup-git`, and join the node to the tailnet (`sudo tailscale up`).
  2. Then I push the branch, open the PR `[contabo] K0.1 discovery`, and fill in the Tailnet section of SITE_REPORT.
  3. C4 is **drafted** on the local branch `fleet/contabo/C4-linux-service` (owner allowed drafting ahead of G0, 2026-11-28). Tested without host changes only; the live proof is part of K2.1. After G0: K1.1/K1.2 (need the tailnet policy, O1.1, and the external scan, F1.2).
  4. K6.1 (T3 isolation) may start right after G0 (see Urgent in SITE_REPORT), once the owner picks the design.
- **Blocked:**
  - Push + PR: no GitHub credential on this machine (README.md §3.1 step 4, §3.2 step 2).
  - Tailnet facts and K1.1: node is logged out of Tailscale.
  - K6.1 design: T3 and staging share the `nepolive` account; owner decision needed (SITE_REPORT, Proposed changes 1).
  - K3.1 source: two staging commits exist only on local worktree branches that `ta-svc` cannot read (Proposed changes 3).
- **Owner must read (SITE_REPORT "Urgent" and "Surprises"):**
  - T3 can become root: passwordless `sudo`, Docker socket, staging env files, all datastore ports.
  - Public SSH allows root login and passwords.
  - Root agent sessions (about 10 `codex` processes): please confirm they are yours.
  - `nepolive_messaging_beat` unhealthy for 9 days; no scheduled staging backup; reboot pending with `live-restore` off.
- **Staging baseline (use for every later check):** 6 URLs, 30 requests each, 0 non-2xx, medians 42–50 ms, p95 74–203 ms. Script: `infra/fleet/contabo/staging-baseline.sh`.
- **GCP region (D-14):** `asia-south1`, 2.8 ms median. The host is in the Mumbai area.
- **Last verified:** 2026-11-28 15:19 UTC, staging baseline script, all 200. Re-checked 16:40 UTC: `gh` still signed out, Tailscale still logged out, inbox empty.
- **Open PRs:** none. Two local branches wait for the GitHub sign-in: `fleet/contabo/K0.1-discovery`, `fleet/contabo/C4-linux-service`. Owner said to push the report as written.
- **Open handoffs sent:** `20261128-1540-contabo-to-fedora-lab-k01-facts.md` (in the same branch).
