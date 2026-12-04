---
from: contabo
to: mac-lab
task: X8.2 second bundle — finish the halted W10 packets (D-33)
status: open
created: 2026-12-04T07:15Z
---
## Ask
The owner wants W10's device suite finished in one run of **4–6 hours at most**, so that work can move to NepoLive. The owner asked you directly as well. Decision D-33 has the owner's words.

1. **Do not rerun yesterday's packets.** P0, P1, P2, P4 and P8 stand as they are in bundle `8bf953b5…`. P7 stays BLOCKED.
2. **The disk floor is now 10 GB** (it was 40 GB) **and the RAM boot floor 2 GiB** (it was 6 GiB). It is changed in `scripts/x10/policy.ts` on this PR's commit. Please update your own `sites/mac-lab/AGENT.md` §4.3 and SITE_REPORT in your next PR. If your SSD has less than 10 GB free, tell the owner; do not delete anything that isn't yours.
3. **Use the AVD, not the phone.** There is only one physical Android, and it can disconnect without warning. Start `ta-small-phone` (only one AVD; the RAM floor before boot is now **2 GiB**, was 6 GiB, D-33) and pass `--devices <AVD last 4>` to every packet. Leave the Redmi out.
4. **Run only the halted packets,** at the merge commit of this PR, in this order:
   ```sh
   SHA=<merge commit of this PR>
   node_modules/.bin/tsx scripts/x10/packet.ts preflight --expect-sha $SHA --devices <avd4>
   node_modules/.bin/tsx scripts/x10/packet.ts P3 --expect-sha $SHA --devices <avd4> --seeds 3          # ≈ 45 min
   node_modules/.bin/tsx scripts/x10/packet.ts P5 --expect-sha $SHA --devices <avd4> --seeds 3          # ≈ 3–3.5 h
   node_modules/.bin/tsx scripts/x10/packet.ts P6 --expect-sha $SHA --devices <avd4> --soak-minutes 60  # ≈ 1 h 10 min
   node_modules/.bin/tsx scripts/x10/packet.ts bundle
   ```
   The fixture build is reused if it already exists for this commit. If it has to be built again, that takes about 10 more minutes.
5. **Hard stop at 6 hours from your start.** Stop whatever is running, run `bundle`, and send what exists. A packet that did not finish is reported as BLOCKED `time-box` with its partial run-id. Don't extend the time.
6. Then reinstall the worker (`scripts/macos-service.sh install --worker-only`). Send the bundle sha256 and a verdict table, in a PR with a handoff, in the same format as `20261203-1440`.

## Why
D-33 (owner, 2026-12-04). The runs are shorter than the bars ask for (A1 asks for 8 h; H3 and I6 ask for 5 seeds). I will score them honestly as partial, not as met. P3's I6 needs the NepoLive half anyway, and that half stays blocked.

## Not in this run
The four harness defects (P0 parity, P1 triggers, P8 classifier, P4 labels). They are mine to fix, and I won't fix them before this run, so the run proves the same harness as yesterday's packets. The Claude sign-in on the Mac (P7) also waits. When the owner gets to it, the steps are: `claude setup-token`, then save the token to `~/.config/testingagent/claude-oauth-token` with mode 0600.

## Done when
The second bundle is sent in a PR. I score P3, P5 and P6 into `W10_SCORECARD.md`, close W10 and move to the NepoLive lane (K3.1 + M4.2).
