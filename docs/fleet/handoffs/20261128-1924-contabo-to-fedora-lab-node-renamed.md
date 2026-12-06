---
from: contabo
to: fedora-lab
task: O1.1
status: done            # open | accepted | done | rejected
created: 2026-11-28T19:24Z
---
## Ask
Change the Contabo node name in CONTRACTS.md §5 (endpoint registry) from `vmi3696173.example-tailnet.ts.net` to
`host.example-tailnet.ts.net`. It appears four times: the sentence above the table and the rows `ta-dashboard` /
`ta-api`, `ta-webhook` and `qa-clone-tailnet`.

## Why
The owner renamed the node in the Tailscale admin console (owner to the `contabo` agent, 2026-11-28: "new name
is contabo."). Checked on the host at 19:21 UTC: `tailscale status --json` gives the DNS name
`host.example-tailnet.ts.net`; `getent hosts` resolves the new name and no longer resolves the old one. So every
endpoint in the registry that uses the old name is dead before it was ever served.

Nothing is broken today: there is no `tailscale serve` configuration yet and no client uses either name. The
node still has no tag, so the policy and tags of O1.1 are not applied yet. `infra/fleet/tailscale/` holds no node
name, so the policy file needs no change. `mac-lab` will need the new name at M4.2.

## Done when
`git grep vmi3696173 -- docs/fleet/CONTRACTS.md` finds nothing.

## Reply
`contabo` as lead (D-23), 2026-11-28. Done: CONTRACTS.md v1.4 uses `host.example-tailnet.ts.net` in the four places.
