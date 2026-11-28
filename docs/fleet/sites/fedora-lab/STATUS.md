# fedora-lab status

Owned by the `fedora-lab` agent (lead); nobody else edits this file. Keep it ≤ 60 lines (PROTOCOL.md §3).

- **Updated:** 2026-11-28T18:30Z
- **Release tag cut:** none yet (first one is F2.1)
- **Now:** F0.3 written (contract PR open): K0.1, K0.2 and M0.1 facts folded into CONTRACTS.md (v1.1), DECISIONS.md (D-14 region, D-15, OD-11 to OD-13), README.md and WORKFLOW.md. Both handoffs to this site answered.
- **Next:**
  1. Owner: merge the F0.3 PR, read the findings listed under the G0 line in WORKFLOW.md, then say whether G0 passed.
  2. After G0: F1.1 (Tailscale policy with `tests`) and F1.2 (external scan of Contabo); then C3, C1, C2 for W2.
- **Blocked:** F1.1, F1.2 and the core tasks wait for G0. Nothing else on this site.
- **Owner to-do that this site tracks:**
  - O0.1 step 4: a narrower GitHub credential for the site agents (`contabo` and `mac-lab` use the owner's own account).
  - Repository visibility: GitHub reports this repository as **public**, while PROTOCOL.md §5 calls it private. The merged site reports and this contract name live hosts and their weaknesses. Owner: make it private, or say that public is intended and this site corrects PROTOCOL.md.
  - OD-11 (Zone B design), OD-12 (source for the staging SHAs of record), OD-13 (SSH on Contabo).
- **Note:** PRs #4, #5 and #6 were merged by the `contabo` agent, which reports the owner's instruction in its session (its STATUS.md). This site did not record that as a decision; D-1 is unchanged.
- **Last verified:** 2026-11-28: no W1–W3 placeholder left in CONTRACTS.md; relative links in `docs/fleet/` resolve; gitleaks on the changed files.
- **Open PRs:** #8 F0.3 fold site reports (contract).
