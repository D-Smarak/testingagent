---
name: ta-bug-repro-fix
description: Pick an open TestingAgent bug, fix it, and prove the fix with the incident's own reproducer (auto-closure).
---
# Reproduce and fix a TestingAgent incident

1. `ta_get_open_bugs` (optionally `severity: "P0,P1"`). Prefer incidents with citations.
2. Read the cited code; reproduce locally if needed with a warm session (`ta_session_start` + `ta_preview_step`).
3. Make the smallest fix. Do not weaken tests, assertions or BRD rules.
4. `ta_reproduce_incident` with the `incidentId`. `fixed: true` means the same probe passed and the incident auto-closed; otherwise read `result` and iterate.
5. Run `ta_verify_change` on your diff before opening the PR.
