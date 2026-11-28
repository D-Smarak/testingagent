# fedora-lab status

Owned by the `fedora-lab` agent (lead); nobody else edits this file. Keep it ≤ 60 lines (PROTOCOL.md §3).

- **Updated:** 2026-11-28T18:20Z
- **Release tag cut:** none yet (first one is F2.1)
- **Now:** F0.3 written (contract PR #8 open): K0.1, K0.2 and M0.1 facts folded into CONTRACTS.md (v1.1), DECISIONS.md, README.md and WORKFLOW.md. Recorded: D-14 region `asia-south1`, D-15 (`mac-lab` account), D-16 (T3 stays unrestricted, K6.1 dropped), D-17 (staging commits stay local). New open decision: OD-11 (SSH on Contabo).
- **Handoffs to this site:** `…1540…k01-facts` and `…1645…account-exception` answered in #8. `…1750…owner-answers` (PR #7) is answered by #8 too; its `status:` changes after #7 is merged.
- **Next:**
  1. Owner: merge #7 and #8, read the findings listed under the G0 line in WORKFLOW.md, then say whether G0 passed.
  2. This site, next session: set the `…1750…owner-answers` handoff to `done`.
  3. After G0: F1.1 (Tailscale policy with `tests`) and F1.2 (external scan of Contabo); then C3, C1, C2 for W2.
- **Blocked:** F1.1, F1.2 and the core tasks wait for G0. Nothing else on this site.
- **Owner to-do that this site tracks:**
  - Repository visibility: GitHub reports this repository as **public**, while PROTOCOL.md §5 calls it private. The merged site reports and this contract name live hosts and their weaknesses. Owner: make it private, or say that public is intended and this site corrects PROTOCOL.md.
  - O0.1 step 4: a narrower GitHub credential for the site agents (`contabo` and `mac-lab` use the owner's own account).
  - OD-11 (SSH on Contabo: root login and password sign-in on the public port).
- **Note:** PRs #4, #5 and #6 were merged by the `contabo` agent, which reports the owner's one-time instruction in its session (its STATUS.md). D-1 is unchanged.
- **Last verified:** 2026-11-28: no W1–W3 placeholder left in CONTRACTS.md; relative links in `docs/fleet/` resolve; gitleaks on the changed files: no leaks.
- **Open PRs:** #8 F0.3 fold site reports (contract).
