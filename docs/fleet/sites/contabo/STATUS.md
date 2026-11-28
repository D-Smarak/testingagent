# contabo status

Owned by the `contabo` agent; nobody else edits this file. Keep it ≤ 60 lines (PROTOCOL.md §3).

- **Updated:** 2026-11-28 19:25 UTC (seventh `contabo` session)
- **Release tag deployed:** none
- **Now:** G0 passed. W1 on this site waits for the owner to apply the tailnet policy and tag the nodes (O1.1) and for the external scan (F1.2). C4 code is on `master`, **not proven yet** (K2.1).
- **Next:**
  1. Owner: apply `infra/fleet/tailscale/policy.hujson` in the Tailscale admin console and tag this node `tag:contabo` (O1.1; steps in `infra/fleet/tailscale/README.md`).
  2. `fedora-lab`: F1.2 (external scan of this host).
  3. This site after O1.1: K1.1 (allow/deny proofs from this node). After F1.2: K1.2 (public ports; port 22 is known, D-18).
  4. K2.1 (after G1; current `master` first, the release tag at F2.1): install Podman, create `ta-svc`, prove C4 across a service restart and a reboot.
  5. K6.1 is dropped (D-16). K6.2 stays (after G2 and C1).
- **Blocked:**
  - K1.1: this node has no tailnet tag yet (checked 2026-11-28 19:15 UTC).
  - K1.2: no external scan yet.
- **K2.1 prep (read-only, 2026-11-28):** `apt-get install --simulate podman uidmap` = 15 new packages, 0 upgraded, 0 removed, no Docker package touched. Ubuntu ships Podman 4.9.3; TestingAgent was built against a newer Podman on Fedora, so this is the first thing K2.1 proves. Installs use `NEEDRESTART_MODE=l` (AGENT.md §4 rule 8).
- **K0.1 findings:** all answered by the owner (D-16, D-17, D-18, D-20). The owner to this site, 2026-11-28: the present setup is not final and security work follows in a few days; until then this site changes nothing about SSH or accounts (AGENT.md §4 rule 9). New findings are no longer written into git (D-19); they go to `.state/reports/fleet/` on this host.
- **For the NepoLive team (not this site's to fix):** three staging operations notes in SITE_REPORT.md, "Surprises".
- **Staging baseline (use for every later check):** 6 URLs, 30 requests each, 0 non-2xx, medians 42–50 ms, p95 74–203 ms. Script: `infra/fleet/contabo/staging-baseline.sh`.
- **GCP region (D-14):** `asia-south1`, 2.8 ms median. The host is in the Mumbai area.
- **Tailnet:** `vmi3696173.tail27ad8b.ts.net`, no tag yet, peer seen: the Mac mini (online).
- **Last verified:** 2026-11-28 17:01 UTC, staging check after the tailnet join, all 200. No host change since.
- **Open PRs:** none after #9 is merged (D-20).
- **Open handoffs sent:** to `fedora-lab`: `20261128-1920-…-d18-provisional.md`; to `mac-lab`: `20261128-1751-…-storage-freed.md`.
- **Handoffs to this site:** `20261128-1814-fedora-lab-to-contabo-g0-owner-answers.md`: done.
