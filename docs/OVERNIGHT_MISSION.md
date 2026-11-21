# Overnight mission: from test harness to QA team and developer partner (owner direction, 2026-11-21)

Owner direction: "Make our system the best we can, so it tests the whole application faster than today, close to human speed. It should replace the whole work of QA and be a partner for developers, with actual cases and reasoning." NepoLive is the first and highest-priority target. Later the owner will run the finished agent against the whole NepoLive app on real devices for days at a time.

This file works with `docs/A5_HANDOFF.md`. Finish A5 first (or in parallel where it doesn't conflict), then do this mission. Everything stays inside AGENTS.md:
- local `nepolive-ta` only; `freeOnly=true`; `productionEnabled=false`
- NepoLive repositories read-only (any app-side change goes on a local `testingagent/phase-a-<topic>` branch, is logged in `docs/NEPOLIVE_CHANGES.md`, and is never pushed)
- never read `.secrets/*` or NepoLive `.env*`; no secrets anywhere
- no remote push; no global Podman prune; no subagents
- no other apps installed on any device (competitor apps such as Poppo included); the Android allowlist is unchanged
- the 6 GB memory guard before any AVD boot; the physical phone is ignored for this run

## 1. Critical audit first (2–3 hours, written before coding)
Audit the whole flow against the goal, targeting flaws rather than confirming what works. Write `.state/reports/phase-a/audit-final.{md,json}`. Cover at least:
- **Coverage of NepoLive.** Which screens, user journeys, API areas, WebSocket services and business rules are actually exercised, and which are not. Use `screen_coverage`, the job assertions, the Flutter screen registry (2 screens!), the web routes, the 1,057 API operations and the BRD (if found).
- **Speed.** Wall-clock time per engine (digest p95), the slowest steps, serialization, cold starts, repeated logins and builds. How far is the system from a human QA pass of one journey, and what would close the gap? Measure; don't estimate.
- **Signal quality.**
  - false-positive and dismissal rates
  - incidents that can never auto-resolve (e.g. `mobile-flow` emits no passing `control-visibility`)
  - identical device-profile ids across devices
  - noisy classes and duplicates
  - findings without reproduction steps or without grounded reasoning
- **Depth.** Where the agent stops at "a failure happened" instead of explaining why, measuring how much, and saying what to change.
- **Reliability.** Behaviour under quota exhaustion, provider 503s, container restarts and memory pressure (including the 2026-11-21 OOM incident), and correlated-log loss.
- **Developer usefulness.** Could a NepoLive developer act on each dossier entry without asking a question? Sample 20 real findings and score them.

Rank the gaps by value to NepoLive and fix the top ones in §2 and §3. Every fix gets a test and live evidence.

## 2. Question-driven investigation engine (highest value)
The owner's questions should be answerable as jobs: `testingagent investigate nepolive "<question>"`. Design it (suggested name `investigate`, policy class `model`, read-only) as:
1. A model plans **bounded, typed probes** from an allowlisted catalog. Free-form shell or code is never allowed. Possible probes:
   - code search and reads (job MCP)
   - live API timing (TargetClient, local only)
   - WebSocket connect, handshake and message timings
   - web route performance (Playwright traces, CDP network and long tasks)
   - Flutter profile-mode timeline and frame timings
   - accessibility-tree touch-target measurement
   - DB-free business-rule checks against the API
   - correlated backend logs
   - prior incidents and diagnoses
2. Probes run deterministically and produce measurements plus evidence.
3. The model writes a **grounded answer**: verified citations (the A4 grounding), measured numbers, a reproduction recipe, a root-cause hypothesis with confidence, and a concrete recommendation. Ungrounded claims are dropped, as in `diagnose`.
4. Answers become dossier entries (`investigation` class) and can open incidents only through deterministic assertions, never from model prose.

Use the owner's examples as the acceptance set. Each must end as answered with evidence, or as an honest "cannot be determined locally because …" with what is needed:
- Why does a reel take so long to load? Measure API latency, payload size, media URL resolution, MinIO and nginx timings, and Flutter first-frame/decode time on Tier 1/2.
- Why is the comment button hard to tap? Measure tap targets from the semantics/accessibility tree against 48 dp/44 pt across profiles.
- Why does the VIP subscription page look weak, and how could it be better (Poppo given as a reference)? Use the UX rubric plus heuristic evaluation. A competitor comparison only from material the owner supplies or public pages; never install competitor apps; state clearly what is opinion and what is a defect.
- Why do checkout and delivery timelines differ from standard apps and confuse users? Walk the flow, map its states against common e-commerce conventions, and measure the steps.
- Why is there a VAT error? Reproduce it through the API and UI, ground it in code (tax computation) and logs.
- Why is live streaming laggy or resource-hungry? Measure device CPU, memory and frames on Tier 2/3 where possible. Tencent RTC licences or cloud may make this untestable locally; say so precisely.
- Why do private-messaging WebSockets drop or take a minute to connect, and WebRTC too? Measure connect timing, reconnect behaviour, heartbeats and nginx/Channels configuration.
- Why does a sent message flip between sent, delivered and sent again? Trace the message status state machine (code, events, outbox) and reproduce it with two synthetic users.
- Do image loading and device permissions work? Run permission flows on `ta-*` AVDs (camera, microphone, media, notifications) and check broken images.
- Why is the recommendation engine weak? Find the algorithm in code and evaluate it offline on seeded synthetic data; report what needs real usage data.
- Why does app logic not match the BRD? Find BRD, PRD or spec documents in the NepoLive repositories (read-only). If there are none, ask the owner in the final report; never invent requirements. Build requirement → test traceability.

## 3. Faster and broader testing (towards human speed)
Measure before and after for each item.
- **Flutter.** Grow the Tier 1 screen registry from 2 screens to as many as can be rendered with stubs (target: every routed screen in `go_router`). Add a journey runner (e.g. Flutter `integration_test`/`flutter drive` on `ta-*` AVDs, or a Maestro flow suite) for the core journeys: onboarding/login, feed and reels, live room, chat, private messaging, wallet/VIP, shop/checkout, profile. Add profile-mode performance capture (timeline, frame build/raster times, memory).
- **Web.** Reuse authenticated storage state, run viewports in parallel where memory allows, and stop re-logging in per viewport.
- **API.** Seeded race probes for wallet, gift and coin; Schemathesis over all API areas in shards; business-rule invariants as executable checks.
- **Messaging.** Two-user WebSocket scenario probes: connect latency, delivery, status transitions, reconnect.
- **Tooling.** Adopt third-party tools where they truly add signal (Flutter DevTools/timeline, Perfetto, Lighthouse-CI on key routes only, k6 for local load checks only if the policy allows). Each tool needs the admission gate in `docs/RADAR.md`: a cloned tool is not an integrated tool.
- **Throughput.** Lane concurrency beyond 2 where memory allows; caching of builds and logins; skipping unchanged screens by content hash; coverage-guided picking.

## 4. Developer-partner output
- Each finding answers: what is wrong, where (verified `file:line`), how to reproduce, measured impact, why (grounded), a suggested fix (never applied to NepoLive), and how to verify the fix.
- Keep a NepoLive QA report (dossier plus investigations) in a form a developer can work through directly.

## 5. Rules for overnight autonomy
- Commit locally after each coherent milestone with honest messages. Never push.
- Rebuild and restart services only between soak windows, or record that the soak was restarted.
- A model result that is rate-limited, inconclusive or ungrounded is `blocked`/`inconclusive`, never a pass and never a finding.
- Back up the database and tag a rollback image before any migration; rehearse it on a copy.
- Keep `docs/IMPLEMENTATION.md`, `docs/RADAR.md` and `.state/reports/phase-a/` current.
- End with a morning report: what was built, measured improvements (before/after), answers to the owner's questions (or why not), honest failures, and decisions needed from the owner.
