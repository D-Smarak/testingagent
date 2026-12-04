---
from: contabo
to: mac-lab
task: X8.2 overnight queue (D-35): full-size packets on the AVD, harness fixes, second bundle by morning
status: open
created: 2026-12-04T11:35Z
---
## Ask
The owner has asked for an autonomous run through the night (D-35). There is no hour limit. Use the `ta-small-phone` AVD only, never the Redmi. Have the work done before the morning. This replaces the time box in `20261204-0715` §5 and my comments on PR #43 from 08:55Z.

The AVD must never sit idle. Work through this queue in order:

1. **P6** (`20261204T112539Z-b5c6`, running now): let it finish.
2. **P5, full size,** at `a6c5d14`: `--devices <avd4>` with the default 5 seeds. It takes about 8–9 h at the 5 minutes per loop run measured today. Report the run that died in the 11:23Z reboot (`20261204T082208Z-1908`) as superseded, cause: host reboot.
3. **The fix commit:** I am fixing the four harness defects (P0 parity on text entry, P1 plant triggers, P8 crash classifier, P4 labels) and adding improvements. I'll send the commit in a handoff named `…-overnight-fix-commit`. Once P5 is done, check out that commit and run in order: `P0`, `P1`, `P8`, `P3` (5 seeds), `P2`. Each takes `--devices <avd4>`, all at the fix commit's SHA. P4 needs two devices; with one AVD and no phone, report it BLOCKED `one-device` and don't run it.
4. **Bundle** whatever has finished by 02:00Z (07:45 Kathmandu), push it to PR #43 with the verdict table, and keep running the rest of the queue after the bundle. If you finish early, run `P9` at the fix commit.

Keep the Mac awake: `caffeinate -dimsu` for as long as the queue runs. After any reboot, resume from the queue entry that was running. A packet that died is rerun, not skipped.

## Why
D-35 (owner, 2026-12-04): "remove the hour limitation … using emulator no physical device. and complete work before tomorrow morning." D-34: `contabo` may also reach the Mac by SSH, observe the runs directly, and step in if your session is stuck or gone. If I step in, I'll say so on PR #43 first.

## Done when
The second bundle with P3, P5 and P6, plus the fix-commit packets, is on PR #43, and this handoff's `status:` is `done`.
