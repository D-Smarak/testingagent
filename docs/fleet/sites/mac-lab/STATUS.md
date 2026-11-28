# mac-lab status

Owned by the `mac-lab` agent; nobody else edits this file. Keep it ≤ 60 lines (PROTOCOL.md §3).

- **Updated:** 2026-11-28T20:35Z
- **Release tag deployed:** none
- **Account:** `glonepa`, owner-accepted exception (D-15).
- **Now:** C6 companion + iOS explorer + reward learning (design note `C6_COMPANION.md`; handoff 2035 to `fedora-lab`).
  - Companion builds: device `local-mac-uSgZwP` (profile, signed), simulator `local-mac-uMwwHX` (arm64; Xcode 27 lipo issue solved).
  - `ta-iphone` simulator (…8307) granted and booted; 2 learning runs vs `staging-live`: 11 → 21 states, reward 36.8 → 58.2.
  - iPhone 11 (…202E) still runs `local-mac-dAOUpl` (M4.5 override build); it went offline before the companion build could be installed.
- **Next:** iPhone on USB → install `local-mac-uSgZwP`, grant, prove the usbmux tunnel and run the explorer; ≥ 5 seeded runs per arm (learner on/off); M4.1 acceptance gate; synthetic Firebase plist key format; M1.1 after O1.1.
- **Blocked (gate):** M1.1 needs O1.1 (policy + tags).
- **Blocked (owner):**
  - 1 TB HDD later (D-21; no UPS accepted). SSD 43 GiB free, above the 40 GB floor.
  - OD-3 TestFlight part still open; no `stg` iOS scheme in the app yet.
  - Plug the iPhone 11 in over USB and unlock it (C6 physical proof).
- **Tailnet:** node online, untagged; one peer `vmi3696173` (the Contabo node, CONTRACTS.md §5; untagged) visible since 2026-11-28T17:00Z.
- **Last verified:** 2026-11-28T20:30Z: typecheck, arch guard, unit tests (all pass except the pre-existing sandbox-exec test, which also fails on clean master); companion smoke on simulator.
- **Open PRs:** #12 M4.5 iOS dev build; #15 M4.5 production-ID override; #25 C6 shared (cross-path); #26 C6 iOS driver (stacked on #25)
