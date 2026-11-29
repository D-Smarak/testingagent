# Fleet protocol: how every agent works

This applies to every agent on every site (Claude Code or any other). It adds to `AGENTS.md` and never
weakens it.

**Basic rule: agents decide how, contracts fix what.** You know your own machine best, so you choose tools,
commands and order. You do not change what other sites rely on (CONTRACTS.md) or the safety rules
(`AGENTS.md`, §8 below). If your machine contradicts a contract, do not force it and do not quietly work
around it. Write a handoff to the lead (`contabo`, D-23) with the evidence (§4) and carry on with tasks it does not block.

**The lead is `contabo` (D-23).** Wherever a document still names `fedora-lab` as the lead, as the owner of a path
or task, or as the receiver of a handoff, read `contabo`.

## 1. Session start (every time)

1. **Know your site.** `cat .state/fleet/site`. If the file is missing, ask the owner which slug from CONTRACTS.md §1 this machine is, then write it (`mkdir -p .state/fleet && printf '%s\n' <slug> > .state/fleet/site`).
2. **One session per site.** If `.state/fleet/session.lock` exists and is younger than 12 hours, another session may be working here. Ask the owner before continuing. Otherwise write the lock (date + your session purpose) and delete it at session end.
3. **Sync.** `git fetch origin --prune`. If you have no unfinished branch: `git switch master && git pull --ff-only`. If you do, rebase it on `origin/master`. Never discard someone's uncommitted work. If the tree has changes you did not make, stop and ask.
4. **Read, in this order:** `AGENTS.md` → `docs/fleet/README.md` → this file → `CONTRACTS.md` → `DECISIONS.md` → `WORKFLOW.md` (gate status + your wave) → `sites/<site>/AGENT.md` → `sites/<site>/STATUS.md`.
5. **Check your inbox:**
   - `gh pr list --label "to:<site>" --state open` (handoffs not merged yet)
   - `grep -l "^to: <site>" docs/fleet/handoffs/*.md | xargs grep -l "^status: open"` (merged handoffs)
   - `gh pr list --label "site:<site>"`, then read review comments on your open PRs.
6. **Pick work:** the first task for your site in the current wave whose dependencies are met (merged to `master`, gate passed, or decision answered). Handoffs addressed to you come before new tasks.

## 2. Session end (every time)

1. Update `sites/<site>/STATUS.md` (§3).
2. Append to `sites/<site>/CHANGELOG.md` for every change you made to a live machine.
3. Commit with explicit paths only (`git add <path> …`, never `git add -A` or `git add .`), push your branch, open or update the PR (§5).
4. Write handoffs for anything another site must do (§4).
5. Leave the tree clean and delete `.state/fleet/session.lock`.

## 3. Shared files without merge conflicts

Each site edits only its own folder `docs/fleet/sites/<site>/`:

| File | Content | Rules |
|---|---|---|
| `STATUS.md` | **Now / Next / Blocked / Last verified**, current release tag, open PRs | ≤ 60 lines; overwrite freely |
| `CHANGELOG.md` | One entry per change to a live machine: date (UTC), task ID, what, why, blast radius, **rollback command**, result | append-only; write the entry **before** making the change and add the result after |
| `SITE_REPORT.md` | Discovery facts (template in each AGENT.md) | refresh when the machine changes |

Never put secret values, IP addresses, device serial numbers (use the last 4 characters), tester data or
account emails in these files. Raw evidence goes to `.state/reports/fleet/<wave>/<task-id>/` (git-ignored);
put a redacted summary in the PR.

**This repository is public (D-19).** Do not write a weakness of a live host (an open port nobody expected, a weak
login setting, a readable secret location, an unpatched version) into git, a PR or a handoff. Put the detail in
the evidence folder and write only that a finding exists, how serious it is, and where the evidence is.

## 4. Handoffs (messages between sites)

A handoff is one file: `docs/fleet/handoffs/<YYYYMMDD-HHMM>-<from>-to-<to>-<slug>.md` (UTC time, so two
sites never pick the same name). Send it in a PR labelled `handoff` and `to:<to-site>`, so the receiver
sees it before it is merged.

```markdown
---
from: mac-lab
to: contabo
task: C3
status: open            # open | accepted | done | rejected
created: 2026-11-28T09:30Z
---
## Ask
One concrete request.
## Why
What blocks you, with evidence (commands and redacted output, or a path under .state/reports/fleet/).
## Done when
How the sender will check it.
```

The receiver replies by changing `status:` (and adding a `## Reply` section) in its own PR. Only the
receiver changes the status. Use handoffs for any change outside your own paths (§5), for contract problems,
and when you need another site to verify something.

## 5. Git and pull requests

- `origin` (this GitHub repo, public by owner decision D-19) is the hub. `master` is the integration and default branch.
- Branch from `origin/master`: `fleet/<site>/<task-id>-<short-slug>`, for example `fleet/contabo/K0.1-discovery`.
- **Never** push to `master` directly, force-push a branch other people may have used, or delete others' branches.
- **Merging (D-20):** you may merge your own PR into `master` when all of these hold: it touches only paths you own (or the owning site agreed in the PR), its evidence is in the PR body, it weakens no test, gate or safety rule, and no review comment is unanswered. Use a merge commit (`gh pr merge --merge`). A `contract` PR is merged by the lead (`contabo`). When in doubt, leave it for the owner.
- One task per PR where possible. PR title: `[<site>] <task-id> <summary>`. Labels: `site:<site>`, `wave:W<n>`, plus `handoff`, `to:<site>`, `contract` or `cross-path:<site>` when relevant. Create a missing label with `gh label create <name>` (fine if it already exists).
- PR body sections: **What**, **Why**, **Evidence** (redacted), **Rollback**, **Follow-ups**, then the attribution line your harness requires.
- NepoLive repositories are never pushed. Changes to them follow `docs/NEPOLIVE_CHANGES.md` (local `testingagent/phase-b-<topic>` branches, logged).

**Path ownership** (who edits what; prevents two sites editing the same file):

| Site | Owns |
|---|---|
| `contabo` (lead, D-23) | `infra/fleet/contabo/**`, `infra/linux/**`, `scripts/linux-service.sh`, `targets/nepolive/qa-clone/**`, `targets/nepolive/staging/**`; and everything the lead owns: `apps/**`, `packages/**` except `packages/worker/src/ios/**`, generic `scripts/**`, `tests/**`, `targets/nepolive/**` except the sub-folders below, `infra/fleet/tailscale/**`, `infra/fleet/gcp/**` (Terraform), `targets/nepolive/load/**`, `docs/fleet/*.md`, `docs/fleet/sites/gcp-load/**`, every other `docs/*.md` |
| `fedora-lab` | nothing (no fleet role, D-23). `docs/fleet/sites/fedora-lab/**` stays as history. |
| `mac-lab` | `packages/worker/src/ios/**`, `infra/macos/**`, `scripts/macos-service.sh`, `scripts/ios-*.ts`, `docs/MACOS_OPERATIONS.md` |
| `gcp-obs` | `infra/fleet/gcp-obs/**` |
| everyone | only their own `docs/fleet/sites/<site>/**`; new handoff files |

If you need a change in a path you do not own, either send a handoff, or open a separate PR labelled
`cross-path:<owner-site>` and send a handoff asking that site to review it. A cross-path PR is merged
only after the owning site agrees in the PR. A contract change always goes through the lead (`contabo`) with the `contract` label.

## 6. Data handling

- **Class 1 data never enters an agent's context.** Claude Code and every other agent is a hosted model that the owner has not approved for tester data (only DeepSeek, inside TestingAgent's gateway, is; D-13). So you never read, print or paste real tester data: staging database rows, messages, media, user lists, emails, phone numbers, raw staging logs, raw live Sentry events. Work with counts, schemas, health endpoints, metrics and synthetic events. If a command could print such data, pipe it through `wc -l`, `head -c 0` or a field filter first. **Exceptions on the owner's word, for now:** agents running on the Contabo server may read it (DECISIONS.md D-27); `mac-lab`, for the iOS app of D-28. Such data still never goes into git, a PR or a handoff.
- **Secrets are never printed.** Do not run `bin/testingagent auth`, `env`/`printenv` inside app containers, unformatted `docker|podman inspect` (it prints environment variables), `docker|podman compose config` to the terminal, `cat` of `.env*`, `.secrets/*`, key or token files, or `ps` with full command lines (`ps -eo user,pid,comm` is fine). Use `--format` filters that cannot include environment variables.
- If a secret or tester data reaches your output by accident: stop, do not repeat it, tell the owner what and where (not the value), and recommend rotating it. Record the incident in your CHANGELOG without the value.

## 7. Autonomy levels

| Level | Who | Meaning |
|---|---|---|
| **Full** | `contabo` (D-4) | You may use `sudo` and act without asking first, then report in CHANGELOG and STATUS. You still follow the change protocol (§8), the maintenance window, and the never-list. |
| **Own account** | `mac-lab`, `gcp-obs` | Free inside your own user account or VM. Commands that need `sudo` on the Mac, or that create billable cloud resources, go to the owner as an exact command list. |
| **Lead** | `contabo` (D-23) | On top of **Full**: keeps the shared docs, contracts, decision register, gate table and release tags, and merges `contract` PRs. Gates and decisions still change only on the owner's word. Anything that costs money still goes to the owner first (§10). |

## 8. Change protocol on live machines

Applies to every change on Contabo, the Mac mini and the GCP VMs:

1. **Before:** write the CHANGELOG entry (what, why, blast radius, rollback command). Back up each file you will edit (`cp -a file file.bak-<UTC timestamp>`), or record how to recreate it.
2. **Window:** anything that can interrupt `staging-live` testers or T3 developers (restarting their containers or the container daemon, nginx/firewall edits that touch their traffic, kernel/sysctl changes, reboots, disk work) happens only inside the maintenance window (D-8: 06:00–09:00 Asia/Kathmandu). TestingAgent-only changes can happen any time.
3. **Apply** the smallest change that does the job.
4. **Check:** run the staging health checks recorded in your SITE_REPORT (and T3 reachability on Contabo). If any check fails, run the rollback at once, check again, and report.
5. **Record** the result in CHANGELOG and STATUS.

## 9. Never-list (no autonomy level overrides these)

1. No production execution, no production app (`com.nepolive.nepo_live`), no production iOS bundle ID (owner's exception for `mac-lab`: D-28). `productionEnabled` stays `false`.
2. Never print or read secret values (§6).
3. Never bring Class 1 data into any model context, including your own (§6). Owner's exceptions, for now: D-27 (agents on Contabo), D-28 (`mac-lab`, iOS).
4. Never mutate or delete `staging-live` data, configuration or containers, except in a change the owner explicitly asked for. TestingAgent sends `staging-live` only what CONTRACTS.md §4 allows.
5. Never copy staging configuration, env files, data or backups into `qa-clone`, TestingAgent or any other place.
6. Never open a public listener beyond the public surface in CONTRACTS.md §5.
7. No staging or T3 downtime outside the maintenance window.
8. No global prune (`podman|docker system prune`, `volume prune`, `image prune -a`). Delete only what you created and recorded in CHANGELOG.
9. Never weaken tests, acceptance criteria, policy gates, the Android/iOS allowlists or the Class 1 gate.
10. Physical phones: allowlisted packages and bundles only, an explicit per-device grant, no global settings, never clear another app.
11. Never enable paid model spend beyond what the owner set: DeepSeek under its $20/month cap (D-13). Never raise a cap or add a paid provider.
12. Never delegate to subagents unless the owner allows it in that session.
13. Never push NepoLive repos or push `master` directly. Merge only as §5 allows (D-20).

## 10. When to stop and ask the owner

Stop and ask (say what you found, what you recommend, and what you will do meanwhile) when:
- a never-list item would be needed to continue;
- a decision in DECISIONS.md is still open and blocks the task;
- you find something unexpected on a live machine that you cannot explain (an unknown service, a public port with no known purpose, an account you did not expect, signs of compromise);
- a rollback failed, or staging health is worse than the baseline and you cannot tell why;
- an action would cost money, notify real users, or need a secret from the owner.

Otherwise keep working: an error or a failed tool is a problem to diagnose, not a reason to stop.

## 11. Evidence and honesty

- A tool installed is not a tool integrated. Mark a task done only with recorded proof (commands, exit codes, measured numbers) under `.state/reports/fleet/<wave>/<task-id>/` and a redacted summary in the PR.
- Report failures and partial results plainly. A gate passes only when every item on its list has evidence.
- The lead (`contabo`) folds each passed gate into `docs/IMPLEMENTATION.md`.
- New tools still pass the 5-line admission gate in `docs/RADAR.md` (problem, cost, risk, live proof, retirement trigger).
