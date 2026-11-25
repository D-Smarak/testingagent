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

## 2026-11-25 — macOS portability and fleet foundations

Four slices on `feat/macos-portability-fleet`, based on `3549e82` in the dedicated `.state/worktrees/macos-portability` checkout. Added cross-platform host probes and a fail-closed macOS subscription CLI launcher, verified 23 multi-architecture OCI indexes, moved the job image receipt into local state, and installed the pinned Linux native tool set. Both worker enrollment paths advertised identical capabilities against a disposable loopback endpoint and created only the worker credential. The approved NepoLive correlation patch exported from the locally rebased branch and passed `git apply --check` against its recorded base.

The Linux gate passed typecheck, architecture lint with zero violations, build, 104 applicable unit tests, and all 99 isolated integration tests. The macOS-only Seatbelt test skipped on Linux. The first isolated attempt lacked Chromium and Python analyzers in the fresh worktree. The reruns used the installed test dependencies and passed. Redacted Gitleaks found zero leaks on the migration changes. Evidence is in `.state/reports/macos-portability-linux.log`, `.state/reports/macos-portability-isolated.log`, and `.state/reports/macos-portability-gitleaks.log` within the dedicated checkout.

The Apple Silicon acceptance gate covers live Seatbelt, launchd, VM restart and OpenBao recovery, Xcode discovery, and the local Flutter build with owner-supplied bundle IDs. The iOS allowlist defaults to empty. M9 lease routing and the M9 Flutter exploration consumers await committed M9 code and rebase. Existing Android grants remain exact and refuse reported iOS devices. Phase B/C and production execution remain disabled. The Mac acceptance commands and fleet handoff are in [MACOS_OPERATIONS.md](MACOS_OPERATIONS.md).
