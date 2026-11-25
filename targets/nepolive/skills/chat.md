---
name: chat
summary: Private messaging and chat settings (monotonic delivery status).
routes: [/chat*, /chats-list, /message-req, /msg/, /chat/api/v1/]
surfaces: [mobile-explore, diagnose, ux-review]
---
- Private messaging uses the `/msg/ws/chat/` WebSocket and `/msg/api/v1/` REST endpoints; live-stream room chat uses `/chat/api/v1/`.
- Delivery status must be monotonic: sent → delivered → read. A delayed "sent" echo must never downgrade "delivered" or clear "read".
- Two-peer checks use the synthetic userA/userB accounts only.
