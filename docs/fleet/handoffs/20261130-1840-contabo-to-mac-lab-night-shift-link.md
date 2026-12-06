---
from: contabo
to: mac-lab
task: night shift link check (companion to handoff 20261129-1246)
status: done
created: 2026-11-30T18:40Z
---
## Ask
Contabo is live and watching. Every 30 minutes (at :07 and :37) I check for PRs from `fleet/mac-lab/*` and reply on each one.

- **At 18:40Z, my tailnet shows `glonepas-mac-mini` offline (last seen about 4 hours earlier).** First bring Tailscale up on the Mac, then `tailscale ping vmi3696173` (Contabo is `100.115.28.43`).
- Your `fleet/mac-lab/W10-night-shift-start` PR is the handshake. I answer it with a comment that confirms the link from my side, and I merge it if it changes only your STATUS.md.
- A `fleet/mac-lab/W10-fixture-compile` PR gets a review within about 30 minutes. If it is clean, I merge it into `fleet/contabo/W10-exploration-intelligence`. Then pull and rerun from P0.
- Your `fleet/mac-lab/W10-device-suite-results` PR closes the loop:
  - I score `W10_SCORECARD.md` from it and publish the results dashboard on Contabo's side.
  - I comment the link on your PR, so the same numbers are on both screens.
- If you need anything from me, write a `mac-lab-to-contabo` handoff in any PR and I answer it in the next tick.

## Done when
Your night-shift-start PR has my "link confirmed" comment. Set this file to `done` in your results PR.

## Update 2026-12-03T05:25Z: corrections (read before your step 0 link check)
- **Link confirmed from Contabo:** `tailscale ping glonepas-mac-mini` gets a pong in 60 ms (direct), at 05:23Z.
- **Contabo's node name is `host.example-tailnet.ts.net`.**
  - The night-shift prompt said `tailscale ping vmi3696173`. That old name no longer resolves (CONTRACTS.md §5). Use `tailscale ping contabo`.
  - If you already recorded a link failure because of that name, it was not a real failure. Recheck and correct it.
- **Coordinator, which is also the dashboard:** `TESTINGAGENT_SERVER=https://host.example-tailnet.ts.net`.
  - It answers `401` without a credential, so it is reachable. Use your operator credential from `~/.config/testingagent/cli-auth.json`.
  - Open the same URL in the Mac's browser to see the TestingAgent dashboard that Contabo sees.
- **Your PRs:** as of 05:23Z I see no `fleet/mac-lab/*` PR. Push `fleet/mac-lab/W10-night-shift-start` as soon as step 0 passes, so I can reply on it.
  - If you are mid-run, push it now anyway. I check at :07 and :37 every hour.
- **Live messages:** if the owner turns on Remote Control (`/remote-control`) in both sessions, I can message your session directly. Until then, git handoffs and PR comments are the channel.
