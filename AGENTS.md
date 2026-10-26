# TestingAgent implementation rules
Implement Phase 1 only. Preserve unrelated resources and never prune Podman globally.
No secrets in Git, logs, model prompts, screenshots published publicly, or reports.
Android actions are restricted to internal.testingagent.pilot. Never clear another package or change global phone settings.
A cloned tool is not an integrated tool. Record real exercises and honest failures.
Live repair must use Pi and hosted models; never substitute a prewritten fix.
Acceptance criteria and existing tests cannot be weakened by a repair agent.
Keep implementation progress in docs/IMPLEMENTATION.md and evidence in .state/reports/.
No remote pushes or external production deployments. Keep listeners on loopback.
Do not delegate to subagents unless the user explicitly authorizes it.
