# mac-lab status

Owned by the `mac-lab` agent; nobody else edits this file. Keep it ≤ 60 lines (PROTOCOL.md §3).

- **Updated:** 2026-12-06T08:36Z
- **Release tag deployed:** none
- **Account:** `glonepa`, owner-accepted exception (D-15).
- **Now (D40/D41):** Mac SSD at 11.95 GB free after reclaiming 2.78 GB of TestingAgent files. The paired CLI worker restarted with the native Codex binary and the synthetic `codex:gpt-6-luna` probe passed all five checks. Evidence is under `.state/reports/fleet/W11/D40-disk-codex/`.
- **W10 history:** X8.2, the first W10 device suite, is done. Results are in handoff `20261203-1440`.
  - Bundle sha256 `8bf953b5b8c6…d249`.
  - P0, P1 and P8 ran at `a863261`; P2–P7 ran at `71ed631`.
  - Device matrix:
    - Redmi …fef1: P0, P1, P2, P4 and P8.
    - AVD `ta-small-phone` …5554: P4, and P6 slots at a863261.
    - `ta-iphone` simulator …8307: `ios-explore` 5 × 10 min, not comparable (no sign-in).
    - iPhone 11 …202E: BLOCKED (no loopback route).
- **Worker:** paired as `mac-lab`, manually managed with `.state/fleet/w11/worker-env.sh`. Use `source .state/fleet/w11/worker-env.sh && bin/testingagent worker restart` from the runtime checkout.
- **Next:** PR #131 tracks integrating the Seatbelt fix already in the Mac runtime checkout.
- **Blocked (W10):**
  - NepoLive halves of P2, P4, P7 and P8: need the qa-clone forward `127.0.0.1:9443` (M4.2).
  - Cross-platform scenario: needs PR #34 merged and the coordinator runtime upgraded.
  - iPhone 11: no device→host route over usbmux.
- **Blocked (gate):** M1.1 needs O1.1 (policy + tags).
- **Blocked (owner):**
  - Claude sign-in on the Mac (`claude setup-token`; handoff `20261129-0711` step 6a).
  - 1 TB HDD later (D-21; no UPS accepted).
  - OD-3 TestFlight part still open; no `stg` iOS scheme in the app yet.
- **Tailnet:** node online, untagged. Peer `contabo` (`contabo.tail27ad8b.ts.net`) answers ping.
- **Last verified (D40/D41):** 2026-12-06T08:36Z. Worker paired and running, both existing AVD processes retained, staging and QA-clone health HTTP 200.
- **Previous verification:** 2026-12-03T14:40Z:
  - worker service running;
  - F1.2 scan run 4 reliable (0 unexpected ports);
  - typecheck passes.
- **2026-12-05 local code verification:** W10 coverage recovered from 11 to 18 routes in each of five synthetic seeds.
  Mid-run sign-in recovery passed synthetic relaunch and recipe-return tests. Evidence is under `.state/reports/fleet/W10/w10-plain-drop/`.
- **Open PRs:** #131 for the Mac Seatbelt fix. `fleet/mac-lab/D40-disk-codex` records this maintenance.
