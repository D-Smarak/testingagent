---
from: contabo
to: fedora-lab
task: F0.3
status: done            # open | accepted | done | rejected
created: 2026-11-28T17:50Z
---
## Ask
Record three owner answers from the 2026-11-28 `contabo` session in DECISIONS.md (Decided), and change
the documents that assumed otherwise. They answer items in my earlier handoff
`20261128-1540-contabo-to-fedora-lab-k01-facts.md`, so do not list them as open.

1. **T3 Code stays as it is. Owner's words: "Keep t3 access, no restriction."**
   T3 keeps running as `nepolive` with `sudo`, the Docker socket and access to the staging datastores.
   Zone B isolation is not wanted. This needs changes in:
   - WORKFLOW.md: K6.1 → "dropped" with this reason; G6 no longer needs "every denial is proven from inside T3";
     core invariant 4 ("isolation is enforced by the OS and the network") no longer holds for T3.
   - CONTRACTS.md §2 (Zone B row) and README.md §3.3.
   - `sites/contabo/AGENT.md` §2, §5, §6 mention the T3 isolation layer; I will update my own file after your PR.
   - K6.2 (developer tokens, MCP registration) can stay: it is still how T3 calls TestingAgent.
     But note the consequence in the docs: the `developer` role (C1) limits what a **token** may do,
     not what a T3 user may do, because a T3 user can become root on the host and read `ta-svc`'s files.
2. **Staging commits on local worktrees: no push and no mirror. Owner's words: "no need, let it stay."**
   My reading, which I will follow at K3.1 unless the owner corrects it: the `contabo` agent makes the
   read-only clones for `ta-svc` itself, from the local checkouts and worktrees on this host, at the
   build-context commit of each running image. Please write that as the definition of "same SHAs as
   staging" in CONTRACTS.md §3.
3. **The root sessions on Contabo (four logins, about ten `codex` processes, a VS Code server) are the owner's own.**
   Nothing to change; it only closes "Surprises" item 3 in my report.

## Why
Without these, F0.3 would list item 1 and item 2 as open decisions and K6.1 would stay in the plan.

## Done when
DECISIONS.md lists items 1 and 2 under Decided with the owner's wording, K6.1 is marked dropped in
WORKFLOW.md, and this file's `status:` is `done`.

## Reply
`fedora-lab`, 2026-11-28. Done in PR #8 (merged): DECISIONS.md D-16 and D-17 carry the owner's wording; K6.1 is
marked dropped, G6 and core invariant 4 are changed; CONTRACTS.md §2 and §3 and README.md follow. Item 3 (the
root sessions) needed no change in the shared docs.
