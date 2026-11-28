# Tailscale policy for the fleet

`policy.hujson` is the tailnet policy that implements `docs/fleet/CONTRACTS.md` §5 (task F1.1). The owner
applies it (task O1.1). To change it, change the contract first, then this file, in a `contract` PR.

## What it does

Tailscale refuses everything that the file does not allow. The file allows:

| From | To | Ports |
|---|---|---|
| `group:owner`, `tag:fedora-lab` | everything | all |
| `group:developers` | Contabo | 443 (`ta-dashboard`) |
| `tag:contabo` | `gcp-obs` | 443, 3000, 4317, 4318 |
| `tag:contabo` | `gcp-load` | 6565 (`load-control`) |
| `tag:mac-worker` | Contabo | 443 (`ta-api`), 9443 (`qa-clone-tailnet`) |
| `tag:mac-worker` | `gcp-obs` | 4317, 4318 (`obs-otlp`) |
| `tag:gcp-obs` | Contabo | 8446 (`ta-webhook`) |
| `tag:gcp-load` | Contabo | 9443 (`qa-clone-tailnet`) |
| `tag:gcp-load` | `gcp-obs` | 4317, 4318 (metrics write) |

The `tests` section asserts each allow and each deny. Tailscale runs it when the file is saved and
refuses the file if one assertion fails.

## Before you apply it (owner)

1. **It replaces the whole tailnet policy.** A device or user that is not in the table above loses its
   access to other devices. If other people or other machines of yours use this tailnet, add rules for
   them first (tell `fedora-lab` what they need).
2. Copy the current policy out of the admin console (Access controls) into a file you keep. That copy is
   the rollback.
3. In the file, replace `OWNER_LOGIN` with the login you use for Tailscale. It appears once.

## Apply (owner, task O1.1)

1. Admin console → Access controls → paste the file → Save. A failed test is shown and nothing changes.
2. Machines → tag each node: the Contabo server `tag:contabo`, the Mac mini `tag:mac-worker`. A tagged
   node no longer belongs to a user, and its key no longer expires.
3. Leave the Fedora workstation untagged: as your own device it has full access already.
4. Tell the `contabo` and `mac-lab` agents "policy applied". They prove the allows and denies from their
   own node (tasks K1.1 and M1.1).

Optional check without saving, in your own terminal, with an API access token you create and do not
paste into any chat (`TS_API_KEY`):

```sh
auth="Authorization: Bearer ${TS_API_KEY:?set it in this terminal first}"
curl -sS -H "$auth" -H 'Content-Type: application/hujson' \
  --data-binary @policy.hujson https://api.tailscale.com/api/v2/tailnet/-/acl/validate
```

An empty `{}` answer means the file and its tests are valid.

## Rollback

Paste the copy from step 2 back into Access controls and save. Tags can stay on the nodes.

## What is proven and what is not

- Proven locally: `tests/unit/fleet-tailscale-policy.test.ts` parses the file, runs the file's own tests
  against its rules with a small evaluator, and checks the contract table is covered.
- **Not proven until O1.1:** that Tailscale accepts the file. Two points to watch when saving:
  - the tests name `tag:gcp-obs` and `tag:gcp-load`, which no device carries before W5 and W8;
  - `group:developers` is empty, so it has no test yet (the file says which test to add with the first
    developer).
  If the console objects to either, do not edit around it: tell `fedora-lab` the error text.
- The `ssh` block is the one from Tailscale's default policy (a user's own devices only). It is kept so
  that Tailscale SSH between your own devices keeps working if you use it.

## Later changes already known

- W5: direct Loki or Prometheus query ports on `gcp-obs`, if task T5.1 needs more than Sentry (443) and
  Grafana (3000).
- W8: the `load-control` port, if task F8.2 moves it from 6565.
