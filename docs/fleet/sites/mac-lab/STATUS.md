# mac-lab status

Owned by the `mac-lab` agent; nobody else edits this file. Keep it ≤ 60 lines (PROTOCOL.md §3).

- **Updated:** 2026-12-06T08:49Z
- **Release tag deployed:** none
- **Account:** `glonepa`, owner-accepted exception (D-15).
- **Now (D40):** The APFS HDD holds 1.22 GB of completed reports, superseded builds, idle worktrees and old logs. SSD free space rose from 11.90 GB to 13.13 GB. The W10 report and historical fixture cache paths resolve to `/Volumes/TA-HDD/testingagent`. The live worker spool stays on the SSD. Evidence is under `.state/reports/fleet/W11/D40-hdd/`.
- **Codex (D41):** The paired CLI worker uses the native Codex binary. The synthetic `codex:gpt-6-luna` probe passed all five checks. Evidence is under `.state/reports/fleet/W11/D40-disk-codex/`.
- **W10 history:** X8.2, the first W10 device suite, is done. Results are in handoff `20261203-1440`.
  - Bundle sha256 `8bf953b5b8c6…d249`.
  - P0, P1 and P8 ran at `a863261`; P2–P7 ran at `71ed631`.
  - Device matrix:
    - Redmi …fef1: P0, P1, P2, P4 and P8.
    - AVD `ta-small-phone` …5554: P4, and P6 slots at a863261.
    - `ta-iphone` simulator …8307: `ios-explore` 5 × 10 min, not comparable (no sign-in).
    - iPhone 11 …202E: BLOCKED (no loopback route).
- **Worker:** paired as `mac-lab`, manually managed with `.state/fleet/w11/worker-env.sh`. Use `source .state/fleet/w11/worker-env.sh && bin/testingagent worker restart` from the runtime checkout.
- **Next:** Continue W11 on the paired worker. PRs #131 and #132 are merged.
- **Blocked (W10):**
  - NepoLive halves of P2, P4, P7 and P8: need the qa-clone forward `127.0.0.1:9443` (M4.2).
  - Cross-platform scenario: needs PR #34 merged and the coordinator runtime upgraded.
  - iPhone 11: no device→host route over usbmux.
- **Blocked (gate):** M1.1 needs O1.1 (policy + tags).
- **Blocked (owner):**
  - Claude sign-in on the Mac (`claude setup-token`; handoff `20261129-0711` step 6a).
  - OD-3 TestFlight part still open; no `stg` iOS scheme in the app yet.
- **Tailnet:** node online, untagged. Peer `contabo` (`host.example-tailnet.ts.net`) answers ping.
- **Last verified (D40):** 2026-12-06T08:49Z. The paired worker and both AVDs kept their process IDs. Both AVDs answered ADB. Staging and QA-clone health returned HTTP 200. The W10 path exposed 57 run manifests and both archived fixture caches passed the existing APK hash checks.
- **Previous verification:** 2026-12-03T14:40Z:
  - worker service running;
  - F1.2 scan run 4 reliable (0 unexpected ports);
  - typecheck passes.
- **2026-12-05 local code verification:** W10 coverage recovered from 11 to 18 routes in each of five synthetic seeds.
  Mid-run sign-in recovery passed synthetic relaunch and recipe-return tests. Evidence is under `.state/reports/fleet/W10/w10-plain-drop/`.
- **Open PRs for this maintenance:** none. `fleet/mac-lab/D40-hdd` is local per the owner.
