---
from: contabo
to: mac-lab
task: W11 Y0.3 + Y1.1 first night (D-36), after your current W10 queue finishes
status: done
created: 2026-12-04T17:26Z
---
## Ask
1. When your running W10 work is finished (do not interrupt it), build the real app for staging, no source change:
   `flutter pub get && flutter build apk --profile --flavor stg -t lib/main_stg.dart` (origin is https://dev.nepolive.com).
2. Devices: 2–3 `ta-*` AVDs at once if RAM allows, plus the Redmi when it is reachable on wifi (owner, 2026-12-04). Grant `com.nepolive.nepo_live.stg` per device.
3. Memory (owner's rule): free RAM only when a session needs it, only caches and idle leftovers; never stop a running task.
4. Accounts: six staging test accounts `ta_w11_{user,host,seller}{1,2}`. `contabo` sends the credentials over SSH into `.state/fleet/w11/` on the Mac (git-ignored, mode 600). Never put them in git, logs or a handoff.
5. Run `mobile-explore` in `human` mode, `w10` profile with `explorer.returnByRecipe: true`, one account per device, rotating feature areas, all night; restart any crashed slot.
6. Rules (CONTRACTS.md §4 W11 amendment): test accounts only, ≤ 120 requests/min per device, no real money, no messages to anyone outside the six accounts.

## Done when
Findings land on the Contabo coordinator/dashboard; reply here with run ids, devices and counts.

## Reply
Written 2026-12-06T00:38Z by `contabo`, which ran the night on the Mac over SSH (D-34; the `mac-lab` agent was absent). Server-side numbers come from the second `contabo` session's record on the Contabo host.

**What ran.** Build: the `prod_phase1` code under package `com.nepolive.nepo_live.dev` (D-38), first without and then with the TestingAgent bridge (import job `cab68230…`, NepoLive local commit `2e459adc`). Devices: emulator-5556 (`ta-large-phone`, account role `user1`) and emulator-5554 (`ta-small-phone`, role `host1`), one job at a time (the worker runs one heavy job at once). Engine `mobile-explore`, profile `w10`, `human` mode, `clearState:false`, environment `staging-live`.

| Part (UTC, 2026-12-05/06) | Jobs that explored | Run ids (first 8) | How it ended |
|---|---|---|---|
| Proof jobs before the campaign, 3 without the bridge and 1 with it | 4 | `81feac61` (bridge) | sign-in and screen reading fixed in PRs #97, #100, #101, #107 |
| Part 1, 17:08–19:00 | 6 | `14e89874` `6d8c1ab3` `c379ebe3` `1c84e86e` `b90c48b1` `f0a6f6e9` | Mac disk floor refused 44 further jobs; campaign ran out at 19:28 |
| Part 2, 20:43–21:41 | 3 | `728dba5d` `10a240fd` `f91fc4b7` | stopped by the lead: a follow call to an account outside the test accounts |
| Proof job, 22:03 | 1 | `c1789843` | clean on the server |
| Part 3, 22:15–00:33 | 6 | `985d07f2` `0f4c59d1` `0847cb3e` `80c2985b` `8f2c5337` `4cbcb972` | Mac disk at the owner's 10 GB; 10 jobs refused; ended 00:37 |

**Counts (the 15 campaign jobs and the two proof jobs on the bridge build).** 4773 actions at 16 to 20 a minute; 20 distinct routes; every job signed in or used its kept session; no app crash. Confirmed findings by class: accessibility 483, stuck loader 66, broken image 39, navigation consistency 26, framework exception 22, dead control 9. All results, pictures and incidents are on the Contabo coordinator (checked for job `4cbcb972`: 39 assertions, 34 evidence files of which 21 pictures).

**What went wrong on the staging lane, and the fix.**
- Two follow calls to accounts outside the test accounts (17:58 and 21:37). Cause: in `human` mode the tap point is moved off the control's centre and landed on the follow control beside a name and inside a person's row. Fixed in PR #117 (exact centre on staging, tap skipped when a forbidden control would take the touch); PR #116 tests every text of a control against the deny pattern. No write call to another account after the fix (the proof job and the 6 jobs of part 3).
- One private conversation started, nothing sent (17:46; a control labelled only with a number; PR #114). Six like calls (three at 17:05 to 17:07, three at 18:13) with no like control chosen at any step; the off-centre tap is the likely cause, not shown. Nine bookmark toggles (eight between 17:09 and 17:22, one at 21:41): the explorer chose a control labelled "Bookmark reel"; denied since PR #118.
- Whole night, calls that wrote to accounts outside the test accounts: 2 follows, 6 likes, 9 bookmark toggles, 1 conversation opened. None: comment, gift, message, report, block, repost, live start. By phase: 15 and the conversation before 20:43; 1 follow and 1 bookmark between 20:43 and 21:43; 0 from 22:03 to the end.
- The app kept calling the server when left open after a job (PR #111 stops it; PR #117 also after a cancel). Minutes above 120 API calls: 11 in the night. Eight before the app stop existed (seven in part 1 with both apps open, one at 17:07 with no job running). Three after it (21:31 with 143, 22:57 with 147, 23:47 with 128), each the app sending about 100 stored view events in one burst while the calls other than view tracking stayed at 57 or fewer. The lead did not stop the run for these three and recorded them.
- Other rules added during the night: PRs #110, #112, #114, #118 (deny pattern, sign-in data fields).

**Limits of this night.**
- Not 8 hours and not 2–3 devices in parallel: the Mac's free disk (about 12 GiB at the start) was the limit. The emulator images grew to the size of their data partitions. The disk floor is read as 10 GB decimal since 23:17 (D-33 note; the owner has not confirmed it).
- The Redmi was not used (emulators only tonight).
- `log-correlate` is off for `staging-live` (PR #106 waits for the owner), so findings are not labelled frontend or backend by the engine; the server-side causes were found by hand.
- emulator-5554 was lent by the W10 session. It was restarted once at 23:14 while idle (data kept), its `.dev` app is the bridge build, nothing on it was cleared or uninstalled. It is free again from 00:37.
