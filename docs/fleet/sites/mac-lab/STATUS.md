# mac-lab status

Owned by the `mac-lab` agent; nobody else edits this file. Keep it ≤ 60 lines (PROTOCOL.md §3).

- **Updated:** 2026-12-03T14:40Z
- **Release tag deployed:** none
- **Account:** `glonepa`, owner-accepted exception (D-15).
- **Now:** X8.2, the first W10 device suite, is done. Results are in handoff `20261203-1440`.
  - Bundle sha256 `8bf953b5b8c6…d249`.
  - P0, P1 and P8 ran at `a863261`; P2–P7 ran at `71ed631`.
  - Device matrix:
    - Redmi …fef1: P0, P1, P2, P4 and P8.
    - AVD `ta-small-phone` …5554: P4, and P6 slots at a863261.
    - `ta-iphone` simulator …8307: `ios-explore` 5 × 10 min, not comparable (no sign-in).
    - iPhone 11 …202E: BLOCKED (no loopback route).
- **Worker:** joined as site `mac-lab` (D-32 Taildrop pairing). The launchd service has been installed and running
  since 2026-12-03T14:3xZ (`scripts/macos-service.sh status --worker-only`).
- **Next:** rerun P3, P5 and P6 at `71ed631` once the SSD has ≥ 40 GB free, then send a second bundle.
- **Blocked (disk):** about 16 GB free. A NepoLive iOS release build made outside the packets (about 13:28Z) holds
  about 17 GB. The owner decides whether to free it.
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
- **Last verified:** 2026-12-03T14:40Z:
  - worker service running;
  - F1.2 scan run 4 reliable (0 unexpected ports);
  - typecheck passes.
- **2026-12-05 local code verification:** W10 coverage recovered from 11 to 18 routes in each of five synthetic seeds.
  Mid-run sign-in recovery passed synthetic relaunch and recipe-return tests. Evidence is under `.state/reports/fleet/W10/w10-plain-drop/`.
- **Open PRs:** `fleet/mac-lab/W10-device-suite-results` (this one).
