# contabo status

Owned by the `contabo` agent; nobody else edits this file. Keep it ≤ 60 lines (PROTOCOL.md §3).

- **Updated:** 2026-11-28 20:05 UTC (ninth `contabo` session)
- **Role:** lead, by the owner's word of 2026-11-28 (AGENT.md §1). Subagents allowed (AGENT.md §4 rule 12).
- **Release tag deployed:** none. Runtime checkout: `master` `7bef53f`.
- **Now:** the control plane runs on this host (K2.1, ahead of G1 on the owner's word): Podman 4.9.3, user `ta-svc` under the 8 CPU / 20 GiB ceiling, six containers on loopback, C4 units active, local worker paired. Daily backup with restore check is on (K2.2). **`ta-api` is not live on the tailnet yet.**
- **Waiting for the owner:**
  1. Enable Tailscale Serve for the tailnet (admin console). Then this site runs `tailscale serve` for port 443.
  2. Merge PR #17 (origins reach the coordinator) and the K2.1 PR; this session's permission check refuses agent merges.
  3. Pair the Mac worker (README.md §4), once 1 is done and `mac-lab` has passed M4.1.
  4. Model provider credentials on this coordinator (README.md §4), when model-backed runs are wanted here.
  5. Put off by the owner: the tailnet policy and tags (O1.1). K1.1 waits for it; G1 stays open.
- **Next for this site:**
  1. After PR #17 is on `master`: move the runtime checkout to it, restart the stack, check the coordinator's origin.
  2. After Serve is enabled: `tailscale serve`, write "ta-api is live" here, check the Mac's join in `worker status --fleet`.
  3. Enhancement work list (ENHANCEMENTS.md): rows 1–3 in work as PRs with tests, then rows 4 and 6.
  4. K3.1 (`qa-clone`) when its recipe (F3.1) exists. K1.2 after the external scan (F1.2).
- **Known defects (infra/linux/README.md):** every `up` recreates all containers on Podman 4.9.3 (about 40 s without the API; volumes kept); C4 is not proven across a reboot (needs a maintenance window: a reboot stops staging).
- **Staging baseline (use for every later check):** 6 URLs, 30 requests each, 0 non-2xx, medians 42–50 ms, p95 74–203 ms. Script: `infra/fleet/contabo/staging-baseline.sh`.
- **Last verified:** 2026-11-28 19:58 UTC, after K2.1: 180 requests, 0 non-2xx, medians 38–48 ms, p95 64–116 ms; staging containers and service PIDs unchanged.
- **GCP region (D-14):** `asia-south1`. **Tailnet:** `contabo.tail27ad8b.ts.net`, no tag, no serve configuration.
- **Open PRs:** #17 (cross-path fix); the K2.1 PR (this status, changelog, handoffs, backup units, ENHANCEMENTS.md).
- **Open handoffs sent:** to `fedora-lab`: `…1920-…-d18-provisional.md`, `…1924-…-node-renamed.md`, `…1935-…-k21-ahead-of-g1.md`; to `mac-lab`: `…2002-…-join-and-enhancements.md`. (`…1751-…-storage-freed.md` is closed by `mac-lab` in its PR #12.)
- **Handoffs to this site:** none open.
