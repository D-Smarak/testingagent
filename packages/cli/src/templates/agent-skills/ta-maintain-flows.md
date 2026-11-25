---
name: ta-maintain-flows
description: Review TestingAgent test-drift-healable locator heals and submit corrected flow drafts for owner review.
---
# Maintain flows after UI drift

1. `ta_get_open_bugs` and the dashboard Triage board list `test-drift-healable` items (a locator was healed in-run because a label or position changed).
2. Start a session and `ta_locate_elements` with the original intent: the cache shows the healed target, scores and collision margin.
3. If the new target is right, `ta_preview_step` the intent and `ta_splice_flow` the verified step into a draft (`operation: "replace"` or `"insert"`).
4. `ta_replay_steps` 3/3 and leave the draft for owner approval. If the drift is actually a product bug, report it instead of healing it.
