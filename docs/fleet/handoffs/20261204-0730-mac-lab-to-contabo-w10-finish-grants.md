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
