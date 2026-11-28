# mac-lab status

Owned by the `mac-lab` agent; nobody else edits this file. Keep it ≤ 60 lines (PROTOCOL.md §3).

- **Updated:** 2026-11-28T16:25Z
- **Release tag deployed:** none
- **Now:** M0.1 discovery done → `SITE_REPORT.md`; PR `fleet/mac-lab/M0.1-discovery` open for owner review.
- **Next:** M4.1 acceptance gate (after G0), M1.1 tailnet proofs (after O1.1).
- **Blocked (owner):**
  - Which macOS account the fleet worker runs in: currently `glonepa` (admin, owner's other work); `testingagent` exists but is also admin (SITE_REPORT gap 1).
  - SSD ~33 GiB free, below the 40 GB floor; 1 TB HDD not attached (gaps 2–3).
  - No UPS detected (gap 4).
- **Last verified:** 2026-11-28 discovery (Xcode 27.2, iOS 27.2 runtime, Node 24, JDK 17, Flutter 3.47.9, Codex signed in; tailnet node online, untagged, 0 peers).
- **Open PRs:** M0.1 discovery
