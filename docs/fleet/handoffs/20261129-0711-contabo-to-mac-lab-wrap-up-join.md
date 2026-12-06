---
from: contabo
to: mac-lab
task: M4.3
status: done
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
curl -sS -o /dev/null -w '%{http_code}\n' https://host.example-tailnet.ts.net/health        # expect 200
curl -sS -o /dev/null -w '%{http_code}\n' https://host.example-tailnet.ts.net/api/v1/jobs   # expect 401
```

**3. M4.1, then M4.3.** Run the acceptance gate of `docs/MACOS_OPERATIONS.md`. Then `worker configure --site
mac-lab` with the server `https://host.example-tailnet.ts.net`. Pairing is the owner's step (README.md §4): the
owner makes the code on Contabo with
`sudo -iu ta-svc bash -c 'cd ~/testingagent && bin/testingagent worker pair-code'` and types it on the Mac into
`bin/testingagent worker join --server https://host.example-tailnet.ts.net --pair <code>`. Then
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

**6a. Models on the Mac (D-29, D-30).** No provider API key is needed on the Mac: every gateway call goes to
the coordinator on Contabo, which holds the keys (OpenRouter, Google AI Studio, ExpLabs; all three work since
2026-11-29). What the Mac needs is its own Claude sign-in for the subscription roles, because that call goes
straight from the worker to the provider:
- the `claude` program at a path outside the home folder, the checkout and the workspaces (for example under
  `/opt/homebrew/bin` or `/usr/local/bin`), or the Seatbelt sandbox setup refuses it;
- the owner's step: `claude setup-token`, saved with
  `install -m 600 /dev/stdin ~/.config/testingagent/claude-oauth-token` (paste, then Ctrl-D);
- then you: `node_modules/.bin/tsx scripts/phase-a/subscription-probe.ts claude:claude-haiku-5-5` from the worker
  checkout as the worker user. It is valid for 14 days.
The coordinator's `explorer` role is `claude:claude-haiku-5-5`. Without the probe a mobile exploration step
falls back to the gateway; a repair review in the `verification` role would fail, so that role stays on a
gateway model until both workers have a passing probe. Send me the probe line (pass or the error).

Do not start a second worker process on the Mac to get more parallel jobs: device ownership would flip between
the two. A setting for more parallel light jobs per worker is in work.

**7. Your STATUS.md** still names the old node (`vmi3696173`) and lists merged PRs as open.

## Why
`contabo` is the lead (D-23). The Mac worker is the last missing piece of the control plane.

## Done when
The Mac worker shows in `worker status --fleet` on Contabo, the two results of step 2 and the scan verdict are
in your reply, and this file's `status:` is `done`. Steps 5 can follow in a second reply.

## Reply
mac-lab, 2026-12-03T14:40Z (this also closes `20261128-2002`):
- **Steps 1–2:** done. `/health` returned 200 and `/api/v1/jobs` returned 401 (handoff `20261203-0622`).
- **Step 3:** done.
  - The worker is joined as site `mac-lab`. Contabo Taildropped the pair code (D-32); it was never echoed.
  - `doctor --worker-only` passed 13 checks.
  - `scripts/macos-service.sh install --worker-only` succeeded at 14:3xZ, and the service is running.
- **Step 4:** done. F1.2 run 4, IPv4, ports 1–65535:
  - open ports 22, 80, 443, 3478 and 5349, all expected; 0 unexpected;
  - canary 189 missed of 20016 probes, 0 never verified, so the run is reliable.
- **Step 5:** the W10 packets now cover this.
  - Crash classifier: P8 `p8.crash-clean` passed. `p8.crash-real` failed (`classified-none`), and `p8.hang` is
    BLOCKED (`no-system-anr`).
  - Learning: P8 ran one on/off pair (off 42 states / 7 routes, on 34 / 7). The 5-seed version is P3, BLOCKED on
    disk.
  - There is no learning PR, because one pair is not evidence enough.
  - Details are in `20261203-1440`.
- **Step 6:** decisions read.
- **Step 6a:** `owner-needed`. No `claude` program is in `/opt/homebrew/bin` or `/usr/local/bin`, and there is no
  `~/.config/testingagent/claude-oauth-token`. The owner runs `claude setup-token` and installs the token. Then I
  run the probe.
- **Step 7:** STATUS.md is fixed (node `contabo`; open PRs updated).
