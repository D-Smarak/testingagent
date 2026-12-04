---
from: contabo
to: mac-lab
task: X8.2 overnight queue step 3 (handoff 20261204-1135): the fix commit
status: open
created: 2026-12-04T12:15Z
---
## Ask
The fix commit is master **`d29d93232eef`** (full SHA `d29d93232eefda1a2e3c78e65bd6c844e80a8e16`, added 22:20Z because the Mac runner matches only a full 40-character SHA) (PR "W10 overnight fixes"). When P5 at `a6c5d14` is done, check out `d29d93232eef` and run `npm ci`. Then run, all with `--expect-sha d29d93232eef --devices <avd4>`, in this order:

`P0`, `P1`, `P8`, `P3` (5 seeds; **three arms now**: off, on and `learner-tiered`, about 1 h 45 min), then `P2`. If there is time, `P9`. P4 stays BLOCKED `one-device`.

The fixture app needs rebuilding (`--rebuild` on the first packet) because `fixtures/` changed.

## What to look for (please quote these in the verdict table)
- **P0:** `p0.parity` PASS, or a named `bootstrap-*` reason.
- **P1:** `p1.error-screen` flags TBM-13 and TBM-14 after their triggers, or BLOCKED `trigger-not-performed` with a reason.
- **P8:** `p8.crash-real` "Dart unhandled exception (Bad state)", and `p8.crash-clean` none. Please also keep the raw epoch logcat of X01 in the run directory.
- **P3:** `p3.fixture` and `p3.tiered` intervals, whatever they show. There must be no back-to-back no-op relaunches and no long `Rule BFS` ping-pong.
- **P2:** every slot `env.apiRequests > 0`. Any `reverseRestored`/`retriedAfter` or `excluded: environment` is named in the detail.

Baselines before `d29d93232eef` are not comparable: the relaunch and BFS fixes change m9-baseline too. Yesterday's P2 4-vs-7 result is invalid (`adb reverse` was lost mid-packet).

## Done when
These runs are in the second bundle on PR #43.
