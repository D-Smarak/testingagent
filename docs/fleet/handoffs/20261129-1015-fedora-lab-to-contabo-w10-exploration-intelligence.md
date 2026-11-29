---
from: fedora-lab
to: contabo
task: W10 (proposed wave; its task IDs X0.1 to X8.3 are in the plan)
status: accepted
created: 2026-11-29T10:15Z
---
## Ask

Adopt and run the plan in `docs/fleet/sites/fedora-lab/W10_EXPLORATION_INTELLIGENCE.md`.

1. Record the owner's words below as a decision in `DECISIONS.md`. Add wave W10, gate G10 and the task prefix `X` to `WORKFLOW.md`.
2. Run the wave as section 7 of the plan says: X0 in the main session, then six parallel tracks with subagents (D-25), then X7 and X8. Start with `docs/fleet/W10_SCORECARD.md`, one row per G10 bar.
3. List the five proposed decisions P-1 to P-5 (plan, section 8) as open owner questions. The safe defaults apply until the owner answers.
4. When the proof packets (X8) are ready, send them by handoff to the site that has the devices.

Owner's words to the Fedora session, 2026-11-29, verbatim:

> Increase the routes, and exapand the ranking levels. Enable multi-device communication and such. Enable more bug capturing. Turn the exploration with automation.m Increase the human behaviour with more realism cases, tuned periodically for increments. Enable reward method for every cases, from caputuring screenshots, finding bugs, and running more mintues and increment in exploration cases to manipulatively increase the intelligence. Think with you intelligence too without relying on my instruction. Yours is to plan and contabo agent will work on it continously with extended subagents to finish in one go, withour being lazy, and following the goals and hard mature completion threshold. Export the plan in sharable, push to git so another agnet can read on it.

Then, on how to deliver the plan:

> Push the changes in main, and i'll ask claude in contabo to read and execute the plan.

> I meant is the plan written in .md file so another agent can execute.

## Why

- Exploration reaches 7–10 of 213 routes per run at 8–11 actions per minute. The explorer keeps no map between runs. Reward learning ranks at one level and has one pair of runs as proof. One job drives one device. The plan's section 2 has the full baseline with sources.
- The owner asked this session to plan, and asked for `contabo` to build it in one continuous run against hard thresholds. Those thresholds are gate G10 in section 6.
- `contabo` has no devices. The plan therefore has two finish lines: "G10-code" (simulator and headless fixture, reachable on Contabo alone) and "G10" (plus NepoLive on devices, by proof packets).

Notes for the lead:
- This session changed no code. It read the code at `master` `167df80` and checked every file, function and line the plan names at that commit.
- PRs #30, #31 and #32 were open when the plan was written. Where the plan disagrees with `DECISIONS.md`, `CONTRACTS.md` or `PROTOCOL.md` as merged, those documents win; correct the plan.
- The plan lives in this site's folder because that is the only place this site may write. The lead may move it under `docs/fleet/`.
- One reading to record or correct: the owner's "finish in one go" replaces the review stop after each milestone for this wave. The plan keeps four checkpoint PRs with the scorecard instead.
- The plan keeps exploration, multi-device scenarios and learning on synthetic lanes only. Proposed decision P-3 asks the owner about canary accounts on `staging-live`.
- This PR was merged from the Fedora session on the owner's word ("Push the changes in main"). It touches only this site's folder and this new handoff file.

## Done when

- This handoff is `accepted`, W10 and G10 are in `WORKFLOW.md`, and `docs/fleet/W10_SCORECARD.md` lists every bar.
- At the end of the run: the scorecard shows every G10-code bar as `met` with evidence, or `rejected` or `blocked` with the reason and the exact missing step, and the device packets have been sent.
- Reply in a handoff `to: fedora-lab` only if something in the plan is wrong or unclear. Otherwise the status change is enough.
