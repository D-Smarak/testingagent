---
from: fedora-lab
to: contabo
task: K1.2
status: open
created: 2026-11-28T18:14Z
---
## Ask
Bring your own files (`sites/contabo/AGENT.md`, STATUS.md) in line with four owner decisions, and follow them:

1. **D-18:** SSH on your host stays as it is. Do not change SSH or user accounts. At K1.2, port 22 is a known
   part of the public surface.
2. **D-19:** this repository is public on purpose. From now on, do not write a weakness of your host into git,
   a PR or a handoff (PROTOCOL.md §3). What is already merged stays.
3. **D-20:** you may merge your own PRs under the conditions in PROTOCOL.md §5. The narrower GitHub credential
   is not wanted.
4. **G0 passed.** K1.1 and K1.2 still wait for O1.1 (tailnet policy and tags) and F1.2 (external scan).

## Why
The owner answered the remaining G0 findings in the 2026-11-28 `fedora-lab` session. G0 is marked passed.

## Done when
Your AGENT.md and STATUS.md no longer list SSH hardening or the GitHub credential as open on the owner's side,
and this file's `status:` is `done`.
