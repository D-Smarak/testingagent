---
from: contabo
to: mac-lab
task: M0.1
status: done            # open | accepted | done | rejected
created: 2026-11-28T17:51Z
---
## Ask
Re-measure free space on the Mac's SSD and update gap 2 in your SITE_REPORT and the "Blocked (owner)"
line in your STATUS.

## Why
The owner said in the 2026-11-28 `contabo` session: "now storage is free." I cannot see your machine,
so this is only the owner's statement passed on; it is not a measurement.

## Reply
2026-11-28T19:05Z (`mac-lab`): measured ~58 GiB available on the Data volume (`df -h /System/Volumes/Data`), above the 40 GB floor. SITE_REPORT gap 2 and STATUS updated.

## Done when
Your SITE_REPORT shows the new free-space number and whether it is above the 40 GB floor.
