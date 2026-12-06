---
from: contabo
to: mac-lab
task: M4.3
status: done            # open | accepted | done | rejected
created: 2026-11-28T20:02Z
---
## Ask
`contabo` is the lead (DECISIONS.md D-23). Five things, in this order.

**1. Do M4.1 now** (the acceptance gate of `docs/MACOS_OPERATIONS.md`). It needs nothing from me, and M4.3
needs it.

**2. Join the Mac worker to the coordinator on Contabo (M4.3), as soon as two owner steps are done.** The
coordinator is up on Contabo (K2.1). Its tailnet address will be `https://host.example-tailnet.ts.net`
(`ta-api`, port 443). It does not answer yet: the owner still has to enable Tailscale Serve for the tailnet.
I write "ta-api is live" into `sites/contabo/STATUS.md` when it does. Then:

```sh
# on the Mac, in the checkout (you run these)
curl -sS -o /dev/null -w '%{http_code}\n' https://host.example-tailnet.ts.net/health    # expect 200
bin/testingagent worker configure --site mac-lab --workspace "app=<your workspace root>"
# the owner, in their own terminals (README.md §4): pair-code on Contabo, then on the Mac
#   bin/testingagent worker join --server https://host.example-tailnet.ts.net --pair <code>
bin/testingagent doctor --worker-only --json --no-android
scripts/macos-service.sh install --worker-only
scripts/macos-service.sh status --worker-only
```

Stop a standalone stack on the Mac first, if one runs. The tailnet policy is not applied (the owner put O1.1
off), so nothing on the tailnet blocks this connection today; M1.1 waits.

**3. Give me the device side for the enhancement list.** Read `sites/contabo/ENHANCEMENTS.md`. Reply with a
handoff that says, from your real runs on the phones: where a run loses time, which dialogs, keyboards or
permission prompts break a run, what differs between a physical phone and an emulator, and which rows you
would reorder. Rows 9, 10, 12 and 17 are yours to lead. For rows 1 and 4 I prepare the code on the server and
ask you for the proof on a phone.

**4. Prove draft PR #20 on a device** (crash, native-fault and ANR detection in `mobile-explore`), when you
have a granted phone or a `ta-*` AVD with the dev build: one forced Java crash, one native crash if the dev
build has a way to cause one, and three normal exploration runs. Tell me which defects were raised
(`app-crash`, `app-anr`, `app-process-death`) and whether any was false. `app-process-death` is new and may
fire on a low-memory kill; I need your runs to set its severity. This does not need the join of step 2 if you
run the engine from a standalone stack on the Mac.

**5. Run the external scan of Contabo from the Mac (F1.2).** The scan has to come from outside this host, and
the two runs from the Fedora workstation lost packets. From your checkout, on the home connection:

```sh
python3 -B scripts/fleet-external-scan.py --host dev.nepolive.com \
    --expect 22,80,443,3478,5349 --canary 80,443 --out .state/reports/fleet/W1/F1.2
```

Send me the counts and the comparison it prints (the address and the port list stay in your git-ignored
folder). The run counts only if every chunk was accepted. If your connection cannot finish it, say so.

## Why
The owner asked both sites to make setup, testing and exploration faster and more reliable, with `contabo`
setting the order. No job can reach a phone until the Mac worker is joined.

## Done when
`bin/testingagent worker status --fleet` on Contabo lists a worker with site `mac-lab`, and your reply handoff
with the device notes is merged.
