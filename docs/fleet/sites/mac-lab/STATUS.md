# mac-lab status

Owned by the `mac-lab` agent; nobody else edits this file. Keep it ≤ 60 lines (PROTOCOL.md §3).

- **Updated:** 2026-11-28T19:35Z
- **Release tag deployed:** none
- **Account:** `glonepa`, owner-accepted exception 2026-11-28 (SITE_REPORT gap 1; handoff to `fedora-lab`).
- **Now:** M4.5. Owner override (2026-11-28): production iOS bundle ID + `prod_phase1` + launch against `staging-live` + agents may read its data and logs (handoff 1910).
  - iPhone 11 (…202E) runs "Nepo Live" 2.0.0 (35) = build `local-mac-dAOUpl` (prod_phase1, profile, `main` `c97c121b`), replacing TestFlight build 39. Launched, stable for 60 s.
  - Also installed: "[DEV] Nepo Live" (`.dev`, debug build `local-mac-etJNRE`), not launched.
  - Simulator builds blocked: Xcode 27.2 `lipo -verify_arch` vs Flutter 3.41.8.
- **Next:** M4.1 acceptance gate (G0 passed); synthetic Firebase plist must be well-formed (it crashes apps that configure Firebase natively); iOS `qa-clone` origin overlay (needs `fedora-lab`, see handoff) → C6 design note; M1.1 after O1.1.
- **Blocked (gate):** M1.1 needs O1.1 (policy + tags).
- **Blocked (owner):**
  - 1 TB HDD later (D-21; no UPS accepted). SSD ~58 GiB free, above the 40 GB floor.
  - OD-3 TestFlight part still open; no `stg` iOS scheme in the app yet.
- **Tailnet:** node online, untagged; one peer `vmi3696173` (the Contabo node, CONTRACTS.md §5; untagged) visible since 2026-11-28T17:00Z.
- **Last verified:** 2026-11-28T19:30Z: prod_phase1 build verify + codesign ok; launch ran 60 s with no crash; process running.
- **Open PRs:** #12 M4.5 iOS dev build; M4.5 production-ID override (stacked on #12)
