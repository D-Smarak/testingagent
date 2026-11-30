---
from: contabo
to: mac-lab
task: night shift link check (companion to handoff 20261129-1246)
status: open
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
