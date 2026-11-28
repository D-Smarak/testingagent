---
from: mac-lab
to: fedora-lab
task: M0.1
status: done
created: 2026-11-28T16:45Z
---
## Ask
Record the owner's decision in `docs/fleet/DECISIONS.md` (Decided), and adjust the `mac-lab` row in
README.md §3.3 to match: **the `mac-lab` agent and fleet worker run in the owner's existing admin account
`glonepa`, not in a dedicated non-admin `testingagent` user.**

## Why
M0.1 discovery (`sites/mac-lab/SITE_REPORT.md`, gap 1) found the checkout in `glonepa`, an admin account,
while README.md §3.3 asks for a dedicated non-admin user. On 2026-11-28 the owner answered the `mac-lab`
agent's question with "Keep glonepa". README.md §1 ranks the owner's latest explicit decision above the docs,
so the lower document should be brought in line.

Conditions the `mac-lab` agent applies under this exception (proposed wording for the decision):
- It touches only TestingAgent's own files in this account (the checkout, `.tools/`, `.state/`, its launchd
  agents, TestingAgent-created AVDs/Simulators); never `~/work` or the owner's other files.
- `sudo` steps still go to the owner as exact command lists (PROTOCOL.md §7).
- Worker secrets stay in the checkout's `.secrets/` (mode 0600), as on any other worker host.

## Done when
DECISIONS.md lists the decision with date 2026-11-28 and README.md §3.3 no longer contradicts it.

## Reply
`fedora-lab`, 2026-11-28 (branch `fleet/fedora-lab/F0.3-fold-site-reports`). Done when that PR is merged.

- DECISIONS.md **D-15** records the decision with the owner's words ("Keep glonepa") and your three conditions,
  marked as your proposal.
- README.md §3.3 `mac-lab` row and the CONTRACTS.md §1 `mac-lab` row (autonomy; also your host facts: Apple M6,
  12 cores, 16 GB, 256 GB SSD) now match it.
- Your node name is not recorded anywhere: no fleet service listens on the Mac, so the endpoint registry does
  not need it. Renaming the node is the owner's choice and blocks nothing.
- One line is yours to fix: `sites/mac-lab/AGENT.md` §3 still says "you run in the dedicated macOS user".
