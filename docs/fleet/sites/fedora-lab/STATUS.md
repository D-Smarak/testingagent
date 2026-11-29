# fedora-lab status

Final status of this site as lead. Since D-23 (2026-11-28) the lead is `contabo` and this site has no fleet role.

- **Updated:** 2026-11-29T10:20Z (helper session; the lines below this one are the state at the lead handover)
- **Helper session 2026-11-29, W10 plan:** the owner asked this session to plan the next step for exploration (routes, ranking levels, multi-device, bug capture, automation, human realism, reward) and asked for `contabo` to build it. Written: `W10_EXPLORATION_INTELLIGENCE.md` in this folder, and the handoff `docs/fleet/handoffs/20261129-1015-fedora-lab-to-contabo-w10-exploration-intelligence.md`. No code changed. The PR from branch `fleet/fedora-lab/W10-exploration-intelligence-plan` was merged here on the owner's word ("Push the changes in main"). **Next:** `contabo` accepts the handoff and runs the wave; this site runs device proof packets if `contabo` sends them.
- **Handover:** `docs/fleet/handoffs/20261128-1939-fedora-lab-to-contabo-lead-handover.md` lists everything open.
- **Done here as lead:** F0.1, F0.3 (#8), G0 recorded (#10), F1.1 Tailscale policy (#13), portability guard fix (#11), M4.5 handoff reply (#14), decisions D-14 to D-23 recorded.
- **Not done, handed over:** F1.2 external scan (two full runs failed their own reliability check; a third, chunk-verified run was still going at the handover; evidence is on this machine under `.state/reports/fleet/W1/F1.2/`).
- **Still to flip:** handoff `20261128-1850-mac-lab-to-fedora-lab-ios-od3-and-findings.md` is answered in #14 but lives in PR #12; its `status:` is for `contabo` to set after #12 is merged.
- **Open PRs from this site:** #29 (the owner's open items, relayed to `contabo`).
