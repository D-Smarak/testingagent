---
name: ta-author-flow
description: Author a regression flow step by step on a warm TestingAgent session, check it with independent oracles, splice only verified steps, then replay 3/3.
---
# Author a flow with TestingAgent

1. `ta_session_start` with `surface: "web"` (or `"mobile"` with a granted `deviceId`). Keep the returned `sessionId`.
2. For each step: `ta_locate_elements` (optional preview), then `ta_preview_step` with an intent target such as `{"action": "tap", "target": {"intent": "tap \"Checkout\""}}`. Keep each `commandId` whose result has `ok: true`.
3. After the steps that change data, call `ta_assert_oracle` (`api-op`, `brd`, `mailpit` or `ui-api-persistence`). A flow is only meaningful with an independent check: the UI claiming success is not proof.
4. `ta_splice_flow` with the verified `{step, verifiedCommandId}` pairs. Drafts land in `.state/flow-drafts/<project>/` (quarantined until the owner promotes them).
5. `ta_replay_steps` with `times: 3`. Report `passed/of` and `modelCalls` (warm replays should need 0).
6. `ta_session_stop` when done.

Never type real credentials: use `secretRef` (resolved by the credential broker at run time).
