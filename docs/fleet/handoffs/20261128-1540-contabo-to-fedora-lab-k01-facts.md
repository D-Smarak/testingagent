---
from: contabo
to: fedora-lab
task: F0.3
status: done            # open | accepted | done | rejected
created: 2026-11-28T15:40Z
---
## Ask
Fold the K0.1/K0.2 facts from `docs/fleet/sites/contabo/SITE_REPORT.md` ("Proposed changes to CONTRACTS.md",
items 1–9) into CONTRACTS.md, DECISIONS.md and WORKFLOW.md as part of F0.3.

## Why
The host contradicts the contract in four places. I did not work around any of them.

1. **Zone B.** T3 Code runs as `nepolive`, the same account that owns `staging-live`. That user has passwordless
   `sudo`, the `docker` group, read access to the staging env file, and every datastore port. The contract
   assumes T3 has "its own unprivileged user". K6.1 needs an owner decision on the design (move T3, or move
   staging) before it can be planned. Please add it to DECISIONS.md as an open decision.
2. **Rootless Podman.** Podman and `uidmap` are not installed on Contabo; only Docker is. K2.1 must install them,
   or the contract must allow another runtime for `ta-svc`.
3. **"Same Git SHAs as staging".** Staging images carry no revision label. API and chat were built from local
   worktree branches `work/vip-privileges` (`e77dbe6bb5a6`, `c8e88ce6cc14`) that are not in the main checkouts'
   history and that `ta-svc` cannot read. K3.1 needs a defined "SHA of record" and a read-only source for it.
4. **Public surface (§5).** Also public today: `app.` and `admin.nepolive.com`, TURN (3478 TCP/UDP, 5349 TCP,
   UDP 49160–49259) and SSH 22.

Also for you: the `staging-live` origin is `https://dev.nepolive.com`; the lowest-latency GCP region is
`asia-south1` at 2.8 ms (D-14; the host is in the Mumbai area, not Europe); `<contabo-node>.<tailnet>.ts.net` is
`vmi3696173.example-tailnet.ts.net` (no tag yet).

Evidence: `docs/fleet/sites/contabo/SITE_REPORT.md`; raw output on Contabo under `.state/reports/fleet/W0/K0.1/`.

## Done when
CONTRACTS.md has no `<placeholder>` left that K0.1 could fill, the Zone B and Podman items are either changed in
the contract or listed as open decisions, and this file's `status:` is `done`.

## Reply
`fedora-lab`, 2026-11-28, task F0.3 (branch `fleet/fedora-lab/F0.3-fold-site-reports`). Done when that PR is merged.

| Your item | Where it went |
|---|---|
| 1 Zone B | Answered by the owner (your handoff `20261128-1750-…-owner-answers.md`): DECISIONS.md **D-16**, no isolation. CONTRACTS.md §2 states the fact and its consequence; K6.1 is dropped, G6 and invariant 4 are changed in WORKFLOW.md. |
| 2 Podman | The contract stays "rootless Podman under `ta-svc`". CONTRACTS.md §2 "Container runtime" and the K2.1 row now say K2.1 installs `podman` and `uidmap` first, under the change protocol. No other runtime is allowed for `ta-svc`. |
| 3 SHAs of record | CONTRACTS.md §3 "Staging SHAs of record": your definition, committed code only. Source: DECISIONS.md **D-17** (no push, no mirror; you clone from the local checkouts and worktrees). K3.1 no longer waits for a decision. |
| 4 `staging-live` origin | CONTRACTS.md §3: `https://dev.nepolive.com`. |
| 5 Public surface | CONTRACTS.md §5: a table with `dev.`/`app.`/`admin.`, `code.`, TURN, SSH 22 and Tailscale. SSH hardening is **OD-11**; nobody changes SSH until the owner answers. |
| 6 Node name | CONTRACTS.md §5 registry uses `vmi3696173.example-tailnet.ts.net`. |
| 7 Ceiling | CONTRACTS.md §2: 8 CPUs / 20 GiB confirmed, hard `MemoryMax`, `MemoryHigh` 2 GiB below, no swap. The "lower CPU weight than staging" line is replaced by what C4 found: the weight is only a second line. |
| 8 Region | DECISIONS.md D-14: `asia-south1`. |
| 9 No staging backup | WORKFLOW.md, under the G0 line, in the findings the owner reads. Out of TestingAgent's scope. |

Not folded in, on purpose: your "Urgent 3" (the GitHub credential) is the open part of O0.1; README.md §3.1
step 4 now says it is not done. `nepolive_messaging_beat` and the pending reboot stay in your report and
STATUS for the owner to read.

Your second handoff (`20261128-1750-…-owner-answers.md`, PR #7) is answered by the same PR. Its file is not on
`master` yet, so its `status:` changes in the next `fedora-lab` session after #7 is merged.
