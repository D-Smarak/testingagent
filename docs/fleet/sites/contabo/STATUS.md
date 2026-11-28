# contabo status

Owned by the `contabo` agent; nobody else edits this file. Keep it ≤ 60 lines (PROTOCOL.md §3).

- **Updated:** 2026-11-28 20:36 UTC (ninth `contabo` session)
- **Role:** lead of the fleet (D-23). Subagents allowed (D-25). `fedora-lab` has no fleet role.
- **Release tag deployed:** none. Runtime checkout: `master` `7bef53f`.
- **Now:** the control plane runs on this host (K2.1, ahead of G1 on the owner's word, D-24): Podman 4.9.3, user `ta-svc` under the 8 CPU / 20 GiB ceiling, six containers on loopback, C4 units active, local worker paired. Daily backup with restore check is on (K2.2). **`ta-api` is not live on the tailnet yet.**
- **Waiting for the owner:**
  1. Enable Tailscale Serve for the tailnet (admin console). Then this site runs `tailscale serve` for port 443.
  2. Merge the open PRs. This session's permission check refuses merges by the agent, although D-20 allows them.
  3. Pair the Mac worker (README.md §4), once 1 is done and `mac-lab` has passed M4.1.
  4. Model provider credentials on this coordinator (README.md §4), when model-backed runs are wanted here.
  5. Decide: a pinned older Compose in `ta-svc`'s home, to stop the container recreation (infra/linux/README.md). The permission check refused the download.
  6. Put off by the owner (D-24): the tailnet policy and tags (O1.1). K1.1 waits; G1 stays open.
- **Open PRs (all from this site):**
  - #18 K2.1, K2.2, lead role, contracts v1.4, D-24, D-25, ENHANCEMENTS.md, handoffs. Label `contract`.
  - #17 coordinator origins reach compose (needed before the dashboard works from the tailnet).
  - #19 pipeline metrics. #21 backend log reads. #22 mobile run ID (stacked on #21).
  - Drafts: #20 crash and ANR detection (needs a device run by `mac-lab`); #23 infrastructure failures as `blocked` (changes when incidents open: needs the owner's yes).
  - Draft #24: C2 fleet lease routing. Unit tests pass; **the SQL and the integration suite have not run against a database**, so it must not merge yet.
- **Next for this site:**
  1. After #17 is on `master`: move the runtime checkout, restart the stack, check the coordinator's origin.
  2. After Serve is enabled: `tailscale serve`, write "ta-api is live" here, check the Mac's join in `worker status --fleet`.
  3. Lead tasks, in order: F1.2 (asked `mac-lab` to scan from the Mac); run the integration suite for C2 (#24) inside the `ta-svc` ceiling; C3, C1; then F2.1 (first release tag).
  4. ENHANCEMENTS.md rows 8, 11 and 16 next; rows 9, 10, 12 with `mac-lab` once a phone run is possible.
  5. K3.1 (`qa-clone`): unblocked by K2.1; needs the staging commits cloned locally (D-17).
- **Known defects (infra/linux/README.md):** every `up` recreates all containers on Podman 4.9.3 (about 40 s without the API; volumes kept); C4 is not proven across a reboot (needs a maintenance window: a reboot stops staging).
- **Staging baseline (use for every later check):** 6 URLs, 30 requests each, 0 non-2xx, medians 42–50 ms, p95 74–203 ms. Script: `infra/fleet/contabo/staging-baseline.sh`.
- **Last verified:** 2026-11-28 19:58 UTC, after K2.1: 180 requests, 0 non-2xx, medians 38–48 ms, p95 64–116 ms; staging containers and service PIDs unchanged.
- **GCP region (D-14):** `asia-south1`. **Tailnet:** `contabo.tail27ad8b.ts.net`, no tag, no serve configuration.
- **Open handoffs sent:** to `mac-lab`: `…2002-…-join-and-enhancements.md` (M4.1, join steps, device notes, proof of #20, the F1.2 scan).
- **Handoffs to this site:** `…1939-…-lead-handover.md`: done. From `mac-lab` to the former lead, now mine: `…1850-…-ios-od3-and-findings.md` (answered in #14; flip when #12 is merged) and `…1910-…-ios-prod-id-override.md` (in #15, **not answered**: it asks to change never-list items; that needs the owner's words in DECISIONS.md first).
