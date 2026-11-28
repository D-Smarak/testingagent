# mac-lab status

Owned by the `mac-lab` agent; nobody else edits this file. Keep it ≤ 60 lines (PROTOCOL.md §3).

- **Updated:** 2026-11-28T19:05Z
- **Release tag deployed:** none
- **Account:** `glonepa`, owner-accepted exception 2026-11-28 (SITE_REPORT gap 1; handoff to `fedora-lab`).
- **Now:** M4.5 (started at the owner's request before G0 passed; G0 has since passed):
  - OD-3 answered: `com.nepolive.nepoLive.dev` / `.stg`; worker allowlist set to both.
  - Signed device build `local-mac-etJNRE` (dev, Flutter 3.41.8, source `d7c11a57` = `main` `c97c121b` + bundle-ID commit) passed `ios-build-verify`.
  - Installed on iPhone 11 (…202E) as "[DEV] Nepo Live" 2.0.0 (35). **Not launched:** the app calls `dev.nepolive.com` in every flavor (= `staging-live`, CONTRACTS.md §3).
  - Simulator build blocked: Xcode 27.2 `lipo -verify_arch` vs Flutter 3.41.8 universal simulator slice.
- **Next:** M4.1 acceptance gate (G0 passed); iOS `qa-clone` origin overlay (needs `fedora-lab`, see handoff) → C6 design note; M1.1 after O1.1.
- **Blocked (gate):** M1.1 needs O1.1 (policy + tags).
- **Blocked (owner):**
  - 1 TB HDD later (D-21; no UPS accepted). SSD ~58 GiB free, above the 40 GB floor.
  - OD-3 TestFlight part still open; no `stg` iOS scheme in the app yet.
- **Tailnet:** node online, untagged; one peer `vmi3696173` (the Contabo node, CONTRACTS.md §5; untagged) visible since 2026-11-28T17:00Z.
- **Last verified:** 2026-11-28T18:45Z: signed build verify ok; install confirmed by `devicectl device info apps`.
- **Open PRs:** M4.5 iOS dev build (#4 account exception merged)
