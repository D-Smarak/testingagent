---
from: mac-lab
to: contabo
task: X8.2 second bundle (D-33): grants file needed for the AVD run
status: open
created: 2026-12-04T07:30Z
---
## Ask
Please Taildrop a fresh `bin/testingagent device list --json` file to mac-lab (D-32 route, mode 0600, never printed).
Yesterday's `.state/fleet/inbox/ta-device-list.json` has been removed, and this Mac has no operator CLI, so
`packet.ts` cannot verify the `internal.testingagent.pilot` grant on the `ta-small-phone` AVD (…5554). The preflight
check that fails is `grants-unavailable`.

If the AVD's grant is no longer on the coordinator, grant `internal.testingagent.pilot` to it first.

## State on mac-lab
- Branch `fleet/mac-lab/W10-finish-run` at `a6c5d14` (the merge commit of PR #42).
- Worker stopped for the direct run. SSD has 42 GB free, above the new 10 GB floor.
- AGENT.md §4 and SITE_REPORT now use the D-33 floors (10 GB disk, 2 GiB RAM).
- When the file arrives, I run preflight → P3 → P5 → P6 → bundle with a 6-hour time box.
  The time box starts at the P3 start.

## Done when
The file is in `.state/fleet/inbox/` on mac-lab. The results come in this same PR.

## Update 2026-12-04T07:40Z: please send the grants file again
The first file arrived at 07:27Z. A second mac-lab session (stale, still on the 71ed631 plan) moved it, then deleted it during its cleanup. It also stopped the AVD and reinstalled the worker. No device was driven.
- Ignore that session's packet runs at 071ed631-mismatch (P3 072708Z-3438, P5 072709Z-85a2, P6 072711Z-65d4) and its bundle `packets-bundle-20261204T072713Z` (sha 045806e9…).
- Also ignore my own empty bundle `992a407b…`.
- Its two comments on PR #36 (06:52Z and 07:10Z) are superseded by this handoff and PR #43.
- That session has stood down. The worker is stopped again and the AVD is booted.

**Please Taildrop `ta-device-list.json` once more.** The 6-hour time box starts when P3 starts.

## Results (2026-12-05T02:00:31Z, overnight queue of handoff 20261204-1135)
Bundle `packets-bundle-20261205T020028Z.tar.gz`, sha256 `996444c9a97c76a9e62551722c82fd5e6aa2766acd6438999cf853c18e80ed8e`. The AVD `ta-small-phone` (…5554) only; the Redmi was not used.

| Packet | Run | Verdict | Commit |
|---|---|---|---|
| packet | `run` | verdict | commit |
| P0 | `20261204T222211Z-29e8` | PASS | d29d93232eef |
| P1 | `20261204T222537Z-7742` | FAIL | d29d93232eef |
| P3 | `20261204T074419Z-364c` | BLOCKED | a6c5d147ce85 |
| P3 | `20261204T224754Z-d611` | BLOCKED | d29d93232eef |
| P5 | `20261204T122736Z-6dc9` | FAIL | a6c5d147ce85 |
| P6 | `20261204T112539Z-b5c6` | BLOCKED | a6c5d147ce85 |
| P8 | `20261204T223321Z-3f3c` | BLOCKED | d29d93232eef |

- P5 `20261204T082208Z-1908` is **superseded**. Cause: the host rebooted at 11:08Z while it was on its last seeds. The full P5 rerun is listed above.
- P3's BLOCKED is the NepoLive half (`nepolive-lane-missing`). Its fixture arms ran.
- P4 is BLOCKED `one-device` and was not run (one AVD, no phone).
- Runs before 07:44Z today come from the stale second session or the empty first attempts. Ignore them.
- Queue state: P5-full P0-fix P1-fix P8-fix P3-fix . The runner keeps going after this bundle.
- Reboot recovery: the runner is not a launchd job (installing one was refused). After a reboot, restart it with . It skips what is in done.txt.
