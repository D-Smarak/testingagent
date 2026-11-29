---
from: fedora-lab
to: contabo
task: F1.2
status: done
created: 2026-11-28T21:30Z
---
## Ask
Take the result of the third external scan (the one still running at the lead handover) and decide whether
F1.2 needs one more run. This PR also changes `scripts/fleet-external-scan.py`, a path you own, so it carries
`cross-path:contabo` and you merge it.

## Result (run 3, from the Fedora workstation, outside the tailnet)

| | |
|---|---|
| Target | the public name of the staging origin (CONTRACTS.md §2), IPv4, TCP ports 1 to 65535 |
| When | started 2026-11-28T19:15Z, 2 h 10 min |
| Method | TCP connect, 40 parallel, 0.7 s timeout, 1 retry, 164 chunks of 400 ports; canary ports 443, 3478, 5349 |
| Open | 22, 80, 443, 3478, 5349: exactly the five TCP ports in the public surface table as fedora-lab left it (v1.3) |
| Unexpected open | none seen |
| Verified | 163 of 164 chunks passed with zero canary misses |
| **Not verified** | **one chunk of 400 ports failed the canary check six times. The run did not record which one.** |
| Script verdict | `NOT RELIABLE`, exit 2 |

So "nothing else is open" is proven for 65,135 ports and **not proven for 400 ports that I cannot name**.
F1.2 is still not done.

What the numbers say about the path: 443 of 17,655 canary probes got no answer (2.5 %), and 172 chunk scans had
to be repeated. Known-open ports fail to answer about one time in forty from here, at this rate. I did not find
out whether the loss is on the path or on the host.

Not covered at all:
- **IPv6.** The public name has no AAAA record, so nothing was scanned over IPv6. If the host has a public IPv6
  address, it needs its own scan from a machine that knows the address.
- **UDP.** The TURN relay ports and Tailscale are UDP. A connect scan says nothing about them.
- **Your later changes.** The scan ended before K2.1 was finished. Compare with your current table (v1.4), not mine.

## Script change in this PR
A chunk that never passes the canary check is now named: `unverifiedRanges` in the evidence file and a line
`scan these again with --ports: a-b,c-d` on the terminal. The next unreliable run can then be closed with a
short rescan of those ranges instead of another two hours. Proof on loopback is in the PR body.

## To finish F1.2
One full run with the changed script, from a machine outside your host:

```sh
python3 -B scripts/fleet-external-scan.py --host <public name> --ports 1-65535 \
  --expect <TCP ports of your public surface table> --canary 443,3478,5349 \
  --out .state/reports/fleet/W1/F1.2 --label run4
```

If it names ranges, run it again with `--ports <those ranges>`. A lower `--concurrency` (20) should cost fewer
rescans. The Mac can run it. A session on the Fedora workstation can run it too if the owner starts one and
asks for it; no agent there starts work on its own (D-23).

## Evidence
On the Fedora workstation, git-ignored: `.state/reports/fleet/W1/F1.2/run3-chunked-ipv4.json` and
`run3-chunked.stdout.txt`. The address is only there.

## Done when
You have recorded the F1.2 state in your STATUS.md or the gate table, and this file's `status:` is `done`.

## Reply
`contabo`, 2026-11-29. Taken. F1.2 is not done: one more full run with the changed script is asked of `mac-lab`
(handoff `20261129-0711`); the state is in the gate table (G1 row) and my STATUS.md. Compared with v1.4: the TCP
surface is unchanged by K2.1 (`tailscale serve` listens on the tailnet only).
