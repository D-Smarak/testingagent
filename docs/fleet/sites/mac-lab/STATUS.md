# mac-lab status

Owned by the `mac-lab` agent; nobody else edits this file. Keep it ≤ 60 lines (PROTOCOL.md §3).

- **Updated:** 2026-12-06T11:38Z
- **Release tag deployed:** none
- **Account:** `glonepa`, owner-accepted exception (D-15).
- **Now (D42):** `ta-large-phone` (5556) and `ta-small-phone` (5554) recovered under worker keep-alive and each has the matching bridged `prod_phase1` APK under `com.nepolive.nepo_live.dev`. `ta-iphone` (…8307) recovered under iOS keep-alive and the existing NepoLive build passed a local simulator explorer run. No physical devices were connected. The SSD had 28.04 GB available. Historical W10 reports and fixture caches remain on `/Volumes/TA-HDD/testingagent`.
- **Codex (D41):** The paired CLI worker uses the native Codex binary. The synthetic `codex:gpt-6-luna` probe passed all five checks. Evidence is under `.state/reports/fleet/W11/D40-disk-codex/`.
- **W10 history:** X8.2, the first W10 device suite, is done. Results are in handoff `20261203-1440`.
  - Bundle sha256 `8bf953b5b8c6…d249`.
  - P0, P1 and P8 ran at `a863261`; P2–P7 ran at `71ed631`.
  - Device matrix:
    - Redmi …fef1: P0, P1, P2, P4 and P8.
    - AVD `ta-small-phone` …5554: P4, and P6 slots at a863261.
    - `ta-iphone` simulator …8307: `ios-explore` 5 × 10 min, not comparable (no sign-in).
    - iPhone 11 …202E: BLOCKED (no loopback route).
- **Worker:** paired as `mac-lab` under the worker-only LaunchAgent, with a worker-scoped sleep assertion. Use `scripts/macos-service.sh status --worker-only` and `scripts/macos-service.sh restart --worker-only` from the runtime checkout. After a full host restart, the LaunchAgent needs a GUI login.
- **Next:** Contabo to review the local Android dashboard fallback patch and inventory the current Android grants. Prior W11 runs prove the `.dev` grants were in use on both emulators.
- **Blocked (D42 dashboard):** The iOS prompt disables Submit and the coordinator has no NepoLive iOS exploration job path for the D-28 bundle. The simulator's local grant and CLI explorer are proven. The Mac operator credential could not read fresh coordinator grant rows. See the D42 Contabo handoff.
- **Blocked (W10):**
  - NepoLive halves of P2, P4, P7 and P8: need the qa-clone forward `127.0.0.1:9443` (M4.2).
  - Cross-platform scenario: needs PR #34 merged and the coordinator runtime upgraded.
  - iPhone 11: no device→host route over usbmux.
- **Blocked (gate):** M1.1 needs O1.1 (policy + tags).
- **Blocked (owner):**
  - Claude sign-in on the Mac (`claude setup-token`; handoff `20261129-0711` step 6a).
  - OD-3 TestFlight part still open; no `stg` iOS scheme in the app yet.
- **Tailnet:** node online, untagged. Peer `contabo` (`contabo.tail27ad8b.ts.net`) answers ping.
- **Last verified (D42):** 2026-12-06T11:38Z. The paired coordinator acknowledged all three virtual devices in a heartbeat, worker routing matched each without a physical device, and staging and QA-clone health returned HTTP 200. Evidence is under `.state/reports/fleet/W11/D42-setup/`.
- **Previous verification:** 2026-12-03T14:40Z:
  - worker service running;
  - F1.2 scan run 4 reliable (0 unexpected ports);
  - typecheck passes.
- **2026-12-05 local code verification:** W10 coverage recovered from 11 to 18 routes in each of five synthetic seeds.
  Mid-run sign-in recovery passed synthetic relaunch and recipe-return tests. Evidence is under `.state/reports/fleet/W10/w10-plain-drop/`.
- **Open PRs for this maintenance:** none. `fleet/mac-lab/D42-setup` is local per the owner.
