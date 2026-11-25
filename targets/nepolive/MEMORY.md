# NepoLive Target Exploration Memory (Local `nepolive-ta`)

Concise target facts injected selectively into model prompts. Zero credentials or secrets. Route playbooks live in
`targets/nepolive/skills/*.md` (SkillTree, loaded on demand by route); the section below `## Learned (Auto-Distilled)`
is maintained by TestingAgent's post-run reflection and can be pruned from the dashboard.

## Global
- Local stack runs on `nepolive-ta` loopback (`https://127.0.0.1:8443` via `adb reverse`).
- Avoid destructive actions (`logout`, `delete`, `deactivate`, `withdraw`, `pay now`, external OAuth).
- Bottom navigation tabs: Home (Reels), Shop (E-commerce), Live/Explore, Chat/Messages, Profile.

## Learned (Auto-Distilled)
<!-- Auto-maintained by TestingAgent Hermes reflection (ai/default 20e36e67); human sections above are untouched. -->
- Route /profile: open ambiguity "Mission "Buyer Orders History & Order Detail UI Health" did not reach ".
- Route /home: open ambiguity "Is clipped text "Stores" on /home (1x-light) a layout defect?".
- API GET /api/v1/usermanagement/profile/user-profile/{username}/counts/: high-frequency 2xx polling storm (19x) observed during navigation.
- Route /chat-room: accessibility hotspot (2 small targets, 7 unlabeled controls).
- Route /home: accessibility hotspot (9 small targets, 5 unlabeled controls).
- Route /sign-in-with-user-id: accessibility hotspot (5 small targets, 18 unlabeled controls).
- Route /home: open ambiguity "Should the app poll GET /api/v1/usermanagement/profile/user-profile/ta".
- Route /sign-in-with-user-id: open ambiguity "Should the app poll GET /api/v1/notifications/inapp/list/ 11 times in ".
- API GET /api/v1/usermanagement/profile/user-profile/{username}/counts/: high-frequency 2xx polling storm (14x) observed during navigation.
- Route /chat-room: accessibility hotspot (2 small targets, 6 unlabeled controls).
- Route /sign-in-with-user-id: accessibility hotspot (6 small targets, 18 unlabeled controls).
- Route /home: runtime exception observed (StateError: Bad state: Using "ref" when a widget is about to or has be).
- API GET /api/v1/usermanagement/profile/user-profile/{username}/counts/: high-frequency 2xx polling storm (15x) observed during navigation.
- Route /sign-in-with-user-id: open ambiguity "Should the app poll GET /api/v1/usermanagement/profile/user-profile/ta".
- Route /sign-in-with-user-id: accessibility hotspot (5 small targets, 15 unlabeled controls).
- Route /home: accessibility hotspot (6 small targets, 5 unlabeled controls).
- Route /sign-in-with-user-id: accessibility hotspot (6 small targets, 16 unlabeled controls).
- Route /chat-room: open ambiguity "Is clipped text "Stores" on /chat-room (1x-light) a layout defect?".
- API GET /api/v1/usermanagement/profile/user-profile/{username}/counts/: high-frequency 2xx polling storm (12x) observed during navigation.
- API GET /api/v1/notifications/inapp/list/: high-frequency 2xx polling storm (11x) observed during navigation.
