# mac-lab status

Owned by the `mac-lab` agent; nobody else edits this file. Keep it ≤ 60 lines (PROTOCOL.md §3).

- **Updated:** 2026-12-03T05:25Z
- **Release tag deployed:** none
- **Account:** `glonepa`, owner-accepted exception (D-15).
- **Now:** W10 night shift started: X8.2, the first W10 device suite (handoff `20261129-1246`; link note `20261130-1840`).
  - Step 0 link check **passed** at 05:25Z: `tailscale ping contabo` → pong from `contabo` (100.115.28.43), 55 ms
    (DERP bom, then direct over IPv6).
  - Coordinator `https://contabo.tail27ad8b.ts.net` reachable from the Mac (`/` answers 200 over the tailnet).
  - Correction: the peer is `contabo` (`contabo.tail27ad8b.ts.net`), not `vmi3696173`. No link failure was recorded
    under the old name.
- **Next:** check out `fleet/contabo/W10-exploration-intelligence` (`abdeaaf`; last code commit `d4a9705`), `npm ci`,
  grant `internal.testingagent.pilot`, stop the worker, run the packets preflight → P0 → … → P6 → bundle; fixture
  compile fixes (if any) in `fleet/mac-lab/W10-fixture-compile`; results in `fleet/mac-lab/W10-device-suite-results`.
- **Blocked (device):** at 05:25Z `adb devices` lists no Android phone; plug in and unlock the phones before preflight.
- **Blocked (gate):** M1.1 needs O1.1 (policy + tags).
- **Blocked (owner):**
  - 1 TB HDD later (D-21; no UPS accepted).
  - OD-3 TestFlight part still open; no `stg` iOS scheme in the app yet.
- **Tailnet:** node online, untagged; peer `contabo` (CONTRACTS.md §5) answers ping.
- **Last verified:** 2026-12-03T05:25Z: tailnet ping to `contabo`, coordinator reachable. C6 physical proof on the
  iPhone 11 over USB (PR #26, merged).
- **Open PRs:** this one (W10 night-shift start handshake).
