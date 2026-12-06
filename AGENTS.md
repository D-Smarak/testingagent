# TestingAgent implementation rules

Phase 1 and Phase A core milestones (A1–A5) are complete. Active Phase A evolution continues on `feat/phase-a-nepolive` with a human review gate after each milestone. **Phase B (the multi-machine fleet) is authorized only as written in `docs/fleet/`** (owner decisions D-1 to D-4, 2026-11-27). Phase C (production execution) remains disabled.

## Fleet: which machine are you on? (read first)
- Run `cat .state/fleet/site`. If it names a site (`fedora-lab`, `contabo`, `mac-lab`, `gcp-obs`), read `docs/fleet/README.md` and `docs/fleet/sites/<site>/AGENT.md` next, and follow `docs/fleet/PROTOCOL.md`.
- The fleet lead is `contabo` (`docs/fleet/DECISIONS.md` D-23). `fedora-lab` has no fleet role: an agent started there is a helper that works through handoffs to `contabo`.
- If the file is missing on the owner's Fedora workstation, you are `fedora-lab`. On any other machine, ask the owner which site it is before doing anything else.
- The rules below apply on every site. Where a rule says "local", it means the lanes and listeners that `docs/fleet/CONTRACTS.md` allows for your site.

## Active docs (source of truth)
Read these first; do not treat older git history as overriding current rules:
- `docs/PLAN.md` — active roadmap, mobile exploration & dashboard plan, and locked NepoLive business rules.
- `docs/ARCHITECTURE.md` — current system architecture.
- `docs/RADAR.md` — tool/model adoption status and 5-line admission gate.
- `docs/OPERATIONS.md` — local run, recovery, device, and verification commands.
- `docs/IMPLEMENTATION.md` — append-only progress and evidence ledger.
- `docs/NEPOLIVE_CHANGES.md` — approved changes made to NepoLive local branches and leads.
- `docs/fleet/` — the fleet workflow (Phase B): protocol, contracts, decisions, waves, and per-site agent instructions.

## Standing working rules (owner, D-42; every session, without being asked)
- **Parallel by default:** split independent work across sessions, subagents and machines; never run work twice.
- **Continuous improvement:** every run should leave the system better: exploration memory grows per run, and every TestingAgent error is filed as an incident of TestingAgent itself, labelled `testingagent-issue`, and fixed by `contabo` as soon as possible.
- **Devices:** when no physical device is connected, use the Mac's own Android emulators and iOS simulators; never stop a run for that alone.
- **Dashboard first:** runs are started, read, exported and shared from the dashboard; T3 Code may read handoffs and shared exports.

## Safety and integrity rules (non-negotiable)
- **Scope:** On `fedora-lab`: the isolated local `nepolive-ta` / `nepolive-infra` stack only. On fleet sites: only the lanes, zones and tasks in `docs/fleet/` (`qa-clone` for full Class 0 QA; `staging-live` only as `docs/fleet/CONTRACTS.md` §4 allows; never production). Production environments may be registered for policy tests, but `settings.execution.productionEnabled=false` stays in force. Keep listeners on loopback; the tailnet and public exposure only as `docs/fleet/CONTRACTS.md` §5 lists. No external production deployments.
- **Git pushes:** Only to this repository's `origin`, only on non-`master` branches (`fleet/<site>/…` on fleet sites), always through a PR. Never push `master` directly and never force-push shared branches. Merging a PR follows `docs/fleet/DECISIONS.md` D-20 (owner, 2026-11-28: site agents may merge). NepoLive repositories are never pushed.
- **Live machines:** On Contabo, the Mac mini and GCP VMs, follow the change protocol and never-list in `docs/fleet/PROTOCOL.md` §8–§9. Real tester data (staging data, staging logs, live Sentry events) is Class 1: never read it into any model context, including your own. The owner's exceptions, for now: `docs/fleet/DECISIONS.md` D-27 (agents running on the Contabo server may read it) and D-28 (`mac-lab`, the iOS app). It still never goes into git, a PR or a handoff.
- **Secrets:** Never read NepoLive `.env*` files or TestingAgent `.secrets/*`. No secrets in Git, logs, model prompts, screenshots published publicly, or reports. (`apk-audit` may inspect built APK assets; values are always redacted.)
- **Resources:** Preserve unrelated host resources and never run global Podman prune.
- **Android allowlist & device safety:** Exact match, fail-closed, plus an explicit per-device grant: `internal.testingagent.pilot`, `com.nepolive.nepo_live.dev`, `com.nepolive.nepo_live.stg`. The production app `com.nepolive.nepo_live`, system packages, launchers, and all other apps stay prohibited. Never clear another package or modify global settings on a physical device.
- **Physical devices & AVDs:** Physical Android devices are the priority for real team QA; TestingAgent-owned `ta-*` AVDs (at most one running, except on the Mac where more may run when RAM allows (D-36); 2 GiB available host RAM boot guard, D-33) are used during local system development. Do not build emulator-only solutions that block physical-device execution.
- **NepoLive repositories:** Read-only inputs. Changes only on owner-approved local branches named `testingagent/phase-a-<topic>`, logged in `docs/NEPOLIVE_CHANGES.md`, and never pushed without explicit approval.
- **Honest integration:** A cloned tool is not an integrated tool. Record real exercises and honest failures in `.state/reports/` and update `docs/IMPLEMENTATION.md`. Open-source tools, plugins, and spec sheets are encouraged when they improve quality and autonomy; as an internal system, evaluate them on engineering quality, device safety, and live proof (`docs/RADAR.md`), not license restrictions alone.
- **Models:** Hosted API calls remain free-only (`budget.freeOnly=true`) until task C11 activates the owner-approved DeepSeek provider (`docs/fleet/DECISIONS.md` D-13: Class 0 and Class 1, $20/month cap, credentials always redacted). No other paid provider and no cap increase without the owner. `codex:gpt-6-luna` (via the owner's Codex sign-in inside the bubblewrap sandbox) is approved for **both `verification` and `exploration`**; since `docs/fleet/DECISIONS.md` D-41 (2026-12-06) also on Class 1 (staging) data when the exact id is approved in `models.class1Subscription`, and it is the preferred model for TestingAgent runs (D-40: save Claude tokens). Otherwise Class 1 work uses DeepSeek through the gateway (`docs/fleet/CONTRACTS.md` §6). On Contabo, for now, `claude:claude-haiku-5-5` (the owner's Claude sign-in, same sandbox and live probe) takes these two roles, and DeepSeek is skipped (`docs/fleet/DECISIONS.md` D-29).
- **Repair & test integrity:** Live repair must use Pi and hosted models; never substitute a prewritten fix. Acceptance criteria and existing tests cannot be weakened. Generated mobile/web tests stay quarantined until owner review.
- **Subagents:** Do not delegate to subagents unless the user explicitly authorizes it.
