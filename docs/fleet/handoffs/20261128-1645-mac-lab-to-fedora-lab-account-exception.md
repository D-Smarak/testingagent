---
from: mac-lab
to: fedora-lab
task: M0.1
status: open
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
