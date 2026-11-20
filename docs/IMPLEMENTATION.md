# Phase 1 implementation and review ledger

Status: all ten accepted MVP checks have passing evidence. Phase 2 remains review-gated. Live evidence and honest failed attempts remain in `.state/reports/`, `.state/spool/`, PostgreSQL, and SeaweedFS.

## Delivered

- TypeScript workspace; Fastify coordinator, React dashboard, CLI, outbound host worker and shared contracts.
- Rootless Podman core and Docker-compatible Compose profiles. Original code is Apache-2.0; thirty upstream checkouts, release archives, package locks, image identities and license references are recorded.
- Durable PostgreSQL queue, heartbeats, exclusive device/source leases, fenced results, cancellation, bounded retries and restart reconciliation.
- SeaweedFS evidence storage with local spool recovery, historical-attempt upload authorization and finalization after durable uploads. A real storage outage recovered the original artifact without reexecuting its job.
- Persistent OpenBao and scoped access. The coordinator mounts only its filtered runtime credential and scoped Bao token, not recovery keys or the gateway-key file.
- Pi source repairs, native MCP job context, protected source paths and isolated checks/previews. Independent execution and structured model verdicts gate acceptance.
- Real Playwright web failure/fix, native Java Android failure/fix, Maestro rebuilt-device verification, and Artemis Pro exploration. The authorized pilot installer also uses the device queue and checks the APK manifest package.
- A second disposable registered repository completed automatic failure-to-repair processing without changes to TestingAgent source. Branch-policy fixes remain verified until a running target passes.
- Free-only mode enabled after the user's execution update. All current free model roles passed live tool probes; the vision role passed image input. A full free Pi repair and free Artemis observation also passed. Priced calls are rejected centrally and no paid fallback is permitted.
- Thirty selected integrations exercised with synthetic data, including Passbolt account sharing/decryption, actual SigNoz trace/log/exception persistence from Foundry templates, alerts and availability recovery, load/API/fault/security checks, encrypted restore, and device recording.
- Actual active-worker termination and coordinator restart reconciled an interrupted job to a second attempt without replaying a completed repair. USB reconnect interruption preserved its first attempt and passed after the user replugged the cable.
- A 1,804-second soak captured sixty samples with zero sampling errors. Worker peak RSS was about 295 MiB; coordinator peak RSS was about 117 MiB. Raw samples and assessment are preserved.
- Dashboard login and all six views passed through both direct entry and Caddy. Permission tests, live access-denial/price-policy checks, final doctor, source secret scan and exact credential-value scan passed.

## Review artifacts

- `.state/reports/readiness.html` and `readiness.json`: acceptance, integrations, runs, evidence links and limitations.
- `.state/reports/model-capabilities-initial.json` and `model-capabilities-free.json`: initial and current model probes.
- `.state/reports/resources.json` and `soak.json`: measured resource use.
- `.state/reports/disconnect-check.json`, `recovery-checks.json`, `queue-checks.json`, and `spool-check.json`: failure/recovery evidence.
- `.state/reports/credential-leak-check.json`: exact-value scan, with no credential values emitted.
- `docs/OPERATIONS.md`: setup, registration, operating and recovery commands.
- `docs/PHASE2.md`: review-gated remote expansion and remaining production work.

## Operational limits retained for review

Actual Docker Engine testing is deferred. Backups are on the same laptop. A shared-server USB reconnect required cable reconnection. Free providers can be rate limited or return transient errors. The npm-updated job image still has 58 high/critical OS-package scan records; scanner exercise success does not mean the image is vulnerability-free. Production rollout, off-site recovery, stronger key custody, arbitrary project build environments and remote device hosting need Phase 2 review.

Artemis defaults to observation-only internal checking; Maestro independently verifies application assertions. Callers can explicitly select Artemis's stronger verification level for journeys that need it. This avoids duplicating application acceptance inside an exploratory observation.

The fixture repositories intentionally contain defects so additional disposable projects can reproduce failures. Existing pilot repositories preserve their actual model-generated repair commits; never replace those demonstrations with canned patches. Do not remove failed run history or reset usage to hide prior calls. No remote Git push or external production deployment occurred.

# Phase A (Breakthrough 1) ledger

Branch `feat/phase-a-nepolive` from `master@9b3fee2`. Plan approved 2026-11-19 with decisions D1 (TestingAgent build-time overlay for the Flutter origin), D2 (synthetic `.env` + optional OpenBao overlay), D3 (rootless local NepoLive stack + loopback override). Each milestone stops for owner review.

## A1 — contracts, correctness and portability foundation (2026-11-19, awaiting review)

Delivered:
- Contracts split into modules (`packages/contracts/src/`): engine taxonomy with policy classes, exact Android allowlist (`internal.testingagent.pilot`, `com.nepolive.nepo_live.dev`, `com.nepolive.nepo_live.stg`), environments (`local | staging | production`, local must be loopback, production ceilings), single `decide()` policy function, project manifest v2 (repos via workspace refs, web/api/websocket/flutter targets), device profiles, per-probe assertions and signature normalization. Phase 1 contracts unchanged.
- Versioned migrations with checksum-drift refusal; `0001` is byte-identical to the former startup DDL; `0002` adds environments, per-device package grants (DB CHECK mirrors the allowlist; existing device keeps only its pilot grant), v2 incident fingerprints, job assertions, occurrences, audit events, retention classes (all 229 existing artifacts marked never-prune) and the `execution.productionEnabled=false` kill switch. Rehearsed on a copy of the live DB (no Phase 1 row changed), then applied live after a restic backup + restore check.
- Incident auto-closure fixed: a pass resolves only open v2 incidents with the same probe key (project, environment, surface, location, device profile, defect class) and complete evidence; the former project-wide resolution of `verified` incidents is removed; Phase 1 same-engine/same-case resolution kept for v1 incidents. Failures deduplicate (occurrence count) and reopen after resolution.
- Policy enforced at job creation, again at lease time (grant revoked / kill switch / environment change), and in the worker before any engine runs. Device engines need an allowlisted package and an explicit device grant.
- Worker: local monotonic lease watchdog; `DeviceBroker` command allowlist for every adb side effect; launcher activity resolved from the device; aborted attempts reported as blocked, never as outcomes; streaming evidence hashing/upload; env allowlist for subprocesses; isolated Playwright child (private HOME, no inherited env); container runner with `--init`, named containers and explicit kill on abort; configurable workspace roots/SDK paths; portable process/memory/SELinux helpers.
- Coordinator decomposed into `app.ts`, `auth/`, `db/`, `routes/`, `services/`, `secrets/`; streaming artifact uploads (size + sha256 verified in flight via a temporary key); configurable `ALLOWED_ORIGINS`/`PUBLIC_URL`; periodic OpenBao app token with 12 h background renewal.
- CLI decomposed into `commands/`; new `device grant|revoke-grant|list`, `env list`, `worker configure`, `incident list`; `/proc` reads replaced.

Bugs found and fixed while verifying (pre-existing in Phase 1): killing a job SIGKILLed the process supervisor before it could kill its child, orphaning `podman run` clients; containers whose PID 1 ignores SIGTERM kept running; `run()` hung forever when an orphan held its pipes. Found by the new live partition check.

Evidence: `.state/reports/phase-a/A1/` (`verification.json`, `summary.html`, `migration-rehearsal.json`, `live-artifact-check.json`, `partition-check.json`, `logs/`, `baseline/`). Phase 1 reports archived read-only at `.state/reports/phase1-archive-2026-11-19/` before any re-run.

Owner review of A1 (2026-11-20): approved switching the removed free triage model to `nvidia/nemotron-3.5-lightning:free` (live forced-tool probe passed; `core-checks` passes again); the 24 Phase 1 pilot-android jobs queued since 2026-10-27 were cancelled through the admin API (record in `cancelled-stale-phase1-jobs.json`); the Samsung SM-S921B (`RZCX40W6JWE`) holds grants for `internal.testingagent.pilot` and `com.nepolive.nepo_live.dev`; the single combined A1 commit is accepted.

Remaining notes:
- Starting the stack for the baseline drained 14 Playwright jobs queued since 2026-10-27; two `registered-web` failures auto-queued Pi repairs (free models, USD 0, branch policy, nothing integrated).
- The Samsung also has the production NepoLive app installed; it is outside the allowlist and is never touched.
- `scripts/core-checks.ts` leaves a synthetic probe job running if its `finally` block throws; harden when that script is next touched.
- Remaining Linux lock-ins in untouched Phase 1 scripts (`install-tools.py`, `build-android.py`, some `scripts/*.ts` `/proc` reads, SigNoz profile volume labels) are deferred until those files are touched.

## A2 — Web (NepoLive-Admin), API and security testing (2026-11-20, in progress)

Owner direction (2026-11-20): keep the setup local on this machine; flag when a remote server or real credentials become necessary (not needed for A2–A5).

Local target:
- Isolated rootless compose project `nepolive-ta` (`targets/nepolive/local-stack.sh`): fresh `nepolive-ta_*` volumes (the owner's `nepolive-infra_*` volumes and containers are untouched), all ports on 127.0.0.1, renamed containers with original names as network aliases, inert placeholders instead of the server's Firebase/APNs credentials (no real push possible), SELinux-labelled copies of repo bind mounts (repo files never relabelled), images built once each with the podman CLI.
- Four synthetic `@testingagent.invalid` accounts (User A, User B, Admin, brute-force target) created by `scripts/phase-a/seed-local-accounts.py`; passwords exist only in OpenBao.

Delivered: migration 0003 (screen coverage, API inventory); admin-only target secrets and a job-scoped credential broker (declared refs only, audited); shared redaction, correlation and policy-aware HTTP client; web engine (route × viewport probes, isolated child, redacted HAR, same-origin correlation headers, blocked third-party egress, bounded explorer with deterministic fallback); API/security engines (contract drift incl. messaging/chat service schemas, 4-role authz + IDOR, Schemathesis, race, infra, WebSocket, Gitleaks, Trivy); incident dismissal with audited reason.

Live findings on the local stack (confirmed by direct checks, not only by the engines):
- NepoLive-Admin navigation (Sidebar, Header, MobileNav, MobileBottomNavigation) links 14 routes the router does not define; the catch-all sends logged-in admins to /login (every viewport).
- `GET /api/v1/usermanagement/virtualstore/item-history/` returns 500 to anonymous callers instead of 401.
- Sign-in distinguishes unknown accounts (404 "Please signup first") from wrong passwords (401): account enumeration.
- `GET /api/v1/administrator/collection/vendor/collections/active/` answers any authenticated user (view is `IsAuthenticated`); probably intentional, severity to be calibrated.
- 93 NepoLive-Admin and 4 Flutter API call sites have no endpoint in the live schemas; both committed OpenAPI specs have drifted far from the live API (526 / 933 live operations undocumented).
- Compose publishes nginx on all interfaces by default; API docs/schema are reachable anonymously.

Engine mistakes found by the live run and fixed (recorded honestly): Flutter messaging call sites compared against the wrong schema (10 false incidents, dismissed with reason); off-canvas drawers reported as clipped dialogs; login-throttling probe used passwords short enough to fail validation (inconclusive, now reported as blocked if attempts do not reach authentication); admin login saved browser state before redux-persist stored the user.
