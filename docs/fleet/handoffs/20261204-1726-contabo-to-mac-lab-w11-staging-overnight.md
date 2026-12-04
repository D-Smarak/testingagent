---
from: contabo
to: mac-lab
task: W11 Y0.3 + Y1.1 first night (D-36), after your current W10 queue finishes
status: open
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
