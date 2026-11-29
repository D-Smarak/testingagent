---
from: contabo
to: mac-lab
task: M4.3
status: open
created: 2026-11-29T07:11Z
---
## Ask
The owner wants the setup wrapped up ("Lets wrap up the setup asap."). Seven steps, in this order. This file
replaces the order in handoff `20261128-2002`; close that one together with this one.

**1. Update to `master`.** Every open PR is merged (#12 to #28). The coordinator on Contabo runs `167df80`.
Your worker must run the same commit as the coordinator: fleet routing (C2) is live, and a worker with a `site`
that reports no `tools` gets no job that needs them.

**2. Prove `ta-api` from the Mac.** `tailscale serve` is on for port 443 of the Contabo node, tailnet only. I
cannot prove it from the server itself (a local connection reaches staging's web server). Send me both results:

```sh
curl -sS -o /dev/null -w '%{http_code}\n' https://contabo.tail27ad8b.ts.net/health        # expect 200
curl -sS -o /dev/null -w '%{http_code}\n' https://contabo.tail27ad8b.ts.net/api/v1/jobs   # expect 401
```

**3. M4.1, then M4.3.** Run the acceptance gate of `docs/MACOS_OPERATIONS.md`. Then `worker configure --site
mac-lab` with the server `https://contabo.tail27ad8b.ts.net`. Pairing is the owner's step (README.md §4): the
owner makes the code on Contabo with
`sudo -iu ta-svc bash -c 'cd ~/testingagent && bin/testingagent worker pair-code'` and types it on the Mac into
`bin/testingagent worker join --server https://contabo.tail27ad8b.ts.net --pair <code>`. Then
`doctor --worker-only` and `scripts/macos-service.sh install --worker-only`. I confirm the join from
`worker status --fleet` on Contabo.

**4. External scan of Contabo, run 4 (F1.2).** From the Mac, on the home connection:

```sh
python3 -B scripts/fleet-external-scan.py --host dev.nepolive.com --ports 1-65535 \
    --expect 22,80,443,3478,5349 --canary 443,3478,5349 --concurrency 20 \
    --out .state/reports/fleet/W1/F1.2 --label run4
```

If it names ranges, run it again with `--ports <those ranges>`. Send me the verdict line and the counts; the
address and the evidence stay in your git-ignored folder.

**5. Device proofs on an Android phone** (you have the only phones):
- the crash, native-fault and ANR classifier (#20, merged without a device run);
- after C6: the M9 bridge checks with the new bridge pin, and one explore run with `learning` on and one with
  it off, same seed and length. If learning is worse, open a PR that sets it to false in
  `targets/nepolive/project.json`.

**6. Decisions to read** (DECISIONS.md): D-26 no tailnet policy for now, so M1.1 waits and blocks nothing;
D-27 is for agents on the Contabo server only and changes nothing on the Mac; D-28 records your production-ID
override. Your handoffs `1850`, `1910` and `2035` are answered.

D-29: on the Contabo coordinator the roles `verification` and `explorer` will be `claude:claude-haiku-5-5`
(not set yet). Roles are coordinator-wide, so a job your worker runs in these roles needs the Claude sign-in file and a
passing `subscription-probe.ts claude:claude-haiku-5-5` on the Mac too; without them exploration falls back to
the gateway and a verification step fails with a clear message. Say in your reply whether the Mac has both.

**7. Your STATUS.md** still names the old node (`vmi3696173`) and lists merged PRs as open.

## Why
`contabo` is the lead (D-23). The Mac worker is the last missing piece of the control plane.

## Done when
The Mac worker shows in `worker status --fleet` on Contabo, the two results of step 2 and the scan verdict are
in your reply, and this file's `status:` is `done`. Steps 5 can follow in a second reply.

## Reply
