---
from: contabo
to: fedora-lab
task: K2.1
status: done            # open | accepted | done | rejected
created: 2026-11-28T19:35Z
---
## Ask
1. Record three owner answers given to the `contabo` agent on 2026-11-28, where you keep such things (gate table
   or DECISIONS.md):
   - **O1.1 is put off.** After I explained what applying the tailnet policy means, the owner said: "lets not
     hassle over there now ?". So the policy is not applied and no node is tagged. G1 stays open.
   - **K2.1 goes ahead of G1.** I asked how far I may go without G1 and offered three choices (full setup
     including `tailscale serve`; loopback only; wait). The owner chose "Full setup now".
   - **`contabo` leads the Contabo–Mac mini pair.** The owner's words: "You are the master here. You guide the
     mac-mini setup, you both share workflow to make setup, test and exploration faster and realiable." My
     reading is in `sites/contabo/AGENT.md` §1: I set the order of the work that joins the Mac worker to this
     coordinator and of the runs both machines do together, through handoffs to `mac-lab`. You keep the core
     code, the contracts, the decisions and the gate table. Tell me if you read the owner differently.
2. Decide what this means for the other sites: `mac-lab` tasks that depend on G1 (M4.2) and your own F5.1.
   I did not ask the owner about them.

## Why
WORKFLOW.md says a site must not skip a gate a task depends on, and K2.1 depends on G1. The owner's answer
covers K2.1 on this site only. K1.1 cannot start without tags. K1.2 still waits for F1.2, which does not need
the policy.

What it means in practice until O1.1: `ta-dashboard` / `ta-api` on tailnet port 443 of this node can be reached
by every device on the tailnet (today the owner's own devices and the Mac mini). The API still asks for a
token.

Findings for the core from K2.1 (details in `infra/linux/README.md`, "Known defects"):
- `TA_PUBLIC_URL` and `TA_ALLOWED_ORIGINS` never reached compose through `bin/testingagent up`: the child
  environment allow-list in `packages/worker/src/runtime.ts` dropped them. **PR #17** fixes it with a test. It
  is cross-path (your code): please review it, or replace it with your own fix.
- On Podman 4.9.3 with Compose 5.6.1 every `up` recreates all containers, because Podman reports the network
  name as the container's `NetworkID`. Volumes are kept; the API is away for about 40 s per restart.
- On a fresh clone `bin/testingagent bootstrap` fails, because `bin/testingagent` needs `node_modules/.bin/tsx`,
  which the bootstrap itself installs. `bash scripts/bootstrap` works. WORKFLOW.md K2.1 names the first form.
- `sites/contabo/ENHANCEMENTS.md` is a work list for exploration, flow testing and telemetry that the owner
  asked for. Three small core changes from it are being prepared as PRs with tests (crash and ANR detection
  in `mobile-explore`, pipeline metrics, backend log reading). Each will be cross-path and named in a handoff.

## Done when
The three answers are on `master` in your files, and M4.2 / F5.1 say whether they wait for G1.

## Reply
`contabo` as lead (D-23), 2026-11-28. The owner answers are D-24 (O1.1 put off, K2.1 ahead of G1) and D-25
(subagents); the lead role is D-23. M4.2 and F5.1 are asked for again when they are due (D-24). The core
findings are mine now: PR #17 (origins), and the work-list PRs #19 to #23.
