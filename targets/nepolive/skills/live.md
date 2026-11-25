---
name: live
summary: Live streams, reels, calls and games (read-only exploration).
routes: [/live*, /home, /reel*, /create-live-stream, /tencent-*, /audio-call, /video-call, /games-list, /game-*, /host-hub, /full-video-screen, /chat/api/v1/]
surfaces: [mobile-explore, diagnose, ux-review]
---
- Broadcast, camera and call screens need camera/microphone permissions; keep exploration read-only and never start a broadcast or call.
- Home is the reels feed; video placeholders may render black or blank in local test builds, which is a test artifact rather than a defect.
