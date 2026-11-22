# TestingAgent implementation rules

Phase 1 and Phase A core milestones (A1–A5) are complete. Active Phase A evolution continues on `feat/phase-a-nepolive` with a human review gate after each milestone; Phase B/C (remote/production execution) remain disabled.

## Active docs (source of truth)
Read these first; do not treat older git history as overriding current rules:
- `docs/PLAN.md` — active roadmap, mobile exploration & dashboard plan, and locked NepoLive business rules.
- `docs/ARCHITECTURE.md` — current system architecture.
- `docs/RADAR.md` — tool/model adoption status and 5-line admission gate.
- `docs/OPERATIONS.md` — local run, recovery, device, and verification commands.
- `docs/IMPLEMENTATION.md` — append-only progress and evidence ledger.
- `docs/NEPOLIVE_CHANGES.md` — approved changes made to NepoLive local branches and leads.

## Safety and integrity rules (non-negotiable)
- **Scope:** Local Fedora against the isolated local `nepolive-ta` / `nepolive-infra` stack only. No Contabo or remote targets. Production environments may be registered for policy tests, but `settings.execution.productionEnabled=false` stays in force. Keep listeners on loopback. No remote pushes or external production deployments.
- **Secrets:** Never read NepoLive `.env*` files or TestingAgent `.secrets/*`. No secrets in Git, logs, model prompts, screenshots published publicly, or reports. (`apk-audit` may inspect built APK assets; values are always redacted.)
- **Resources:** Preserve unrelated host resources and never run global Podman prune.
- **Android allowlist & device safety:** Exact match, fail-closed, plus an explicit per-device grant: `internal.testingagent.pilot`, `com.nepolive.nepo_live.dev`, `com.nepolive.nepo_live.stg`. The production app `com.nepolive.nepo_live`, system packages, launchers, and all other apps stay prohibited. Never clear another package or modify global settings on a physical device.
- **Physical devices & AVDs:** Physical Android devices are the priority for real team QA; TestingAgent-owned `ta-*` AVDs (at most one running, 6 GiB available host RAM boot guard) are used during local system development. Do not build emulator-only solutions that block physical-device execution.
- **NepoLive repositories:** Read-only inputs. Changes only on owner-approved local branches named `testingagent/phase-a-<topic>`, logged in `docs/NEPOLIVE_CHANGES.md`, and never pushed without explicit approval.
- **Honest integration:** A cloned tool is not an integrated tool. Record real exercises and honest failures in `.state/reports/` and update `docs/IMPLEMENTATION.md`. Open-source tools, plugins, and spec sheets are encouraged when they improve quality and autonomy; as an internal system, evaluate them on engineering quality, device safety, and live proof (`docs/RADAR.md`), not license restrictions alone.
- **Models:** Hosted API calls remain free-only (`budget.freeOnly=true`) until the owner activates paid zero-data-retention routing. `codex:gpt-6-luna` (via the owner's Codex sign-in inside the bubblewrap sandbox) is approved for **both `verification` and `exploration`**.
- **Repair & test integrity:** Live repair must use Pi and hosted models; never substitute a prewritten fix. Acceptance criteria and existing tests cannot be weakened. Generated mobile/web tests stay quarantined until owner review.
- **Subagents:** Do not delegate to subagents unless the user explicitly authorizes it.
