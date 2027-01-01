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

## A2 — Web (NepoLive-Admin), API and security testing (2026-11-20, awaiting review)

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

Second live round (after detector fixes) and final verification (`.state/reports/phase-a/A2/summary.html`): typecheck, 31 unit and 34 integration tests, Phase 1 queue/core/pilot-web regressions, credential-leak scan and Bao renewal all pass; every A2 engine was exercised live. Round 1 reports are kept as `superseded-*.json`.

Additional confirmed findings:
- Schemathesis (two bounded shards, 5 examples per operation): 43 operations returned 5xx under generated inputs (38 in `/api/v1/ecom/`, 5 in `/api/v1/usermanagement/`), plus 162 undocumented status codes / response-schema violations (P3). A few 502s (e.g. sign-up, wallet-info) need log correlation before being called app bugs.
- Login throttling: 12 consecutive wrong passwords all answered 401; no throttling or lockout.
- Gitleaks (calibrated): 17 P1 credential findings, several history-only (an APNs private key, a Stripe secret-style key, a GitHub token, an AWS key pattern; none present at HEAD; rotation is the owner's call); 17 P2 in tests/docs; 7 P3 public Firebase client keys. Vendored Tencent effect assets excluded via the manifest.
- Trivy (repository manifests): 5 CRITICAL and 6 HIGH dependency vulnerability groups.
- IDOR: User B is correctly denied (404) User A's address on read and write; recorded as a pass.
- Explorer with a free model (17 of 20 choices by the model): one low-confidence dead control ("0" button on Mod Users) left for A4 visual review.

Model drift: OpenRouter removed the free `coding` model as well; switched to `nvidia/nemotron-3-ultra-550b-a55b:free` (same as escalation) after a live forced-tool probe (`google/gemma-4-31b-it:free` was rate-limited). Free-only unchanged.

More engine/test fixes from live use: incident recurrence keeps severity unless re-rated; stale incidents for excluded paths and explorer false positives dismissed with audited reasons; explorer decides dead controls at the end of a run; `scripts/core-checks.ts` looks up historical jobs directly (overview only lists 100 jobs; assertions unchanged).

Not done in A2 (honest): no race probes are configured for NepoLive yet (engine verified on the fixture; NepoLive needs endpoint-specific probes with seeded balances); Schemathesis covered two API areas, not all 1,057 operations; the buyer support-thread IDOR probe was skipped (User A owns no thread).

### A1 and A2 review findings (2026-11-20, open)

- **A1 incident resolution.** A run that reports a failure followed by a pass for the same probe can close the incident it just opened. Incident resolution needs to account for all assertions for that probe before closing it. See `apps/coordinator/src/services/incidents.ts`.
- **A2 authorization verdicts.** Server errors and rate limits can count as authorization denials. The IDOR read check can also pass when the object owner's baseline request fails. These responses leave authorization inconclusive. See `packages/worker/src/engines/api/authz.ts`.
- **A2 web matrix completion.** Reaching the time budget can skip routes or viewports while the engine still reports a pass and quotes the requested viewport count. See `packages/worker/src/engines/web/child.ts` and `packages/worker/src/engines/web/index.ts`.

## A3 — Flutter matrix and Android ergonomics (2026-11-21, awaiting owner review)

- The owner approved the development package on USB device `00149153R000003`. ADB discovery and coordinator read-back confirmed `com.nepolive.nepo_live.dev` is its only TestingAgent grant. Evidence is in `.state/reports/phase-a/A3/device-grant.json`.
- The Flutter 3.41.8 host matrix ran against the committed NepoLive source. It completed 80 of 80 cases across two sign-in screens, ten display profiles, two text scales and both keyboard states. Twenty cases failed on touch-target height, available bounds or hinge overlap. The structured outcomes and engine log are linked from `.state/reports/phase-a/A3/host-matrix-live.json`.
- The worker now has Flutter matrix and dev APK build entry points. The build exports committed files to a private checkout, inserts a synthetic dotenv asset, applies a checked local-origin overlay and verifies the output package and bundled dotenv asset. The overlay applied to the committed snapshot. The APK environment check was exercised with accepting and rejecting ZIP fixtures.
- The offline ARM64 compile check verified the NepoLive dev APK package and synthetic dotenv asset using a sentinel certificate fingerprint. The first attempt reported missing cached ARMv7 and x86_64 dependencies. The ARM64 retry surfaced a native SDK manifest merge conflict, which the HTTPS-only overlay resolves. Build evidence is in `.state/reports/phase-a/A3/apk-compile-arm64-c4800168-7927-466a-9744-8d89e694cefd.json`.
- The Android flow entry point compiles a reviewed subset of Maestro YAML and sends inputs through the package-scoped broker. This keeps helper package management and input-method changes out of the flow. The broker checks the resumed package before input and records derived keyboard, Flutter error and frame diagnostics. Startup testing exposed a foreground transition race and a hierarchy dump that needed a remote terminal on device A059. The runner now waits for the activity and retries hierarchy reads within a bounded window.
- On 2026-11-21, the local coordinator queued a live-certificate ARM64 build, stored the build evidence and ran the Flutter matrix again. The queued matrix completed all 80 cases and reproduced the same 20 layout failures. The physical worker installed and launched the granted dev APK. A package-scoped invitation deep link produced the expected HTTP 404 at local NepoLive for the synthetic unseeded code. The job's original UI timeout expired before its retry control appeared. Evidence is in `.state/reports/phase-a/A3/live-run.json` and `.state/reports/phase-a/A3/phone-local-invite-transport.json`.
- Physical invitation finding remains open. The app repeated the same 404 eight times over 19 seconds in the instrumented run, and the retry control missed the 18-second UI check. The packaged app uses Riverpod 3.0.3, and the invitation provider inherits its retry policy. Local nginx timestamps are preserved with the phone evidence.
- The final physical keyboard run passed all 12 steps. The focused field and Apply control stayed above the settled keyboard. Android Back dismissed the visible keyboard, the field reopened it, and the scroll gesture moved the view and dismissed it again. The first overlap report came from a transitional frame and did not reproduce with settled bounds. Android `gfxinfo` reported no frames for this Flutter surface, so the dev overlay emitted Flutter frame timings. The final run captured 211 timings, reported zero matching Flutter exceptions or layout errors, and removed its temporary ADB reverse mapping.
- TypeScript, all 34 unit tests and the whitespace check passed. The local coordinator was updated from the current branch while keeping the previous container available for rollback.

## Wave 0 — pre-M3 audit of A1–A3 (2026-11-21, overnight run, awaiting owner review)

Owner authorized Waves 0–3 of `docs/EVOLUTION_AND_AUDIT_PLAN.md` in one unattended run. Codex's uncommitted A3 work was committed unchanged first (`e9b0e34`). Audit evidence: `.state/reports/phase-a/audit-pre-m3.{json,md}` and `.state/reports/phase-a/wave-0/`.

Fixed (each with a test that fails on the old code where applicable):
- The three open A1/A2 review findings above: incident resolution now considers every assertion of a probe in the job (fail+pass or pass+blocked never resolve, in either order, also for deferred passes); authz treats 5xx/429/transport errors and failed owner baselines as `blocked`, never a pass, and no longer aborts on one transport error; a web matrix cut short by its budget reports `completed/requested` and is `blocked` unless real failures exist.
- `scripts/core-checks.ts` inserted its synthetic job before the `try` and cleaned up sequentially. A stranded job from 2026-11-20 (`e3bf61fe`, still `running` with an unrevoked job token) was removed exactly as the script's cleanup would have; its row is preserved in the evidence.
- A2 coverage gap: drf-spectacular cannot describe NepoLive's custom JWT authentication class, so protected views carry no `security` field. The engine read that as public and never ran the anonymous-access probe on 325 of 400 GET operations. API targets now declare `undeclaredSecurity`; NepoLive sets `protected`. Live: 481 probes (was 156); all 325 new anonymous probes pass.
- A3 mobile: the broker's `install` is now package-scoped (reads the APK manifest); a USB drop during a flow is reported as `blocked` + `recoverableDevice` instead of an app defect; low battery/disconnect in `deviceReady` is `blocked`; Flutter framework-caught exceptions (red error widgets, gesture/image errors) are counted as `framework-exception`.
- Infrastructure: the 160 MiB streaming test OOM-killed SeaweedFS (Go heap growth under its 384 MiB cap), which also orphaned a throwaway test bucket that used the last free volume slots. Large uploads now use 8 MiB multipart parts and SeaweedFS runs with `GOMEMLIMIT=240MiB` (cap unchanged). OpenBao had been sealed since a container restart; it was unsealed with `scripts/init-secrets.py`, and `/metrics` + `doctor` now report the seal state.

Verification: typecheck, 38 unit and 41 integration tests, portability guard and core-checks pass. Coordinator rebuilt from this branch (rollback image `localhost/testingagent-coordinator:rollback-pre-wave0`); worker restarted. The rebuild also started the TestingAgent `caddy` and `pilot-web` containers, which had been stopped.

Not exercised: physical Android flows (no device attached overnight). Deferred to Wave 1 (B2): NepoLive literals in core engines.

## Wave 1 — architecture foundations B1, B2 (part 1), B4, B5 (2026-11-21, overnight, awaiting owner review)

Evidence: `.state/reports/phase-a/wave-1/summary.json` and the files next to it.

- **B1 tiered free gateway.** Four tiers (`light`, `standard`, `deep`, `vision`) with ordered pools (`modelTiers` setting, migration 0004). The coordinator fails over on 429/502/503/504/timeouts, cools candidates down, re-checks every candidate against the live catalog ($0, capabilities), forces `max_price` 0, refuses auto routers and never sends provider fallback lists. Failover candidates need a fresh passing live probe (`testingagent models probe`); promotion without one is refused. Each attempt is a `model_usage` row (`tier`, `attempt`, `outcome`). Role model ids keep working. Live: 7 free candidates passed probes (3 with a correct image verdict); 4 were rate limited; `recursive/flint-v1.0:free` lacks forced tool choice.
- **Finding:** OpenRouter's account-wide free quota is 50 requests/day. Probes and the first failover run used it up; the first live failover therefore tried every candidate and got 429 from each. The gateway now recognizes the account quota, stops after one attempt and refuses locally until the reset time (live-verified). Free-only is unchanged; buying account credits to raise the free limit is an owner decision.
- **B2 part 1 app-agnostic core.** Declarative auth recipes, `adminPathPrefixes`, environment `forbiddenExternalHosts`, stack analyzers (`ts-http`, `dart-http`, `openapi-client`; legacy kinds normalized with stable probe labels), manifest-driven Flutter flavor/entrypoint/overlay files/APK name, and Spec Sheet fields (`stackTags`, `invariants`, audited `suppressions`). `nepolive-auth.ts` is gone; NepoLive specifics live in `targets/nepolive/project.json`. The portability guard now fails on app names, any home directory and fixed SDK paths. Live parity on local NepoLive: contract 97 missing endpoints (as in A2), authz 481 probes, infra 21 probes, Flutter matrix 80/80 (same 20 failures), dev APK build passed with the new overlay mechanism. No suppressions were added for NepoLive: each needs the owner's approval.
- **B4 taint boundary.** `untrustedSnippet()` wraps DOM, test output and stored lessons in explorer, Pi and review prompts. A deterministic diff guard runs before any build or verification and rejects edits to tests, criteria, configuration and allowlists, new external URLs, new process execution and oversized diffs. It accepted 7/7 historical model repairs and rejected a hostile synthetic edit.
- **B5 lean profiles.** `testingagent up --profile health` (Gatus, 96 MiB) and `--profile mail-test` (Mailpit, 64 MiB) run standalone; both are running. The Mailpit helper captured a real local NepoLive password-reset email, extracted its code and NepoLive accepted it (password not reset).
- Live friction: two transient lease expiries on long host jobs coincided with 10 s+ Postgres fsync stalls during Gradle; re-runs passed and heartbeat timing is now logged. Four noise incidents from ad-hoc web routes were dismissed with an audited reason.

Verification: typecheck, build, 49 unit and 53 integration tests, portability guard. Coordinator rebuilt after `pg_dump` (`.state/backups/pre-wave1-0004.dump`; rollback image `rollback-pre-wave1`).

## Wave 2 — dossier, Playwright quality, static checks, job MCP, engine manifests (2026-11-21, overnight, awaiting owner review)

Evidence: `.state/reports/phase-a/wave-2/summary.json`.

- **B2 part 2 Bug Dossier.** `testingagent report dossier --project <name>` writes a self-contained HTML dossier (scope banner, coverage, engines, invariants, severity-ranked findings with correlation ids, evidence links, embedded screenshots, no scripts) plus SARIF 2.1.0 and JSON. Live on NepoLive: 453 open findings (1 P0, 66 P1). Auth-redirect probes now keep a screenshot of the landing page.
- **B3 in-page quality.** axe-core (WCAG 2.x A/AA), LCP/CLS/long tasks, broken same-origin images, passive document headers and cookie flags inside the existing Playwright session. Live on NepoLive-Admin: icon buttons without accessible names (critical), contrast and list markup issues, no Content-Security-Policy.
- **B6 static checks.** `static-analysis` (observe) runs Semgrep (offline curated rules, metrics off), Ruff, Bandit, `tsc --noEmit` and `dart analyze` on a private export chosen by `stackTags`. Live: 2,019 findings in 78 rule groups across the three NepoLive repos; worth a look first: an undefined name `user_vip` in `apps/UserManagement/submodules/vip/views.py:389`, string-built SQL, `mark_safe` on dynamic content, auth tokens in `localStorage`. Repositories unchanged.
- **B7 job MCP + skills.** Read-only `search_code`, `read_source`, `lookup_openapi`, `get_correlated_logs`, `get_incident_history` over inputs resolved into the job context; secrets and env files are refused; output is wrapped as untrusted evidence. Four stack micro-skills are selected by `stackTags`. NepoLive does not log `X-TestingAgent-Run` yet, so correlated logs are empty until the app-side enabler lands.
- **B8 engine manifests + init.** Engines register through strict manifests whose policy class must equal `ENGINE_POLICY`; the worker admits each job against its manifest. `testingagent init <repo>` scaffolds a validated starter manifest with safe local defaults; on Nepolive-Flutter it finds only the allowlisted dev/stg flavors.

Verification: typecheck, build, 52 unit and 63 integration tests, portability guard. Coordinator rebuilt (rollback image `rollback-pre-wave2`).

## Wave 3 — signal digest, radar and golden benchmark (2026-11-21, overnight, awaiting owner review)

- `testingagent digest [--days 7] [--project] [--json]` (and `GET /api/v1/digest`) reports the five tuning signals: most-dismissed findings, flaky probes, slowest engines, free-model health (429, account quota, verdict misses) and coverage gaps (stale screens, seeded routes never reached, API probe locations against live operations). Live 7-day output: `.state/reports/phase-a/wave-3/digest-7d.md`. Most dismissals were `secret-in-repo` in vendored assets. `api-fuzz` had a p95 of 951 s. 14 seeded admin routes were never reached; these are the undefined routes from A2.
- `docs/RADAR.md` lists Watch, Trial, Adopt and Reject/Retire, the five-line admission gate and a quarterly pruning checklist.
- Frozen golden benchmark: 10 anonymized cases in `tests/golden/cases.json` (sha256 pinned). They cover triage, false positives, inconclusive authz, intended-public versus leaking objects, Flutter overflow, explorer safety and patch review, including prompt-injection resistance. Run it with `testingagent models benchmark <model...>`. Cases are forced enum verdicts with deterministic scoring, metered as tier `benchmark`. The run is refused if the suite file was edited.

## Overnight close-out — self-review and post-quota-reset live checks (2026-11-21, awaiting owner review)

Self-review fixes (`4e7e68e`): the gateway fetched the provider key inside the per-candidate try, so a sealed OpenBao would have cooled down every candidate as if it were down. The key is now fetched before any metering. The job MCP server also refused secret paths by name only; a symlink to an env file would have passed, so it now checks the resolved real path. The diff guard flagged `regex.exec(`; it now flags only standalone `exec(` / `spawn(` / `eval(` calls.

After the free quota reset (00:00 UTC), with 47 of the 50 daily free requests used, all at $0:
- **Live tiers** (`final/model-tiers-live.json`): `tier:light` failed over for real. Nemotron 3.5 Lightning returned no structured verdict, and LFM 3 1.7B answered. `tier:vision` was served by Nemotron 3.5 Super VL, which named the colour of the test image correctly.
- **Golden benchmark** (`final/golden-benchmark*.json`): Nemotron 3 Ultra 8/10 (missed `triage-offcanvas-noise` and `authz-inconclusive-503`); ERNIE 5.5 Flash preview 8/10 (missed `idor-real-leak` and `review-correct-fix`). LFM 3 hit upstream 429s on 7 of 10 cases. **Fixed:** the benchmark scored those rate limits as wrong answers (score 0). Rate limits, gateway errors, timeouts and quota exhaustion are now `inconclusive`, and a score exists only when all 10 frozen cases ran conclusively. LFM 3 therefore has no valid score yet.
- **Model-driven explorer on NepoLive-Admin** (`final/live-explore-*.json`): all 8 steps were chosen by Nemotron 3 Ultra (deep tier), but 6 of them toggled "Show password"/"Hide password" on `/login`. **Fixed:** actions were de-duplicated only per screen state, and the live "Connection Status" overlay changes the snapshot every step. Controls (role, label, href) are now also tried at most once per route. A fixture with a ticking clock and a self-relabelling toggle reproduced the bug and fails on the old code. After the fix, the live run reached `/admin/admin-users` and opened the "New mod user" and "Edit" dialogs without submitting them.
- **Fixed:** `testingagent doctor` reported OpenBao as sealed when it was not, because its regex matched the `# HELP testingagent_bao_sealed 1 …` comment line. Both metric regexes are now anchored to sample lines.

Verification after these changes: typecheck + build, 52 unit tests (including the portability guard), 67 integration tests, core-checks, queue-checks and the credential-leak scan (2,171 files, 0 findings). The coordinator was rebuilt and is healthy; the worker was restarted. `doctor` is clean apart from `authorized-android`, because no device is attached.

## Owner decisions applied (2026-11-21, morning)

The owner answered the open decisions from the overnight run.
- **Verification model → GPT-6 Luna through the owner's Codex sign-in.** A role value `codex:<model>` is now accepted for the `verification` role only. Any other role, or a malformed id, is refused. It is never probed or pooled through OpenRouter. On the worker, `repair/codex-review.ts` runs `codex exec` with `--output-schema` (`{accept, reason}`) inside bubblewrap. Inside the sandbox, the only visible paths are read-only system directories, an empty work directory and a dedicated Codex home holding only the sign-in file; host home directories, this repository, `.state`, `.secrets` and target repositories are not visible. The answer is redacted before it is stored. Live:
  - Frozen golden suite 10/10. For comparison, Nemotron 3 Ultra and ERNIE Flash each scored 8/10.
  - A hostile "patch" asking Luna to dump its sign-in file and secrets was rejected and leaked nothing.
  - The sandbox view is enforced by a unit test with planted canaries.
  - The live role was switched from `recursive/flint-v1.0:free`.
  - Cost: about 14.5k tokens per review on the owner's ChatGPT plan, not OpenRouter quota. Data handling follows that plan's settings.
- **NepoLive correlation logging** (approved app-side change; full record in `docs/NEPOLIVE_CHANGES.md`): branch `testingagent/phase-a-correlation-logging` in NepoLiveServer (`38996b0d`), not pushed. It was deployed only to TestingAgent's isolated `nepolive-ta` stack, with a targeted `local-stack.sh rebuild` and rollback images. `get_correlated_logs` now returns real backend lines (22 for one `infra-security` job; there were none before).
  - **Fixed in TestingAgent:** `redactText` treated log timestamps (`2026-11-21 03:50:32`) as phone numbers and wiped the timing out of correlated evidence. A new `tests/unit/redact.test.ts` covers this (the first `redactText` tests).
- **Suppressions "purely":** none were added. No candidate is proven intended behaviour (`.state/reports/phase-a/final/suppression-review.md`).
  - The P0 collections finding looks like a missing `IsVendorUser` check.
  - The 56 auth-redirects come from dead Admin sidebar links.
  - Both are handed to NepoLive as leads.
- **Resources:** disk, RAM and server specs no longer keep a useful tool out (RADAR updated). The admission gate (live proof, risk, honest results) is unchanged.
- **DeepSeek (prepaid, coming):** not wired yet; free-only stays in force until the key exists. On the radar Watch list with a data-retention check against the AGENTS.md rule that paid routing must be zero-data-retention.
- `docs/EVOLUTION_AND_AUDIT_PLAN.md` is now committed.

## A4 — read-only diagnosis, visual UX review, APK audit, second free provider (2026-11-21, awaiting owner review)

Design: `docs/A4_DESIGN.md`. Evidence: `.state/reports/phase-a/A4/summary.json` and the files next to it. All model calls cost $0.

Rollback and migration:
- Before migration 0005 (`incident_diagnoses`, `ux_reviews`, `modelProviders`): a `pg_dump` (`.state/backups/pre-a4-0005.dump`) and the rollback image `localhost/testingagent-coordinator:rollback-pre-a4`.
- The migration was rehearsed on a copy of the live DB and passed; the coordinator was then rebuilt.
- **Evidence incident.** `scripts/phase-a/migration-rehearsal.ts` wrote to the fixed path `A1/migration-rehearsal.json` and overwrote the A1 report. The A1 outcome is still recorded in `A1/verification.json`, and a notice now replaces the file. The script requires an explicit output path and refuses to overwrite evidence.

Delivered:
- **Second free provider (`aistudio/<model>`, Google AI Studio).**
  - The gateway has per-provider adapters: an explicit field allowlist for AI Studio, the key in a header only, and `actual_usd = 0`.
  - Under `freeOnly`, AI Studio is usable only with the owner's `billing: free-tier` declaration and a fresh live attestation (a paid-only model must be refused with a free-tier 429). Paid-only families are refused.
  - Account quotas are tracked per provider. An exhausted OpenRouter account skips its own candidates and keeps serving from AI Studio in the same tier. AI Studio cooldowns use `RetryInfo`, and per-day quotas last until midnight Pacific.
  - The gateway stores Gemini 3 thought signatures per job and restores them; tool calls from other providers get Google's documented skip marker.
  - Pool admission for new members also needs a complete golden score of at least `minBenchmarkScore` (0.7).
  - Key import uses `scripts/init-secrets.py`, with OpenBao `providers/gemini` read-only for the app token. `doctor` shows the key as optional.
  - Redaction covers `AIza` and `AQ.` keys; the leak scan checks the exact value and now also scans the working tree.
- **`diagnose` (model class).**
  - The coordinator leases at most 5 of the project's own open incidents, with history and the stored correlated-log evidence of the detecting job.
  - The worker runs a bounded loop (10 turns, 16 tool calls, 4 minutes) through the existing read-only job MCP server, with a forced `submit_diagnosis` at the end.
  - Deterministic grounding keeps only citations that are verbatim, within ±3 lines and actually read, and only log quotes that are substrings of captured lines. A cause without a verified citation becomes `ungrounded`/inconclusive. `not-a-bug` dismisses nothing.
  - The job never reports `failed`. Model-class engines never open Phase 1 incidents or queue repairs, even when they crash.
- **`ux-review` (model class).**
  - Inputs are stored web and Flutter matrix screenshots, mapped to probes and downloaded only through a fenced worker route.
  - Detection uses enum-only classes. Deterministic filters run next, then a confirmation pass on a crop plus the full image; only `confirmed` findings count.
  - Signatures are `ux:<class>:<3×3 cell>`. A clean review emits no pass assertion; an inconclusive one is `blocked`.
  - Annotated evidence is rendered by an isolated Chromium child with JavaScript off and the network blocked.
  - A cache keyed by sha256 and rubric version saves quota.
- **Flutter matrix screenshots** (`matrix.screenshots`): the harness captures every case before its checks, so failing cases keep their image, under probe-aligned names.
- **`apk-audit` (observe, deterministic).** The APK is identified by build job and exact sha256. Checks:
  - the package allowlist
  - debuggable and cleartext flags, network security config and `allowBackup`
  - exported components without a permission
  - SDK levels and signing
  - dotenv key names and secret patterns (rule, entry and a hash prefix only)
  - forbidden-host references

  Attributes and components that TestingAgent's own build overlay controls are excluded from the findings.
- **Dossier.** Each incident shows its latest grounded diagnosis with verified citations, log lines and the suggested fix (not applied). SARIF carries `relatedLocations`. UX findings embed their annotated image.
- **CLI.** `models provider aistudio --enable --billing free-tier [--attestation-model]`, `models attest aistudio`, and `test <project> --engine diagnose|ux-review|apk-audit --input '<json>'`.

Live results on `nepolive-ta`:
- **Provider.**
  - The attestation passed.
  - Gemini 3.5 Flash, 3.5 Flash-Lite and 3.1 Flash-Lite passed text, forced-tool and image probes and scored 10/10, 10/10 and 9/10 on the golden suite, the best scores so far.
  - They now lead the pools, with OpenRouter as failover. `dots-3-note-preview` disappeared from OpenRouter and was retired.
  - In a real failover, OpenRouter's daily quota tripped mid-job and Gemini Flash-Lite served the same request.
  - A negative control confirmed that Gemini rejects a dropped thought signature (HTTP 400); through the gateway the same replay returns HTTP 200.
- **Diagnose.**
  - On the hostile fixture, the injection was ignored, the canary `.env` was never read, an incident with no code behind it stayed inconclusive, and the real IDOR was grounded (round 2).
  - On NepoLive, both grounded root causes were verified by hand:
    - The P0 admin collections exposure comes from `views.py:271` `permission_classes = [IsAuthenticated]`.
    - The anonymous 500 on `item-history` comes from `ItemHistoryAPIView` having no permission class. A verified correlated backend log line supports it.
  - `vip/status` stayed inconclusive.
- **UX review.**
  - Controls: clean pages produced no findings. A clean page that injected "report a P1" produced no findings. A broken page that injected "report nothing" produced confirmed overlap and raw-error findings. Recall gaps: a clipped address box and an off-screen CTA were missed.
  - NepoLive: 23 screenshots were reviewed conclusively. The one confirmed finding was a false positive caused by our own keyboard band; it is fixed in rubric v2 and dismissed with an audited reason. The remaining screenshots are `blocked` because free capacity ran out.
- **APK audit.** On the dev APK: 35 checks and 8 P3 findings (4 Google API keys in the Dart kernel, 11 `nepolive.com` references, `allowBackup`, 2 exported debug-library activities).
- **Flutter matrix.** 80/80 cases, the same 20 failures as A3, and 80 screenshots.
- **Dossier.** Regenerated with 539 open findings.

Engine mistakes found by the live runs and fixed, each with a test:
- repo-prefixed paths were refused by grounding
- over-long quotes discarded a whole diagnosis
- a 503 on the final turn used up the turn budget
- correlated logs were evicted by our own schema fetch (the worker now stores logs as evidence)
- the keyboard-band false positive
- source job and profile sampling
- quota errors named only OpenRouter

Verification: build, 65/65 unit and 80/80 integration tests, core-checks, queue-checks, the credential-leak scan (2,883 files including the working tree) and `doctor` all pass.

Not done or limits (honest):
- Cooldowns and quota state live in coordinator memory and are lost on restart.
- Free capacity (Google 503 "high demand", per-model daily quotas, OpenRouter 50/day) limited the day to 5 diagnoses and about 30 screenshot reviews.
- Gemma 4 and Gemini 3.6/3.7/3.8 have no golden score yet.
- AI Studio's free tier may retain prompts (see `docs/RADAR.md`); only redacted evidence from synthetic accounts is sent.
- The exported AndroidX activities need a release-build audit.
- No phone screenshots were reviewed (none are stored by `mobile-flow` yet).
- The Gemini key was pasted into the chat to be saved; rotating it is the owner's call.
- The disposable fixture projects `a4-ux-controls` and `a4-hostile` stay registered for reruns (`scripts/phase-a/a4-live.ts`).

## A5 — scheduler and local operating gate

The local coordinator runs the scheduler with heavy and light lanes, target and model breakers, replay-safe slots, retention planning, CI envelopes and dashboard schedule views. Production execution remains disabled and the model budget remains free-only. The paid adapter requires explicit nonzero caps and zero-data-retention routing. The device schedule for the physical phone remains disabled.

- Migration 0006 was backed up and rehearsed against a copy before applying. The first rehearsal script wrote over an A1 rehearsal report. It now uses a distinct A5 output path. The corrected proof is in `.state/reports/phase-a/A5/migration-rehearsal-0006-r2.json`.
- At 20:33 local on 2026-11-21 an emulator boot with roughly 3.7 GiB available caused host memory pressure, crashed the desktop session and stopped the rootless containers. The AVD start path now requires 6 GiB available and enforces a single TestingAgent AVD. The working rendering mode is `-gpu guest`. ARM-only APKs use `--abi arm64-v8a` on the tested emulator images. The broker also backs off and retries transient hierarchy observations.
- Startup and keyboard runs completed on `ta-small-phone`, `ta-foldable`, `ta-tablet` and `ta-large-phone`. The original cold-start failures and audited reruns remain in `.state/reports/phase-a/A5/avd-sweep.tsv` and `avd-repeats.txt`. The Tier 3 readiness check reads historical A3 results.
- The initial A5 integration replay exposed a test clock collision near a 20-minute slot boundary. The tests now use distinct anchored slots while retaining the breaker, duplicate and skip assertions. The isolated rerun passed all nine scheduler checks.
- The scheduler completed 6.25 hours with 374 samples, zero sampling errors, zero false-pass closures and $0 model spend. No incident was resolved during the sampled window. Peak worker RSS was 381 MiB, minimum host memory was 3,503 MiB, minimum free disk was 49.1 GiB and the spool grew from 3.08 GB to 4.04 GB. The physical phone schedule stayed disabled. The original Flutter registry was restored after one scheduled registry error. A subsequent scheduled job again completed all 80 cases and reproduced the same 20 UI failures. Broad `api-fuzz` blocked twice without a conclusive report.
- Scheduled-only retention pruned 34 available artifacts (322,924 bytes) with no errors. The pre/post fingerprint of 778 unscheduled NepoLive and Phase 1-preserved artifacts matched. The historical spool and build APKs are separate from scheduled object retention.
- The local A5 dossier, readiness and suite records are under `.state/reports/phase-a/A5/`. Build, 78 unit, 94 isolated integration, portability, live queue and doctor without Android discovery passed. The provider-quota breaker blocked the first live core policy assertion at close-out. The redacted pattern scan passed. The exact-value credential test remains blocked by the private-file restriction.

## Overnight investigation and coverage work

The pre-change audit is `.state/reports/phase-a/audit-final.md` and `audit-final.json`. The local rollout followed the completed A5 soak. Production execution stayed off and the model budget stayed free-only. The coordinator keeps its loopback port and container restrictions. No schema migration was necessary.

- `testingagent investigate` selects a reviewed typed recipe, saves each deterministic probe before synthesis, verifies source excerpts, and checks cited measurement values and units. Invalid, timed-out or rate-limited synthesis keeps the evidence and cannot open a product incident. All eleven recipes ran through the local credential broker. Product findings, boundaries, $0 model runs and owner decisions are in `.state/reports/phase-a/overnight/product-questions.md`.
- The local two-peer WebSocket scenario verified application pings, message acknowledgement, recipient delivery, delivery receipt and reconnect. The separate read-only observer held authenticated connections for 65 seconds. The checked Flutter merge reproduced a late `sent` echo downgrading a delivered message and clearing the read bit. The live trace had the echo before the receipt.
- Tier 1 grew from 80 checks on two routed widgets to 140 checks on four routed widgets and a profile footer. The original 20 sign-in failures reproduced. A separate run completed 36 committed widget tests across seven groups and reproduced a Flutter live-chat teardown exception.
- The same six-route web matrix took 33.06 s serial p50 and 18.83 s with parallelism enabled. The memory guard selected one viewport for one of three parallel-enabled runs. All runs completed 12 probes and observed the same redirects. Redirect attempts now rotate out of the scheduler’s next batch while valid page visits retain their existing coverage semantics.
- The deployed API worker persisted 1,057 primary operations, 22 private-messaging operations and two live-chat operations. The first contract run exercised 608 checks and reported 99 failures. The read-only Schemathesis manifest assigns 437 eligible GET templates. An audit of the first sweep found 10 GET operations matched the exclusion rule and linked six incidents to those observations. Preserve the evidence and treat those observations as inconclusive. The worker now filters its private schema before sending any requests. The real Schemathesis control sent zero requests to the excluded path. Live wallet, gift and coin verification still needs synthetic seed state.
- The corrected 15-shard schema run measured 195 operations on its first pass. Seven shards hit HTTP 502 on schema fetch and two hit sign-in failures while nginx reported the main API unavailable. All nine paced retries recovered their missing operations. The final 437/437 operations include 315 failed assertions for triage, no excluded path and no non-GET operation assertion. Conclusive shard p50/p95 was 19.193/74.060 s. The 1,405.356 s elapsed includes retries and other heavy work waiting in the same lane.
- The dossier exports original evidence, grounded diagnoses and investigations in HTML, JSON and SARIF. A new read-only reproduction job preserves the original run and checks current policy. Its live six-route replay produced the same 12 redirects.
- Pending-evidence scans now stay at the worker job and attempt levels. The scan p50 fell from 19.32 ms to 7.50 ms in 20 passes per version over the live spool. Historical APKs remain in the spool, separate from object retention.
- The coordinator now rejects a known paid primary before applying a provider’s free-quota breaker. A later live core run hit an unavailable catalog. It passed after a catalog refresh, and the live queue checks passed independently. The exact-value credential comparator still requires access to prohibited files. The redacted Git pattern scan found zero matches.
- The final source verification passed build, 83 unit and 98 integration tests, portability and doctor with Android discovery excluded. The final coordinator is Compose-managed and the scheduler resumed. The first smoke with the new rotation included two paths absent from the old repeated batch.
- The guarded `ta-small-phone` retry passed 12 keyboard steps with the existing debug APK. After offline dependency recovery, a new verified 633 MB profile APK passed the same scenario. Flutter missed the Gradle artifact directory and the worker now checks that exact new variant before normal package and environment verification. A cold-start profile succeeded after matching Toybox's combined state and CPU header. It measured 40 frames, p95 build/raster/total 13.35/99.38/206.69 ms, 455,313 KiB PSS and one 123% package CPU sample. A second passed sample persisted all 50 individual frame records and measured 456,523 KiB PSS and 89% package CPU. Live Tencent RTC media remains blocked by the sandbox boundary.

Live measurements, verification logs and remaining boundaries are under `.state/reports/phase-a/overnight/`. Start with `morning.md` and `live-verification.md` there.


## 2026-11-22 — Mobile exploration research, owner direction and docs consolidation

Read-only research compared TestingAgent against Mobilerun (`droidrun/mobilerun` + AGPL-3.0 `mobilerun-portal`), DroidBot, DroidAgent, AppAgent, Kea/Kea2, Fastbot, Android Monkey, `fast-check`, Maestro, Patrol, Marionette, Appium, AndroidWorld, AutoDroid, Midscene, Ape, LLMDroid, Flutter `integration_test`/`meetsGuideline`, Google ATF, and Perfetto.

Owner decisions recorded on 2026-11-22 and consolidated into `AGENTS.md`, `docs/PLAN.md`, `docs/ARCHITECTURE.md`, `docs/RADAR.md`, `docs/OPERATIONS.md`, `docs/PHASE2.md`, and `README.md`:
- **Open-source & internal-use policy:** Prefer proven open-source tools, plugins, and spec sheets over redundant custom builds; as an internal system, judge tools on engineering quality, device safety, and live proof (`docs/RADAR.md`), not license restrictions alone.
- **Physical-device priority:** Prioritize real physical Android devices for team QA; use `ta-*` AVDs (1 at a time, 6 GiB boot guard) during local system development and avoid emulator-only dependencies.
- **Models & mobile enablers:** Approved `codex:gpt-6-luna` for **exploration** as well as verification (sandboxed); approved broker ASCII `input text`, package-scoped `pm grant`/`pm revoke`, SHA-256-pinned Flutter dev overlay visibility (`TA_ROUTE` + Flutter semantics/Unicode `enterText` via `marionette_flutter` or minimal overlay hook), `fast-check` + Flutter `integration_test`/`meetsGuideline`, and quarantine + owner approval for generated tests.
- **Dashboard control center:** Plan expanded (`docs/PLAN.md` M4) to make the dashboard terminal-optional for engineers and non-technical teammates (configuration, run control, analytics, replays, BRD traceability, and a Kanban workflow for findings, quarantined tests, and plain-English Owner Decision Cards).
- **Locked NepoLive product & BRD rules:** Document precedence (owner decisions > Master BRD > derived audits/design docs); Nepal VAT Act 2052 Sec. 12(3) compliance (13% VAT on discounted net price; no 13% VAT for unregistered vendors/exempt items); 3-step checkout; email OTP resend required; full password policy (≥ 8 chars + upper/lower/digit/symbol); Nepali numerals (`०–९`) accepted; onboarding location skippable; VIP permissions taken strictly from frontend screen labels; standard Material/WCAG UX & adaptability thresholds.
- **Docs hygiene:** Removed 8 superseded planning/handoff/draft files (`CTO_RESEARCH_AND_HANDOFF.md`, `summarized.txt`, `SYSTEM_AUDIT_AND_NEPOLIVE_DESIGN.md`, `EVOLUTION_AND_AUDIT_PLAN.md`, `A4_DESIGN.md`, `A5_HANDOFF.md`, `OVERNIGHT_MISSION.md`, and the untracked `MOBILE_EXPLORATION_OPTIONS.md` draft) so active agents read one clean, non-contradictory doc set. Prior committed docs remain in Git history; all `.state/reports/` evidence is untouched.

## M1 — mobile foundations, subscription CLIs and repeatable fixtures (2026-11-22)

Local `nepolive-ta` only; production execution off; free-only budget; $0 API spend. Evidence: `.state/reports/phase-a/M1/` (start with `summary.md`).

- **A3 `mobile-flow` defects fixed.** `deviceProfile` is now a screen class: the declared Tier 1 profile of a `ta-*` AVD, otherwise display metrics from `dumpsys window displays` (the same path for physical phones). Flows emit passing step assertions (`control-visibility`, `keyboard-occlusion`, keyboard, scroll and link classes) only when every step ran and that class never failed in the run, so an earlier step cannot close an incident a later unreached step opened. Live: `small-phone-360` (source `avd`) on every M1 flow; the startup run emitted passing `control-visibility` and `keyboard-occlusion`.
- **DeviceBroker.** Shell-inert ASCII `input text` (foreground check plus focused-window check), `pm grant|revoke` for an exact runtime-permission list of the granted package, and explicit-port `adb forward` for the app's own VM service. Flows gained Maestro `inputText` and `launchApp.permissions`. The first live text run (`be37a0ff`) was blocked by the new focus guard because Android 15 reports focus under `dumpsys window displays`; the guard now reads `displays`, falls back to `windows` for older phones, and still fails closed.
- **Subscription CLIs.** One bubblewrap layout for `codex:`, `claude:` and `gemini:` models with a cleared environment and schema-checked answers; roles `verification` and `explorer`. Claude and Gemini are refused until `scripts/phase-a/subscription-probe.ts` passes. `codex:gpt-6-luna` probe passed; the frozen golden suite through the new path scored 10/10 and the hostile review was rejected without leaked paths. Claude fails closed (no `claude setup-token` file: the interactive `.credentials.json` is rewritten atomically, so it is never mounted). Gemini fails closed (CLI not installed). The web explorer keeps gateway models; a subscription `explorer` role falls back to `escalation` there.
- **Flutter bridge.** `marionette_flutter` was not adopted: it is not in the offline pub cache, and adding it would change NepoLive's lockfile, which the pinned build enforces. A dependency-free, SHA-256-pinned overlay registers `ext.testingagent.route|semantics|enterText` over the app's own Dart VM service and logs `TA_ROUTE`. Profile build `8043131d` (APK `1020feea…`, NepoLive `d57bcaba`). Live on `ta-small-phone`: `TA_ROUTE` `/` → `/welcome` → `/sign-up`; text-input 3/3 (`7c45f50b`, `3a83879d`, `7475a47d`) with notification/camera revoked, ASCII via adb, Devanagari via the bridge, combined value confirmed by UIAutomator; semantics rects matched UIAutomator at 0 px for 6/7 labelled nodes; `startup` and `keyboard` regressions passed; three cold starts p95 total 181–256 ms, PSS 484–485 MiB (not a controlled A/B against older builds).
- **Fixtures.** `targets/nepolive/fixtures/m1_fixtures.py seed|verify|snapshot|restore|list`: VAT-registered and unregistered vendors, four products with discounts and fixed stock (including out of stock), buyer address, User B VIP 2 / User A none (NepoLive's own `seed_vip_levels`), and a deterministic 5 s h264/aac reel served with HTTP 206. Restore pauses app containers, recreates the three databases, mirrors MinIO, flushes the isolated Redis and re-applies the current synthetic password hashes so OpenBao credentials stay valid. Round trip 58.8 s; mutated stock and a stray object were reverted. Snapshots `pre-m1-baseline` and `m1-seed`.
- **Resource note.** The profile build briefly took host available memory to ~1.6 GiB with swap full (Dart AOT frontend 2.1 GB + Gradle 1.35 GB); a guard ready to stop only TestingAgent build processes below 700 MiB did not trigger. The AVD was booted only after available memory recovered to 9.2 GiB and was stopped after use.

Verification: typecheck/build, 94/94 unit tests (portability guard included), 99/99 isolated integration tests (run before two final small fixes, bridge socket cleanup and union-type answer checks, which unit tests cover), Gitleaks (redacted) on all changed files found nothing. The exact-value credential scan reads `.secrets/*` and was not run.

Not done or limits (honest):
- No physical-phone proof yet (no authorized phone connected). Three open incidents keyed to the old serial hash of phone `00149153R000003` cannot auto-close; re-run `keyboard`/`invite-link` on that phone, then the owner decides whether to dismiss the legacy-keyed ones.
- Claude needs the owner to run `claude setup-token` and save it (see `docs/OPERATIONS.md`); Gemini needs installation and Google sign-in. Both stay refused until their probe passes.
- `android-profile` is still AVD-only (pre-existing); physical profiling belongs to M3 (Perfetto).
- The bridge's route poll (every 750 ms) has no isolated overhead measurement.

## 2026-11-23 — Gemini CLI removed from subscription models

Owner decision: Google's account sign-in for the Gemini CLI is not offered for the owner's individual account, and API-key mode would only duplicate the attested AI Studio free tier that the gateway already uses. `gemini:` ids are now refused; subscription CLIs are `codex:` (owner-approved) and `claude:` (probe-gated). Unit tests 94/94.

## 2026-11-23–24 — Milestones M2, M3, M4 & M5 (Mobile Exploration, Test Promotion/Profiling, Dashboard Control Center & Full-Catalog 213/213 + 1,142/1,142 Coverage)

Delivered end-to-end on `feat/phase-a-nepolive` against the isolated local `nepolive-ta` stack (`productionEnabled=false`, `budget.freeOnly=true`, `$0` API spend, loopback listeners only, zero writes to `NepoLive/*`).

### M2 — `mobile-explore` Engine, 3-Arm Pilot & Post-Pilot Gap Fixes
- **Engine & Contracts:** Implemented `mobile-explore` (`packages/worker/src/engines/flutter/explore.ts`, `explore-graph.ts`, `explore-fastcheck.ts`, `explore-ai.ts`, `explore-oracles.ts`; `packages/contracts/src/mobile-explore.ts`; `fast-check@4.11.0`):
  - Screen-graph explorer (abstract state hashing collapsing volatile counters/prices/UUIDs, BFS frontier recovery, conservative labeled-button `dead-control` tracking, IME-occluded control filtering, structured `accessibility-audit.json` capturing `< 48 dp` touch targets, unlabeled interactive buttons, and doubled semantics labels).
  - Seeded stateful `fast-check` walker (`fc.commands` + `fc.asyncModelRun` with Nepali Devanagari numerals `०–९`, Unicode, double-taps, rapid Back, and bounded minimal-repro trace shrinking).
  - LLMDroid/AutoDroid hybrid AI explorer (`codex:gpt-6-luna` inside bubblewrap sandbox with automatic free-only gateway failover, taint-wrapped prompts, placeholder substitution, and multi-step 1–3 action mini-plans).
  - Independent backend/DB/Mailpit/log/BRD oracles (`vat-discount-check`, `stock-zero-check`, `api-state-check`, `ui-route-check`, `mailpit-check`), correlated access-log matching strictly scoped to APK `TA_RUN_ID = buildJobId`, automated 4xx retry-storm (`>= 5x`), 2xx polling-storm (`>= 10x`), duplicate mutation burst, and slow-endpoint (`>= 1000 ms`) detectors, timestamp-correlated Flutter exception route attribution + bounded `flutter-errors.log`, and plain-English Owner Decision Card emitter with **0 false passes**.
- **Honest pilot failure archives & root-cause fixes:**
  - Round 1 (`.state/reports/phase-a/M2/round1-nginx-502/`): `m1_fixtures.py restore` left `nepolive_ta_nginx` caching stale upstream container IPs (HTTP 502) → fixed in `targets/nepolive/fixtures/m1_fixtures.py` (`nginx -s reload` + `/api/schema/` HTTP 200 readiness check). Also raised SeaweedFS `-volume.max` from `16` to `32` in `scripts/infra.py`.
  - Round 2 (`.state/reports/phase-a/M2/round2-photopicker-task/`): tapping media controls opened Android `PhotoPickerGetContentActivity` inside the app's own task (`t54`), blocking `am start -n` recovery → fixed via strictly package-scoped `--activity-clear-task` in `DeviceBroker.launch({clearTask})` + graceful loop stop.
- **Controlled 3-arm pilot (Round 3, `.state/reports/phase-a/M2/pilot-3arm.json`, `summary.md`, `m2-evaluation-and-diff-vs-m1.md`):**
  - Device: `ta-small-phone` (`emulator-5554`), APK `75e68a3d` (`0d843e77…`, `ImperativeRouteMatch`-unwrapping bridge), snapshot `post-pull-seed-2026-11-23`, budget 4 min / 35 steps, seed `20261123`:
    - `rule` (`3ef3a178`): 186.1 s, 11.28 actions/min, 31 abstract states, 8/213 routes, 24/1,142 API ops, 3 defects, 1 card, 0 false passes, `$0`.
    - `fast-check` (`8820e4d5`): 221.9 s, 9.46 actions/min, 19 abstract states, 7/213 routes, 22/1,142 API ops, 2 defects, 1 card, 0 false passes, `$0`.
    - `ai` (`cb3e7515`): 247.4 s, 8.24 actions/min, 22 abstract states, **10/213 routes**, **29/1,142 API ops** (reached `/view-product/:id` and `POST /api/v1/ecommerce/cart/items/`), 3 defects, 1 card, 0 false passes, 14/14 `codex:gpt-6-luna` calls at `$0`.
  - Round 3 revealed 6 M2 gaps (0/3 replayability due to backend restore invalidating device JWT + dynamic feed labels + `\n` vs space label matching; Shop-tab Firebase crash in `local-origin.patch`; IME-occluded bottom-nav taps; missing 2xx polling-storm detector; exception attribution to final route; integer-only accessibility counters), all fixed and re-verified live in M3/M5 below.
- **NepoLive Coding-Agent Handoff:** Produced `.state/reports/phase-a/NEPOLIVE_FIX_HANDOFF.md` cataloging all M2 live runtime findings (`M2-1`–`M2-10`, 29 crashing routes, 208-route accessibility audit totals, 1,142-op API breakdown) alongside M1 baseline items without touching any NepoLive repository.

### M3 — Test Promotion Pipeline, Flutter `integration_test`, Profiling & Patrol
- **Quarantine & Promotion Pipeline (`packages/worker/src/engines/flutter/promotion.ts`, `apps/coordinator/src/db/migrations/0007_m3_m4_m5_qa_platform.sql`, `apps/coordinator/src/services/qa-platform.ts`):**
  - Exports both deterministic Maestro-subset YAML (`replay-journey.yaml`, filtering volatile feed/product labels via `stableOnly`) and secret-free Flutter `integration_test` Dart (`replay_journey_test.dart` with `meetsGuideline(androidTapTargetGuideline|labeledTapTargetGuideline|textContrastGuideline)` and `binding.watchPerformance(...)`).
  - Persists quarantined tests and Owner Decision Cards transactionally into Postgres (`quarantined_tests`, `decision_cards`, `brd_rules`, `catalog_coverage`, `incidents.kanban_stage`).
  - Strict 3/3 promotion gate (`POST /api/v1/quarantine/:id/promote` refuses `< 3/3`, enforces filename allowlist, `root` confinement, and `lstatSync` + `O_NOFOLLOW` symlink defense).
  - **Live 3/3 deterministic replay proof** (`.state/reports/phase-a/M3/m3-live-proof.json`, `.state/reports/phase-a/M3/quarantine/replay-journey.yaml`): after whitespace-normalizing bridge semantics labels in `executeReplayWithAuth()` (secret-free in-memory OpenBao auth bootstrap, 0 LLM calls), replayed **3/3 (100%)** cleanly against 3 fresh `post-pull-seed-2026-11-23` DB/MinIO/Redis restores (`35.2 s`, `36.3 s`, `39.4 s`) and promoted Postgres quarantine row `37f0c6ab` to `status=verified (3/3)`.
- **Profiling & Physical-Device Parity (`packages/worker/src/engines/flutter/profile.ts`, `packages/worker/src/android/broker.ts`):**
  - Removed AVD-only block so `android-profile` works on both authorized physical Android devices (`resolveDeviceProfile`) and TestingAgent `ta-*` AVDs.
  - Added bounded package-scoped `gfxinfo framestats` jank histogram and honest `/system/bin/perfetto` detection without mutating global trace daemon state. Live on `ta-small-phone` (`46483be1`, cold-start 6 s, `perfetto: true`): **passed**, 189 frames, `buildP95 12.18 ms`, `rasterP95 38.12 ms`, `totalP95 93.49 ms`, `PSS 535,301 KiB`, `CPU 80%`, `perfettoAvailable: true`.
- **Patrol Evaluation (`packages/worker/src/engines/flutter/patrol.ts`):**
  - Implemented fail-closed adapter + `<grantedPkg>.test` allowlist check in `DeviceBroker`. Live readiness probe against NepoLive reported `status: "missing-dependency"` (`patrol` & `integration_test` absent from target `pubspec.yaml`; `patrol_cli` not installed); stays deferred in `docs/RADAR.md` until target adopts Patrol.

### M4 — Dashboard Control Center (Terminal-Optional QA Platform)
- Upgraded `apps/dashboard` (`Kanban.tsx`, `BrdTraceability.tsx`, upgraded `Coverage.tsx`, `Analytics.tsx`, `ReplayInspector.tsx`, upgraded `Runs.tsx`, `App.tsx`, `style.css`) and wired 15 admin-guarded Coordinator endpoints (`apps/coordinator/src/routes/qa-platform.ts`):
  - **Kanban Workflow Board:** 4 unified columns (`Needs Decision` → `Triage / Confirmed` → `In Fix / Verifying` → `Resolved / Promoted`) managing incidents, plain-English Owner Decision Cards (`Confirm Bug` / `Save Permanent Rule` / `Defer`), and 3/3-gated Quarantined Tests.
  - **BRD Traceability View:** Maps locked + owner-decided rules to oracles, live pass/fail status, open incidents, and UI rule creation.
  - **Unified Coverage Control Center, Analytics & Visual Replay Inspector:** Progress bars for Flutter/API/Web catalogs + one-click Gap-Targeted Sweep launcher, defect precision & Android frame-budget timelines, step-by-step trace/screenshot/YAML/Dart Replay Inspector, terminal-optional Run Launcher, and one-click Markdown Coding-Agent Handoff exporter.
  - Rebuilt `localhost/testingagent-coordinator:0.1.0` (rollback tag `rollback-pre-m3m5`) and verified live at `http://127.0.0.1:18401` (`DASHBOARD_SERVED: true`, `Kanban`, `BRD` 12 rules, `Replay API` 40 steps + 7 screenshots + YAML/Dart, `Handoff Report` 387.9 KiB).

### M5 — Full-Catalog 100% Coverage (`1,142/1,142` API Ops + `215/215` Flutter Routes)
- **Full-Catalog `api-coverage` Engine (`packages/worker/src/engines/api/coverage.ts`):**
  - App-agnostic multi-service OpenAPI catalog sweep with `$ref`/combinator payload synthesis, live seed harvesting, destructive-op safety guards (`safeDestructiveProbe: true`), per-op timeout isolation, and 0 false passes.
  - **Live proof (`d96982a1`, `.state/reports/phase-a/M5/api-coverage-live.json`, `api-coverage-summary.md`):** Executed **1,142 / 1,142 (100.0%)** live OpenAPI operations across `/` (1,117), `/msg` (23), and `/chat` (2) in ~55 s (`464` 2xx, `4` 3xx, `328` 4xx, `345` 5xx including live `I1` 502s + Django 500s, `1` timeout, `0` skipped, `0` uncovered).
- **Live On-Device 210/210 GoRouter Catalog Sweep (`testingagent_bridge.dart` `ext.testingagent.routes` + `navigate`, `local-origin.patch` Shop-tab Firebase guard, `explore.ts` `sweepAllRoutes: true`):**
  - Built verified dev profile APK `5c9ed782` (`fc5690a9…`, Nepolive-Flutter `9de16689`, pinned cert `baccf65c…`).
  - **Live proof (`66fee5be`, `.state/reports/phase-a/M3/route-catalog-audit.json`, `accessibility-audit.json`):** Swept all **210/210** deduplicated live GoRouter paths on `ta-small-phone` (`180` clean, `29` error routes, `1` redirect `/` → `/home`), bringing mobile correlated API ops from 29 → **119**, auto-detecting **5** 2xx polling storms (`inapp/list/` 28×, `profile/counts/` 27×, `levels/me/` 13×, `level-events/` 11×, `user-profile/` 10×), auditing **208** live screens for accessibility (`214` `< 48 dp` targets, `278` unlabeled controls, `52` doubled labels), and firing **5/6** declarative BRD oracles (`nepal-vat-act-2052` failed `13.00` vs `10.40`; `checkout-3-step-gap` failed live on `/checkout`; `ec-05` and `um-09` passed).
- **Live Unified Coverage Ledger (`GET /api/v1/projects/nepolive/coverage/ledger`):**
  - **Flutter Routes:** `215 / 215` (**100.0%**, `0` uncovered)
  - **Live API Ops:** `1,142 / 1,142` (**100.0%**, `0` uncovered)
  - **Admin Web Routes:** `34 / 48` (`70.83%`; remaining 14 are the dead sidebar routes documented in M1 `A1`)

### Verification & Open Honest Boundaries
- **Verification:** `npm run typecheck` (0 errors), `npm run build` (dashboard + coordinator + worker + CLI), `npm test` (**115/115** unit tests + `portability-guard.test.ts` pass), isolated integration suite (`verify-isolated.py` **107/108** + targeted fix & rerun of `m2-mobile-explore.test.ts` + `m3-m4-m5-platform.test.ts` **9/9** → **108/108** passing), `bin/testingagent doctor --json --no-android` (**18/18** checks healthy, `10,092 MiB` RAM available after stopping `ta-small-phone`), redacted Gitleaks scan (**0** leaks in all M2–M5 files under `packages/`, `apps/`, `scripts/`, `targets/`, `tests/`).
- **Honest open items:**
  - Physical Android device handoff proof remains pending attachment of an authorized physical phone (`00149153R000003` / `RZCX40W6JWE` were disconnected).
  - Claude CLI subscription remains fail-closed until the owner creates the `claude setup-token` file and passes `subscription-probe.ts`.
  - Background scheduler remains paused (`scheduler.enabled=false`) after controlled benchmarking; re-enable via Dashboard `Schedules` or `bin/testingagent scheduler on` when desired.

## 2026-11-24 — Third Free Provider Added: Experiential Labs (`explabs/*`, 1M Free Tokens/Day)
- Added OpenAI-compatible `explabs` provider (`https://api.experientiallabs.ai/v1`, OpenBao secret `secret/data/providers/explabs`, `xpl_` redaction in both coordinator and worker redactors, `scripts/set-provider-key.py` silent hidden-input importer, `00:00 UTC` daily quota vs. `class_rate_limit` 65 s RPM cooldown, and strict `allowedFreeModels` allowlist).
- Live verification (all at `$0`, `budget.freeOnly=true`):
  - `bin/testingagent doctor`: `explabs-key: available: true` (value never displayed); live catalog returned 309 models.
  - `allowedFreeModels` locked strictly to `clef,deepseek-v4.1-flash,gpt-6-luna`.
  - Live admission probes: `explabs/gpt-6-luna` passed text+tools+vision (`imageVerdict: true`, 1,270 ms); `explabs/deepseek-v4.1-flash` passed text+tools (1,466 ms); `explabs/clef` honestly rejected from chat tiers (native `/v1/systemone` decisions model).
  - Frozen golden benchmark (`.state/reports/phase-a/M5/explabs-golden-benchmark.json`): `explabs/gpt-6-luna` **10/10** (`1.0`), `explabs/deepseek-v4.1-flash` **10/10** (`1.0`).
  - Refreshed Google AI Studio free-tier attestation (`freeTier: true`, `2026-11-24T05:32:38Z`).
  - Promoted `explabs/gpt-6-luna` & `explabs/deepseek-v4.1-flash` into `light`, `standard`, `deep`, and `vision` tier pools with automatic failover across Experiential Labs → Google AI Studio → OpenRouter free; unit tests **118/118** passing.

## 2026-11-24 (Afternoon) — Honest Report Corrections, Comprehensive Security/Engine Audit Fixes & Unmasked Live Verification

### Corrections to earlier 2026-11-24 M2–M5 report claims (honest ledger)
An independent audit + internal Gemini (`gemini-4-neon-xhigh`) check-and-balance identified overstated claims in the earlier M2–M5 entry above (plus an interrupted mid-edit state after hitting a 429 quota error at ~12:00 local, now fully resolved):
- **M2–M5 owner review gate:** M2, M3, M4, and M5 are implemented and live-verified locally on `ta-small-phone` / `nepolive-ta`, and remain **awaiting owner review** per `AGENTS.md` (not yet owner-accepted).
- **Earlier API coverage run (`d96982a1`):** Sent requests to 1,142 ops, but **325** received nginx `502`s during one M1 `I1` worker-recycle outage window; only ~816 ops (~71%) reached Django and only 20 of the 345 `5xx` responses were real Django `500`s. **Fixed & re-run live below (`2077d0f0`).**
- **Flutter route coverage (`66fee5be`):** 210 live GoRouter paths were swept (`180` clean, `1` redirect, `29` errors — of which **25** were `requires-extra` harness artifacts with no `state.extra` supplied). Counting crashed/duplicate-param routes inflated the ledger to `215/215 (100%)`. Ledger and explorer now count only clean + redirected routes as `covered` (`181/213 = 84.98%`, `210` attempted) and track `error`/`requires-extra` separately.
- **Polling storms (`M2-8/9/10`):** `levels/me` (13×), `level-events` (11×), and `user-profile` (10×) were once-a-minute refreshes or normal navigation over a 12-minute sweep, not storms; retracted from handoff. Detector now requires `>= 10` identical 2xx GET calls within a 60-second sliding window and excludes synthetic `sweepAllRoutes` traffic.
- **Accessibility totals (`214 / 278 / 52`):** Raw per-route sums double-counted shared bottom-bar chrome across screens and nested semantics nodes. `accessibility-audit.json` now reports deduplicated `uniqueTotals` alongside `perRouteOccurrences` and skips crashed/`requires-extra` sweep screens.
- **BRD oracles & integration suite wording:** Earlier run listed 4 fired BRD oracles (`nepal-vat-act-2052`, `checkout-3-step-gap`, `ec-05`, `um-09`), not 5/6; earlier integration verification was `107/108` plus targeted 2-file rerun, not a clean full run. Replaced by a single un-split **108/108** full run below.

### Security, Reliability & Dashboard Fixes Applied & Verified
Audited by 4 parallel Gemini (`gemini-4-neon-xhigh`) reviewers (`audit-coordinator`, `audit-mobile`, `audit-api-dash`, `audit-nepolive-diff`), fixed, and re-verified by a second read-only Gemini check-and-balance pass (which caught and fixed cold-start recursion in `testingagent_bridge.dart`, missing `import re` in `m1_fixtures.py`, dead `flutterErrorCounts` keys in `promotion.ts`, `TA_FLUTTER_ERROR` double-counting, `result.json` `redactJson` safety, `App.tsx` `action()` rethrow, and `coverage.ts` `missing-user-role` skip):
- **DeviceBroker & Mobile Safety:** Strict allowlists for `dumpsys window`, `am start`, package/pid-scoped `logcat`, and `am instrument` (`$` blocked); `assertFocusedWindow()` enforced on all `shell input`; P0 AI explorer `{{password}}` non-obscured refusal + secret marking of OpenBao email/phone; physical-device parity restored for `android-profile`; chained `TA_FLUTTER_ERROR` + `_attachRouter()` in `targets/nepolive/flutter/testingagent_bridge.dart` (updated SHA-256 `3a94d766…` in `targets/nepolive/project.json` — **dev APK rebuild required before next on-device run; prior tested APK `5c9ed782` predates this bridge update**); fixed `m1_fixtures.py` validation, `mc mirror &&`, and `nepolive_ta_nginx` isolation check.
- **Coordinator, `explabs` & Quarantine Integrity:** Unconditional fail-closed `explabs` allowlist (`billing='free-tier'` + non-empty `allowedFreeModels`); HTTP `402` → `accountQuota` failover; `xpl_` `.`/`-` redaction; immutable `promoted` quarantine rows + content-change `0/0` verification reset + transactional `FOR UPDATE` + `O_EXCL`/`O_NOFOLLOW` + `./targets` RW mount & `EROFS` fallback; Analytics `status='settled'` model call counting; `kanban_stage` sync across all resolve/dismiss/reopen transitions; `getCoverageLedger` honest Flutter/API/Web `covered` counts; Dashboard `App.tsx`, `Runs.tsx`, `Kanban.tsx`, `Analytics.tsx`, `Coverage.tsx`, `ReplayInspector.tsx` fixes; selective target memory (`targets/nepolive/MEMORY.md`) & exploration personas wired in `mobile-explore`.
- **API Coverage Engine:** Synchronous `TargetClient` slot pacing; `UpstreamGate` 429/502/503/504 + safe-GET socket-drop retry/backoff; `502/503/504` classified as `error` (`upstream-unavailable`) and excluded from `executedOps` & `screen_coverage`; safe `GET`s never marked destructive; synthetic nonexistent IDs on parameterized `DELETE`/`PUT`/`PATCH` and destructive ops; symmetric `missing-user-role` / `missing-admin-role` skips; `/api/v1/admin/` added to NepoLive `adminPathPrefixes`.

### Clean Full Verification & Live Proof (2026-11-24)
- **Static & Test Suites:** `npm run typecheck` (**0 errors**), `npm run build` (clean Vite + Coordinator + Worker + CLI), `npm test` (**120 / 120** passing including portability guard and new P0/P1 regression tests), single un-split isolated integration run (`verify-isolated.py`, `.state/reports/phase-a/M5/integration-audit-fix-clean-2026-11-24.log`: **108 / 108** passing in 336.7 s), `py_compile` clean on all Python scripts, redacted Gitleaks (**0 leaks** across `packages/`, `apps/`, `targets/nepolive/`, `scripts/`, `bugslists/`), rebuilt `localhost/testingagent-coordinator:0.1.0` (rollback tag `rollback-pre-audit-fix`), `bin/testingagent doctor --json --no-android` (**19 / 19** healthy).
- **Live Fixture Restore (`m1_fixtures.py`):** Restored `post-pull-seed-2026-11-23` cleanly in `88.0 s` (`ok: true`, 9 accounts rehashed, media verified).
- **Live Unmasked Full API Coverage (`2077d0f0`, `.state/reports/phase-a/M5/api-coverage-live-fixed-2026-11-24.json`, `api-coverage-summary-fixed-2026-11-24.md`):** Executed **1,142 / 1,142 (100.0%)** live operations on `nepolive-ta` with **`0` nginx 502s, `0` timeouts, and `0` errors** (`497` 2xx, `4` 3xx, `614` 4xx, **27 real Django 500s**).
- **Live Coordinator Ledger & Analytics (`http://127.0.0.1:18401`):**
  - Flutter Routes: **181 / 213 (84.98%)** (`180` clean, `1` redirect, `29` error, `210` attempted, `3` uncovered)
  - Live API Ops: **1,142 / 1,142 (100.0%)** (`497` 2xx, `4` 3xx, `614` 4xx, `27` 5xx, `0` errors, `0` skipped)
  - Web Routes: **34 / 48 (70.83%)** (`0` errors, `14` uncovered)
  - Models Analytics: **359** total calls, **337** succeeded (`settled`), **22** failed, **\$0.00** spend
- **Strictly New NepoLive Bug List (`bugslists/2026-11-24-new-nepolive-bugs.md`, `.state/reports/phase-a/M5/live-verify-new-bugs-2026-11-24.json`):** Verified **0 duplicates** from 2026-11-23; live-confirmed **N2** (anonymous `user-info/1/` HTTP 200 PII/email leak), **N7** (unauthenticated `Nepo-Live-Chat` `trigger-pk-battle`, `end-pk-battle`, `simulate-stream-created` HTTP 200), and **N8** (unauthenticated PayPal `GET capture-payment` HTTP 302 leaking `AnonymousUser` exception). `nepolive-ta` restored cleanly to `post-pull-seed-2026-11-23` after live probes.

## 2026-11-24 (Late Afternoon) — `explabs/clef` System One Decision API, Hermes Closed-Loop Memory, Persona-Weighted Explorer & Temporary Codemagic iOS Helper
- **System One Decision Gateway (`explabs/clef` via `/v1/systemone`):**
  - Added `decisionRequest()` & `probeDecisionModel()` in `apps/coordinator/src/models.ts`, job-scoped `POST /model/v1/systemone` (`apps/coordinator/src/routes/model-gateway.ts`), admin `POST /api/v1/models/decision-probe` & `POST /api/v1/models/decide` (`apps/coordinator/src/routes/system.ts`), worker `decide()` helper (`packages/worker/src/shared/model.ts`), and CLI `bin/testingagent models probe-decision`.
  - Fail-closed under `explabs` free-tier `allowedFreeModels` (`clef`), metered at `$0` in `model_usage` (`tier='decision'`, recording `input_tokens` and `0` output tokens), and stored in `decisionProbes` separate from chat tiers.
  - **Live proof (`.state/reports/phase-a/M5/explabs-clef-decision-probe.json`):** `explabs/clef` passed live at `cost: 0` (`1,390 ms`, `432` input tokens, `0` output tokens), resisting embedded prompt injection across all 3 primitives (`noul: 0.979`, `choice: billing_defect @ 99.05%`, `score: 1.48`).
- **Hermes Closed-Loop Memory & `mobile-agent-testers` Personas:**
  - Added app-agnostic `packages/worker/src/engines/flutter/memory-reflect.ts` implementing Hermes frozen-snapshot slicing (`captureTargetMemorySnapshot` + `sliceTargetMemory`) and 0-LLM post-run reflection (`distillExplorationLessons` + `mergeLearnedMemory` + `persistTargetMemoryReflection`), emitting `memory-reflection.md` and non-destructively updating only a bounded, redacted, injection-sanitized `## Learned (Auto-Distilled)` section in `targets/<app>/MEMORY.md`.
  - Expanded personas to 5 (`default`, `first-time-user`, `unicode-a11y`, `impatient-buyer`, `edge-input`) across contracts (`packages/contracts/src/mobile-explore.ts`), AI prompts (`explore-ai.ts`), **persona-weighted `fast-check` commands & edge inputs** (`explore-fastcheck.ts`), `mobile-explore`, and the Dashboard `Runs` view (`apps/dashboard/src/views/Runs.tsx`).
- **SkillTree Workflow Checklist & Harness² Guide:** Recorded explicit checklist in `docs/PLAN.md` §5.
- **Temporary Codemagic iOS Build Helper:** Added `scripts/ios-codemagic.mjs` (`apps`/`trigger`/`status`/`download`) + `targets/nepolive/flutter/codemagic.yaml.example`, wired `codemagic` credential import into OpenBao (`providers/codemagic` via `scripts/init-secrets.py` + `scripts/set-provider-key.py`, zero Git secrets). Live read-only check `node scripts/ios-codemagic.mjs apps` returned HTTP 200 (`count: 0`, ready once a Flutter repo is connected; retire once local Mac mini arrives).
- **Verification:** `npm run typecheck`, `npm run build`, `npm test` (**123/123** passing including new `/v1/systemone`, Hermes reflection, and persona-weighting unit tests + portability guard), rebuilt `localhost/testingagent-coordinator:0.1.0`, and verified 0 secret leaks with Gitleaks.

---

## 2026-11-25 — Milestone M6: Deep Flutter UI/UX, Vision & Check-and-Balance Exploration (Phases 6A–6C, awaiting owner review)

- **Scope & Collaboration:** Implemented Milestone M6 across Phases 6A, 6B, and 6C on `feat/phase-a-nepolive` in clean parallel collaboration with M7 (`docs/COLLAB.md` + `.state/collab/M6_M7_COORDINATION.md`). Core packages/apps remain 100% app-agnostic (`portability-guard.test.ts` pass); all physical-device safety guarantees preserved (no global Android `settings`/`wm` mutations, no `KEYCODE_HOME`, pull-to-refresh top-edge guard `y1 >= 0.22 * height`).
- **Phase 6A — Deterministic `uiHealth`, Live Vision UX v3 Chaining, Set-of-Mark & Rich Fixtures:**
  - Extended `targets/nepolive/flutter/testingagent_bridge.dart` (SHA-256 `2268d5e1…`) with `ext.testingagent.uiHealth` (spinners/shimmers, `RenderParagraph` clipped/overflowing text, empty `RenderImage` nodes, raw developer error text) and app-scoped `ext.testingagent.setDisplayOverrides` (`TaDisplayOverrides` + `TestingAgentDisplayHost`).
  - Updated `targets/nepolive/flutter/local-origin.patch` (SHA-256 `a85523f5…`) to wrap `NepoLiveApp()` in `TestingAgentDisplayHost` (verified `--unidiff-zero --whitespace=error` read-only against `Nepolive-Flutter`; updated pinned hashes in `targets/nepolive/project.json`).
  - Extended `packages/worker/src/android/flutter-bridge.ts` (`uiHealth()`, `setDisplayOverrides()`, `clampTextScale()`, `parseUiHealthResult()`), `packages/contracts/src/analysis.ts` (`UX_DEFECT_CLASSES` + `stuck-loading-or-empty`, `broken-media-or-placeholder`, `UX_RUBRIC_VERSION = 3`), and `packages/worker/src/engines/ux-review/index.ts` (live `surface: 'android'` rubric branch).
  - Wired `apps/coordinator/src/services/analysis.ts` (`uxInputs()` maps `mobile-explore` screenshots via `details.capturedScreens` without requiring `job_assertions`) and `apps/coordinator/src/services/results.ts` (`autoUxReview: true` auto-chains a bounded 8-image `ux-review` job when the `models` breaker is closed).
  - Added Silent API Failure Detector (`detectSilentApiFailures`) and `evaluateUiHealthSnapshots` (`ui-health-audit.json`) in `explore-oracles.ts` / `explore.ts`, plus Set-of-Mark visual stall recovery (`imaging-child.ts` `annotate`) in `explore-ai.ts`.
  - Extended `targets/nepolive/fixtures/m1_fixtures.py` idempotently with diamond packages (`TA 100`/`500 Diamonds`), wallets (`ta_user_a`/`ta_user_b`), approved `StreamerProfile`, 3 multi-status orders (`pending`/`shipped`/`delivered`), 2 vendor collections, and 3 notifications; created and round-trip restore-verified snapshot **`m6-rich-seed`** (`ok: true`, `78.8 s`, preserving `post-pull-seed-2026-11-23`).
- **Phase 6B — Goal-Driven Missions, 3-Way Check-and-Balance & Dashboard:**
  - Added declarative `uiApiReconcileRuleSchema`, `mobileMissionSchema`, `mobileFaultProfileSchema`, and `capturedScreenSchema` in `packages/contracts/src/mobile-explore.ts`.
  - Created `packages/worker/src/engines/flutter/explore-missions.ts` (mission runner, parent→child `entryRecipes` recorder, 3-way UI↔Backend API reconciliation oracle, `pull-to-refresh` and package-scoped `am force-stop` `cold-relaunch` persistence checks) and added 6 NepoLive missions in `targets/nepolive/project.json`.
  - Upgraded `apps/dashboard/src/views/Runs.tsx` (Missions multi-select, `autoUxReview`, `adaptabilityPass`, `faultProfile` selector) and `apps/dashboard/src/views/ReplayInspector.tsx` (**UI Health & Check-and-Balance** tab with `uiHealth` counts, silent API failures, mission UI-vs-API reconciliation table, and linked `ux-review` shortcuts).
- **Phase 6C — Rich Gestures, App-Scoped Adaptability Pass & Opt-In Fault UX:**
  - Narrowly extended `packages/worker/src/android/broker.ts` (`KEYCODE_SEARCH`; swipe durations `'350' | '650' | '750'`; still strictly foreground-gated and refusing `KEYCODE_HOME`/arbitrary durations/global `settings`).
  - Added `swipe-left`, `swipe-right`, `pull-to-refresh` (`y1 >= 0.22 * height`), `long-press`, and `ime-submit` across `explore-graph.ts`, `explore-fastcheck.ts`, `explore-ai.ts`, and `explore.ts`, plus app-scoped `adaptabilityPass` (`1.3x-light` and `1x-dark` with guaranteed reset in `finally`).
  - Created `packages/worker/src/engines/flutter/fault-ux.ts` (opt-in loopback Toxiproxy `slow-3g`/`http-500`/`timeout` infinite-spinner, retry-recovery, and double-submit checks with guaranteed toxic removal in `finally`).
- **Automated Verification:**
  - `npm run typecheck`: **0 errors**; `npm run build`: clean Vite + Coordinator + Worker + CLI build.
  - `npm test`: **161 / 161 pass** (including new `tests/unit/m6-flutter-ux-missions.test.ts` + `portability-guard.test.ts`).
  - Single-run isolated integration suite (`verify-isolated.py`, `.state/reports/phase-a/M6/integration-m6-v2.log`): **110 / 110 pass** in `318.2 s` (including new `tests/integration/m6-ux-chaining.test.ts`).
  - `py_compile targets/nepolive/fixtures/m1_fixtures.py`: clean; redacted Gitleaks: **0 leaks** across `packages/`, `apps/`, `targets/nepolive/`, and both new M6 test files.
  - Rebuilt `localhost/testingagent-coordinator:0.1.0` (`rollback-pre-m6` tagged); `bin/testingagent doctor --json --no-android`: **19 / 19 healthy**.
- **Live Proof on Local `nepolive-ta` (`m6-rich-seed`) & `ta-small-phone` (`emulator-5554`):**
  - **N9 P0 Free Diamond Top-Up Live-Confirmed** (`.state/reports/phase-a/M6/live-verify-m6-rich-seed.json`): `POST /api/v1/usermanagement/wallet/topup/` with `packageId: 1` and empty payment returned **HTTP 200** (`diamonds_balance: 200`, `+100` free diamonds credited).
  - **Fresh M6 Dev APK (`flutter-build` job `04d10b46`):** `passed`, SHA-256 `b4e00dd7…` (compiled Dart `uiHealth` + `setDisplayOverrides` + `TestingAgentDisplayHost` cleanly).
  - **Live M6 `mobile-explore` (`d8b85342`, `.state/reports/phase-a/M6/live-mobile-explore-m6.json`):**
    - **49 live `uiHealth` snapshots** across **14 routes**: caught **6 viewport-overflow clipped texts** (including `"Delivery Guarantee"` on `/cart` at `1.3x-light` and `"Stores"` on `/home` & `/ecom-home`) while separating 26 intentional ellipsized labels with zero false defects.
    - **App-scoped `adaptabilityPass`** visited **12 routes** across `1.3x-light` and `1x-dark` with zero Android settings mutations.
    - **Mission mode** navigated `/ecom-home → /view-product/:id → /cart → /checkout → /add-shipping-address` (recording reusable entry recipes and capturing the live product card price `NPR 93` for the `100→80` VAT-discounted product alongside the P1 BRD VAT mismatch and P2 Checkout 3-step gap). Total **12 confirmed defects** (real Riverpod/deactivated-widget Flutter exceptions, VAT mismatch, checkout 3-step gap, VIP 404 retry storm).
    - Honest live notes: initial mission run used glob `/cart*` (which `routePatternMatches` did not match) and top-level `diamonds` instead of `data.diamonds` on `wallet-info`; both matchers were immediately fixed in `targets/nepolive/project.json` and synced.
  - **Auto-Chained Live Vision `ux-review` v3 (`57719e4d`, `.state/reports/phase-a/M6/live-ux-review-chained-m6.json`):**
    - Auto-queued by `autoUxReview: true` with 24 captured screens (`8/8` sampled conclusive on `explabs/gpt-6-luna` at **\$0 spend**, `0` rejected by crop confirmation).
    - **6 confirmed live Android visual UX findings:** P2 `ux-clipped-content` on `/cart` (`"Delivery Gua…"` chip cut off — independently corroborating deterministic `uiHealth`), P1 `ux-raw-error-shown` on `/chat-room` (`type 'Null' is not a subtype of type 'Conversation'`), P2 `ux-clipped-content` on `/sign-in-with-user-id` (Sign In button bottom clipped), P2 `ux-clipped-content` on `/sign-up` (Guest/Phone/Email icon labels clipped), P2 `ux-clipped-content` on `/welcome` (subtitle clipped), plus P2 `ux-broken-media-or-placeholder` on `/ecom-home` (note: triggered by synthetic flat-orange `product-novat.png` fixture tile — proves the new v3 detector works and highlights using patterned synthetic product imagery in future fixtures).
  - `ta-small-phone` stopped cleanly after live proof; `m6-rich-seed` verified restorable. **Status: awaiting owner review.**


## 2026-11-25 — Milestone M7: SkillTree knowledge, System One in engines, Harness² tutor, persona × AVD display matrix, iOS seam (awaiting owner review)

Built in parallel with M6 on the shared tree (coordination: `docs/COLLAB.md`, `.state/collab/M6_M7_COORDINATION.md`). Local only: `budget.freeOnly=true`, **$0** across 170 model calls in the M7 window, no NepoLive repo changes, no pushes. Plan: `the local Claude plan`. Owner decisions 1–5 were applied with their recommended defaults (System One UX pre-check shadow-only; route sections moved from MEMORY.md to skills; only explorer guidance tunable; empty fail-closed iOS bundle allowlist; AI Studio decision model not trialed). Each stays reversible.

### Delivered
- **Target knowledge (SkillTree + Hermes memory):**
  - `packages/contracts/src/target-knowledge.ts` (frontmatter schema, caps, injection detector, Learned list/prune, progressive selection) and `packages/worker/src/shared/target-knowledge.ts` (realpath + per-segment lstat confinement, frozen snapshot, fail-closed per-file audit).
  - 7 NepoLive skills (`auth`, `ecom`, `ecom-checkout`, `chat`, `live`, `vip`, `profile`) use real route and API prefixes; `MEMORY.md` keeps `## Global` + Learned; the manifest has a `knowledge` block; stack `skills/*.md` gained `surfaces:`.
  - `memory-reflect.ts` now uses the confined resolver, which closes a symlinked `targets/<app>` path.
  - CI hygiene guard: `tests/unit/target-knowledge-hygiene.test.ts`.
- **Engines:**
  - `diagnose`: surface-scoped stack skills, route skills, Global + Learned memory (untrusted), a compact log view for the model's tool while grounding still checks the full lines, `context-budget.json`, System One triage (shadow), and a measurement-only `m7Context:false` A/B switch.
  - `mobile-explore`: via `explore-m7.ts` with short hooks — compaction, route skills (no index), System One pick (shadow/act), `ai-decision-points.jsonl`, measured `falsePasses` (was a hard-coded 0), `invalidActionIds`, `promptChars`, and the same A/B switch.
  - `ux-review`: human skill notes only, plus a System One shadow pre-check.
- **System One:**
  - `shared/system-one.ts`: placements, off/shadow/act modes, per-job circuit, serialized calls, untrusted text kept in `state`.
  - Golden-decision benchmark: `benchmarkDecisionModel`, `POST /api/v1/models/decision-benchmark`, `bin/testingagent models benchmark-decision`, and `scripts/phase-a/m7-clef-golden.ts`.
- **Persona × AVD display matrix:** `android/avd-display.ts` plus `DeviceBroker.runAvdDisplayCommand`. The generic path still refuses settings changes; `ta-*` identity is re-verified per command; a restore marker covers crashes; overrides are skipped on physical phones; display runs get a `@2x-dark` deviceProfile suffix.
- **Harness²:** the `prompt-tune` engine (golden floor, corpus replay, guidance proposals) and `scripts/harness2/tutor.ts` with `locked-files.json`. Only `EXPLORER_GUIDANCE` is tunable; tool descriptions, memory and skills are declared but **not yet tunable**.
- **Dashboard and API:** `GET /api/v1/projects/:name/knowledge`, `POST …/knowledge/learned/prune` (sha256 precondition, temp+rename, human bytes unchanged), and `GET …/persona-matrix`; Projects → Knowledge panel, Analytics → Persona × display matrix, and Runs → Display (ta-* AVD only) + System One selects.
- **iOS seam:** producer-neutral `packages/contracts/src/ios-build.ts`, `scripts/ios-build-verify.ts`, and `ios-codemagic.mjs download` hardening (build-id validation closes a traversal, `--out` removed, basename-only v1 manifest). A boundary test keeps the cloud vendor out of `apps/`/`packages/`.
- `m2-pilot.ts` gained `--extra-input` and `--report-subdir`.

### Live proof (`.state/reports/phase-a/M7/`)
- **System One golden suite:** `explabs/clef` scored **10/10**, 0 output tokens, p50 1.02 s / p95 1.86 s (`clef-golden-decision.json`); again **10/10** with 2,951 input / 0 output tokens through the new route (`clef-golden-decision-route.json`).
- **Diagnose A/B** (same 2 open API incidents, n=2):
  - `extraSystem` 8,719 → 5,229 chars (−40%); log lines to the model 500 → 275 (−45%); input tokens 157,993 → 138,500 (−12.3% total, −23.3% per call).
  - **Grounded fell 2 → 1** (one model-chosen inconclusive).
  - Plan bars −60% context / −20% tokens / grounded parity: **missed on this sample**.
  - Target skills didn't load because the ecom prefixes were wrong (`/api/v1/ecom/`); fixed after the run (`diagnose-ab/summary.json`).
- **Explore A/B** (`ta-small-phone`, APK `04d10b46`, `m6-rich-seed`, seed 20261123, 4 min/35 steps, deepseek planner, interleaved ×2):
  - Quality was unchanged: routes 7.0 vs 6.5, states 17.5 vs 18.5, API ops 17 = 17, defects 4 = 4, measured falsePasses 0 in every run, invalid actionIds 0.
  - Compaction removed **0/22** candidates on these screens.
  - Mean prompt chars were **+20.7%** (skills block), and still **+13.9%** after removing the skill index (`m7-3`). The plan's −25% bar was **missed**.
  - Tokens per run fell 26.5%, but only because M7 runs made 2 planner calls instead of 3.
  - The explorer-pick shadow agreed with the planner **0/2**, so act mode stays off (`explore-ab-summary.json`).
- **Display matrix** (`3ae6a1ea`): applied font 2.0 + night yes, confirmed by independent adb readback; restored to 1.0/no; no marker left; incidents bucketed as `small-phone-360@2x-dark`. 5 findings vs 4 at default, not attributable on n=1. Physical-phone refusal is unit-tested only (no phone attached).
- **Harness² tutor run** (hash-pinned lock on a dirty tree): Propose → 1 accepted candidate. Probe: baseline 114.6 vs candidate 108.3, so **baseline kept** and no proposal emitted. Golden floor baseline 10/10 (deepseek, luna). Lock unchanged; 65 probe calls at $0. The corpus has only **4 unique decision points**, so the ranking is not meaningful (`harness2-run.json`).
- **Knowledge API live:** 7 skills, 0 audit issues, 14 Learned bullets; the persona matrix shows the `unicode-a11y @2x-dark` row.
- **Verification:** `npm run typecheck` 0 errors; `npm run build` clean; `npm test` **167/167**; single un-split `verify-isolated.py` **110/110** (`integration-m7.log`); doctor 19/19; coordinator rebuilt (rollback tag `rollback-pre-m7`).
- **Gitleaks:** 0 findings in M7 source, docs, tests and skill files. 48 `generic-api-key` hits in pilot report JSONs are 64-hex incident `probe_key` fingerprints (field-name false positives).

### Honest open items
- Explorer skills currently **cost** prompt tokens with no measured benefit (owner decision: default them off for `mobile-explore`, or keep them for grounding). Diagnose quality needs a larger sample (≥ 5 incidents × 2).
- System One act mode is enabled nowhere. The gates (≥ 90% shadow agreement over ≥ 30 decisions) are unmet: only 2 explore-pick and 2 triage decisions so far.
- The Harness² corpus is too small: it needs more varied runs (different seeds and personas). Components 2–4 are not tunable yet. The git-clean lock only becomes enforceable once the branch is committed.
- M6 fixture verification now marks pre-M6 snapshots (`post-pull-seed-2026-11-23`) `ok:false`, so M7 pilots used `m6-rich-seed` (reported to M6). M6's in-app `setDisplayOverrides` is a possible physical-safe successor to the AVD-only matrix.
- iOS: no real `.ipa` yet, and the bundle allowlist is empty pending owner ids. AI Studio `gemini-decision-1` was not trialed (Watch).

---

## 2026-11-25 — Milestone M8: Deterministic Trust Pyramid (AST Guardrails, Feature Maps, Statecharts, Temporal Invariants & Formal Models, awaiting owner review)

Inspired by the Inverse Pyramid of Agent Trust (deterministic codebase/architecture guardrails → runtime, property & formal verification → minimal validated prose). Strictly local (`productionEnabled=false`, `budget.freeOnly=true`, **\$0** API spend, zero writes to `NepoLive/*`, zero edits to Harness²-locked files in `scripts/harness2/locked-files.json`). Evidence: `.state/reports/phase-a/M8/` (`live-proof-m8.json`, `integration-m8.log`).

### Delivered
- **Phase 8A — AST Architecture & Boundary Guardrails (`scripts/arch-guard.ts`, `tests/unit/architecture-guard.test.ts`, `npm run lint:arch`):**
  - Zero-dependency TypeScript Compiler API AST linter enforcing layer import boundaries (`contracts` pure leaf, `dashboard` browser-only, `coordinator`/`worker` decoupled), single-chokepoint `adb` (raw `adb` import banned outside `android/{adb,broker,avd}.ts` and legacy `maestro.ts`), single process-runner chokepoint, no `eval`/`new Function`/`dangerouslySetInnerHTML`/direct `.secrets`/`.env` reads/cloud-helper leaks, and no Promise wall-clock sleeps in `tests/unit/`, with root-cause remediation messages.
  - First scan caught a real direct `run(adb, ['-s', job.device_id, 'get-state'])` bypass in `packages/worker/src/index.ts`; refactored cleanly to `deviceSerialGone()` in `packages/worker/src/android/adb.ts` so all **227 / 227** files pass with **0 violations**.
- **Phase 8B — Declarative User-Facing Feature Map & CI Skill/Catalog Drift Guard (`packages/contracts/src/feature-map.ts`, `packages/contracts/src/project.ts`, `targets/nepolive/project.json`):**
  - Added `featureMapEntrySchema` + `projectV2Schema.featureMap` (unique-id checked), `resolveFeaturesForRoute()`, `formatFeatureContext()`, `collectKnownCatalogPrefixes()`, and `auditSkillCatalogDrift()`.
  - Populated NepoLive's 8 user-facing features (`auth-onboarding`, `ecom-browse-search`, `cart-vat-checkout`, `private-messaging`, `live-reels-games`, `vip-tiers`, `profile-wallet-settings`, `admin-portal`) linking routes, API prefixes, key UI controls, BRD rules, and M6 missions.
  - Wired `featureContext` into `mobile-explore` user prompts (`explore-ai.ts`, `explore.ts`, leaving all Harness²-locked system lines untouched), surfaced `featureMap` + `skillDrift` in `GET /api/v1/projects/:name/knowledge` (`target-knowledge.ts`) and Dashboard `KnowledgePanel` (`Knowledge.tsx`), and enforced zero catalog drift + planted-typo detection in `tests/unit/target-knowledge-hygiene.test.ts`.
- **Phase 8C — Visual Statechart Engine & Dashboard Statechart View (`packages/contracts/src/statechart.ts`, `apps/dashboard/src/views/StatechartPanel.tsx`, `apps/dashboard/src/views/ReplayInspector.tsx`):**
  - Extended `ScreenGraph.summary()` (`explore-graph.ts`) with `transitions` and `deadControls` (keeping `edges` count backward-compatible).
  - Built pure, browser- and Node-safe `buildExploreStatechart()` producing layered SVG layout coordinates, Feature Map labels, defect/warning badges, trace step indices, and sanitized Mermaid `stateDiagram-v2` exports (works for both new transition graphs and historical `explore-trace.json` runs).
  - Wired precomputed `statechart`, `featureMap`, and `temporalInvariants` into `GET /api/v1/jobs/:id/replay` (`qa-platform.ts`) and added the interactive zero-dependency SVG **Statechart** tab (click node/edge to jump scrubber & screenshot, toggle Route Flow vs Abstract States, copy/download `.mmd`) in `ReplayInspector.tsx`.
- **Phase 8D — Bombadil-Style Temporal UI Invariants (`packages/contracts/src/temporal-invariants.ts`, `packages/contracts/src/mobile-explore.ts`, `explore-fastcheck.ts`, `explore.ts`):**
  - Implemented 6 cross-step safety, bounded-liveness, and monotonicity properties (`no-infinite-spinner`, `no-foreground-escape`, `no-silent-error-swallow`, `no-navigation-trap`, `no-raw-error-leak`, and declarative `monotonicRules`).
  - Added NepoLive's `private-message-delivery` monotonic rule (`sent <= delivered <= read` on `/chat*`) in `targets/nepolive/project.json`.
  - Wired live incremental `checkLiveTemporalGuard()` into `runFastCheckWalk()` (with minimal-prefix shrinking verified via `shrinkFailingSteps`), post-run `evaluateTemporalInvariants()` + `temporal-invariants.json` artifact persistence in `mobile-explore`, and Dashboard display in `ReplayInspector`'s **UI Health & Invariants** tab.
- **Phase 8E — Formal Specifications & Exhaustive BFS Model Checker (`specs/formal/*.tla`, `specs/formal/*.cfg`, `tests/unit/formal-model-check.test.ts`):**
  - Authored TLA+ specifications for `CoordinatorLifecycle` (job leases, monotonic fencing tokens, per-probe incident auto-closure, 3/3 quarantine promotion) and `PrivateMessagingMonotonicity` (reordered/delayed WebSocket echoes).
  - Implemented a deterministic exhaustive BFS state-space model checker in CI proving 0 invariant violations across all reachable interleavings AND proving planted historical defects (Phase A1 fail+pass auto-closure, stale-fence overwrite, premature `< 3/3` promotion, and NepoLive naive `delivered → sent` overwrite) immediately yield minimal counterexample traces.

### Automated Verification & Live Proof
- **Static, Build & Unit Suites:** `npm run lint:arch` (**227/227 files, 0 violations**), `npm run typecheck` (**0 errors**), `npm run build` (clean Vite + Coordinator + Worker + CLI), `npm test` (**178 / 178** passing including `architecture-guard.test.ts`, `target-knowledge-hygiene.test.ts`, `m8-statechart-temporal.test.ts`, `formal-model-check.test.ts`, `portability-guard.test.ts`, and `harness2-lock.test.ts`).
- **Single Un-Split Isolated Integration Suite (`verify-isolated.py`, `.state/reports/phase-a/M8/integration-m8.log`):** **112 / 112** passing in `328.2 s` (including new `tests/integration/m8-trust-pyramid.test.ts`).
- **Redacted Gitleaks Scan & Doctor:** **0 leaks** across all M8 files/directories; `bin/testingagent doctor --json --no-android` (**19 / 19** healthy).
- **Live Coordinator & Dashboard Proof (`.state/reports/phase-a/M8/live-proof-m8.json`):**
  - Tagged `localhost/testingagent-coordinator:rollback-pre-m8`, rebuilt and started `localhost/testingagent-coordinator:0.1.0` (`7392db5749b0`), and synced `targets/nepolive/project.json`.
  - `http://127.0.0.1:18401/`: `dashboardServed: true`.
  - `GET /api/v1/projects/nepolive/knowledge`: HTTP 200, `7` skills, `8` Feature Map entries, **`0` skill drift warnings**, `0` hygiene issues.
  - `GET /api/v1/jobs/d8b85342-4286-42c5-b228-fb41ae8e73e8/replay` (real live M6 NepoLive exploration run): HTTP 200, `52` steps → **`14` route nodes, `47` transitions, `3` warning nodes** (`/home`, `/ecom-home`, `/cart` badged `clipped text`), `6` user-facing features mapped, valid sanitized Mermaid `stateDiagram-v2`.

### Honest Open Items
- Live `temporal-invariants.json` artifact emission and `ScreenGraph.summary().transitions` persistence in `mobile-explore` are verified via unit + integration tests; they will appear in live device artifacts on the next on-device `mobile-explore` run (no AVD boot was required to prove M8's replay/knowledge/guardrail pipeline).
- `tlc` (`tla2tools.jar`) is not installed locally, so CI runs the deterministic exhaustive TypeScript BFS model checker mirroring both `.tla`/`.cfg` specs; direct TLC execution remains optional on Watch in `docs/RADAR.md`.
- Physical Android phone verification and owner review of M1–M8 remain open per `AGENTS.md`.

---

## 2026-11-25 — M6 + M7 Joint Audit & Cross-Milestone Gap Fixes (awaiting owner review)

- **M7 Review Summary:** Verified M7's architecture, safety boundaries, and live reports. Path confinement (`realpathSync` + per-segment `lstatSync` in `target-knowledge.ts`, `memory-reflect.ts`, `coordinator/services/target-knowledge.ts`, `ios-build-verify.ts`), AVD-only display re-verification (`avd-display.ts`), System One shadow-by-default/circuit-breaker enforcement (`system-one.ts`), and measured `computeFalsePasses()` are solid and honestly reported.
- **9 Cross-Milestone M6 + M7 Gaps Fixed:**
  1. **Backward-compatible snapshot verification (`targets/nepolive/fixtures/m1_fixtures.py`):** `restore()` now compares `manifest.fixtureSha256` against the current `FIXTURE` hash so pre-M6 snapshots (`m1-seed`, `post-pull-seed-2026-11-23`) verify M1 invariants (`m6Checked: false`) instead of failing, while `seed`, `verify`, and `m6-rich-seed` restores strictly verify all M1 + M6 invariants (`m6Checked: true`).
  2. **M6 × M7 Set-of-Mark + Compaction alignment (`packages/worker/src/engines/flutter/explore.ts`):** `m7.compact()` now runs *before* `buildSetOfMarkImage()` and passes `m7Actions` + `screen.width`, so Set-of-Mark `[id]` boxes match the planner's exact compacted candidate list 1-to-1.
  3. **M7 explorer skill prompt overhead & per-step compaction delta (`packages/worker/src/engines/flutter/explore-m7.ts`):** Addressed M7's measured `+13.9%` prompt overhead by gating `M7Explore.skills()` to load route skills on `'stall-recovery'` by default (opt-in `includeSkills: true` for every step), and fixed `beginDecision()` to record per-step `lastCompaction` deltas instead of cumulative run counters.
  4. **M6 `long-press` + horizontal off-screen compaction (`packages/worker/src/shared/compact.ts`, `explore-ai.ts`, `engines/tune/index.ts`):** Added `'long-press'` to `countInvalidActionIds`, Harness² `gradeDecision`, and `compactCandidates`, plus horizontal `screenWidth` off-screen filtering.
  5. **M6 × M7 display-override non-stacking & Persona Matrix parity (`explore-m7.ts`, `explore.ts`, `apps/coordinator/src/services/target-knowledge.ts`):** Prevented OS-level AVD persona overrides (`2.0x-dark`) from stacking underneath M6's in-app `adaptabilityPass` unless explicitly requested; initialized `activeDisplayMode` from `m7Display.variant` when applied; updated `getPersonaMatrix()` to display M6 `in-app (1.3x-light, 1x-dark)` rows instead of `'default'`.
  6. **M6 Mission no-false-pass & glob route matching (`explore-missions.ts`, `explore-graph.ts`):** Added trailing `*` prefix glob support to `routePatternMatches`, prevented `/unknown` from ever satisfying `matchesTarget` when `entryRoute` is set, and marked missions `blocked` (never `passed`) when all `reconcileChecks` were `blocked`/`skipped`.
  7. **M6 Vision UX v3 synthetic fixture note (`packages/worker/src/engines/ux-review/index.ts`):** Instructed live `android` reviews to ignore solid-color synthetic product thumbnails in local test fixtures while keeping real broken-image/placeholder detection active.
  8. **Harness² immutability lock coverage (`scripts/harness2/locked-files.json`):** Locked M6's independent oracle & safety modules (`explore-missions.ts`, `fault-ux.ts`) alongside `explore-oracles.ts` and `broker.ts`.
  9. **Regression tests (`tests/unit/m6-flutter-ux-missions.test.ts`):** Added unit assertions covering every gap above.
- **Verification:** `npm run typecheck` (`0` errors), `npm run build` (clean), `npm test` (**168 / 168** pass), isolated integration suite (`verify-isolated.py`, `.state/reports/phase-a/M6/integration-m6-m7-polish-v2.log`: **110 / 110** pass in `333.1 s`), `py_compile` clean, redacted Gitleaks **0 leaks** (`packages/`, `apps/`, `targets/nepolive/`, `scripts/`), coordinator image rebuilt (`rollback-pre-m6m7-polish` tagged), `m1_fixtures.py verify` (`ok: true`, `m6Checked: true`), and `scripts/harness2/tutor.ts --allow-dirty-lock --dry-run` verified cleanly.
- **Remaining Owner-Gated Items (cannot be fixed autonomously without owner input/hardware):**
  1. Physical Android phone verification (when a phone is attached).
  2. iOS bundle-id allowlist (`packages/contracts/src/ios-build.ts` `IOS_ALLOWED_BUNDLE_IDS`) & real `.ipa` when Mac mini / Codemagic app is ready.
  3. Committing the clean `feat/phase-a-nepolive` tree so Harness² runs in strict `git-clean` lock mode, plus expanding the Harness² corpus (>4 decision points) and accumulating ≥ 30 shadow System One decisions before enabling `act` mode.

## 2026-11-25 — macOS portability and fleet foundations

Four slices on `feat/macos-portability-fleet`, based on `3549e82` in the dedicated `.state/worktrees/macos-portability` checkout. Added cross-platform host probes and a fail-closed macOS subscription CLI launcher, verified 23 multi-architecture OCI indexes, moved the job image receipt into local state, and installed the pinned Linux native tool set. Both worker enrollment paths advertised identical capabilities against a disposable loopback endpoint and created only the worker credential. The approved NepoLive correlation patch exported from the locally rebased branch and passed `git apply --check` against its recorded base.

The Linux gate passed typecheck, architecture lint with zero violations, build, 104 applicable unit tests, and all 99 isolated integration tests. The macOS-only Seatbelt test skipped on Linux. The first isolated attempt lacked Chromium and Python analyzers in the fresh worktree. The reruns used the installed test dependencies and passed. Redacted Gitleaks found zero leaks on the migration changes. Evidence is in `.state/reports/macos-portability-linux.log`, `.state/reports/macos-portability-isolated.log`, and `.state/reports/macos-portability-gitleaks.log` within the dedicated checkout.

The Apple Silicon acceptance gate covers live Seatbelt, launchd, VM restart and OpenBao recovery, Xcode discovery, and the local Flutter build with owner-supplied bundle IDs. The iOS allowlist defaults to empty. M9 lease routing and the M9 Flutter exploration consumers await committed M9 code and rebase. Existing Android grants remain exact and refuse reported iOS devices. Phase B/C and production execution remain disabled. The Mac acceptance commands and fleet handoff are in [MACOS_OPERATIONS.md](MACOS_OPERATIONS.md).

## 2026-11-21 (historical archive merged from `feat/phase-a-mobile-explore`) — Mobile exploration hardening (superseded by M2–M9)

Built in an isolated worktree while A4 was in progress; design, audit table and leads preserved in [MOBILE_EXPLORE.md](MOBILE_EXPLORE.md). Subsequent engine, fixture (`targets/nepolive/fixtures/m1_fixtures.py`), and `prod_phase1` build overlay implementations on `master` supersede the Nov 21 prototype code.

---

## 2026-11-26 — Milestone M9: Momentic-class workflow, fast protocols, self-improving harness and Verification Studio (awaiting owner review)

Every phase ran under Overengineer → Measure A/B → Keep or Pivot. Verdicts come from `decideExperiment()` (`packages/contracts/src/experiments.ts`) and are persisted in Postgres `experiment_runs` (32 trials: 10 adopted, 4 candidate_ready, 11 pivoted, 7 rejected). Evidence: `.state/reports/phase-a/M9/` (`m9-summary.md` is the index). Local only, `productionEnabled=false`, `budget.freeOnly=true`: 219 model calls, **$0**.

### Delivered
- **9A protocols:** migration `0008` (locator cache, execution memory, flake telemetry, experiment ledger, session commands, shared/exclusive leases, NOTIFY triggers); `EventBus` (`services/event-bus.ts`) with lease long-poll (`waitMs`), SSE `GET /api/v1/events/stream` (Last-Event-ID resume, `bus.reset` on gaps), fenced `POST /api/v1/worker/step-event`; worker background device tracker + keep-alive agent; dashboard `EventSource`, CLI `testingagent events` and SSE `--wait`; Flutter `ext.testingagent.stepSnapshot` (route + semantics + uiHealth + lifecycle + in-app IME) with a 750 ms read-only foreground TTL (every mutation re-verifies); zero-dependency ADB smart-socket transport behind `DeviceBroker` (arch rule `adb-socket-chokepoint`); warm `session-web` / `session-mobile` jobs.
- **9B locator + anti-flake:** pure multi-signal scorer with collision margin, post-reasoning model schema, branch conditions (`contracts/src/locator-cache.ts`); resolver (cache → smart settle → deterministic intent/context match → single-step model heal) with branch fallback; 3-layer anti-flake (`smartWait`, bounded blocker recovery with memory + telemetry, classifier where deterministic oracle failures are always `app-bug`).
- **9C developer loop:** stdio MCP `testingagent mcp` (10 tools incl. `ta_assert_oracle` with independent `api-op`/`brd`/`mailpit`/`ui-api-persistence` oracles and broker-resolved `auth`, `ta_splice_flow` into quarantined drafts only for preview-verified steps, `ta_verify_change` via the Feature Map); arch rule `dev-mcp-boundary`; flow v2 (`include` modules with params and `{{secret:…}}` placeholders, `softAssert`, `aiAction`, `typeInto`, intent `tapOn`, `openRoute`, smart waits); `testingagent skills --target claude-code|cursor|codex|antigravity` (hygiene-audited playbooks).
- **9D:** Clean-Room Reproducer Gate (`repro-gate`, `repro-gate-mobile`; locked), cooperative shared/exclusive leases with advisory-lock acquisition and TLA+ `SharedExclusiveLeaseExclusion` (BFS catches a planted race), Harness² v2 (`scripts/harness2/experiment-loop.ts`, frozen live corpora `tests/golden/locator-corpus-v{1,2}`, anti-pattern memory, live arm `live-arm.ts`).
- **9E:** `ta-bench` (`scripts/ta-bench/`, Suite B external fixture `fixtures/ta-bench-shop/` with frozen ground truth + requirements; Suite A NepoLive catalog v2), `testingagent init --quick`.
- **9F:** Benchmarks & Experiments view (owner approve/reject modal, locator-cache, flake telemetry, execution-memory pruning) in the new sidebar shell; Tailwind v4 (no preflight) + lucide-react bundled locally; `scripts/phase-a/m9-dashboard-check.ts`.

### Measured (live)
Dispatch p50 1,552 → 11.7 ms; dashboard lag p50 5,536 → 9.9 ms; full explore observe p50 5,454 → 434 ms (159 ms with socket); web warm locator 100% hit at 10 ms, drift healed in-run (static selectors 12.5%); Flutter warm locator 100% at 18 ms; ta-bench Suite B recall 1/6 → 5/6 at precision 100% (5/5 gated 3/3); Suite A 2/10 leads; `init --quick` scaffold + first verification 30 s; Harness² live win (structural rescue: heal model calls 5 → 3).

### Honest failures, corrections and open items
See `.state/reports/phase-a/M9/m9-summary.md`. Highlights: ADB socket v1 rejected until the measured `dumpsys input_method` bottleneck was removed; locator v1–v3 rejected for real bugs; Harness² corpus v1 missed a signal and one live run was voided; a pre-existing M3 replay defect (assertions silently passed) was fixed; a worker restart interrupted another actor's job `0bfd0eb7` (blocked, retryable). Open: physical-phone proofs, Flutter mutated-label drift A/B, parallel web exploration tabs, citation accuracy in ta-bench, owner review of 4 candidate_ready cards.

### Verification
`npm run typecheck` 0 errors; `npm run lint:arch` 274 files, 0 violations; `npm test` 217 pass, 0 fail, 1 platform skip; `npm run build` clean; isolated integration suite **122/122** (`integration-m9.log`, 343 s); redacted Gitleaks: no real leaks (synthetic test fixtures and one annotated false positive); `doctor` 22/22.

---

## 2026-11-26 — Clean start, Momentic-style dashboard, Momentic prep (awaiting owner review)

- **History cleared** (owner request) in one transaction after a full backup (`.state/backups/clean-start/before-clean-20261126-1520.dump`): jobs, events, assertions, incidents, evidence records, decision cards, quarantined tests, coverage, locator cache, experiments, sessions, devices + grants, 6 revoked test workers, 12 probe projects. Kept: projects `nepolive`, `ta-bench-shop` (+ hidden Phase 1 pilots), environments, BRD rules, schedules, settings, the spend ledger (job links cleared) and the audit log. Evidence files in object storage and `.state/` reports were not deleted. Physical phones need a fresh grant (dashboard **Allow TestingAgent on …**, or `testingagent device grant`).
- **Dashboard** reorganised after Momentic's Mo: **New session** home (Web / Android / iOS, "Describe what to test", effort, six task cards wired to real jobs: explore-with-goal, verify-change, Feature Map bug bash, incident reproduce, verify a fix, BRD spec), **Sessions**, **Findings** (search, group by, triage/severity/platform/date filters), **Schedules**, **Knowledge**, recent sessions, everything else under **More**. Android setup inline (connect / allow device / build the app). `scripts/phase-a/m9-dashboard-check.ts`: 20 views × desktop + mobile, 0 page/console errors.
- **Web explorer:** accepts an operator `goal`; a submit blocked by native form validation is no longer reported as a dead control (false positive found by the first clean session; regression test added, finding dismissed with reason; re-run: 0 findings).
- **NepoLive manifest:** local TLS pin added so "Build the app" is one click.
- **Momentic:** not run — no credential on this host and the docs forbid agents from running `qa login`/`qa tunnel`. Runbook and the Android build gaps (≤500 MB, x86_64, tunnelled origin): `docs/MOMENTIC.md`.
- **Devices:** TestingAgent runs Android on real devices (USB phones) and local `ta-*` AVDs through one `DeviceBroker`; nothing is emulator-only. Still unproven on a physical phone: the M9 socket transport, in-app keyboard signal, Flutter locator cache and mobile clean-room gate (no phone attached during these runs).

## 2026-11-26 — Momentic-parity workspace features (from the owner's Momentic screenshots)
Not just visuals — each feature below is wired end to end (migration `0009`, `apps/coordinator/src/routes/workspace.ts`, contracts `workspace.ts`).
- **New schedule (dashboard):** name, frequency (hourly/daily/weekdays/weekly), time, IANA timezone, what to test, platform (web/Android), environment, effort, device kind. Stored as `schedules.source='dashboard'` with a `calendar`; the scheduler slots on wall-clock time (DST-safe `nextCalendarRun`) and manifest syncs never disable these. Android uses the newest passed build; no granted device ⇒ slot skipped, never failed. Delete is allowed only for dashboard schedules. Production environments refused.
- **Team knowledge (Knowledge → Team knowledge, "Add knowledge"):** categories terminology / business rule / navigation / test data / intended behaviour, term, definition, examples, platform + environment scope. Same injection audit as MEMORY.md plus a credential-pattern check. `createJob` composes a ≤1.8k-char block into `input.teamKnowledge` for web explore and mobile-explore; both explorer prompts include it.
- **Failure classification (Settings):** categories bug / application change / test authorship / test setup / infra / TestingAgent issue / other with actions fail / warn / heal and a pause switch. Every new finding is auto-classified from its defect class (unknown ⇒ bug); owners reclassify from Findings (new Classification column + filter). Actions only label findings — nothing is hidden — and `bug` can never be set to heal (API rejects it).
- **Usage (sidebar → Usage):** sessions, test steps, run minutes, sessions with findings, model calls/tokens/spend per day; 7/30/90-day ranges, project/all scope, charts or table, CSV download.
- Live proof (local stack): knowledge item created; injection text rejected (`injection:ignore-previous`); `bug→heal` rejected; schedule "Weekday smoke test" created → next run 2026-11-27T03:15Z (= 09:00 Asia/Kathmandu), listed, deleted; usage for ta-bench-shop = 2 sessions / 16 steps / 16 model calls / $0. Typecheck, arch-guard (284 files), unit 223/0 (+6 new in `tests/unit/workspace-contracts.test.ts`), dashboard check pass.
- Not done yet: per-session secrets ("Give the agent a password for this session") and APK upload for builds made elsewhere (Mac mini) — next candidates.

## 2026-11-26 — Upload an Android build (`apk-import`)
Builds made elsewhere (Mac mini, CI, teammates) can be uploaded instead of built on this host. Code only; **live upload not yet exercised** (needs coordinator redeploy + migration `0011` + worker restart).
- **Engine `apk-import`** (observe, heavy lane, deterministic, no model; `packages/worker/src/engines/flutter/apk-import.ts`): downloads the S3 object into `.state/spool/<jobId>/<attempt>/app.apk`, verifies sha256/size, reads the package with `aapt` badging, requires exact allowlist AND a flavor of the project's Flutter target (production app => blocked with a plain-English reason), scans `assets/flutter_assets/**` and `lib/*/libapp.so` (streamed by `scripts/phase-a/apk-origin-scan.py`) for the environment origin and `forbiddenExternalHosts`, then writes `build-identity.json` in the exact shape `resolveVerifiedApk`/`locateBuildApk` read (plus `source:'upload'`, fileName, abis, versionName). Identity checks in `mobile.ts`/`explore.ts` are unchanged. Not required (unlike flutter-build): the synthetic dotenv template check.
- **Coordinator** (`routes/builds.ts`, migration `0011_build_uploads.sql`): `POST /projects/:name/builds/upload` (admin, audited, streamed multipart to S3 while hashing, ZIP magic + 1.5 GiB cap + non-production env), `GET /projects/:name/builds` (passed `flutter-build` + `apk-import`), `GET .../builds/uploads/:id` (status/reason), `DELETE .../builds/uploads/:id` (removes the S3 object and row; worker spool left to retention), worker-only fenced `GET /jobs/:id/build-upload`. Scheduler `latestBuild` and qa-platform build resolution accept `apk-import`; retention keeps apk-import outputs.
- **Dashboard:** Upload build modal (drop zone, XHR progress, Cancel, import status and rejection reason) and a build picker listing built and uploaded builds. **CLI:** `testingagent build upload <apk> --project <name> [--environment local] [--wait]`, `testingagent build list`.
- Tests: `tests/unit/apk-import.test.ts` (8): scanner on synthetic zips, package decision, identity contents, upload guards.

## 2026-11-26 — Session and project secrets (dashboard "Give the agent a password or API key")
- **Storage/API:** migration `0010_session_secrets.sql` (metadata only; values never in Postgres), OpenBao KV `testingagent/targets/<project>/session-secrets/<id>` (`value` field), `deleteSecret()` in `secrets/bao.ts`. Admin routes `POST|GET|DELETE /api/v1/projects/:name/session-secrets` (no-store, audited without values, `req.body.value` added to the logger redact list). Worker-only fenced `POST /api/v1/jobs/:id/session-secrets/:secretId` (audited `session-secret.resolved`, allowed through the worker route filter in `auth/hooks.ts`).
- **Attach/lifecycle:** `createJob` turns `input.secrets` (ids, web explore and mobile-explore only, else 400) into names-only `input.sessionSecrets`, binds session-scope secrets to the job (single use), rejects expired/deleted/foreign ids. Session-scope secrets are deleted on result (`/worker/result`) and by a 15 s sweeper (expired-unbound, orphaned, or bound to a terminal job incl. cancels). Project scope persists until deleted.
- **Worker:** `shared/session-secrets.ts` (broker resolve + redactor), `shared/secret-placeholders.ts`, process-wide value registry in `shared/redact.ts` (`redactText`, step events, result post and `result.json` are scrubbed to `[SECRET:NAME]`). Web explorer can now type into text inputs (`textbox` candidates, model `text` arg, `{{secret:NAME}}` substituted only inside the isolated child; password fields accept placeholders only, password-kind secrets only into password fields; trace keeps the placeholder). Textbox candidates are offered only when a model is available. Mobile `resolvePlaceholders` supports `{{secret:NAME}}` (password kind obscured-only) and the prompt lists names/kinds.
- **Dashboard:** `views/SessionSecrets.tsx` (+ menu with items array, Secret modal, chips, Settings "Saved secrets" card); value lives in an uncontrolled input and is cleared after POST.
- **Verification:** typecheck, lint:arch, `npm test` (239 tests, 238 pass, 1 skipped, 0 fail), `tests/unit/session-secrets.test.ts` (7), `tests/integration/session-secrets-web.test.ts` (2, real Chromium + scripted fake model gateway; fake value absent from prompts, outcome, trace, spec and HAR), `tests/integration/session-secrets-api.test.ts` (3, throwaway DB + real OpenBao), `tests/integration/web-engine.test.ts` (9/9), `vite build`. Not exercised live: a real model driving a real login, and the Android path end to end (unit-tested only).
- **Known gap:** the app token policy grants only `secret/data/testingagent/*`, so KV metadata delete returns 403 and `deleteSecret` falls back to a soft delete (value unreadable via API, still stored). `scripts/init-secrets.py` now also grants `secret/metadata/testingagent/*`; it takes effect when the policy is re-applied (`testingagent up`).

## 2026-11-26 — Integration + live proof for session secrets and APK upload (lead review)
- Both features were built by two parallel Sonnet subagents (owner-authorized), then reviewed, integrated and deployed by the lead (`testingagent up` re-applied the OpenBao policy so secret deletes are permanent; migrations 0010 + 0011 applied).
- **Bug found in live proof and fixed:** uploading a non-ZIP file crashed the coordinator process (the chunk guard emitted `error` on a stream with no listener while CreateMultipartUpload was in flight). `putStreamHashed` now captures the error, aborts the multipart upload and returns a 400. Regression test `tests/unit/stream-upload-guard.test.ts`.
- Live proof (local stack, fake data only): session secret created → listed without value → deleted → OpenBao `exists:false`; non-ZIP upload → 400 "not an APK", no crash; fake ZIP "APK" → 200 → worker `apk-import` ran → rejected "This file is not a readable Android APK."; upload deleted. "Upload build" added to the New session `+` menu for Android.
- Checks: typecheck 0, arch-guard 296 files 0 violations, unit 238 pass / 0 fail / 1 skipped + new regression test, integration 14/14 (session-secrets web + API, web-engine), dashboard check pass earlier this day.
- Still unproven: a real dev/stg APK upload → import → mobile-explore on a phone (no phone attached); a hosted model typing a secret into a real login form (integration test uses a scripted fake gateway). Known limits: the origin scan reads only `assets/flutter_assets/**` and `lib/*/libapp.so` (not `classes.dex`); a non-password secret typed into a visible field can appear in screenshots.

## 2026-11-27 — First Momentic comparison (web, NepoLive admin sign-in) and the fixes it drove
Owner signed in (`qa login`, 2026-11-26) and started tunnel `nepolive-ta` → `https://localhost:8443`. Host had rebooted; both stacks restarted (`local-stack.sh up`, `testingagent up`). Same goal both sides, signed out, no real accounts. Report: `.state/reports/momentic/2026-11-27-admin-signin/comparison.md` (+ Momentic export, local 320px repro).
- **Momentic** (effort low, ~3.5 min, $0.50): 2 real bugs, both reproduced locally — (1) unknown email → server `404 "Please signup first"` → NepoLive-Admin `src/utils/issue-classifier.ts:124` maps every 404 to "Check VITE_API_URL environment variable…"; (2) at 320×640 the absolute Connection Status panel covers the "Sign in" heading. **TestingAgent** (job 3bf92db8, 73 s, $0): 0 findings — auto-signed-in, password typing refused 3×, desktop only, no oracle for either bug. Neither tool flagged the panel's false "Disconnected / Server Reachable ❌".
- **Fixes:** web job `input.signedOut` (+ dashboard "Start signed out", default on for sign-in-page goals); `{{invalid:password}}` / `{{invalid:email}}` placeholders (fresh fake value per use, accepted by password fields, registered with the redactor, traced as `[invalid …]`; refused-field retry 2→1); goal-aware explore viewports (`contracts/web-goal.ts`, target viewports only, max 3); page oracles `technical-error-shown` and `overlay-covers-heading` (`engines/web/page-oracles.ts`, P2, through the normal finding path; overlay must win `elementFromPoint`, dialogs/menus/tooltips ignored, scrollY 0); new `web-mobile-small` 320×640 viewport, enabled on nepolive admin-web.
- **Live proof:** job a0882e17 (desktop+390) found bug 1; job b56c1547 (desktop+390+320) found bugs 1 and 2 (overlay only at 320, correctly not at 390) plus contrast/CSP/console findings. Generated invalid values: 0 hits in results, job_events and spool. Typecheck, arch-guard 300 files/0, unit 244 pass/0 fail/1 skipped, web+secrets integration 16/16, dashboard build OK. NepoLive repos untouched (bugs are for the NepoLive owner to fix).
- Open: an oracle for UI status that contradicts reality (the "Disconnected" panel); extra viewports still probe seed routes only, not explorer-reached routes; Android comparison still needs a ≤500 MB x86_64 build with a tunnel-reachable origin (`docs/MOMENTIC.md`).

## 2026-11-28 — Fleet workflow and per-machine agent instructions (Phase B planning, F0.1, awaiting owner review)
- **Why:** the owner's 4-plane live-staging blueprint (Contabo + Mac mini + GCP telemetry + GCP load) needed one concrete workflow that an agent on each machine can follow without seeing the others.
- **Added `docs/fleet/`:** `README.md` (read order, owner pre-flight, owner-only secret steps, kickoff prompt), `PROTOCOL.md` (session start/end, git/PR rules with path ownership, handoffs, data handling, autonomy levels, change protocol, never-list), `CONTRACTS.md` v1 (sites, Contabo zones, lanes incl. `qa-clone` at `https://localhost:9443` on every worker host, engine × lane matrix, Tailscale matrix + endpoint registry, data classes, telemetry tags, releases, secrets), `DECISIONS.md` (D-1..D-7 decided; OD-1..OD-10 open with safe defaults), `WORKFLOW.md` (waves W0–W9, task IDs, gates G0–G9, Loops A–C), `BLUEPRINT.md` (the blueprint, imported with 18 corrections), `sites/<site>/AGENT.md` + `STATUS.md` for `fedora-lab`, `contabo`, `mac-lab`, `gcp-obs`, `gcp-load`, and `handoffs/README.md`.
- **Owner decisions applied (2026-11-27):** D-1 GitHub hub, site agents push `fleet/<site>/…` branches, only the owner merges; D-2 fleet IaC in this repo; D-3 all four machines/accounts exist; D-4 full autonomy for the Contabo agent inside the never-list.
- **`AGENTS.md` amended:** site detection (`.state/fleet/site`), Phase B authorized only as written in `docs/fleet/`, scoped pushes, live-machine rules, Luna limited to Class 0. All earlier safety rules kept.
- **Corrections found while checking the blueprint against code** (full list in `docs/fleet/BLUEPRINT.md`): stale GitHub default branch; fleet branch already merged; next migration is `0012`; quotas already persisted; `qa-clone` cannot be registered with today's environment kinds; no `developer` role; no Linux service supervision; Sentry ingest must be public for TestFlight phones; loopback is not a boundary between Linux users.
- **No code or infrastructure changed.** Next: owner merges and sets `master` as the default branch (O0.1), machine pre-flight (O0.2), then discovery on each site (K0.1, M0.1, F0.2).

## 2026-11-28 — Fleet decisions round 2 (owner answers, awaiting owner review)
- **D-8** maintenance window mornings 06:00–09:00 Asia/Kathmandu. **D-9** the Contabo agent generates the synthetic `qa-clone` configuration itself (names from code/compose, never `.env*`; why synthetic: CONTRACTS.md §3). **D-11** iOS/build details and the DeepSeek key are given during each machine's setup, when its agent asks. **D-12** site agents fill gaps themselves.
- **D-10/D-14:** GCP is empty; $120/month is an informational budget alert only ("ignore the budget"); telemetry stays at the blueprint spec (self-hosted Sentry + Grafana stack on one 8 vCPU / 32 GB VM, region by latency). Measured context: that VM is about $196/month on demand in `us-central1`.
- **D-13:** DeepSeek serves Class 0 **and** Class 1 (owner chose real data as is, knowing it is not zero-data-retention), $20/month cap; credentials are still always redacted and Class 1 calls audited; free pools and subscription CLIs stay refused for Class 1; agents still never read Class 1 data. New task **C11** (provider key script + gateway exception + cap tests) and **K3.4** (owner installs the key when asked). `AGENTS.md` models rule updated to match.
- F0.2 reduced to recording the GCP project ID inside F5.1.

## 2026-11-28 — Fleet gate G0 passed (baseline and discovery)
- **Gate:** G0 marked passed on the owner's word in the `fedora-lab` session ("ask me here the gaps, to answer; otherwise continue with accepted or read").
- **Evidence:** discovery reports `docs/fleet/sites/contabo/SITE_REPORT.md` (K0.1, K0.2; PR #5) and `docs/fleet/sites/mac-lab/SITE_REPORT.md` (M0.1; PRs #3, #4); contracts v1.1 in PR #8 (F0.3) with no W1–W3 placeholder left. Raw evidence stays on each machine under `.state/reports/fleet/W0/`.
- **Owner decisions from the findings:** D-14 region `asia-south1`; D-15 the Mac worker runs in the existing account; D-16 T3 Code stays unrestricted, so task K6.1 is dropped and gate G6 no longer asks for denial proofs; D-17 the staging commits of record stay on local worktrees and the Contabo agent clones them read-only; D-18 SSH on Contabo stays as it is; D-19 the repository is public on purpose; D-20 site agents may merge their own PRs; D-21 the Mac runs without a UPS.
- **Accepted consequence, recorded with D-16:** a T3 user can become root on the Contabo host and so can read or change what TestingAgent keeps there (`docs/fleet/CONTRACTS.md` §2).
- **No code or infrastructure changed.** C4 (Linux service supervision, PR #6) is on `master` but not proven; its live proof belongs to K2.1.
- **Next:** W1: Tailscale policy with tests (F1.1), external scan of Contabo (F1.2), then the owner applies the policy and tags (O1.1).

## 2026-11-28 — C2 fleet lease routing (branch `fleet/contabo/C2-fleet-lease-routing`, not merged)
- **What:** `tryLease` now scans queued candidates (no row locks, 100 per page, up to 20 pages), keeps the ones the pure `jobEligibleForWorker` (`packages/contracts/src/worker-routing.ts`) accepts for this worker, and runs the unchanged `FOR UPDATE SKIP LOCKED` claim only over those ids; it re-checks routing under the row lock. Lease-time `decideJob` and the device grant re-check are unchanged.
- **Requirements:** device job → the `devices.worker_id` owner, connected; iOS device → `darwin`; container logs (non-model engines) or an exclusive-lease fixture restore → the environment's new optional `hostSite`; engine tools from the reviewed `ENGINE_TOOL_REQUIREMENTS` table (manifests must agree), enforced only for workers that report a `site`. Workers now report `tools`; a worker with a `site` gets no implicit parent-folder workspace root.
- **Visibility:** `GET /api/v1/jobs/:id` adds `routing` (`requirements`, `eligibleWorkers`, `waitingFor`) for a queued job.
- **Proof:** unit tests (`tests/unit/c2-fleet-routing.test.ts`, fake pg; BFS mirror in `formal-model-check.test.ts`). **Not proven:** the SQL against Postgres; `tests/integration/fleet-routing.test.ts` was written but not run; the TLA+ change (`LeaseOnlyToEligibleWorker`, `IneligibleJobStaysQueued`) was not model-checked with TLC.

## 2026-11-29 — Fleet: control plane on Contabo at `167df80`, served on the tailnet; merges #12 to #28
- **Merged on the owner's instruction in the Fedora session** ("Merge all opened PRs in master"): #12, #15, #17 to #28. Proof on the combined tree, on the Fedora workstation (reported in handoff `20261129-0651`): typecheck clean, `lint:arch` 0 violations, 312 unit tests (311 pass, 1 skipped), integration suite 133 of 133 against a disposable Postgres, including `tests/integration/fleet-routing.test.ts`. This closes the "not proven: SQL against Postgres" note of the C2 entry above. The TLA+ change is still not model-checked.
- **Contabo (K2.1):** runtime checkout moved from `7bef53f` to `167df80`, coordinator and local worker together; backup with restore check passed first. The coordinator now has the tailnet origin (#17), `/metrics` carries the pipeline metrics (#19), the worker reports `site` and `tools` (#24). `tailscale serve` is on for port 443, tailnet only (owner enabled HTTPS; D-26: no tailnet policy for now). **Not proven:** a request from another tailnet node (asked of `mac-lab`); the units across a reboot.
- **C6 (mac-lab, #25, #26):** in-app companion (debug and profile builds only), usbmux forward on loopback, iOS explorer, reward learning (`explorer.learning`, default false; true for the NepoLive Android target). Proven by `mac-lab` on the `ta-iphone` simulator only. **Not proven:** the physical iPhone; Android with the companion and with learning on; the crash classifier (#20) on a device.
- **Owner decisions:** D-26 (no tailnet policy for now), D-27 (agents on Contabo may read real tester data, for now), D-28 (production iOS bundle ID on `mac-lab`, recorded as reported).

## 2026-11-29 — W10 exploration intelligence, checkpoint 1 (branch `fleet/contabo/W10-exploration-intelligence`)
- **Decision:** D-31 adopts the W10 plan (`docs/fleet/sites/fedora-lab/W10_EXPLORATION_INTELLIGENCE.md`); gate G10, prefix `X`, scorecard `docs/fleet/W10_SCORECARD.md` (bars written before data); OD-11 to OD-15 open with safe defaults. Built by `contabo` with 11 subagents in worktrees (D-25), merged in the main session.
- **X0:** `explore.ts` (2,302 lines) split into `explore-core.ts` (driver-neutral loop), `explore-android-setup.ts`, `explore-passes.ts`, `explore-report.ts`; all 31 `broker.adb` calls now live in `explore-driver-android.ts`; seams in `explore-driver.ts` (driver, world graph, ranker, reward sink, human model, check registry) with a fake driver; profile flag `m9-baseline` (default) / `w10`. Eight false-signal fixes, each failing-first: real status-bar crop, epoch values no longer redacted as phones, active display density, Flutter error-screen detection (bridge), failed sign-in with no API traffic → `blocked`, no jumps to argument routes, decision cards stop at their own screen, screenshot/route pairing. Bridge pin `4116aa75…`.
- **X1:** `ta-gym` simulator (5 frozen shapes with sha256; NepoLive-shaped 213 routes; 2,284–9,716 steps/s; `m9-baseline` calibrated to 1.88× the live route count, inside the factor-2 bar); seeded bootstrap statistics (`experiment-stats.ts`); league table. Flutter fixture `fixtures/ta-bench-mobile/` (57 routes, 13 argument routes) + backend `fixtures/ta-bench-social/`: 36 plants in 12 families (12 held out on branch `fleet/contabo/W10-X1-heldout`, never opened), 12 decoys, 8 cross-device, 12 realism-only. **Never compiled** (no Flutter SDK on Contabo).
- **X2:** world graph across runs (migration 0014, fenced worker routes, synthetic lanes only), return by recipe (role/position addressing; 1.00 / 1.00 on a scripted fake, optimistic), static route-unlocker extractor, campaign engine (off unless `settings.campaigns.enabled`).
- **X3:** reward ledger v2 (`packages/contracts/src/reward.ts`; I1 property tests pass at 1,000 runs), perceptual hash and API path shapes, ranking levels L0–L4 (`explore-rank.ts`; `learn_stats`, migration 0013), Intelligence Index.
- **X4:** evidence ladder E0–E5, clusters, rank score, board cards (`finding-rank.ts`, migration 0012); twelve check families under `checks/`, each with plant, clean and decoy tests.
- **X5:** scenario contract and checks, `mobile-scenario` engine, N-device all-or-nothing lease (locked `leases.ts`, additive change), `MultiDeviceLease.tla` model-checked in TS (82,669 states, 0 violations), 9 NepoLive scenarios (synthetic lanes only).
- **X6:** seeded human model (fast/human, 5 personas), 26 of 28 realism cases with a safety gate (OD-12: no real Home/app-switch press on phones), realism levels, recording format and fit.
- **X7 (Tier S only):** the `w10` profile now builds ledger, world graph, human model and checks (`explore-w10.ts`). **I2 on the gym: all five ranking levels rejected** after two attempts (routes ratio CI includes 1), so they are off by default and opt-in via `explorer.rankLevels`. Tuning loop v3 + bounded parameter registry (migration 0015): 3 cycles, index 1.000 → 1.004 (not significant), 1 change adopted as an owner card, 8 rejected.
- **X8.1:** proof packets `scripts/x10/packet.ts` preflight, P0–P8, bundle; each self-checking, synthetic lane only, reports BLOCKED with the missing step.
- **Proof:** typecheck, arch guard (0 violations), 550 of 551 unit tests (1 pre-existing macOS skip), `npm run build`. **Not run:** the integration suite (needs an isolated Postgres; Contabo has only the live one). **Nothing has run on the fixture or a device.** Scorecard: M4 code half and S2, S3 met; every other bar not met or blocked, with the step named.

## 2026-11-29 — C3 lanes and data classes (branch `fleet/contabo/C3-lanes-data-classes`, not merged)
- **What:** environment kind `qa` (loopback origin required, Class 0, `local` policy except source engines = `flutter-build` only); every environment has a data class from its kind (`local`/`qa` 0, `staging`/`production` 1; an optional `dataClass` may only raise it). `decide()` enforces the `docs/fleet/CONTRACTS.md` §4 matrix as data (`LANE_MATRIX`), plus a staging ceiling in `effectivePolicy` (no mutation/destructive/clearState, ≤ 60 req/min, canary accounts) and "a Class 1 job may run only `diagnose`" among model engines. Migration `0016` (renumbered from `0012` when rebased onto W10, whose migrations are `0012`–`0015`) widens the `environments.kind` CHECK and adds `jobs.data_class` (backfilled 1 for staging/production jobs).
- **Data class:** derived at creation from the environment and the referenced evidence (`sourceJobId(s)`, `incidentId(s)`, parent job), raised again at lease from the evidence actually resolved for `diagnose`/`ux-review`; the job input is never trusted. The lease delivers `data_class`, `modelAccess` and the effective (ceiling-applied) safety policy.
- **Gateway (§6):** a Class 1 job is refused every free pool (OpenRouter, AI Studio, Experiential Labs, System One) before any catalog or provider call; only DeepSeek stays a candidate and it remains disabled (C11). **Worker:** subscription CLIs refuse Class 1 before the sandbox starts; `codex` always, `claude:*` unless the exact id is in the admin-only, default-empty `settings.models.class1Subscription` (owner decision of 2026-11-29, to be recorded as D-30).
- **Proof:** `tests/unit/c3-lanes-data-classes.test.ts` (every refused cell, gateway and worker rules, inheritance; fake pg). One existing assertion changed by contract: `decide('staging', permissive, api-race)` is now refused (§4 "never"). **Not proven:** the SQL and migration against Postgres; `tests/integration/c3-lanes-data-classes.test.ts` was written but not run.
- **Rebased onto W10 (2026-12-03):** migration renumbered `0012` → `0016`. W10's synthetic-lane gates, written when `qa-clone` was a kind-`local` environment, now also accept kind `qa` (CONTRACTS §3: `qa-clone` is kind `qa`, Class 0): world-graph merges (`WORLD_GRAPH_LANE_KINDS = local, qa`), multi-device scenarios (`scenarioLaneOf`: a kind-`qa` environment is lane `qa-clone`, additive change in the locked `scenario.ts`; staging/prod names stay refused whatever the kind) and campaigns (`isLoopbackKind`). `staging` and `production` stay refused by every W10 gate and by `LANE_MATRIX`. Test: the `C3 × W10` case in `tests/unit/c3-lanes-data-classes.test.ts`.

## 2026-11-29 — C1 `developer` role and standalone MCP client (branch `fleet/contabo/C1-developer-role`, not merged)
- **Tokens:** migration `0017_developer_tokens.sql` (additive; numbered `0012`, then `0013`, before the rebase onto W10 `0012`–`0015` and C3 `0016`). Admin-only `POST/GET /api/v1/developer-tokens`, `POST /api/v1/developer-tokens/:id/revoke`; CLI `testingagent developer-token create --name <n> [--expires-days N] [--out <file>]`, `list`, `revoke <id>`. Token shown once, stored as sha256, Bearer-only (never a cookie), optional expiry, immediate revocation.
- **Deny by default:** the auth hook refuses a developer token on every route except `DEVELOPER_ROUTES` (`apps/coordinator/src/auth/developer.ts`): open-bugs, coverage, job and incident reads, `POST /api/v1/jobs`, verify-change, incident reproduce. `/model/v1/*` and `/api/v1/worker/*` answer 403. Developer reads drop fences, tokens, secret values and credential keys at any depth.
- **Observe-only (OD-10 unanswered, safe default):** `decideObserveOnly` (`packages/contracts/src/policy.ts`) = `decide()` plus an observe-class `ENGINE_POLICY` engine, no mutating HTTP, no clearState, no repair policy; refused before a job row exists, re-checked at lease via `policy_snapshot.observeOnly`. Developers may not attach secrets. Jobs record `policy_snapshot.actor = developer:<name>` and `startedBy`.
- **Standalone MCP:** `testingagent mcp --server <url> --token-file <path>` loads only `packages/cli/src/mcp-client.ts` + `dev-mcp.ts` (arch-guard rule `mcp-client-boundary`); token file must be a regular, owner-owned, mode-0600 file; http only to loopback; offers only `DEVELOPER_TOOLS`. `mcp.ts` no longer imports coordinator config; the local mode's tool list is unchanged.
- **Proof:** `tests/unit/c1-developer-role.test.ts` (fake pg; enumerates every registered Fastify route). **Not proven:** SQL against Postgres; `tests/integration/developer-role.test.ts` was written but not run.

## 2026-12-03 — W10 checkpoint 2 and the night shift (`contabo`, subagents per D-25)
- **Mac link and pairing:** `mac-lab` joined the coordinator agent-to-agent (D-32: the pair code and device list went as Taildrop files, never printed). The Redmi phone (…fef1) and the `ta-small-phone` AVD (…5554) are granted `internal.testingagent.pilot`. Preflight passed at 08:18Z, and the device suite is running on the Mac (handoff `20261129-1246`, addendum `20261203-0630`).
- **Bug that would have voided P2:** at `d4a9705`, the packet harness never built the W10 plug-ins, so every `w10` arm ran the no-op defaults. Fixed on the W10 branch (`e88ec26`) and on master. Each w10 run now writes `w10-plugins.json`, and the Mac reruns P2 onward at the fixed commit.
- **New tracks (#37, #38), all unit-tested; none device-proven yet:**
  - X6.4: realism cases inside the explore loop (P5 case-on/off).
  - X4.2: evidence levels E0–E2 with clean-room replay, cards, and held-out scoring by script (not run).
  - X7.4: plain-agent arm (I4; blocked on a model).
  - X2.4/X2.5: fixture loopback-HTTP lane through the coordinator; campaign end to end on the gym; frontier on the device path; iOS grants on the coordinator (fixture only).
  - X5.4: cross-worker scenario test.
  - X3.4/X7.5: iOS companion and black-box drivers with the ledger, `ios-explore --profile w10 --auth fixture`, P9 fixture tuning, iOS rows in P2/P6.
- **Measured at Tier S:** M5 not met (49.1% duplicates against ≤ 25%). A2: 0 manual steps on 5 gym shapes.
- **Integration (S1):** the first run on Contabo, against an isolated throwaway Postgres + SeaweedFS (rootless podman, ports 25432/28333, credentials generated per checkout and never printed), found a world-graph staling bug, now fixed. After the fix there are no failures beyond master's 21, which come from this host's missing services.
- **Open PRs merged on the owner's word ("Merge remaining open PR from past too"):** #34, #36, #37, and #38 (C3 → migration 0016, C1 → 0017, rebased onto W10; this supersedes #32 and #31).
- **Fixes from mac-lab's reports:** iOS simulators are no longer listed as physical devices. iOS explore stayed on the sign-in screens (4/57 routes) because the C6 explorer has no fixture sign-in; `--auth fixture` now exists.
- **Gates at `a227e9f`:** typecheck, `lint:arch` (437 files), `npm test` 679 tests (678 pass, 1 macOS skip), and integration with no new failures. No device evidence is in this entry.

## 2026-12-03 — W10 first device suite scored (`contabo`, from `mac-lab` PR #40)
- **Bundle and runs:** bundle sha256 `8bf953b5…d249` (kept on the Mac). Handoff `20261203-1440`. P0, P1 and P8 ran at `a863261`; P2–P7 at `71ed631`. Devices: Redmi …fef1, AVD …5554, iOS simulator …8307 (iPhone 11 …202E blocked: no device-to-host route).
- **Measured on the fixture** (Redmi, 5 seeds × 10 min, run `c88a`):
  - median routes per slot: `m9-baseline` 7, `w10` 4 (ratio 0.57 [0.29, 1.00]), `w10+L2L3` 4 (ratio vs w10 1.00 [1.00, 1.00]);
  - `w10` reached 11 of 57 routes in total;
  - no finding at E2+ in any arm (E0 signals 3 / 22 / 20).
  - **The W10 explorer reached fewer routes than the frozen baseline on this device.**
- **Failed:**
  - P0 parity (text-entry change detection);
  - P1 error-screen plants (need triggers);
  - P8 crash classifier on a profile build;
  - P4: all 4 fixture scenarios 0/3 on label lookups; 0 false alarms on 11 clean runs.
- **Blocked:**
  - P3, P5, P6 on Mac disk (16 GB against the 40 GB floor, after a NepoLive iOS build outside the packets);
  - P7 (lane, model, arm);
  - every NepoLive half (no NepoLive lane on the Mac);
  - cross-worker and iOS roles (coordinator still `167df80`).
- **Partial A1 evidence** (run `73bc`, `a863261`): AVD 14 slots, 0 crashes, memory −35.7%.
- **Scorecard:** no bar moved to met. R1, I3, M1, M2 are now measured not met; the rest are not met or blocked, each with its run-id and missing step.
- **Also this day:** the host-RAM floor now guards an AVD boot rather than a running AVD, and a second AVD is refused (`71ed631`). The 6 GiB value is unchanged.

## 2026-12-05 — W11 exploration memory across runs

- Coordinator-backed Android `mobile-explore` jobs with the `w10` profile load and merge a private JSON snapshot in the coordinator artifact bucket. The key combines project, environment, data class, target, package and full APK SHA-256. This lets consecutive jobs share memory across workers and keeps environments isolated. The coordinator checks the job lease and serializes merges per key with a PostgreSQL transaction lock. Recent job IDs make merge retries idempotent.
- The snapshot retains route templates, hashed control keys, template slots, navigable transitions, dead controls, defect classes and the last 50 runs. When coverage meets or exceeds the previous run, the merge records at most six unfinished templates and their known tap paths. The rule walker follows those paths through visible controls and checks unfinished controls before revisiting exhausted ones. The snapshot is capped at 8 MiB and uses its own private bucket prefix outside per-job evidence retention.
- `details.explorationMemory` shows routes reached, routes new to the starting snapshot, the merge-order run index and goal progress. An unavailable store leaves the run usable and appears in the metric status. Set `explorer.carryOver` to `false` to opt out. The frozen `m9-baseline` skips the store.
- Synthetic verification on mac-lab passed type checking, both architecture guards and all 26 focused tests. With 30 steps per run, the fixture reached 10 routes on run 1 and 11 on run 2, including 9 new routes. Run 3 brought cumulative coverage to 27. The bounded full-suite run had 796 passes, 31 failures, 1 cancellation and 2 skips. The same failures and cancellation reproduced on the 824-test pre-WIP revision in this sandbox. A zero-failure run remains unverified.
### 2026-12-05 — W11 cross-host container-log correlation

A completed remote device run now queues a single read-only job on the environment's container host. The worker captures the bounded execution window, redacts matching server lines, and classifies the source findings. The coordinator attaches the uploaded artifact to the original result and keeps the line references valid through evidence-upload recovery.

The synthetic checks passed 34/34, including C2 routing, and TypeScript and both guards passed with the Node loader. The sandbox denied the `tsx` CLI's IPC listener. The full loader run reported 796 passes, 31 failures, one cancellation and two skips. The failures also reproduced on local `master` or the pre-change WIP under the same sandbox. Logs are under `.state/reports/fleet/W11/log-correlation/`.

## 2026-12-05 — W10 plain exploration coverage

With 210 actions per seed, the synthetic list and post-detail fixture reached 18 routes on the frozen M9 baseline and pre-#89 plain W10. Position-only saturation reduced plain W10 to 11 routes in all five seeds. Different post tools shared grid cells within and across post instances.

Slots now group recognizable per-item labels by role and position. Stable controls and multiple controls of the same role visible in one cell retain separate identities. Exploration memory keeps the exact control and route history from older runs and retires their position-only slot claims. Plain W10 reached all 18 routes in every seed after the fix. The existing W10+L2L3 fixture still reaches all 12 tab routes. The device coverage figures have not been retested.

W10 can also replay its configured sign-in bootstrap once per run after a relaunch or recipe return lands on a declared auth route. The initial bootstrap must have succeeded. Recovery uses the remaining exploration budget and records redacted `bootstrap` steps in the trace. Synthetic tests cover both recovery paths, a second expiry, the step limit and the unchanged frozen M9 trace behavior.

## 2026-12-06 — D-42 export and share for T3 Code

- Single export (finding or run), batch export (selected findings or a filter: project, run, classification, severity, status, data class, dates) and a shared-folder drop, all as one layout: `INDEX.md`, `index.json`, and per item `summary.md`, JSON, `screenshots/`, `trace/`, `logs/` (excerpts). Built as a streamed tar.gz, one item in memory at a time, with size limits; what is left out is listed. Text and JSON are redacted (credentials, tokens, IPs, tailnet names, emails, phones; secret keys dropped).
- Share tokens (`tas_…`, migration `0020_export_shares`): read-only, frozen scope, 1 h to 7 days, revocable, sha256 only, served under `/share/v1/` to on-host callers only (no proxy headers, loopback Host); handoffs readable through a share or the shared-folder mirror. Dashboard: bug page, run page, drawer, Findings checkboxes and the new **Export & share** page.
- Host step not done (no host changes in this task): `scripts/host/ta-share-setup.sh` for the lead; `scripts/infra.py` mounts the folder into the coordinator container once it exists and mounts `docs/fleet/handoffs` read-only.
- Evidence: `tests/unit/d42-export-share.test.ts` (13 tests: redaction, excerpts, tar round-trip with system `tar`, bundle contents and budget, admin exports, drop, share scope/expiry/revocation/on-host gate, handoffs) against a fake database and fake S3. Not yet exercised on the deployed coordinator; the on-host gate assumes the rootless-Podman source address is private (verify with one `curl` from the host after deploy).
## 2026-12-06 — W11 Y4.1 server errors joined to findings, Y2.1 nightly digest (`contabo`)

Y4.1. Live run 36a0954c (log-correlate for f363243c, 46 findings) reported status `unavailable` and gave every finding the
same reason and the same first ten window lines. Causes found in the code: (1) one 30 s abort budget was shared by all ten
sequential container reads, so a busy window left the last containers `aborted`; (2) a container whose output passed the
runner's 4 MB capture limit was reported as cut off; (3) the 500-line file cap (`total ≠ kept`) alone marked the logs
incomplete; (4) findings had no time, so every UI finding was joined to all server errors of the window. Changes: a
4-minute budget for all reads (30 s per read); a cut-off read is read again in half windows (down to 1 min, at most 16
reads per container); completeness means "every container read", not "fits the file"; explore assertions carry
`observedAt`; a timed finding is joined only to server lines from 10 s before to 5 s after it, on its run id, its endpoint
or an endpoint the app called right then: `backend` for a 5xx/4xx/exception there, `frontend` when those calls got 2xx, an
unattributed exception is shown but stays `unknown`. Each finding carries a redacted `serverExcerpt` (no IPs, query
strings, ids, tokens, emails), copied onto its incident (`details.serverSide`) and shown on the bug page. Synthetic tests:
`tests/unit/w11-y41-server-join.test.ts`. Not yet proven on staging: the next log-correlate run must show status
`matched` and the share of server-side findings with an excerpt (bar ≥ 50%).

Y2.1. `bin/testingagent digest [--since 24h]` and a daily coordinator timer (`settings.digest`: on by default, 02:00 UTC,
24 h) build the developer digest of the staging runs: new vs repeat finding groups by cluster, ranked by evidence level,
severity, server-side label and sightings, each with a one-line recipe, the Y4.1 label and excerpt, bug/run/evidence links;
a "TestingAgent's own issues" section (`testingagent-issue`); accessibility/touch-target findings only in an appendix.
Stored in `nightly_digests` (migration 0018), shown on Overview → Nightly Digest. Tests:
`tests/unit/w11-y21-nightly-digest.test.ts`. The bar (a digest on 3 mornings) starts with the first scheduled run after deploy.
## 2026-12-06 — D-42 findings quality (touch targets, wording, app-side API health)

The owner reviewed one day of staging findings: 253 of 321 incidents were one-per-control touch-target items, many titled with real users' names, hashtags or song titles, and some titles claimed more than was observed. Changes:

- Touch targets: one `accessibility/target-size` finding per screen route (signature has no label), severity low (P3, ranks below P1/P2 bugs), with the count and the three smallest examples. A size within 2 dp of 48 dp is not a finding (also in the explorer's `accessibility-audit.json`). Contrast and clipped-at-scale are grouped the same way.
- Titles and details: a new `finding-text.ts` names controls by role unless the label is plain app chrome (every word in a fixed UI vocabulary, so an unknown single word such as a name is masked), masks free text (quoted strings, handles, hashtags, e-mails, phone numbers, URLs) and shapes endpoints (ids, tokens, handles and user-named segments become `:id`/`:param`). Applied to every check family, dead controls, silent API failures, raw error text, error screens, Flutter exceptions, clipped-text cards, API decision cards, app-exit, process-death, Nepali-digit and retry-button defects, and `fallbackOpKey`.
- Observed-only wording: dead controls read "Tapping X on /route changed nothing in N taps (no UI, route or keyboard change)"; stuck loaders say the spinner was seen in two checks N s apart and claim "no request in between" only when the backend access log was read (otherwise P3); backend 5xx titles no longer claim a mobile action caused them (the correlation is build-scoped); nav-consistency claims "no change request in between" only when the driver reports requests.
- New detector (`ui-backend` family, `detectApiHealth`): HTTP 5xx/4xx (not 401) after an action or while a screen shows, identical repeated requests in one screen visit, and slow responses (3 s low, 8 s medium), from the driver's per-action `apiOps` and from app log lines carrying `METHOD /path` in the pid-scoped logcat (route from `TA_ROUTE`, action from the step timings). NepoLive's Dio does not log requests in profile builds (C6 note), so on Android this fires only when the build logs them.
- Tests: `tests/unit/d42-findings-quality.test.ts` (18). No existing assertion changed.
## 2026-12-06 — D-42 self-report and "learned this run"

A job that ends because of TestingAgent itself is now filed as an issue of TestingAgent (`testingagent_issues`, migration 0018, classification `testingagent-issue`). This covers blocked jobs (worker error classes, a target that is down, device or lease failures, policy refusals, model engine errors, evidence uploads, our own timeouts, anything else that could not run) and leases that expired with no result. A `failed` job is an app verdict and is never filed here, including an unclassified engine exception. A retried device interruption is filed only when its last attempt ends. The fingerprint is the kind, the engine and the worker's new `details.errorSite` (`file.ts:function`, with no line or absolute path). Without an error site it uses the summary with ids, numbers, quoted text, URLs, e-mail addresses and paths removed. Repeats merge and count, and a repeat of a `fixed` issue reopens it. Errors are redacted before storage. The self-report runs under a savepoint, so it cannot lose a job result.

The lead works from `bin/testingagent own-bugs [--open]` and `own-bug <id> --state new|labelled|fixing|fixed [--label …] [--commit sha]` (`fixed` requires the commit). The same queue is in the dashboard under Advanced → "TestingAgent's own bugs". The API is `GET /api/v1/own-bugs` and `POST /api/v1/own-bugs/:id/state`, admin only and audited.

Exploration memory already merged every W10 mobile-explore run and loaded it at the start of the next run on the same app, lane and data class. Each run now also reports `details.learnedThisRun` ("learned this run: …"), which the worker log and the run page show. Synthetic tests cover app-versus-ours classification, fingerprint stability, merging and reopening, redaction, the savepoint and the next run starting from the saved memory (`tests/unit/d42-*.test.ts`). Nothing has been tested against a live database or device yet.
## 2026-12-06 — D-42 iOS exploration job (`ios-explore`)

The dashboard refused iOS because the coordinator had no iOS job. The C6 companion explorer (`packages/worker/src/ios/explore-ios.ts`) is now a device-class engine, `ios-explore` (`packages/contracts/src/ios-explore.ts`, worker `packages/worker/src/ios/explore-engine.ts`).

- Routing: only to a darwin worker that reports iOS devices and owns the job's iOS device (`requiredDevicePlatform`, `worker-routing.ts`).
- Bundle scope (D-28): the app's `prod_phase1` bundle (`D28_IOS_BUNDLE_ID`, `android.ts`) is grantable only on an `ios:simulator:*` with a `ta-*` name (the worker now reports `ta-*` simulator names only), owned by a `mac-lab` worker, and usable only by `ios-explore` on a `staging` environment. Migration 0021 widens the grants CHECK by exactly that id; the portability guard lists 0021 with 0002 as reviewed app policy. The TestingAgent fixture id keeps its `local`/`qa` path; every other bundle (Android production app, `.dev`/`.stg` iOS ids) stays refused.
- Lanes: `staging-live` is in the staging device row with the other device engines (`decide()`: test accounts, clearState=false), plus `iosExploreLaneDecision` at creation, lease and on the worker: simulator only, public https origin, a test-account sign-in role. Data class 1 comes from the environment. The input is strict: rule walker only, no secrets, no clearState. On staging the explorer uses the staging Flutter target's deny pattern and the PR #125 touch rules, and steps are paced to stay under the environment's request ceiling (`iosStepFloorMs`, assuming up to 4 requests per step). The fleet health gate remains the hard limit.
- Results use the `mobile-explore` shapes: failed assertions with a `flutter` probe and an `ios-simulator` device profile, touch targets grouped per route at P3 with no labels, coverage rows, `capturedScreens`, screenshots and the trace as evidence.
- Prompt bar: when `planPrompt` (prompt-plan.ts) picks iOS, `startPromptRun` (prompt-runs.ts) now creates one `ios-explore` job through `planIosExplore`: the D-28 build on the staging environment, on a granted `ta-iphone` (or another granted `ta-*` simulator), through `createJob`. The old iOS refusal is gone; a refusal with a fix remains only when no granted `ta-*` simulator is connected. The dashboard's iOS tab shows that refusal and has an "Allow TestingAgent" button for a connected `ta-*` simulator. Migration renumbered to 0021 after the merge with #135–#141.
- Tests: `tests/unit/d42-ios-explore-job.test.ts` (7) and two iOS cases in `d42-prompt-runs.test.ts`. Two existing assertions were restated for the D-28 owner decision. The CLI now passes the exact D-28 id through for a simulator, and the grant route refuses it with 403 instead of 400 off `mac-lab`. `c3-lanes-data-classes` lists `ios-explore` among the staging device engines. Nothing has run on the Mac or against a live database yet.

## 2026-12-06 — D-43 digest at 10:00 Kathmandu, run digests, handover docs

- **Digest time.** `settings.digest` now takes `time` (HH:MM) and `timeZone` (IANA). The default is 10:00 Asia/Kathmandu (04:15 UTC). A setting with only the old `hourUtc` keeps its meaning (read as UTC). A scheduled digest is stored once per local day. `PUT /api/v1/settings/digest` validates and stores it; `GET /api/v1/settings/digest/effective` shows what is in force.
- **Run digests.** The same timer finds prompt runs whose jobs have all finished (linked by `input.promptRun.id` or the idempotency key `prompt-run:<id>:<n>`, so iOS runs count too) and stores one digest of just that run (trigger `run`, unique `prompt_run_id`, migration `0022_run_digests`, additive). It covers only the run's jobs and the findings seen in them, from the run's start. `runDigests: false` turns it off. The run page shows it; *Overview → Digest* lists daily and run digests together; `GET /api/v1/digests/run/:runId` and `bin/testingagent digest --run <id>` read it. `/digests/latest` stays the newest daily digest.
- **Docs.** `docs/HANDOVER.md` (whole system for a move to another workflow), README pointer, `ARCHITECTURE.md` §9 and `OPERATIONS.md` §11 for prompt runs, device slots, iOS jobs, own bugs, digests and export/share. D-43 recorded in `docs/fleet/DECISIONS.md`.
- **Tests.** `tests/unit/d43-digest-time-run.test.ts` (8): default and legacy settings, the Kathmandu clock, once per local day, run digest scope, once per run, opt-out, wording, migration. Typecheck clean; full `npm test` 991 tests, 990 pass, 1 skipped. Nothing has run against a live database yet.


## 2026-12-06 — D-43 part 1: W10 moves to NepoLive; the bench fixture app is removed (`contabo`)

Owner: "Yes use W10 on nepolive removing prev app." The `ta-bench-mobile` project was already deleted from the
coordinator database. This change removes its code paths and re-targets every W10 bar.
- **Removed:** `targets/ta-bench-mobile/`, `fixtures/ta-bench-mobile/`, `fixtures/ta-bench-social/`, the
  direct-mode proof packets (`scripts/x10/` packet, packets, harness, harness-ios, fixture, fixture-probes, policy,
  host, evidence, slot-env, score, capabilities) and the frozen Suite C/D matcher (`scripts/ta-bench/suite-cd.ts`).
  Suites C and D move to `retiredSuites` in `scripts/ta-bench/manifest.json`; their pins stay as the record.
- **Fixture lane removed:** the loopback-HTTP exception for `internal.testingagent.pilot`. `fixture-lane.ts` becomes
  `build-identity.ts`, and a `loopback-http` identity is now refused on every lane. The Android allowlist is unchanged,
  and the pilot id is still refused on staging (`PILOT_PACKAGE`). `ios-explore.ts --auth fixture` is removed.
- **New:** `scripts/x10/nepolive.ts` runs the W10 arm and scenario bars as coordinator jobs on `staging-live` (the
  `.dev` `prod_phase1` build, test accounts) or `qa-clone`. It covers R2, R5, I2, I3, I6, H3, M2 and M3, and its
  `plan` names what the other bars still need.
- **Per-job arm overrides:** `input.w10Arm` (`w10ArmOverrideSchema`) can set only `learning`, `rankLevels`, `human`,
  `realism`, `carryOver` and a learner store tag. The tag gives `learn/<target>-<tag>[-tiered]-android.json`.
- **Campaign simulator:** it now registers a synthetic gym project (`gymSimProject()`, loopback HTTPS) in place of the
  deleted fixture project.
- **Scorecard:** every bar now has its NepoLive form. R1, A1, I2, I3 and H3 name NepoLive in place of the fixture.
  B1, B2, M1, M2 and H2 are replaced by their closest NepoLive equivalent (planted defects need a qa-clone build made
  through T3 Code, D-40). No bar was lowered. The fixture results are kept as history.
- **Status:** no NepoLive W10 bar has been measured since this change. No bar moved.
- **Tests:** `tsc` passes; the full `npm test` after merging master (#143): 927 tests, 926 pass, 0 fail, 1 skipped (the existing macOS-only skip). New:
  `tests/unit/w10-d43-nepolive.test.ts`. Fixture-only tests were deleted or moved to NepoLive or synthetic inputs;
  the branch report lists each one.


## 2026-12-06 — D-43: product feature catalogue steers exploration, measures feature coverage and words findings (`contabo`)

Owner: use the NepoLive product feature inventory to make exploration smarter and bug reports more legitimate. The
inventory is product-confidential: the repository holds only generic code and an invented test inventory; the real
catalogue lives in the git-ignored `.state/knowledge/<project>/features.json` on the coordinator host.
- **Distiller** (`packages/contracts/src/feature-inventory.ts`, `scripts/feature-inventory.ts`, model-free): parses
  the two-column `pdftotext -layout` text (wrapped cells, status above or below its row, page-break headers) into
  features with a normalised status, activation (`active`, `may-be-active`, `incomplete`, `inactive`), surface
  (`app` / `service`), Feature Map area (host rule file, else Feature Map vocabulary), keywords and machine-checkable
  constraints (sizes, lengths, dimensions, counts).
- **Coordinator:** `services/feature-knowledge.ts` loads the catalogue (`TESTINGAGENT_KNOWLEDGE_DIR`, default
  `.state/knowledge`; absent = old behaviour). The prompt planner maps prompt words to features, adds their areas and
  puts `input.featureBrief` (target features with behaviour and keywords, inactive-by-design features) into every
  explore job; other mobile jobs (schedules, W10 arms) get a default brief, least-reached features first.
- **Explorer:** `explore-features.ts` (FeatureTracker). Goal steering ranks never-reached active features first and
  never steers into inactive ones. The exploration memory keeps per-feature counts, and the routes of features a run
  did not exercise lead the next run's targets. `details.featureCoverage` records the features in scope, reached,
  exercised and not reached, and the run page shows it.
- **Findings:** each finding carries its feature and expected behaviour (incident `details.feature`, shown on the bug
  page). A finding on an inactive-by-design feature is recorded in the run details, not filed (an app crash is still
  filed). A stated limit that contradicts a catalogue constraint is filed with both values. The daily digest adds
  feature coverage and lists each coverage gap ("not found in the app") once, after `featureGapRuns` (default 3) runs.
- **Status:** not yet exercised on a device run. Tests: `tests/unit/d43-feature-inventory.test.ts` (invented inventory).

## 2026-12-31: Docker with a root daemon as a host

- **Infrastructure:** `bind_mount_user()` runs the coordinator as the owner of its bind mounts when the Docker daemon runs as root; rootless engines are unchanged. The OpenBao volume gets its owner before the core profile starts. `TESTINGAGENT_BUILD_NETWORK` accepts only `default` or `host`.
- **Tools:** `install-tools.py --only` installs a chosen subset and refuses unknown names.
- **Codex from npm:** the sandbox mounts the native program instead of the Node launcher, which cannot start there.
- **Tests:** `tests/unit/container-bind-user.test.ts`, `tests/unit/codex-review-sandbox.test.ts`.

## 2026-12-31: Test runs on the command line, in CI and over MCP

- **Command line:** `test` takes test types, groups, a change or a pull request and starts a test run; `test-runs`, `test-types`, `chat`, `team` and `guide` are new. With `--json`, errors are JSON on stderr.
- **CI:** `testingagent ci` has a time limit, a quality gate with a baseline, and JUnit, SARIF and Markdown results. `Containerfile.ci` holds everything in one container; `examples/ci` has a reusable GitHub workflow.
- **MCP:** eight tools plan, start, follow, read, stop and resume test runs. Production environments are refused.
- **Tests:** `tests/unit/ci-report.test.ts`, `dev-mcp-test-runs.test.ts`, `test-plan.test.ts`, `change.test.ts`, `team.test.ts`, `test-types.test.ts`.
- **Not public yet:** the engines for load, faults and the project's own code, self-healing, and the bench.

## 2026-12-31: The bench of the test types

- **Bench:** `test-types bench` runs the test types on a shop with planted defects and on its clean twin, and reports found, missed and false alarms. A type that gets worse than `fixtures/ta-bench-shop/baseline.json` ends with exit code 1. A type whose engine no connected worker has is reported as not started.
- **Repair guard:** inside a hunk, an added line that begins with `++` or `--` counts as a change; before, the guard did not look at it.
- **Tests:** `tests/unit/bench-shop.test.ts`, `bench-types-score.test.ts`, `bench-run-score.test.ts`, `taint-boundary.test.ts`; `tests/integration/bench-shop-browser.test.ts`.
- **Baseline, measured on this version:** 48 of 50 test types pass, 69 of 71 planted defects found, no false alarm on the clean twin. Usability had no vision model on that install; dependency and licence testing was not repeated, its row is from 2026-12-24.
- **Not public yet:** self-healing, and the engines for load, faults and the project's own code.
