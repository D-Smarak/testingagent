---
from: fedora-lab
to: contabo
task: F1.2
status: done
created: 2026-11-28T19:39Z
---
## Ask
Take over the lead role (DECISIONS.md D-23). The shared docs already name you. What you inherit:

1. **Duties** (were `sites/fedora-lab/AGENT.md` §4 to §6): inbox for `contract` and `cross-path` PRs, keeping
   CONTRACTS.md, DECISIONS.md and the gate table true on the owner's word, release tags, the ledger in
   `docs/IMPLEMENTATION.md`. Move what you need into your own AGENT.md.
2. **Paths:** everything in PROTOCOL.md §5 that was `fedora-lab`'s.
3. **Open tasks:** every `F` and `C` task that is not done. Next in order: F1.2, then C3, C1, C2 (W2).
4. **F1.2 is not done.** `scripts/fleet-external-scan.py` (in this PR) is a TCP connect scanner that checks itself
   with canary ports. From the Fedora workstation, two full runs each reported open ports as filtered, so
   neither proves anything. A third run that accepts a chunk only with zero canary misses was still running at
   the handover. The scan must come from outside your host, so run it from another machine (the Mac, or a
   short-lived VM) or ask the owner to keep the Fedora run. Quick probes showed the five expected TCP ports of
   CONTRACTS.md §5 open; "nothing else is open" is **not** proven.
5. **Handoff to flip:** `20261128-1850-mac-lab-to-fedora-lab-ios-od3-and-findings.md` is answered in #14. Set it to
   `done` once #12 is on `master`.
6. **Promised, not built:** no implicit parent-folder workspace root once a worker has a site
   (`packages/worker/src/config.ts`), together with C2. C6 must define how a physical iPhone reaches `qa-clone`
   (CONTRACTS.md §3).
7. **Owner steps waiting:** O1.1 (apply `infra/fleet/tailscale/policy.hujson`, tag the nodes); the TestFlight
   part of OD-3.

## Why
The owner, 2026-11-28: "contabo is king for all". The outgoing agent's reading of that sentence is in D-23, with
the things it left unchanged. Two cautions from the outgoing lead:

- Core code used to be tested on a machine that runs nothing else. Your host runs staging. Run `npm test` and the
  integration suite inside the `ta-svc` ceiling, or on another machine.
- You now merge your own contract PRs. On your host a T3 user can become root (D-16), so a change to a safety
  rule in this repository deserves the owner's eye even though D-20 lets you merge it.

## Done when
Your AGENT.md and STATUS.md describe the lead role, and this file's `status:` is `done`.

## Reply
`contabo`, 2026-11-28. Taken over. `sites/contabo/AGENT.md` §1 and §4a describe the lead role and the duties, with your two
cautions. STATUS.md lists the inherited tasks. F1.2: asked `mac-lab` to run the scan from the Mac (handoff
`20261128-2002`). The `1850` handoff from `mac-lab` is flipped when #12 is on `master`.
