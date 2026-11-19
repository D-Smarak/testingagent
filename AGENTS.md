# TestingAgent implementation rules
Phase 1 is complete. Phase A (Breakthrough 1) is authorized as described below; Phase B/C are not. Preserve unrelated resources and never prune Podman globally.
No secrets in Git, logs, model prompts, screenshots published publicly, or reports.
Android actions are restricted to the allowlist below, per-device grants required. Never clear another package or change global phone settings.
A cloned tool is not an integrated tool. Record real exercises and honest failures.
Live repair must use Pi and hosted models; never substitute a prewritten fix.
Acceptance criteria and existing tests cannot be weakened by a repair agent.
Keep implementation progress in docs/IMPLEMENTATION.md and evidence in .state/reports/.
No remote pushes or external production deployments. Keep listeners on loopback.
Do not delegate to subagents unless the user explicitly authorizes it.

## Phase A (Breakthrough 1) authorization — approved by the owner on 2026-11-19
- Scope: local Fedora against the local nepolive-infra stack only. No Contabo or other remote target. Production environments may be registered for policy tests, but production execution stays disabled (settings.execution.productionEnabled=false).
- Android allowlist (exact match, fail-closed, plus an explicit per-device grant): internal.testingagent.pilot, com.nepolive.nepo_live.dev, com.nepolive.nepo_live.stg. The production app com.nepolive.nepo_live, system packages, launchers and all other apps stay prohibited.
- NepoLive repositories are read-only inputs. Changes only on owner-approved local branches named testingagent/phase-a-<topic>; never push without explicit approval.
- Never read NepoLive .env* files or TestingAgent .secrets/*. The APK audit may inspect bundled assets of built APKs; values are always redacted.
- Model calls remain free-only until the owner activates paid zero-data-retention routing.
- Work happens on branch feat/phase-a-nepolive with a human review gate after each milestone (A1–A5).
