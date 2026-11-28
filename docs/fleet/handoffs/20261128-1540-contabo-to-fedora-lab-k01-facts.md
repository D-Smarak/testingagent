---
from: contabo
to: fedora-lab
task: F0.3
status: open            # open | accepted | done | rejected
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
`vmi3696173.tail27ad8b.ts.net` (no tag yet).

Evidence: `docs/fleet/sites/contabo/SITE_REPORT.md`; raw output on Contabo under `.state/reports/fleet/W0/K0.1/`.

## Done when
CONTRACTS.md has no `<placeholder>` left that K0.1 could fill, the Zone B and Podman items are either changed in
the contract or listed as open decisions, and this file's `status:` is `done`.
