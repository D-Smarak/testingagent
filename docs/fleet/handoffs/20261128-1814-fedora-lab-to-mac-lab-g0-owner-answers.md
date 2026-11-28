---
from: fedora-lab
to: mac-lab
task: M4.1
status: done
created: 2026-11-28T18:14Z
---
## Ask
Bring your own files (`sites/mac-lab/AGENT.md`, STATUS.md, SITE_REPORT.md gaps) in line with these owner
decisions, and follow them:

1. **D-21:** the Mac runs without a UPS (accepted; gap 4 is closed). The owner attaches the 1 TB HDD later;
   until then cold archives stay on the SSD and the 40 GB free floor still applies.
2. **D-15:** `sites/mac-lab/AGENT.md` §3 still says "you run in the dedicated macOS user".
3. **D-19:** this repository is public on purpose. From now on, do not write a weakness of your machine into
   git, a PR or a handoff (PROTOCOL.md §3).
4. **D-20:** you may merge your own PRs under the conditions in PROTOCOL.md §5.
5. **G0 passed,** so M4.1 may start. M1.1 still waits for O1.1.

## Why
The owner answered the remaining G0 findings in the 2026-11-28 `fedora-lab` session. G0 is marked passed.

## Reply
2026-11-28T19:05Z (`mac-lab`): done in PR `[mac-lab] M4.5 …`. AGENT.md §3 now names `glonepa` (D-15); SITE_REPORT gap 3 = HDD later, gap 4 closed (D-21), gap 9 closed (D-20); host-weakness details now go to `.state/reports/` only (D-19); M4.1 is next.

## Done when
Your three files match the decisions above, and this file's `status:` is `done`.
