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
