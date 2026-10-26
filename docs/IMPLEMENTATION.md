# Resumable Phase 1 implementation ledger

Implementation started 2026-10-27 Nepal time. The persistent Codex Goal remains active. Phase 2 remains review-gated.

## Implemented and exercised

- TypeScript workspace, contracts, Fastify coordinator, React dashboard, CLI and outbound worker.
- Rootless Podman core; immutable image pins; project-managed Java 17, Python 3.12, Android SDK reuse, native tools and upstream source locks.
- PostgreSQL jobs, heartbeats, resource leases, fencing, cancellation, reconciliation, incidents, repairs, artifacts, model usage and verified lessons.
- Persistent OpenBao initialization, scoped key retrieval and denied administrative reads. Job-scoped OpenRouter transport with reservations, reconciliation and a configurable $10 limit.
- SeaweedFS byte-for-byte artifact storage. Original browser failure evidence survived failed uploads and recovered from the local spool.
- Actual Pi/DeepSeek source repairs for web and native Android, Qwen independent reviews, rebuilt browser/device checks and local fast-forward integration.
- Maestro failed Android reproduction and verified rebuilt APK; Artemis locked-app exploration through OpenRouter. Google-only transcript summarization disabled explicitly.
- Second disposable registered repository: automatic incident-to-Pi repair, actual native MCP job-context call, passing execution and independent review; verified branch preserved under branch policy.
- Real exercises for supporting integrations recorded in PostgreSQL and `.state/integration-evidence/`; readiness report enumerates anything still unverified.
- Queue HTTP probes exercised concurrent exclusion, stale fences, duplicate results, cancellation and worker revocation. Synthetic queue probes do not replace the physical disconnect check.
- SigNoz Foundry deployment adapted into the shared Compose profile. Correlated trace, log and exception persisted in ClickHouse, verified by queries.
- Restic encrypted snapshot, integrity check, artifact checksums and restore into a disposable PostgreSQL database.
- Gatus observed deliberate pilot-container unavailability and recovery through incident webhooks.
- Process supervisor added so worker death terminates its job process group; Pi MCP lifecycle cleanup added after discovering an otherwise lingering child.

## Remaining acceptance work

- Repeat the entire bootstrap and doctor, verify restart persistence with the container coordinator.
- Exercise physical-device disconnect recovery without affecting another package.
- Complete actual worker/coordinator termination and restart checks, including orphan process prevention.
- Finish the 30-minute core/worker soak and evaluate bounded memory/restart behavior.
- Recheck restricted Android test/preview execution after sandbox changes.
- Verify generic registered build commands and deployment/integration state semantics.
- Assess the pinned Debian Node image's Trivy findings; the scanner exercise passed but found 62 high/critical OS-package records.
- Finalize report links, package/license inventory, operating/recovery instructions, and a clean source checkpoint.

## Resume

`bin/testingagent up`, then inspect `.state/reports/readiness.json`, `.state/logs/worker.log`, and this ledger. Do not replay completed source fixes or replace live model repairs with canned patches. The pilot fixtures intentionally remain defective so new disposable pilots can reproduce the acceptance scenario. Existing pilot repositories preserve their live model-generated repair commits.

Keep secret values private. Inspect credentials only in-process; never print `.secrets` contents. Model provider credit refusals are recorded; do not silently switch providers or bypass the application budget. Uncertain provider charges remain reserved conservatively.
