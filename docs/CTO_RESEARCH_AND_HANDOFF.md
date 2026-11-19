# TestingAgent: technical research, architecture review, and CTO handoff

Research date: **27 October 2026**. Repository examined: `/home/dabs/coding/testingagent`, commit `9b3fee2a7f1e0f33809c23deed5d5e96888bd51e`. This document is the sole deliverable of this research pass. It proposes decisions; it does not authorize or implement Phase 2.

**Recommendation:** retain the useful TypeScript prototype, make its workflow independent of Pi, and strengthen verification and execution boundaries before expanding autonomy. Keep Pi as the first coding adapter, Playwright as the web executor, Artemis as the Android explorer, and Maestro as the Android regression executor. Evaluate Luna Decisions and Jev for narrow routing judgments. Make additional services earn their place through a measured use case.

The current system proves that selected tools can cooperate on controlled pilots. It does **not** yet prove a general QA engineer, calibrated human simulation, production auto-healing, secure execution of hostile repositories, or an optimized multi-model workforce. Changing TypeScript to Rust would not, by itself, establish any of those properties.

## Reading guide

1. [Context and evidence boundaries](#1-context-and-evidence-boundaries)
2. [What is actually implemented](#2-what-is-actually-implemented)
3. [Language and runtime choices](#3-language-and-runtime-choices)
4. [All 30 selected upstreams](#4-all-30-selected-upstreams)
5. [Application libraries and dependency burden](#5-application-libraries-and-dependency-burden)
6. [Relevant alternatives and reference products](#6-relevant-alternatives-and-reference-products)
7. [Multi-model decisions and cost](#7-multi-model-decisions-and-cost)
8. [Behavior, simulation, and learning](#8-behavior-simulation-and-learning)
9. [A detachable workflow](#9-a-detachable-workflow)
10. [Multiple devices, remote hosts, and streaming](#10-multiple-devices-remote-hosts-and-streaming)
11. [Security and correctness priorities](#11-security-and-correctness-priorities)
12. [Research experiments and decision gates](#12-research-experiments-and-decision-gates)
13. [Source and revision appendix](#13-source-and-revision-appendix)
14. [Copyable independent-review prompt](#14-copyable-independent-review-prompt)

## 1. Context and evidence boundaries

### 1.1 The intended product

TestingAgent is an internal, continuously operating testing and repair capability for company applications. It should accept work from humans, company Pi workflows, coding agents, review agents, CI, and monitoring systems. It should observe UI behavior and lower-level failures, preserve evidence, propose source repairs, and independently establish whether the relevant requirement now passes.

The workflow should be usable as a tool inside a larger company workflow, without requiring that the caller adopt this dashboard or replace its existing agent. A small deployment should have professional boundaries and useful evidence. Size does not justify casual credential handling or unreliable resolution claims.

The original behavior-simulation ambition remains relevant as **test diversity**: impatient actions, repeated submissions, interrupted sessions, accessibility needs, slow connections, conflicting clients, and incomplete information. It does not establish that an LLM persona accurately represents a real person.

I interpret “irrational task” as ambiguous, messy, conflicting, surprising, or adversarial tasks and user behavior. Such tasks need explicit uncertainty, bounded actions, and escalation when requirements conflict.

### 1.2 Constraints that remain in force

- Phase 1 runs on the Fedora laptop with rootless Podman and an ADB-connected Android 13 phone. Docker Engine and internet deployment remain unverified.
- Current Android authorization covers **only `internal.testingagent.pilot`**. Multi-package and remote-device designs below are proposals, not permission to control other apps or phones.
- Current model policy is **free-only**. The earlier $10 allowance is historical context; this research does not re-enable paid calls.
- Hosted models are preferred. There is no requirement to own, train, fine-tune, or host model weights.
- Preserve unrelated resources, acceptance checks, original failures, and failed attempts. No global container pruning, remote Git pushes, or external production deployments.
- Minitap, Penpot, designer canvas, commercial tenancy, and production migration are excluded from the current implementation scope.
- No subagents were used for this review. Another agent is to receive the prompt at the end through the user's chosen handoff.

### 1.3 How claims in this document should be read

| Label | Meaning |
|---|---|
| **Observed implementation** | Established by reading current source, locks, configuration, or stored reports. |
| **Recorded exercise** | A previous integration/acceptance run recorded a result. This research did not rerun it. |
| **Documented upstream capability** | A primary source describes a feature; it is not necessarily exposed by our adapter or validated here. |
| **Recommendation** | Engineering judgment about this system and its likely workload. |
| **Unverified** | Requires an experiment, account-specific access, or a larger evaluation. |

The read-only review examined coordinator, worker, repair, browser/mobile adapters, contracts, MCP code, verification scripts, deployment generation, manifests, and evidence summaries. Public documentation and the public OpenRouter model catalog were checked. **No inference calls, device actions, deployments, service restarts, or application-code changes were made for this research.** This is an architecture and implementation review, not a complete security audit.

The readiness report generated on **26 October 2026 at 22:31 UTC** records ten passing acceptance criteria and thirty passing tool exercises. Its meaning is restricted to those exercises and their configurations. It is not a fresh health assertion for today. [Stored readiness evidence](/home/dabs/coding/testingagent/.state/reports/readiness.json)

## 2. What is actually implemented

### 2.1 Architecture as built

```mermaid
flowchart TD
  UI[React dashboard] --> API[Fastify coordinator]
  CLI[TypeScript CLI] --> API
  API --> PG[(PostgreSQL state and leases)]
  API --> S3[(SeaweedFS evidence)]
  API --> BAO[OpenBao provider secret]
  W[Host worker: one active job] -->|outbound polling and results| API
  W --> PW[Playwright browser]
  W --> MA[Maestro CLI]
  W --> AR[Artemis Python process]
  W --> PI[Embedded Pi SDK repair session]
  PI --> CTX[Job-context stdio MCP tool]
  PI --> EDIT[Restricted source read and replace tools]
  AR --> GW[Coordinator model gateway]
  PI --> GW
  GW --> OR[OpenRouter hosted models]
  W --> CHECK[Container checks and preview]
  W --> ADB[Existing host ADB server]
  ADB --> PHONE[Authorized pilot package]
  MON[Monitoring profiles] -->|alerts| API
```

This is one custom coordinator plus a host worker and supporting services. It is not thirty custom microservices. Nevertheless, operating all service profiles would create unnecessary dependencies for many testing jobs.

### 2.2 Concrete specification and its limits

| Area | Observed implementation and why it was reasonable | Limit relevant to the intended product |
|---|---|---|
| Control plane | TypeScript, Node 24 container base, Fastify, npm workspaces; one language for API, CLI, contracts, Pi integration, and UI simplifies an overnight pilot. | Dense route code, many `any` values, and mixed persistence/business logic reduce auditability. Shared TypeScript types do not validate an untrusted remote worker. |
| UI | React/Vite dashboard with runs, incidents, projects, devices, integrations, and settings; authenticated artifact access. | Operational console, not a mature evidence investigation interface. No native mobile administration app. |
| Durable state | PostgreSQL tables for projects, jobs/events, leases, incidents, repair attempts, lessons, identities, settings, model usage, and integrations. | Startup `CREATE TABLE IF NOT EXISTS` is not a versioned migration process. Cross-project access control and a production retention policy are absent. |
| Queue | `FOR UPDATE SKIP LOCKED`, 90-second leases, heartbeat renewal, fences, cancellation, bounded retry, restart reconciliation. | Local tests demonstrate selected restart cases. End-to-end exactly-once external side effects are not established; partitioned workers and idempotent device operations need more work. |
| Worker | Host Node process polls outward, advertises engine capabilities, supervises subprocesses, spools evidence. | Each worker executes one job at a time. The implementation is tied to local SDK/source paths and trusts the worker as an execution authority. |
| Evidence | SHA-256 metadata, S3-compatible storage, per-attempt directories, failed-upload spool, delayed finalization. | Checksums establish byte identity, not immutability against a privileged writer. Uploads buffer whole files; 40 MiB API body limit; no WORM/object-lock policy or comprehensive redaction pipeline. |
| Browser | Playwright Chromium context, screenshot, trace, video, console/page/request-failure logs; optional registered test module. | Without a custom check it only proves navigation/body visibility and absence of observed page errors. It is not a broad autonomous web explorer. |
| Android exploration | Artemis Pro universal path through the metered gateway; locked pilot package, bounded process, provider-specific features disabled. | Committee, planner validation, video analysis, and internal checker are disabled by default. Successful observation does not establish product correctness. |
| Android regression | Maestro YAML, JUnit/debug artifacts, screenshot, package checks, selected prohibited operations rejected, PID-filtered logcat. | Flow restrictions intentionally exclude some Maestro capabilities. Regex/recursive validation is not a comprehensive device-policy interpreter. |
| Repair | Isolated Git worktree; Pi reads/replaces allowed source; independent commands; rebuilt preview/APK; separate model verdict; policy-controlled fast-forward. | Pilot-specific assumptions remain. No general repo investigation loop, arbitrary toolchain image selection, robust rebase workflow, or general deployment validation. |
| MCP | A project-owned stdio server exposes one `context` tool to Pi. | It is **not an outward-facing TestingAgent MCP service** for Codex/Claude/company agents. It manually handles a narrow JSON-RPC subset and hardcodes an older protocol version. |
| Skills | Pi resource loader sets `noSkills: true`, `noContextFiles: true`, `noExtensions: true`; only the supplied MCP extension is added. | This protects the pilot from arbitrary repo instructions, but there is no curated skill pack or portable workflow distribution. |
| Models | Five configurable roles, catalog checks, scoped job tokens, pricing reservation, usage reconciliation, free-only restrictions, concurrency cap. | Coding, vision, and verification drive the main paths. Triage/escalation are configured roles, not an implemented adaptive routing cascade. |
| Learning | Up to ten recent verified project lessons are inserted into repair context. | No neural updates, learned probability calibration, evaluated prompt optimizer, or measured history-based model selection. |
| Monitoring | Prometheus metrics, Grafana panels, node_exporter, Alertmanager, Gatus; synthetic OTel and SigNoz ingestion exercises. | There is no full job-to-model-to-build trace instrumentation. Availability recovery proof involved deliberately stopping/starting a pilot, not an autonomous remediation policy. |
| Secrets | OpenBao stores the provider key; coordinator receives a scoped Bao token; worker/model identities differ; SOPS/age and Passbolt exercises exist. | Local recovery material remains on the same machine. Several monitoring integrations use the broad administrator credential. Rootless containers still share the host kernel. |
| Reproducibility | Git revisions, npm/Python locks, release checksums, image identities, reproducible commands, preserved evidence. | Source checkout revision and separately installed release are different provenance facts. Some default image selectors are `latest` before first resolution. Existing pins must not be confused with a reviewed upgrade policy. |

Primary local implementation anchors: [coordinator](/home/dabs/coding/testingagent/apps/coordinator/src/index.ts), [queue/schema](/home/dabs/coding/testingagent/apps/coordinator/src/db.ts), [gateway](/home/dabs/coding/testingagent/apps/coordinator/src/models.ts), [worker](/home/dabs/coding/testingagent/packages/worker/src/index.ts), [repair](/home/dabs/coding/testingagent/packages/worker/src/repair.ts), [browser/Maestro](/home/dabs/coding/testingagent/packages/worker/src/engines.ts), [Artemis adapter](/home/dabs/coding/testingagent/packages/worker/src/artemis.ts), [MCP server](/home/dabs/coding/testingagent/packages/integrations/src/job-mcp.mjs), [deployment generator](/home/dabs/coding/testingagent/scripts/infra.py).

### 2.3 What the recorded evidence establishes

- A free Pi web repair used five calls to the coding model and one to the independent review model.
- A free Artemis observation used fourteen vision-model calls. This makes exploration step count an immediate cost/latency concern even when token billing is zero.
- Fifty-four calls after the free-only switch reported a combined provider cost of $0. This is a billing observation, not a reliability guarantee.
- A 1,804-second, sixty-sample soak reported worker peak RSS of 295.23 MiB and coordinator peak RSS of 117.46 MiB. It did not establish fleet capacity or memory behavior under concurrent large traces.
- Storage outage recovery, worker/coordinator restart, package rejection, selected device contention, backup restore, and USB reconnect were exercised. The reconnect required the user to physically replug the phone.
- Trivy recorded **58 high/critical OS-package records and three configuration findings**. An integration marked “pass” means its scanner ran and its expected exercise completed; it does not mean those findings were fixed.

Sources: [readiness](/home/dabs/coding/testingagent/.state/reports/readiness.json), [free-policy audit](/home/dabs/coding/testingagent/.state/reports/free-policy-audit.json), [resource report](/home/dabs/coding/testingagent/.state/reports/resources.json).

### 2.4 Where the prototype currently overstates generality

1. **Repair is narrowly tooled.** Pi receives `read_source`, `replace_source`, and the context tool. It cannot currently search a large repository or run a named diagnostic test during its own loop. Whole-file replacement also spends more tokens and carries more edit risk than bounded patches.
2. **Review includes an arithmetic-specific system prompt.** The independent-review prompt says to review against the arithmetic requirement; commit messages are similarly pilot-specific. A configurable project requirement does not erase that hardcoded assumption.
3. **“Registered project” has limited breadth.** A second disposable project is useful proof of registration; it is not evidence that monorepos, Gradle apps, migrations, asynchronous workers, or third-party-auth applications work.
4. **Verification independence is procedural.** A different model reviews the patch, but the same trusted worker runs repair and checks. The coordinator checks required artifact names and submitted results; it does not independently attest the execution.
5. **A broad passing run can close unrelated incidents.** Some result-handling SQL resolves verified incidents at project scope or matches an engine plus a possibly empty `input.case`. That is weaker than matching a specific failing assertion, build, environment, and reproduction.
6. **Readiness is historical aggregation.** `scripts/verify.ts` reads saved acceptance files and integration rows. Its integration command does not rerun every separate services/Passbolt/SigNoz/device exercise. `seal-readiness.ts` also changes some incident state while reconciling reports. A future reporter should be read-only, with explicit evidence freshness.
7. **Synthetic telemetry is not application instrumentation.** The integration scripts successfully send synthetic spans/logs. The runtime code does not yet create and propagate the complete operational trace.

These are reasons to narrow claims and improve contracts, not reasons to discard the useful prototype. [Repair source](/home/dabs/coding/testingagent/packages/worker/src/repair.ts), [result handling](/home/dabs/coding/testingagent/apps/coordinator/src/index.ts:79), [verification aggregator](/home/dabs/coding/testingagent/scripts/verify.ts), [readiness reconciliation](/home/dabs/coding/testingagent/scripts/seal-readiness.ts).

## 3. Language and runtime choices

### 3.1 The main distinction

Our coordinator mostly waits for PostgreSQL, storage, models, browsers, and devices. The browser, Android toolchain, Artemis runtime, and model provider perform much of the expensive work in other processes or machines. Rewriting request orchestration in C cannot make a phone animation or fourteen sequential model calls complete instantly.

The first scaling fixes should be streaming evidence, limiting payloads, preventing event-loop blocking, separating execution processes, and bounding concurrency. Node's documentation specifically explains how blocking the event loop harms throughput and availability. [Node event-loop guidance](https://nodejs.org/en/learn/asynchronous-work/dont-block-the-event-loop)

### 3.2 Comparison for this system

| Option | Where it helps | Cost or weakness here | Recommendation and replacement trigger |
|---|---|---|---|
| **TypeScript/Node** | Pi SDK, Playwright, APIs, JSON contracts, CLI, React; low integration friction. | Runtime validation still required; dependency surface; accidental synchronous I/O; memory copies when buffering artifacts. | **Keep control plane and first adapters.** Profile first. Split modules and strengthen schemas before replacing the runtime. |
| **Rust** with an async HTTP/process runtime | Portable device-host daemon, robust process supervision, streaming/checksums, local lease deadlines, bounded memory and typed messages. Ownership can enforce many memory-safety properties without GC. | Introduces a second core language, release targets, build time, IPC/versioning, and a bridge to Pi/Python/JVM tools. It does not enforce business permissions automatically. | **Candidate for one execution-host component**, after measuring a real packaging, memory, or lifecycle problem. Benchmark against the TS worker under the same workload. [Rust ownership](https://doc.rust-lang.org/book/ch04-01-what-is-ownership.html) |
| **Go** | Networked worker, cross-platform command-line binary, concurrent subprocess/device management; already used by several selected tools. | Another toolchain, GC, duplicated contracts unless generated; no native replacement for all JS/Python agent APIs. | **Equally credible device-worker candidate.** Prefer it if maintainers can operate it more reliably than Rust. Do not choose Rust solely because it sounds lower-level. [Go concurrency](https://go.dev/doc/effective_go#concurrency) |
| **C** | Existing codecs, platform libraries, very constrained native integration. | Manual memory management and pointer-heavy parsing add substantial risk in a credential-bearing network/process daemon. FFI complexity buys little for orchestration. | **Do not rewrite the coordinator/worker in C.** Use maintained native libraries through a narrow process boundary when necessary. |
| **Python** | Artemis, Schemathesis, test-data analysis, evaluation scripts, existing AI libraries. | Packaging and environment isolation; broad scientific/agent dependencies; duplicating the coordinator creates more ownership boundaries. | **Keep as an adapter/evaluation runtime.** Do not move the entire control plane merely to use one library. |
| **React web UI** | Existing dashboard and mobile-browser administration; ordinary HTTP/event interfaces. | Needs accessibility, navigation, filtering, useful evidence timelines and clearer result semantics. | **Keep.** A responsive web console is sufficient for the next iteration. |
| **React Native mobile UI** | A genuinely native operator app with notification/native-device requirements. | Separate Android/iOS builds and permissions; not an automation backend; platform UI and background policies still apply. | **Defer until native operator requirements exist.** A device-host worker and an administration app are separate components. [React Native components](https://reactnative.dev/docs/intro-react-native-components) |
| **Native Kotlin companion** | Android-specific consent, capture, local status, or explicitly approved on-device capabilities. | Not a universal replacement for desktop ADB; installation, foreground services, device policy and user consent remain necessary. | Consider only if a phone must operate without a companion computer and its required capabilities are proven feasible. |

**Proposed long-term shape:** TypeScript control plane and UI; versioned execution protocol; replaceable TS/Go/Rust host worker; Python/JVM/browser tools launched behind that protocol. This preserves the option to optimize a small runtime without rewriting all orchestration.

### 3.3 A rewrite needs a decision record

Before a language migration, measure idle/peak RSS, CPU, artifact transfer throughput, cancellation latency, process cleanup, installation steps, reconnect recovery, and development/maintenance effort. Include browser/JVM/Python subprocess usage rather than reporting only the daemon's RSS.

Example promotion condition: a replacement worker must pass the same lease, artifact, package-policy and recovery conformance suite, materially improve the measured problem, and remain operable by the actual team. A faster JSON benchmark is insufficient.

## 4. All 30 selected upstreams

The table records the actual exercise and a recommended **operating role**. “On demand” means keep the capability accessible without requiring the service for every run. No tools have been removed by this research.

License names below describe the pinned upstream sources inspected locally. They are inventory facts, not a blanket license grant for images, plugins, enterprise components, or every transitive dependency. Exact revisions are in the appendix.

### 4.1 Execution and durable state

| Upstream | Why it belongs; recorded use | Where it falls short or overlaps | Better use / alternative / decision |
|---|---|---|---|
| **1. Pi — MIT** | Hosted-model coding harness and events; real source changes and independent checks completed. Embedding fits the TypeScript prototype. | The adapter exposes only two source tools and context; skills/context files disabled. Pi is currently coupled to the repair function. | **Keep as default coding adapter.** Add bounded search, patch, and named-test tools through the same policy broker. An external company Pi, Codex, or Claude adapter should be replaceable without changing job storage. [Pi SDK](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/sdk.md) |
| **2. Artemis — Apache-2.0** | Android natural-language exploration, logs and traces; free vision run completed. Avoids building our own mobile explorer. | Our configuration deliberately disables several advanced subsystems; fourteen model calls for a short observation illustrate overhead. Upstream benchmark claims do not establish our app success rate. | **Keep for discovery and unfamiliar journeys.** Prefer Maestro for repeated known flows. Evaluate stronger Artemis checking per task, not by enabling every committee. Its existing MCP/client capabilities deserve adapter reuse. [Artemis](https://github.com/google/artemis) |
| **3. Maestro — Apache-2.0** | Readable Android regression flows, failing reproduction, JUnit/debug evidence, rebuilt APK pass. | Our scope validator blocks scripts, nested flows and some operations; that restriction is part of current device authorization. Repeated UI steps still need stable semantics and data. | **Keep as mobile regression default.** Add approved reusable subflows through a parsed allowlist if needed. Use Appium/UiAutomator only for a demonstrated missing capability. Maestro MCP is available upstream but is not integrated here. [Maestro MCP](https://docs.maestro.dev/get-started/maestro-mcp) |
| **4. Playwright — Apache-2.0** | Browser contexts, traces, screenshots, videos, network evidence; real web failure and repaired preview passed. | Current wrapper uses the library, not a full Playwright Test suite. Default URL smoke is shallow. Test modules are imported into the host worker. | **Keep.** Move project code into a restricted runner and adopt Playwright Test fixtures/projects/reporters where useful. Choose bounded CLI/skills or MCP discovery; do not run two independent browser controllers. [Trace Viewer](https://playwright.dev/docs/trace-viewer) |
| **5. PostgreSQL — PostgreSQL license** | Transactional state and durable queue in one service; commit/read, restart and backup restore exercises passed. | Custom queue correctness and schema upgrades are our responsibility. Hot JSONB queries, event growth and missing indexes become concerns with scale. | **Keep as state authority.** Version migrations and define query/retention budgets. Consider pg-boss for generic job machinery after conformance testing; resource leases remain our domain logic. SQLite is simpler only for a deliberately single-process local edition. |
| **6. SeaweedFS — Apache-2.0** | Evidence upload/retrieval, hashes and outage recovery worked; S3 API leaves remote storage replaceable. | Distributed storage capability is larger than one laptop needs. No demonstrated HA, WORM, retention governance or large-artifact streaming. | **Keep existing backend, add a small ArtifactStore interface.** A local filesystem adapter is a credible lightweight edition; managed S3 can be a remote substitute. Do not introduce another object store just to add one. [SeaweedFS](https://github.com/seaweedfs/seaweedfs) |

### 4.2 Files, secrets, sharing, and backup

| Upstream | Why it belongs; recorded use | Where it falls short or overlaps | Better use / alternative / decision |
|---|---|---|---|
| **7. rclone — MIT** | Copied and checked a synthetic local artifact. Useful for importing/exporting a project artifact set and moving backups between storage providers. | A local-to-local checksum test does not prove remote credentials, interrupted remote transfers, or conflict handling. Sync can propagate deletions. | **On-demand transfer utility.** Named source/destination policies, dry-run review for destructive sync, checksum/result manifest. Use S3 SDK for normal evidence I/O; rclone is not the application database or a backup retention engine. |
| **8. OpenBao — MPL-2.0** | Persistent secret store; provider-key import, scoped retrieval and administrative denial exercised. | Local unseal material shares the machine. Static tokens and broad companion credentials need rotation/revocation design. TLS is disabled inside this local deployment. | **Keep for runtime machine secrets.** Add short-lived scoped identities and audit access before remote use. SOPS/Passbolt have different jobs; neither should replace runtime authorization. OS service credentials uacan suffice for an intentionally smaller single-host edition. [OpenBao](https://github.com/openbao/openbao) |
| **9. SOPS — MPL-2.0** | Synthetic encrypted configuration round-trip passed. Useful for reviewed config that may be versioned or handed between operators. | It does not provide a live secret authorization service. Encrypting a secret while keeping its private decryption key beside it does not survive host compromise. | **Keep as configuration/recovery tooling**, invoked when needed. Production provider tokens should reach jobs through the broker, not decrypted config attached to a model prompt. |
| **10. age — BSD-3-Clause** | Key creation and encryption/decryption exercised; provides the SOPS encryption recipient/key mechanism here. | Key custody and recovery remain operational responsibilities. Not a password-sharing portal or identity system. | **Keep as the crypto mechanism already used.** Avoid custom encryption. Store recovery copies in a separate, recoverable failure domain when remote operation is approved. |
| **11. Passbolt CE — AGPL-3.0** | Two synthetic accounts; denied unshared access; password shared and decrypted. Solves human credential-sharing needs. | It brings a web app, database, GPG/JWT material and bootstrap mail needs. It is not necessary for every unattended model or test job. | **Optional human-sharing profile.** Use the company's existing approved password manager if one exists. Keep service-to-service secrets in Bao; do not route every secret through two stores. [Passbolt source](https://github.com/passbolt/passbolt_api) |
| **12. Passbolt CLI — MIT** | Supported Go client/CLI plus a small Go helper exercised the sharing path. Useful for repeatable administration. | The CLI alone is not the shared vault, and user/GPG session credentials need lifecycle handling. Our helper adds another release artifact. | **Companion to Passbolt, not core runtime.** Pin and test the helper; restrict it to named administration operations. Avoid broad secret-read tools offered to coding agents. |
| **13. restic — BSD-2-Clause** | Encrypted snapshot, repository integrity and isolated restore of sample DB/artifacts passed. | Same-laptop storage is not recovery from laptop/disk loss. Sampling small restores does not establish fleet-scale RTO/RPO. | **Keep.** Automate scheduled backups and periodic restores after policy review; use off-site targets in Phase 2. PostgreSQL-consistent dumps, object manifests and key recovery matter more than merely scheduling the executable. [restic](https://github.com/restic/restic) |

### 4.3 Monitoring and incident signals

| Upstream | Why it belongs; recorded use | Where it falls short or overlaps | Better use / alternative / decision |
|---|---|---|---|
| **14. Prometheus — Apache-2.0** | Queried real coordinator counters/gauges and host metrics. Excellent fit for resource, queue, budget and SLO signals. | Current metrics are basic; no full latency/error/cardinality policy or evidence of production alert coverage. It does not store screenshots or explain code defects. | **Keep for baseline metrics.** Add bounded labels and job-age/lease/queue/failure metrics. Do not label every series with a run UUID. [Prometheus](https://github.com/prometheus/prometheus) |
| **15. Grafana — AGPL-3.0** | Provisioned five panels and executed a live query. Familiar operational view separate from test evidence. | Overlaps SigNoz's visualization; maintaining duplicate dashboards can waste effort. | **Keep the small metrics dashboard.** Use TestingAgent UI for run/evidence workflows. If SigNoz becomes the chosen primary observability UI, avoid mirroring every panel. |
| **16. node_exporter — Apache-2.0** | Host memory metrics reached Prometheus. Useful for memory admission, disk pressure and device-host health. | Current container reads a broad host-root mount and disables its container label separation. Global SELinux remains enforcing, but this per-container exception needs scrutiny. | **Keep only the collectors/mounts actually needed.** Prefer a narrowly configured host service or restricted exporter. Do not treat an exporter as a reason to expose host files to job containers. |
| **17. Alertmanager — Apache-2.0** | Synthetic alert deduplication and resolved delivery became an incident. | Current receiver uses the administrator bearer credential; signal resolution is not proof that a code repair worked. | **Keep for metrics alert grouping/routing.** Give it an ingest-only credential; map alerts to a stable environment/component fingerprint. Deduplication should precede expensive agent investigation. |
| **18. OpenTelemetry Collector — Apache-2.0** | Synthetic correlated trace, log and exception were received. Portable telemetry format avoids choosing a vendor at every instrumentation call. | Default local collector exports to debug; installed `@opentelemetry/api` is not a configured Node SDK/exporter. End-to-end job instrumentation is missing. | **Keep the standard; complete actual instrumentation.** Run one chosen collector path per environment. Scrub attributes before export; never attach prompts/secrets indiscriminately. [OTel instrumentation](https://opentelemetry.io/docs/languages/js/instrumentation/) |
| **19. SigNoz — MIT core, separate enterprise terms** | Correlated synthetic trace/log/exception persisted in ClickHouse and were queried. Adds useful distributed investigation once real tracing exists. | Heavier service stack; not needed for a simple local smoke test. The exercise proves ingestion, not automatic diagnosis of our real jobs. | **On-demand observability profile now.** Make it the primary trace/log backend if evaluated positively; compare with an existing company Sentry/Datadog deployment rather than adding all three. |
| **20. SigNoz Foundry — AGPL-3.0** | Pinned deployment templates adapted for rootless Podman; the SigNoz persistence exercise validates that adaptation. | A deployment dependency, not a separate runtime intelligence feature. Our adapted templates do not imply upstream Podman certification. | **Keep only while using SigNoz**, track local template changes and migration notes. Current SigNoz guidance replaces the old bundled Compose installer with Foundry and requires at least 4 GB allocated memory. [SigNoz install guide](https://signoz.io/docs/install/docker/) |
| **21. Gatus — Apache-2.0** | Detected a deliberately unavailable pilot and observed recovery through a webhook. A cheap availability check can avoid unnecessary LLM calls. | Same-host checks disappear with the host; HTTP health may pass while checkout is broken. | **Keep lightweight availability checks.** Combine with a few named browser transactions; move an observer to a separate failure domain later. It should request bounded runbooks, not decide unlimited source changes. |

### 4.4 Test depth, security checks, and operations

| Upstream | Why it belongs; recorded use | Where it falls short or overlaps | Better use / alternative / decision |
|---|---|---|---|
| **22. Schemathesis — MIT** | Generated cases against two pilot API operations with bounded examples. Efficient schema-derived input diversity. | OpenAPI completeness and authenticated/side-effect policy determine usefulness. Passing a small schema exercise is not business-workflow coverage. | **Keep as an API profile.** Use disposable data, bounded examples, reproduction seeds and request minimization. Add targeted invariants for authorization and state transitions. [Schemathesis](https://github.com/schemathesis/schemathesis) |
| **23. k6 — AGPL-3.0** | Two virtual users ran for five seconds against pilot health. Useful for load and performance budgets without an LLM per request. | That exercise proves the runner, not meaningful capacity. Request success alone does not prove business correctness or leak-free behavior. | **Keep as an on-demand load profile.** Add realistic endpoints, latency/error thresholds, ramp, soak, result comparison and explicit staging targets. Do not load personal phones/production by default. |
| **24. Toxiproxy — MIT** | Introduced about 515 ms connection delay and observed recovery on a disposable pilot. Useful for testing timeout/retry/circuit-breaker claims. | Controls connections routed through its TCP proxy; it is not a complete Android network emulator or kernel fault platform. | **Keep as a staging resilience tool.** Correlate the injected fault with expected behavior and recovery; restore the proxy even on cancellation. Never let a diagnosis agent redirect arbitrary production traffic. |
| **25. Gitleaks — MIT** | Synthetic secret detection, redacted output, source/history checks. Cheap deterministic screening. | Pattern detection can miss arbitrary passwords and cannot sanitize pixels, traces or all model context. Allowlist scope matters. | **Keep in CI and the artifact/prompt boundary where applicable.** Combine with secret references and data minimization. A clean scan must not become “no secrets can leak.” |
| **26. Trivy — Apache-2.0** | Real image/config scan; retained findings. Useful baseline supply-chain/configuration signal. | Scanner DB age, duplicate package records, exploitability and fix availability need analysis. It is not a source logic reviewer. | **Keep as a release/on-demand check.** Triage the recorded 58 package records and three config findings before broader deployment; track exceptions with scope and expiry. [Trivy](https://github.com/aquasecurity/trivy) |
| **27. Ansible — GPL-3.0** | Created a scoped recovery marker through a playbook. Useful for controlled remote-host preparation and repeatable runbooks. | One copy task does not establish application auto-healing. Arbitrary playbook execution would be a large privilege surface. | **Defer routine use until multiple hosts/runbooks justify it.** Named, reviewed procedures with preconditions/postconditions; local idempotent commands may be simpler today. |
| **28. Caddy — Apache-2.0** | Reverse proxy reached the dashboard; anonymous admin access was denied by the application. | Current Caddyfile is a proxy, not a complete authentication/TLS boundary. Proxying localhost does not establish remote identity. | **Keep as the future entry adapter if needed.** Add trusted TLS/identity only in reviewed remote deployment; do not add a second identity scheme on top of a company gateway. |
| **29. scrcpy — Apache-2.0** | Five-second device recording with control disabled produced real bytes. Useful for optional operator observation and debugging. | Screen capture sees the display, which can include unrelated notifications/apps. Recording capability is not an internet device farm or an authorization boundary. | **On-demand observation tool.** Route control, if ever authorized, through the same device controller. Do not give simultaneous manual and agent input ownership. [scrcpy](https://github.com/Genymobile/scrcpy) |
| **30. Mailpit — MIT** | Captured synthetic SMTP and read it via the API without external delivery; supported bootstrap/testing. | Local development mail capture is not company email delivery or incident notification infrastructure. | **Development/sharing profile only.** Also useful for testing password-reset flows with synthetic accounts. No need in a headless run with no email workflow. |

### 4.5 Dependencies hidden behind those thirty entries

The service graph also includes the Podman/Compose runtime, Node/npm, Python/uv, JDK, Android SDK/ADB/build tools, Chromium and media tooling, MariaDB for Passbolt, and ClickHouse/Keeper plus SigNoz deployment components. These contribute resource usage, release work and vulnerabilities even when they are not counted as a named integration.

Our packaging should distinguish **source pinned**, **executable installed**, **exercise passed**, **used by real workflow**, and **supported operationally**. One “integrated” flag cannot express all five.

The current source-lock entry for PostgreSQL has an empty license-file list even though its `COPYRIGHT` file exists. That is a metadata correction to make in a later implementation pass. License-less workspace/link entries in the npm inventory are local package records; they should not be reported as thirteen unlicensed external libraries.

## 5. Application libraries and dependency burden

Versions in this section come from the installed repository lock, not the looser `package.json` ranges and not a claim that each is the newest release.

### 5.1 Every direct npm dependency

| Library; locked version | Current role | CTO assessment and better alternative where justified |
|---|---|---|
| `fastify` **5.12.7** | HTTP API and hooks. | Good fit. Split domain modules and use explicit request/result schemas. Moving to Express would not solve the current correctness boundaries; a Rust/Go HTTP framework matters only if the runtime changes. |
| `@fastify/cookie` **11.1.3** | HttpOnly, SameSite local login cookie. | Keep. Replace the reused long-lived admin token with a revocable server-side session for multi-user use. Cookie handling is not an identity provider. |
| `@fastify/static` **10.1.7** | Serves built dashboard assets. | Keep for one-origin simplicity. A separate frontend/CDN is unnecessary locally. |
| `@fastify/multipart` **9.4.0** | Declared but not imported in inspected application code. | Remove if unused after dependency review, or deliberately adopt streaming uploads. Merely installing it does not make the current raw-buffer endpoint stream. |
| `pg` **8.23.1** | PostgreSQL pool and SQL transactions. | Keep. Add versioned migrations and typed repository functions; an ORM is optional, not inherently safer. Transaction helpers and domain constraints matter more. |
| `zod` **4.6.7** | Project/job/artifact schema validation. | Keep and expand to events/results/policies. Export JSON Schema/OpenAPI contracts where needed. Compile-time shared types cannot replace runtime validation. |
| `commander` **14.0.3** | CLI parsing. | Appropriate; keep. Add consistent machine-readable output and exit codes instead of inventing a second CLI framework. |
| `playwright` **1.64.1** | Browser library in worker. | Keep; evaluate the corresponding Playwright Test runner for repeatability, parallel projects and standardized reporting. A full test harness is the missing capability, not a new browser engine. |
| `react` **19.3.1** | Dashboard components. | Keep; improve operator tasks, not a designer canvas. No need for a second frontend framework. |
| `react-dom` **19.3.1** | Web rendering. | Keep with React. React Native does not replace this package for the web. |
| `yaml` **2.9.1** | Maestro parsing and serialized config. | Keep. Reject unexpected tags/features and validate against an allowed command schema; raw-text regex checks alone are brittle. |
| `@aws-sdk/client-s3` **3.1157.0** | S3 upload/get/bucket operations against SeaweedFS. | Keep behind ArtifactStore. Stream objects and avoid loading entire large recordings into RAM. Alternative: filesystem adapter for an intentionally smaller deployment. |
| `@aws-sdk/s3-request-presigner` **3.1157.0** | Declared but not used in inspected runtime. | Remove if unused. Short-lived scoped downloads/uploads could justify it later; signed URLs must not bypass retention/access policy or appear in public reports. |
| `@opentelemetry/api` **1.10.0** | Declared API surface; synthetic integration scripts send OTLP directly. | An API package alone does not install an SDK/exporter. Add a minimal Node SDK/exporter/instrumentation setup only when actually wiring real traces. |
| `undici` **8.12.3** | Root dependency and override; no direct import in inspected runtime. | Keep only with an explicit compatibility/security reason and regression checks. The runtime uses global `fetch`; an npm override does not patch Node's internally bundled fetch implementation. |
| `@earendil-works/pi-coding-agent` **1.4.0** | Declared in coordinator workspace; actually imported by worker repair code. | Keep but move dependency ownership to the worker/agent adapter. Hoisted workspace dependencies hide deployment coupling. Pin/test the adapter boundary. |

All listed direct runtime npm packages are MIT, ISC, or Apache-2.0 according to the lock; the exact labels are retained in the inventory. [Root manifest](/home/dabs/coding/testingagent/package.json), [coordinator manifest](/home/dabs/coding/testingagent/apps/coordinator/package.json), [npm lock](/home/dabs/coding/testingagent/package-lock.json)

### 5.2 Every direct development dependency

| Library; locked version | Assessment |
|---|---|
| `typescript` **5.9.3** | Keep strict compilation. Reduce `any` at network/domain boundaries; strict mode is weakened by explicitly broad types. |
| `tsx` **4.23.15** | Convenient local scripts/worker start. A packaged execution worker should have a deliberate runtime story, usually a built bundle or binary. |
| `vite` **7.3.7** | Appropriate dashboard build tool. No reason to add SSR/Next.js for this operator console. |
| `esbuild` **0.25.12** | Fast Node bundle step. Keep if its bundle is actually the deployment artifact; verify external/native dependencies and source maps. |
| `@types/node` **24.19.2** | Match the Node runtime contract and upgrade together. |
| `@types/pg` **8.23.1** | Useful driver typing; SQL result/domain validation remains our job. |
| `@types/react` **19.3.0** | Keep aligned with React. |
| `@types/react-dom` **19.3.0** | Keep aligned with React DOM. |

### 5.3 Major transitive and non-npm libraries

| Family | What is actually present | Implication |
|---|---|---|
| Pi core | `pi-agent-core`, `pi-ai`, `pi-mcp`, `pi-codemode`, `pi-telemetry`, `pi-tui` at 1.4.0 in the npm lock. | We use SDK/provider/MCP pieces; presence does not mean TUI, telemetry or codemode features are enabled. Avoid making undocumented internals part of our permanent interface. |
| Provider SDKs | Pi transitively brings multiple provider clients; Artemis also includes OpenAI/Anthropic/Google integrations. | Broad provider support expands dependency surface even when one hosted gateway is used. Isolate adapter installs and review telemetry/egress defaults. |
| Artemis agent stack | Python lock includes LangChain/LangGraph, MCP 1.30.0, OpenAI 3.39.0, Pydantic 2.14.1, FastAPI 0.162.0, HTTP clients and device/image libraries. | LangGraph is already an Artemis implementation dependency. It does not mean our coordinator uses LangGraph. Do not wrap it in another agent framework without a gap to solve. |
| Python testing/ops | Schemathesis 4.32.5; ansible-core 2.21.5; Hypothesis and supporting packages. | Keep execution environments separate where upgrade/dependency needs differ. An API fuzzer should not require every mobile-provider SDK as a conceptual dependency. |
| Go Passbolt helper | `go-passbolt` 0.8.3, Go 1.26.6 declaration, ProtonMail crypto/OpenPGP, Cloudflare CIRCL, x/crypto and helpers. | Use these maintained crypto implementations; never recreate cryptography. Pin, update, and test the helper as a narrow profile component. |
| Native/JVM/browser | Maestro CLI 2.12.0, scrcpy 5.0.1, Temurin JDK 17.0.21+9, Python 3.12 environment, uv 0.13.5, browser/tool releases. | CLI lifecycle, ABI, OS packages and device permissions remain part of the product's operational specification. |

The npm lock contains **351 package/location records**, including workspaces and links. The Python lock contains **186 exact version pins plus two editable Artemis source installs**. This review assesses every direct npm library and every selected upstream, and groups transitive families by role. It does **not** claim an individual security/license audit of every transitive package. [npm component inventory](/home/dabs/coding/testingagent/infra/npm-components.lock.json), [Python lock](/home/dabs/coding/testingagent/requirements.tools.lock.txt), [Go helper dependencies](/home/dabs/coding/testingagent/scripts/passbolt-setup/go.mod), [native release lock](/home/dabs/coding/testingagent/infra/native-tools.lock.json)

## 6. Relevant alternatives and reference products

### 6.1 What to learn from the requested references

| Reference | Documented capability relevant here | Application to TestingAgent | Recommendation |
|---|---|---|---|
| **Ito.ai** | PR event → isolated environment → change-focused real-browser testing → evidence/reproduction/severity → optional PR report. It also distinguishes newly introduced from pre-existing failures. [Ito workflow](https://www.ito.ai/docs/how-it-works) | Build a change-aware test plan from base/head revisions and execute comparable checks on both. Preserve a timestamped evidence timeline and explicit seed data. Current TestingAgent has registration/repair, but not this complete PR environment lifecycle. | **Use as a product/workflow reference.** Do not infer its proprietary internals, require GitHub for all users, or mistake mobile-web scenarios for native Android automation. |
| **Ito context and secrets** | Per-repository variables, secrets and seed-data context have different handling. [Ito context](https://www.ito.ai/docs/settings/context-and-secrets) | Give projects explicit test-data contracts. Resolve credential references at the executor; models see account aliases and non-sensitive state. | Adopt the separation of configuration, secret references and seed data. No Ito integration is currently implemented. |
| **Datadog** | Managed synthetic mobile testing and monitoring; locator “self-healing” adapts element identification after successful runs. [Datadog mobile tests](https://docs.datadoghq.com/synthetics/mobile_app_testing/) | Useful benchmark for synthetic transactions tied to telemetry. Locator maintenance, source repair, and operational recovery are three different forms of healing. | **Alternative managed observability/testing backend** if the company already uses it or operational savings justify its cost. Do not add it alongside every self-hosted backend by default. |
| **Sentry/Seer** | Connects issue/telemetry/code context to root-cause analysis, solution and patch/PR stages. The API exposes asynchronous issue-fix stages and a stopping point. [Seer](https://docs.sentry.io/product/ai-in-sentry/seer/), [Seer API](https://docs.sentry.io/api/seer/start-seer-issue-fix/) | A valuable external incident source or optional investigation adapter. Normalize Sentry issue IDs and evidence into our incident contract; avoid two independent agents modifying the same revision. | **Integrate existing Sentry context before recreating its issue-debugging features.** Seer is not automatically available merely because Sentry is self-hosted; verify edition/account support separately. |
| **Cypress** | Strong in-browser test/debugging experience, E2E and component workflows; current docs describe browser/automation tradeoffs and no native-mobile testing. Multi-tab workflows have a Puppeteer plugin rather than native support. [Cypress tradeoffs](https://docs.cypress.io/app/references/trade-offs), [Cypress FAQ](https://docs.cypress.io/app/faq) | A project may already own a useful Cypress suite. Execute that suite as a declared test adapter rather than rewriting it. | **Keep Playwright as our default.** Add a Cypress runner only for an onboarded project that needs it. No benefit in maintaining parallel default suites for identical coverage. |
| **CodeRabbit** | PR/CLI/IDE review, contextual learnings, risk/CI checks; supported Git integrations include GitHub, GitLab, Azure DevOps and Bitbucket. Self-managed GitLab has its own onboarding. [CodeRabbit overview](https://docs.coderabbit.ai/), [GitLab integration](https://docs.coderabbit.ai/platforms/self-hosted-gitlab) | External review can supplement a patch with a different evidence source. It does not replace executing our requirements. Findings should be versioned against the exact candidate commit. | **Optional reviewer adapter**, particularly if already licensed. Do not pay for it merely to duplicate the existing small verdict call. Forgejo support is not established by these sources. |
| **GitHub alternative: Forgejo** | Git hosting, pull requests, actions and repository webhooks in a self-hosted forge. [Forgejo docs](https://forgejo.org/docs/latest/user/), [webhooks](https://forgejo.org/docs/latest/user/repository/webhooks/) | A good candidate for a small company-owned forge if one is actually needed. Our internal change event should not be GitHub-specific. | Prefer the company's existing forge; otherwise evaluate Forgejo first for a lightweight internal deployment. A new forge is not required to improve this testing tool. |
| **Gitea / GitLab CE** | Gitea offers repository webhooks; GitLab offers a self-managed community edition and larger integrated platform. [Gitea webhooks](https://docs.gitea.com/usage/repository/webhooks/), [GitLab installation](https://about.gitlab.com/install/) | Alternatives when governance, CI, permissions or existing adoption favor them. | Choose one forge ecosystem when required. Do not run three local forges to claim compatibility. Validate each provider's payload, signature, permissions and status API through an adapter contract. |

Ito, Sentry, CodeRabbit and Datadog cover different parts of the loop. Comparing them as if all were interchangeable “AI testing tools” would conceal the real purchasing decision: browser QA, issue debugging, code review, and observability.

### 6.2 Agentic tooling: useful sophistication without another stack

| Capability gap | Candidate | Specific value and decision |
|---|---|---|
| Standard web regression harness | **Playwright Test** | Fixtures, browser projects, reporters, retry reporting and trace retention. Prefer it over extending our small ad hoc harness indefinitely. Keep original failed attempts visible; retries must not erase flakiness. [Playwright agents](https://playwright.dev/docs/test-agents) |
| Web test authoring/exploration | **Playwright planner/generator plus CLI/skills or MCP** | Upstream offers planner, generator and healer agents. The MCP project also explicitly discusses CLI+skills as a lower-context choice for coding agents. Evaluate one discovery surface; keep the same underlying session/controller. **Do not let a healer weaken immutable acceptance tests.** Proposed test-maintenance patches need a separate review path. [Playwright MCP](https://github.com/microsoft/playwright-mcp), [CLI](https://github.com/microsoft/playwright-cli) |
| Mobile agent inspection | **Maestro MCP / Artemis MCP** | Reuse upstream screen inspection/task tools behind our controller and artifact policy. Exposing their unrestricted tools directly would bypass our package/device policy. First compare the adapters with direct CLI invocation on the same journeys. |
| Portable skill packaging | **Agent Skills format** | A versioned `SKILL.md` with supporting scripts/references teaches a caller how to operate our workflow. Useful across company Pi/Codex/Claude environments; not an enforcement mechanism. [Agent Skills specification](https://agentskills.io/specification) |
| General external coding agent | **Claude Agent SDK / Codex supported integration** | Make them optional implementations of a patch-producing executor. Keep tests, credentials and merge policy outside that executor. Claude's SDK exposes its loop/tools in Python/TypeScript. [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview) |
| Many model providers, protocol conversions and centralized budgets | **LiteLLM** | A possible replacement for an increasingly custom gateway, with virtual keys, spend tracking and routing. **Do not put a second authoritative budget database beside ours.** Keep project policy in TestingAgent; designate one ledger/reservation authority. Evaluate only if multiple API protocols/providers become real requirements. [LiteLLM gateway](https://docs.litellm.ai/docs/proxy/quick_start) |
| Generic PG job infrastructure | **pg-boss** | Could replace maintenance-heavy generic queue code while retaining PostgreSQL. Its queue guarantees cannot fence a physical phone by themselves. Run crash/duplicate/cancellation conformance before migration. [pg-boss](https://github.com/timgit/pg-boss) |
| Durable multi-stage workflows lasting hours/days | **Temporal** | A credible later alternative when durable timers, compensation and long external waits dominate. Adds server/runtime/operational cost; unnecessary for the current bounded local sequence. External activities still need idempotency. [Temporal workflows](https://docs.temporal.io/workflows) |
| Complex agent graphs | **LangGraph** | Useful when branching/resumable agent state is a demonstrated need. Artemis already uses related dependencies. Do not add a second orchestrator around Pi just to implement a short fixed lifecycle. [LangGraph overview](https://docs.langchain.com/oss/python/langgraph/overview) |
| Native mobile capability missing from Maestro | **Appium/UiAutomator2, or app-owned instrumented tests** | Add a driver only for a concrete limitation such as a required native interaction or an existing Appium suite. Unit/instrumented tests can prove app internals more cheaply than screenshot reasoning. [Appium](https://appium.io/docs/en/latest/intro/) |
| Cheap accessibility signal | **axe integration through Playwright** | Finds specific machine-detectable web accessibility problems. Good addition to named journeys; does not establish complete accessibility or usability. [Playwright accessibility guide](https://playwright.dev/docs/accessibility-testing) |

**Smallest justified additions to evaluate first:** Playwright Test, an official MCP SDK for the outward adapter, and actual OpenTelemetry SDK/exporter instrumentation. A typed decision transport is a narrow gateway feature, not a reason to install an entire agent platform. Everything else needs an onboarding case or measured operational problem.

## 7. Multi-model decisions and cost

### 7.1 What we do now

The public OpenRouter chat-model catalog was fetched during this research. All five current free IDs were present and advertised tool support; the vision model advertised image input. This check did not perform inference or verify current account capacity.

| Role | Current ID | Actual use in our main flow |
|---|---|---|
| Triage | `liquid/lfm-2.5-2.6b:free` | Configured/probed; not an automatic incident-routing stage. |
| Coding | `cohere/north-mini-code:free` | Pi source repair. |
| Vision | `nvidia/nemotron-3.5-super-vl:free` | Artemis nodes share this alias. |
| Verification | `recursive/flint-v1.0:free` | Separate structured patch verdict after checks. |
| Escalation | `nvidia/nemotron-3-ultra-550b-a55b:free` | Configured/probed; no general escalation policy currently implemented. |

Catalog presence, advertised capabilities, and a previous successful probe are different facts. Preserve all three timestamps. Free variants have capacity/rate limitations; a failure should queue, select an allowed equivalent, or remain blocked, never silently enable paid use. [OpenRouter public catalog](https://openrouter.ai/api/v1/models), [free variants](https://openrouter.ai/docs/guides/routing/model-variants/free)

### 7.2 Luna and Jev: the actual distinction

**Luna is a model family; Luna Decisions is a typed decision interface. Jev is a typed decision model, not a coding-agent replacement.** Generative models should produce plans/patches. Decision models can cheaply answer constrained questions about the evidence.

| Option | Primary-source facts checked for this review | Good TestingAgent use | Boundary |
|---|---|---|---|
| **OpenAI Luna Decisions** | Direct endpoint `POST /v1/decisions` with `gpt-6-luna`. Accepts text, images and JSON; predicate/choice/score answers, with probabilities and confidence where applicable. Direct uncached input price is **$0.10/M tokens**, no output-token charge; caching/regional/long-context rules differ. [Official Decisions guide](https://developers.openai.com/api/docs/guides/decisions) | Classify failure family; choose diagnostic playbook; prioritize a screenshot inspection; route uncertain cases to an expert. | Does not write a patch or execute a tool. Refusal/missing answers are explicit outcomes. Thresholds require our labeled data. |
| **TypeSafe Jev** | Native endpoint `POST /v1/systemone`. Official models page lists `jev-1.14.0` and `jev-1.13.0` at **$0.042/M input tokens**, free output; normal text limits are 64k/request and 32k/question. Aliases can move. [TypeSafe models](https://docs.typesafe.ai/models) | Narrow text classification, relevance, candidate ranking and runbook routing; many related questions can share evidence. | Jev is not a chat/code generator. Its confidence is derived from the answer distribution, not proof that a decision is correct. [Coding-agent guidance](https://docs.typesafe.ai/introduction/coding-agents), [confidence](https://docs.typesafe.ai/confidence) |
| **OpenRouter Decisions** | Documents `POST /api/alpha/decisions`, distinct from chat completions, including versioned Jev and Luna Decisions IDs; `/api/v1/systemone` is another Jev surface. Same OpenRouter account can be used. [Decisions API](https://openrouter.ai/docs/api/api-reference/alphadecisions/submit-a-decisions-request), [Jev integration](https://openrouter.ai/docs/guides/community/jev) | Avoid another account when a future paid research budget is approved; add a separate typed transport to our existing broker. | It is an alpha endpoint with its own model discovery/schema/pricing. IDs need not appear in the chat-model catalog. Native and gateway contracts are not interchangeable. |
| **Generative GPT-6 Luna** | General model price shown by OpenAI is **$0.10/M input, $0.50/M output** at standard short-context rates. Chat Completions function calling has a reasoning-effort restriction; Responses has a different capability surface. [Official Luna model page](https://developers.openai.com/api/docs/models/gpt-6-luna) | A candidate low-cost coding/triage model to benchmark if paid mode returns. | Do not assume our current OpenAI-compatible chat adapter supports every Responses/reasoning feature. This is separate from Decisions pricing. |
| **Small current free model** | Already integrated through our gateway, with previous probes and live repair evidence. | First baseline for low-risk tasks and a schema-constrained classification experiment. | Structured JSON does not automatically provide a calibrated distribution. Free throughput and provider reliability may dominate operating cost. |

Important source discrepancy: TypeSafe's native models page describes text as the normal supported input. Its separate images documentation allows image/Box experiments behind `TypeSafe-Danger-Zone-Images: true` and explicitly says they are not production-ready. OpenRouter's Jev documentation exposes multimodal/long-context features with different limits. **Use a per-provider capability matrix and exact version; do not advertise all Jev routes as production-ready vision.** [TypeSafe images](https://docs.typesafe.ai/images), [OpenRouter multimodal decisions](https://openrouter.ai/docs/guides/community/multimodal-decisions)

Also, the chat catalog includes `typesafe/jev-router` with variable-price sentinel values. That is a model-routing product, not simply the typed Jev endpoint. Our free-only gateway correctly does not admit nonzero pricing; future paid logic must also reject negative/unknown prices instead of treating a router sentinel as a negative cost. No router should select a downstream model outside our explicit cost, data and capability policy.

**No Luna/Jev inference benchmark was run here.** Current free-only policy would block these priced experiments. Documentation and advertised capabilities justify an evaluation, not a production selection.

### 7.3 A small routing cascade

Proposed sequence:

1. **Code first:** normalize exit codes, assertion IDs, device status, recent deployments and known fingerprints. Exact “device offline” evidence does not need an LLM to discover that the device is offline.
2. **Decision model only when semantics matter:** classify an unfamiliar failure, select a diagnostic skill, or judge relevance of a retrieved lesson. Include `unknown`/`insufficient_evidence`.
3. **Cheaper executor:** perform one bounded investigation/patch attempt with the relevant tools and a concise evidence packet.
4. **Independent execution:** run protected assertions against the rebuilt candidate. A model's confidence cannot replace this step.
5. **Senior specialist on escalation:** use a stronger hosted model for ambiguous architecture, repeated failed hypotheses, concurrency defects or security-sensitive analysis. Give it the evidence and a precise question; do not replay every prior transcript.
6. **Bounded outcome:** verified candidate, rejected candidate, infrastructure interruption, or open incident with an actionable blocker.

Illustrative internal decision contract, **not a provider's wire schema**:

```json
{
  "schemaVersion": "decision.v1",
  "task": "route_failure",
  "evidenceRefs": ["artifact:assertions", "artifact:trace-summary"],
  "features": {
    "engine": "maestro",
    "assertionId": "checkout.total",
    "deviceConnected": true,
    "reproduced": true,
    "priorAttempts": 1
  },
  "allowedRoutes": [
    "deterministic_runbook",
    "cheap_source_investigation",
    "vision_investigation",
    "senior_analysis",
    "insufficient_evidence"
  ],
  "policyVersion": "routing-policy.v1"
}
```

Persist provider, exact returned model version, question/rubric version, input artifact hashes, distribution, selected route, latency, usage and the eventual independently verified outcome. Authorization is checked again after routing.

Do not ask a decision model “is it safe to do anything needed?” Ask narrow questions such as “does this evidence indicate a transport interruption?” or “which diagnostic family fits?” Code combines those answers with hard policy.

### 7.4 Use a senior model as expertise, not permanent narration

A stronger model can produce a short investigation plan, define discriminating tests, review an API contract, or critique a low-cost model's candidate. Persist the approved plan as a small versioned skill/runbook so a cheaper model can execute subsequent cases.

Do not distill unverified senior advice into permanent policy. Validate it on held-out incidents and retain provenance. Cross-model agreement helps identify ambiguity; it does not establish truth because models can share the same misconception.

For high-risk cases, skip the cheap attempt when the expected damage or rework is larger than the saving. Cost routing should include task risk, uncertainty and available evidence, not just token price.

### 7.5 Ten models do not automatically make a task cheaper

Ten concurrent identical investigations roughly multiply inference and evidence-processing cost. Latency only improves for independent work; a physical-device journey remains sequential and exclusively controlled.

Useful parallelism is **different questions against isolated resources**: one agent investigates API logs, one reads the changed code, another designs a reproduction. Each returns a compact typed result. A single controller owns each live browser/device, and a single selected patch is verified.

Start with one executor plus one independent reviewer and optional senior escalation. Increase parallelism only when measured time-to-verified-result improves under the same cost and error constraints. The current two-model-task cap is a valid laptop default; it is not a future architectural ceiling.

Cost model:

```text
expected cost = routing + cheap attempt
              + P(escalation) × senior attempt
              + independent verification
              + retry / environment / storage / operator costs

cost per verified resolution = total costs / independently verified resolutions
```

Illustration, **not a measured saving**: routing $0.000084, cheap attempt $0.004, 30% escalation at $0.10, verification $0.003 gives $0.037084 per task. Senior-only plus the same verification is $0.103. If cheap-first creates enough failed fixes or extra reviews, that apparent saving disappears. The routing figure corresponds to 2,000 input tokens at Jev's published native text rate; provider-specific billing must be measured.

### 7.6 Token reduction with direct application impact

| Change | Why it should help here | Guard against |
|---|---|---|
| Send an evidence index, then retrieve relevant sections | Avoids sending full console, trace and source histories to every model. | Missing the decisive evidence; retain raw originals privately. |
| Stable DOM/accessibility selectors and UI hierarchy before images | Routine navigation often does not need expensive screenshot reasoning. | Canvas/custom-drawn UI and inaccessible controls still need images. |
| Screenshots at transitions/failures, with targeted crops | Reduces repeated full-display image context in exploration. | Cropping away the error, or redacting only one copy while traces retain another. |
| Convert a discovered journey to Playwright/Maestro regression | Known paths execute without an LLM choosing every step. | Overfitting one data seed or silently repairing a wrong expected result. |
| Named diagnostic commands and structured results | Reduces shell narration and repeated parsing of large logs. | Allowing a tool argument to become arbitrary code or a host path. |
| Patch edits instead of whole-file replacement | Smaller model output and clearer review. | Brittle line offsets; bind patch to the exact source hash. |
| Retrieve lessons by relevance and version | Better context than the last ten successes regardless of similarity. | Memory poisoning, stale guidance and exposure of private data across projects. |
| Cache stable prefixes and read-only decisions when supported | Avoids paying repeatedly for identical context. | Cross-project cache leakage or stale results after code/model/policy changes. |
| Limit reasoning/output by task class | Avoids exhausting output in internal reasoning before producing a verdict. | Setting limits so low that retries cost more than a usable first result. |

The current byte-based reservation is conservative for text but is not an exact tokenizer or a complete provider billing model. Before paid expansion, test images, caches, reasoning tokens, retries, variable-price routers and timeouts. Keep uncertain costs reserved until reconciliation; set provider/account limits as an additional ceiling. A local post-hoc ledger cannot guarantee an upstream account never overspends.

### 7.7 A current generative-model shortlist, separate from Decisions

The original plan's DeepSeek V3.2 / Gemini 2.5 / Sonnet 4.5 examples should not become permanent recommendations. The research checked newer candidates without changing the installed aliases.

The following are **evaluation candidates**, not a ranking of comparable execution quality. OpenRouter IDs and short-context text list rates were observed on 27 October 2026; amounts are USD per million input/output tokens, excluding caching, reasoning volume, tools, media and special processing tiers.

| Candidate OpenRouter ID | Input / output | Evaluation role here |
|---|---:|---|
| `deepseek/deepseek-v4.1-flash-1017` | $0.15 / $0.60 | Candidate cheaper executor, including a measured vision comparison. |
| `anthropic/claude-haiku-5.5` | $0.10 / $0.50 at short context | Candidate cheap executor/triage with a different model family. |
| `google/gemini-3.5-flash-lite` | $0.30 / $2.50 | Candidate multimodal executor; compare total actions/tokens rather than the “Lite” name. |
| `anthropic/claude-sonnet-5.5` | $2 / $10 | Candidate senior investigation/review. |
| `anthropic/claude-opus-5.5` | $4 / $20 | Candidate for difficult coding/architecture cohorts. |
| `anthropic/claude-fable-5.1` | $10 / $50 | Expensive expert comparator; use only if measured extra validity justifies it. |

Source for exact gateway IDs/rates: [OpenRouter model catalog](https://openrouter.ai/api/v1/models). Anthropic's direct pricing confirms the displayed family rates, with **higher Haiku 5.5 rates above 100,000 prompt tokens**; other tier/cache rules also apply. Google's direct pricing documents Flash-Lite's standard rates. Gateway totals need not match direct-provider billing. [Anthropic pricing](https://platform.claude.com/docs/en/about-claude/pricing), [Google pricing](https://ai.google.dev/gemini-api/docs/pricing)

DeepSeek's official documentation says `deepseek-flash` currently resolves to V4.1-Flash-1017, and older V4 Flash names can be compatibility aliases to newer models. The public gateway also lists other Flash aliases at different rates. Record the exact returned identity and provider rather than assuming an old name preserves an old model. [DeepSeek API model mapping](https://api-docs.deepseek.com/quick_start/pricing)

Recommended evaluation order, if paid experiments are later approved: existing free baseline; Luna/Haiku/DeepSeek cheap candidates; Sonnet-class escalation; only then the more expensive expert. Choose per cohort. Model-family diversification is useful to test, but no independent verification standard should depend on all models agreeing.

Anthropic's own optimization guidance separates token hygiene/caching from quality tradeoffs such as model choice and effort, and recommends task-level measurement. That matches the proposed evaluation; it does not prove any specific saving for us. [Cost/intelligence guidance](https://platform.claude.com/docs/en/about-claude/models/optimizing-for-cost-and-intelligence)

Finally, “free” is not a data-handling policy. Google's native free and paid tiers explicitly differ in whether content is used to improve products. Do not assume that rule maps unchanged onto OpenRouter or every provider; apply an explicit provider/data policy before sending company source or screenshots. Secret removal alone does not make all proprietary context suitable for any endpoint.

## 8. Behavior, simulation, and learning

### 8.1 What Aaru actually establishes

For a six-year-old: imagine a school of pretend people. Give them different information and ask the same question. Count their answers, then compare those counts with answers from real people. If the pretend class is often wrong, change how you use it or say that you do not know.

Aaru's summary reports audience-matched agent populations responding to questions and evaluation across 2,993 questions. It reports distribution errors, not a percentage of UI tests passed. A high correlation is not “97% of humans reproduced.” [Aaru summary](https://aaru.com/publications/population-simulation-at-the-replication-floor-summary)

The technical article adds critical details: production uses alternative data, while this evaluation restricts retrieval to date-filtered Exa results and excludes some confidential sources. It says its population generator and row-level behavioral-trajectory model are **not language models**. Its published evaluation focuses on univariate answer distributions; row-level coherence and higher-order relationships are separate work. Exact proprietary training/processing internals are not supplied. [Aaru methodology](https://aaru.com/publications/population-simulation-at-the-replication-floor-research)

**Implication for us:** adding persona prompts to hosted LLMs does not reproduce Aaru's method or validate population fidelity. We should borrow the discipline of matching a target population, measuring uncertainty and comparing with observed outcomes. We should not claim to simulate billions of people or infer causal behavior from our pilot.

### 8.2 A practical behavior model for testing

Use a small, explicit scenario description:

```json
{
  "persona": "returning_customer",
  "goal": "complete_checkout",
  "knowledge": "knows_saved_address",
  "behavior": {
    "repeatSubmit": true,
    "interruptAfterPaymentRequest": true,
    "retryAfterTimeout": true
  },
  "environment": {
    "client": "android",
    "networkProfile": "bounded_delay",
    "accountFixture": "synthetic-customer-A"
  },
  "invariants": [
    "at_most_one_charge_per_idempotency_key",
    "order_total_equals_confirmed_items"
  ],
  "seed": 417
}
```

The explorer can discover how to reach checkout. The regression executor repeats known actions. API checks establish idempotency; UI assertions establish what the user sees; traces show the request path. Toxiproxy can introduce a controlled delay to test a hypothesis. Multiple browser contexts or separate devices can exercise conflicting clients.

A behavioral distribution should come from consented, minimized aggregate product data or explicitly declared assumptions: common flows, error paths, session timing, locales, device classes and accessibility modes. Avoid demographic stereotypes as a substitute for measured requirements. “Impatient double click” is a test action; “all people of a certain age behave this way” is an unsupported inference.

Start with risk-based and pairwise scenario coverage rather than enumerating every persona × screen × model × device combination. Preserve scenario seed, app build, fixture version and environment so a finding is reproducible.

### 8.3 What self-learning can mean without owning models

Hosted model weights already provide neural inference. Our application cannot silently update those weights. If the requirement is literally “our own neural network changes its weights after each job,” that is a separate training system and conflicts with the current no-own-model direction.

Useful adaptation can still happen:

1. Capture the initial failure and the proposed cause separately.
2. Record actions, versions, costs, tests, patches, failed hypotheses and outcome.
3. Promote only independently verified findings into a lesson candidate.
4. Retrieve relevant lessons for later jobs, with project/build/tool versions and expiry.
5. Compare prompt, model-route and runbook variants on a frozen replay set.
6. Promote a challenger only when verified success improves within cost/latency and safety constraints.
7. Retain rollback and audit history; never let a lesson alter permissions or protected acceptance.

This is **evidence-driven policy and workflow improvement using hosted neural models**. It is more accurate than calling the existing ten-lesson lookup neural self-optimization.

Initially use simple per-task outcome statistics and a versioned routing table. Consider a contextual bandit only after enough labeled outcomes exist, with safe bounded exploration on disposable/staging jobs. A bandit is not required to achieve useful learning.

### 8.4 Probable cause versus established cause

Store a hypothesis as `{claim, supportingEvidence, contradictingEvidence, nextExperiment, status}`. A model probability ranks hypotheses; it does not make one causal.

Example: a checkout timeout might come from a UI bug, API slowness, device disconnection or a provider issue. Inspect transport and trace evidence first. Reproduce in a controlled environment, inject/remove one fault, and compare candidate versus baseline. A successful retry alone cannot establish which cause was fixed.

Never optimize a router on “agent said resolved.” Use protected test outcomes, correct incident matching, deployment identity and later regression/recurrence signals. Otherwise self-learning reinforces our own false positives.

## 9. A detachable workflow

### 9.1 Put the durable contract outside Pi

The core asset should be the testing lifecycle, policy, evidence and independent verification. Pi is one implementation of a task executor.

Proposed modular boundaries, initially in the existing monorepo/process where appropriate:

| Module | Owns | Must not own |
|---|---|---|
| Workflow coordinator | Run state, idempotency, deadlines, resource requests, retries, transitions and policy decisions. | Model-generated changes to its own acceptance or authorization. |
| Evidence service | Artifact identity, provenance, access, retention, upload recovery and evidence completeness. | Deciding a product requirement passed merely because a screenshot exists. |
| Execution broker | Named actions, sandbox launch, device/controller leases, secret resolution and network policy. | Interpreting arbitrary model prose as permission. |
| Test adapters | Playwright, Maestro, Artemis and declared API/load/command checks. | Independent authority to reset any device or run any host command. |
| Coding-agent adapter | Pi first; company Pi/Claude/Codex later; investigation and candidate patch. | Final acceptance, credential access, deploy privileges, or uncontrolled retries. |
| Verification component | Protected test bundles, exact candidate build and outcome attestation. | Editing the candidate or accepting its own rewritten tests as proof. |
| Integration adapters | MCP, CLI, REST/events, forge webhooks and monitor inputs. | A second copy of the workflow's business logic. |

This is **logical separation**, not a recommendation for seven microservices. Separate the processes where trust/resource boundaries require it; keep the remaining modules local and simple.

```mermaid
flowchart LR
  CALL[Company Pi / Codex / Claude / CI / UI] --> FACE[CLI + REST + MCP adapters]
  FACE --> CORE[Versioned workflow and policy]
  CORE --> EXEC[Execution broker]
  EXEC --> WEB[Playwright]
  EXEC --> ANDROID[Artemis or Maestro]
  EXEC --> CODE[Pi or external coding adapter]
  CORE --> VERIFY[Protected verification]
  EXEC --> EV[(Evidence store)]
  VERIFY --> EV
  CORE --> STATE[(PostgreSQL)]
  CORE --> ROUTE[Policy-constrained model broker]
```

### 9.2 Two integration modes, with one owner of repair

**Testing-as-a-tool:** the calling company Pi/Codex/Claude agent owns code changes. It asks TestingAgent to test a registered revision, receives evidence, edits its own isolated candidate, and asks for verification. TestingAgent does not start another coding agent unless explicitly requested.

**Managed test-and-repair:** the caller submits a bounded workflow with a repair policy. TestingAgent owns the attempt lifecycle and invokes its configured coding adapter. The caller observes, cancels, or requests more context; it does not concurrently modify the same candidate.

Both modes return the same evidence and verification envelope. This avoids an outer agent endlessly asking an inner agent to “keep fixing” while neither owns completion.

### 9.3 Contract to standardize before more plugins

Proposed fields:

```json
{
  "schemaVersion": "testingagent.run.v1",
  "runId": "opaque-run-id",
  "idempotencyKey": "caller-scoped-stable-key",
  "projectRef": "registered-project",
  "source": {
    "repositoryRef": "approved-repository",
    "baseCommit": "immutable-base",
    "candidateCommit": "immutable-candidate",
    "acceptanceBundleHash": "sha256-of-protected-tests"
  },
  "environmentRef": "approved-staging-environment",
  "scenarioRef": "checkout-retry-v3",
  "requiredCapabilities": ["android", "maestro"],
  "resourcePolicyRef": "device-and-build-policy-v1",
  "repairPolicy": "candidate_only",
  "budgetPolicyRef": "free-only-v1",
  "credentialRefs": ["test-account/customer-A"],
  "deadlineSeconds": 600
}
```

No raw provider keys, arbitrary filesystem paths or untrusted shell strings belong in this request. A credential reference is resolved only after authorization on the execution host. The model receives a test-account alias, not the secret.

Results should include:

- Distinct `executionStatus`, `testOutcome` and `incidentStatus`.
- Explicit `blocked`, `unknown`, `cancelled`, infrastructure error and missing-evidence reasons.
- Exact source/build/environment/scenario/acceptance identities.
- Attempt history, commands/action IDs, assertions, artifact hashes and redaction state.
- Verification issuer, tested candidate and acceptance bundle.
- Model/provider versions, aggregate usage/cost and unresolved reservations.
- Candidate patch/branch and separate integration/deployment result.

A useful state sequence is:

```text
accepted → queued → leased → executing → awaiting_evidence
         → failed_product | failed_infrastructure | blocked | cancelled

failed_product → reproduced → candidate_prepared → verifying
              → rejected | verified_candidate

verified_candidate → integrated_if_policy_allows
                   → live_requirement_verified → resolved
```

An alert returning healthy can close the corresponding availability observation. It cannot close a source-defect incident without the required reproduction/build check.

### 9.4 Outward MCP surface

Expose a small TestingAgent server using an official SDK, with negotiated protocol support and conformance tests. Avoid extending the current twelve-line, context-only MCP server into a full authentication/workflow platform by hand. The SDK catalog includes supported TypeScript and other language SDKs. [Official MCP SDKs](https://modelcontextprotocol.io/docs/sdk)

Proposed tools:

| Tool | Effect |
|---|---|
| `projects_list` | List projects visible to this caller. |
| `capabilities_get` | Return allowed engines, devices, environments and policy limits. |
| `runs_start` | Submit a named test/workflow; immediately return durable run ID. |
| `runs_get` / `runs_cancel` | Observe/cancel an authorized run. |
| `evidence_get` | Retrieve a bounded artifact summary or authorized resource reference. |
| `incidents_get` | Read evidence-backed incident state. |
| `repairs_propose` | Request a bounded candidate repair when caller policy permits. |
| `verification_start` | Verify an exact candidate against protected checks. |

Do not expose `shell_anything`, `read_any_secret`, generic arbitrary ADB, or unconstrained production “heal” tools. Let the host enforce the policy even if a caller ignores its skill instructions.

Use stdio for a local companion and Streamable HTTP for a remote service; both are standard MCP transports. A long run should return a durable ID rather than requiring one tool connection to stay alive for hours. Newer task features can be added after client compatibility testing. [MCP transport specification](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)

Current Codex documentation supports consuming stdio and Streamable HTTP MCP servers. Claude Code documents MCP consumption too. Accordingly, **TestingAgent should be the MCP server both agents call**. Do not depend on old advice that runs Codex itself as an MCP server; current OpenAI guidance says that server was removed and exposes App Server for richer embedding. App Server is a separate adapter with version-specific schemas; its remote/WebSocket deployment has documented experimental limitations. [Codex MCP](https://learn.chatgpt.com/docs/extend/mcp?surface=cli), [Codex App Server](https://learn.chatgpt.com/docs/app-server), [OpenAI migration notice](https://developers.openai.com/blog/openai-for-developers-2025), [Claude MCP](https://code.claude.com/docs/en/mcp)

### 9.5 Skills and plugins

Proposed portable skills:

| Skill | Teaches the caller |
|---|---|
| `testingagent-triage` | Read a failure packet; separate app failure, transport failure, provider failure and missing evidence. |
| `testingagent-web-reproduce` | Select a named web scenario; preserve original artifacts; return assertion IDs. |
| `testingagent-android-reproduce` | Discover permitted device/package capabilities; select Artemis discovery or Maestro replay; respect ownership. |
| `testingagent-repair-candidate` | Prepare the smallest source change within policy and request protected verification. |
| `testingagent-verify` | Check build/acceptance identity; reject missing evidence; distinguish candidate verified from live resolved. |

Load metadata first and only the relevant skill body/reference when needed. This reduces context and makes behavior portable. An approved skill may contain scripts, but script hashes, dependencies and action capabilities belong to the trusted installation manifest.

The current `noSkills` setting should become a **curated skill allowlist**, not an invitation to load arbitrary repository extensions. A proposed skill improvement is a versioned candidate tested on replay cases before promotion.

MCP supplies controlled live actions; a skill teaches their workflow; a plugin packages those pieces for a particular host. Keep packaging separate from the domain API. Official OpenAI documentation describes the same distinction between skills and MCP-backed actions. [OpenAI skills concept](https://developers.openai.com/plugins/concepts/skills)

### 9.6 Shared CLI, webhooks, agent protocols, and UI

| Surface | Appropriate use | Boundary and recommendation |
|---|---|---|
| **CLI with JSON output** | Local agents, CI and shell workflows. | Version output schema and exit codes. Use durable IDs. Do not screen-scrape another agent's interactive terminal. |
| **REST + event stream** | Dashboard, external workflows, worker communication. | One service layer under all transports. Add cursor-based event retrieval/SSE for observation before inventing bespoke protocols. |
| **Webhooks** | PR change, deployment marker, external alert, run completion. | Verify signature over raw bytes; replay/timestamp policy; event deduplication; fast acknowledgment and durable queue. Outbound delivery uses an outbox, retry/dead-letter policy and scoped destinations. |
| **MCP** | Tools/resources consumed by coding and company agents. | Best first portable agent-facing interface. Tool descriptions do not replace access control. |
| **A2A** | Independent agent services delegating durable tasks and artifacts across organizational boundaries. | Evaluate when an actual peer agent requires it. It complements MCP, not a prerequisite for the first plugin. [A2A](https://a2a-protocol.org/latest/) |
| **Agent Client Protocol (ACP)** | Editor/IDE talking to a coding agent. | Useful if the dashboard becomes an editor client; not our worker scheduling protocol. [ACP](https://agentclientprotocol.com/get-started/introduction) |
| **Native vendor SDK/App Server** | Deep embedding of an external coding agent with structured events/approvals. | Optional AgentExecutor adapter; version pin and separate account/cost reporting. |
| **UI** | Triage, evidence timeline, candidate comparison, device/controller state, cost and policy visibility. | Keep the operational UI. No Penpot/canvas requirement. Show facts and uncertainty rather than a decorative autonomous-agent animation. |

## 10. Multiple devices, remote hosts, and streaming

### 10.1 Scope versus implementation

The database can hold multiple workers/devices and leases. The host worker polls serially, and current paths/package rules are local and pilot-specific. That is a useful starting point, not a validated distributed device farm.

The remote design should put the expensive/sensitive execution near the target. A device host runs ADB, Maestro, Artemis and capture. The coordinator schedules and stores metadata/evidence. Browsers/builds can run on a different host from mobile tests.

### 10.2 A practical personal-device arrangement

**First choice:** phone → USB → a trusted companion laptop/mini-PC → outbound authenticated connection to coordinator.

The companion owns its ADB server and advertises only explicitly approved device/package operations. It spools locally during internet interruptions. No public ADB port is needed. A developer can run the same companion locally while the coordinator is elsewhere.

**Wireless alternative:** Android 11+ supports paired wireless debugging. Pair intentionally on a trusted local network and keep the worker next to that connection. Availability across network changes and device sleep needs actual testing. Never expose raw ADB as the public remote-control API. [Android ADB documentation](https://developer.android.com/tools/adb)

**A phone merely having internet is insufficient.** A regular Android app cannot obtain arbitrary ADB/system control just because it is online. An on-device companion would need a separately evaluated set of permissions and capabilities. Screen-capture MediaProjection requires user authorization; current Android versions impose session/foreground-service requirements. A viewer/stream does not grant input control. [Android MediaProjection](https://developer.android.com/media/grow/media-projection)

For the immediate laptop, keep USB and the pilot restriction. For later remote hosts, prefer dedicated test devices/emulators over unrestricted personal phones, particularly for fault injection, reset, multi-account testing and privacy.

### 10.3 Resource scheduling that scales without chaos

- Define globally stable device identities plus host ownership. A raw serial is not the entire authorization model.
- Match jobs on engine, OS/API level, package grant, build capability, available RAM/disk and connection health.
- One exclusive controller per physical device/browser session. Other observers may watch without sending input.
- Hold a source integration lease for the canonical repository/destination branch, not merely a user-chosen project alias.
- Acquire multiple device resources as a group for a two-client scenario, with deterministic ordering, a bounded wait and a release barrier.
- Let independent browser contexts/build jobs run concurrently when resources permit. Ten model calls should not imply ten simultaneous Android controllers.
- Use local monotonic lease deadlines: when renewal fails, the worker must stop issuing side effects before its lease expires. Database fencing alone cannot stop an old remote process from tapping a phone.
- Persist command/action IDs and reconciliation state around APK installation, source integration and restart actions. Do not promise exactly-once behavior for external side effects.
- Treat “phone disconnected,” “model unavailable” and “test assertion failed” as different outcomes with different retries.

Current `heartbeat()` logs network errors but does not implement a local lease-expiry shutdown deadline. Before multiple execution hosts are trusted, test a real network partition where an old controller is still alive while a lease is reassigned.

### 10.4 Plug-and-play commands: what exists versus what is proposed

Existing local commands, verified by reading the CLI; running them may perform tests/model work:

```sh
cd /home/dabs/coding/testingagent
bin/testingagent doctor --json
bin/testingagent device attach --android auto
bin/testingagent project add --file /absolute/path/to/project.json
bin/testingagent test pilot-web --wait
bin/testingagent test pilot-android --engine maestro --wait
bin/testingagent test pilot-android --engine artemis --wait
bin/testingagent incident show INCIDENT_ID
bin/testingagent repair INCIDENT_ID --wait
```

The existing CLI includes `worker pair-code` and `worker join --server ... --pair ...`, but a complete independent remote bootstrap/TLS/revocation/reconnect story is not verified. The worker currently depends on the repository/tool layout and local SDK defaults.

Proposed installation experience, **not commands currently implemented**:

```sh
testingagent-worker doctor --capability android
testingagent-worker pair --coordinator https://qa.company.example --interactive
testingagent-worker attach --device DEVICE_ALIAS --policy APPROVED_POLICY
testingagent-worker serve

testingagent mcp serve --transport stdio
testingagent run submit --file workflow.json --json
testingagent run events RUN_ID --since EVENT_CURSOR --json
```

A real package must install only required adapters, verify signed/checksummed releases, detect Podman/SDK prerequisites, avoid creating administrator/provider credentials on a worker-only host, and offer diagnostics and reversible uninstall. A Fedora long-running deployment should evaluate systemd user services/Podman Quadlet rather than relying only on detached processes and PID files. Keep Compose as the portable development definition unless operating both representations creates unnecessary drift. [Podman Quadlet](https://docs.podman.io/en/latest/markdown/podman-systemd.unit.5.html)

### 10.5 WebRTC is optional observation infrastructure

Start with authenticated screenshots, recorded video, trace links and an event timeline. Add live preview only when it solves a real operator need.

WebRTC can provide low-latency screen/audio streaming, but adds signaling, ICE/STUN/TURN, media permissions, relay bandwidth, session identity and recording policy. Many internet connections need TURN relay. It is not a substitute for the job API, evidence durability, or the device controller. [WebRTC TURN guidance](https://webrtc.org/getting-started/turn-server)

If live intervention is required later: explicitly transfer controller ownership from agent to operator, expire the control grant, log actions, and resume only from a known state. A second input channel operating beside Maestro/Artemis would undermine reproducibility.

## 11. Security and correctness priorities

These are implementation-review findings and design priorities. They are not claims of a completed adversarial audit or demonstrated exploit.

### 11.1 Preserve the good boundaries

Keep restricted provider-key retrieval, job-scoped model tokens, source worktrees, protected external acceptance, immutable source references, original evidence spooling, package restrictions, bounded subprocesses, fail-closed free pricing, and loopback deployment.

The current browser artifact endpoint adds sandbox/nosniff headers, and cookie mutations check known origins. Those are useful protections. They do not make hostile project code safe to run on the host.

### 11.2 Highest-priority gaps before broader internal use

| Priority | Observed condition / risk | Required design improvement and evidence |
|---|---|---|
| **P0: result correctness** | Incident closure can match too broadly at project/engine level; generic “passed” lacks enough assertion/build identity. | Match incident/reproduction/assertion/environment/candidate explicitly. Negative test: unrelated passing journey must not close the incident. Separate candidate verification from live resolution. |
| **P0: host execution** | `browserTest` is imported as JavaScript into the host worker. Child environment creation also inherits the parent process environment. | Execute project code in a dedicated runner with an environment allowlist, declared mounts and explicit network policy. A Git worktree is source isolation, not an execution sandbox. Test a hostile-but-disposable project trying to read outside its mount. |
| **P0: device authority** | Coordinator leases govern cooperating clients; direct ADB/scrcpy/upstream MCP can bypass them. Maestro validation covers only selected syntax; Artemis locked-app behavior is not an OS permission boundary. | One trusted device broker, parsed operation policy, foreground-app checks and fail-closed transitions. Keep unrelated apps/notifications out of captured evidence where possible. Do not claim physical impossibility of cross-app actions. |
| **P0: disconnected controller** | An expired database fence cannot physically stop an already running remote device process; no local expiry deadline is implemented. | Local lease watchdog and process/controller revocation; partition/reassignment test. Reject stale actions at the local broker, not just stale result uploads. |
| **P0: secrets in evidence/context** | Redaction covers recognizable provider/Bearer patterns; screenshots, traces, DOM, test logs and source can carry other secrets or personal data. | Resolve secret handles below the model, synthetic accounts, capture minimization, text/trace/DOM/pixel-aware handling, private raw originals and redacted derivatives. Verify both allowed and denied artifact access. |
| **P1: trust in verification** | Same worker produces patch and verification claims; required artifact filenames alone are checked. | Protected verifier job/environment; server-issued run capability tied to acceptance hash; verify artifact provenance and results, not names alone. Cryptographic signatures do not help if the signer is the same compromised executor. |
| **P1: broad credentials** | Gatus/Alertmanager use admin credentials; login cookie contains the long-lived admin token; local key custody is convenient rather than independent. | Ingest-only identities, short-lived sessions, project/job scopes, revocation and rotation. One earlier admin credential was explicitly displayed in this chat; rotate it before reuse beyond local pilot testing. No credential is reproduced in this document. |
| **P1: network/SSRF** | Projects accept arbitrary URLs and browser/test code runs with host-network access; builds do not all use the same restrictive network mode. | Approved origin/egress policy enforced at a runner/proxy boundary, including redirects, DNS changes, metadata/local services and downloads. Local-project access is intentional, so use explicit exceptions rather than an indiscriminate private-IP ban. |
| **P1: telemetry** | Real jobs lack complete distributed instrumentation; synthetic ingestion passed. | Trace run → attempt → model → tool → build → assertion → artifact; propagate context and release IDs. Exclude sensitive/high-cardinality content. Add failure/queue/lease signals with actionable alerts. |
| **P1: reporting** | Historical success records are reused; report sealing changes incident state; readiness has no universal evidence expiry. | Read-only report generation, execution configuration hash, freshness per check, explicit partial/stale results; a “full verify” mode that really reruns its declared suite. |
| **P1: supply chain** | Pinned downloads/images exist, but base-image findings and first-resolution `latest` selectors remain; many adapters share a large dependency environment. | Reviewed update manifest, executable/source provenance mapping, refreshed vulnerability assessment, isolated optional adapter environments and minimal runtime bundles. |
| **P1: recovery** | Same-host backups, local unseal material, tested but manually assisted USB recovery. | Off-site restore/key recovery and a dedicated device-host recovery policy in Phase 2. Measure RPO/RTO and test loss of the whole host. |

MCP introduces additional trust boundaries: server descriptions, retrieved instructions and returned page content can be hostile. Validate authorization, token audience and scopes at our server; do not forward arbitrary caller tokens downstream. Restrict destinations and pin trusted server/tool definitions. MCP's security guidance explicitly covers confused deputy, token passthrough, SSRF and session attacks. [MCP security guidance](https://modelcontextprotocol.io/specification/2025-11-25/basic/security_best_practices)

Playwright MCP also explicitly states that it is **not a security boundary**. Its origin/filesystem convenience flags do not replace sandbox and egress enforcement. [Playwright MCP security](https://github.com/microsoft/playwright-mcp#security)

### 11.3 Auto-healing needs a limited action envelope

Separate:

1. **Test maintenance:** a locator changed while intended behavior remains valid.
2. **Application repair:** source changes correct a reproduced defect.
3. **Operational recovery:** a named restart, rollback or other runbook restores service.
4. **Security response:** credential revocation/rotation or containment for a confirmed leak.

A service should not answer an apparent leak by rewriting whatever code an agent suspects. First establish the signal and scope; use an approved response with verification. In Phase 1, external production actions remain prohibited.

For future production recovery, eligibility should include an identified deployment, bounded blast radius, known last-good state, compatible data schema, cooldown/attempt limit and an independent recovery check. Failed or uncertain recovery leaves an open incident. Repeatedly restarting a leaking process can hide the defect and destroy evidence.

### 11.4 Professional operation is measurable

Define service objectives before adding infrastructure: run-acceptance latency, queue age, evidence durability, cancellation completion, worker recovery, valid repair rate, escaped regressions, credential-access violations and cost per verified resolution.

Use ordinary authenticated audit events with actor, capability, project, revision, action and result. Append-only storage or external export can improve tamper evidence later; a mutable PostgreSQL event table plus checksums is not a full tamper-proof audit log.

The source also needs ordinary maintenance work: readable formatting, smaller route/repair modules, versioned migrations, clear interfaces and targeted tests. At review time the main coordinator is roughly 28,000 characters compressed into 110 lines, and the repair implementation about 19,400 characters in 82 lines. Code density makes policy review harder; another agent framework will not fix it.

## 12. Research experiments and decision gates

### 12.1 Recommendation map

| Decision | Recommendation now | What could change it |
|---|---|---|
| Main language | Keep TypeScript control plane/UI and adapter interfaces. | A benchmark shows a specific worker component needs different packaging, supervision, memory or throughput. |
| Mobile engines | Artemis exploration, Maestro saved regression, one device broker. | Real app journeys demonstrate a missing driver capability; add a narrow Appium/instrumented adapter. |
| Web engine | Playwright with a stronger test harness and one bounded authoring surface. | Existing company Cypress suites justify compatibility, not a wholesale default rewrite. |
| Agent framework | Pi first; stable AgentExecutor contract. | Another agent demonstrably improves a task cohort under identical policies and acceptance. |
| Model selection | Rules → optional decision model → cheaper executor → protected checks → selective senior escalation. | A controlled evaluation shows a simpler policy is cheaper/more reliable. |
| Workflow engine | Existing PostgreSQL architecture, first fix state semantics; compare pg-boss if generic queue maintenance grows. | Real durable multi-stage waits/compensation justify Temporal. |
| Observability | Prometheus/Grafana/Gatus baseline; OTel instrumentation; one selected trace/log backend. | Existing Sentry/Datadog or SigNoz produces demonstrably better diagnosis at acceptable operating cost. |
| Secret ownership | Bao for machine runtime; SOPS/age for encrypted config/recovery; Passbolt only for human sharing needs. | Existing company secret/password infrastructure supplies the same contracts more simply. |
| Forge | Adapt existing company platform. | If none exists, evaluate one lightweight self-hosted forge; do not make the testing platform a forge project. |
| UI | Responsive operational web dashboard. | A real native operator/companion requirement justifies a mobile app. |
| Remote media | Saved evidence/events first. | Measured operator need justifies live streaming and its security/relay cost. |

### 12.2 Experiments before architectural commitments

These are proposed review tasks, not authorized builds or paid calls.

| Experiment | Controlled comparison | Measure / decision |
|---|---|---|
| **Representative pilot expansion** | Several real but disposable projects: authenticated web/API, asynchronous job, multi-client conflict, and a realistic Android build with independent checks. | Supported onboarding paths, preparation time, false passes, reproduction rate, repair validity and remaining manual steps. Stop calling a capability general if it only works on the arithmetic fixture. |
| **Routing replay** | Exact deterministic rules vs small free generative classifier vs Jev vs Luna Decisions; identical de-identified frozen evidence. | Classification error by class, abstention/coverage, false routing costs, calibration/reliability plots, p50/p95 latency and dollars per useful decision. Paid variants wait for explicit budget approval. |
| **Coding cascade** | Cheap-only, senior-only, cheap→senior and bounded parallel specialists on identical disposable defects. | Independently verified fixes, escaped regressions, attempts, tokens, total compute/provider cost and wall-clock time. Compare task cohorts, not one aggregate leaderboard. |
| **Vision need** | DOM/hierarchy-first vs screenshot-first on the same web/mobile journeys. | Correct action rate, steps, calls, image/input tokens, latency, privacy exposure and failures on custom-drawn UI. |
| **Protected verification** | Corrupted/stale result submissions; renamed artifacts; changed acceptance; unrelated passing test. | All must fail to resolve the original incident. Verify exact source/build/acceptance identity. |
| **Worker partition** | Coordinator unavailable while old controller stays alive; lease expires; replacement worker appears. | No concurrent side effects, preserved first-attempt evidence, bounded interruption and recoverable state. |
| **TS versus Go/Rust worker** | Same process supervision, artifact sizes and device simulation; same protocol tests. | Total-process RSS/CPU, transfer throughput, cancellation and crash cleanup, packaging effort and maintainability. No language migration without a material win. |
| **Optional-service removal test** | Core with no sharing/SigNoz/load/fault profiles, then enable only the needed profile. | Ordinary web test remains usable; startup/idle RAM and dependencies are understandable. Existing integrations stay available. |
| **Real telemetry diagnosis** | A known injected staging fault traced through an actual run. | Operator/agent can connect failure to logs/spans/build without indiscriminate log dumping. Synthetic OTLP ingestion alone cannot pass this experiment. |
| **Whole-host restore** | Separate approved host and independently stored backup/key material. | Restore time, state/artifact completeness and lost-data interval. This belongs to reviewed Phase 2 infrastructure. |

Build a small but diverse labeled corpus before tuning probabilities. Preserve held-out projects/time periods to detect overfitting. Repeated runs should report variability and confidence intervals; a model's own confidence is not an empirical confidence interval.

### 12.3 What appears overengineered today

- Running Passbolt/MariaDB/mail capture for unattended tests that use only Bao secrets.
- Keeping both a standalone debug collector and a separate full SigNoz ingestion stack permanently active without actual runtime tracing.
- Treating every installed upstream as mandatory core infrastructure.
- Giving a one-phone pilot a ten-model committee or replacing a simple lifecycle with several overlapping agent orchestration frameworks.
- Rewriting the entire stack in three languages before measuring a bottleneck.
- Building WebRTC/control infrastructure before the evidence timeline is useful.
- Hosting a new forge or commercial tenancy as part of a testing-engine improvement.

### 12.4 What is currently too shallow

- URL smoke tests and arithmetic-specific prompts presented through a broadly named project interface.
- Self-learning limited to the most recent lessons rather than evaluated retrieval/routing.
- General-purpose host execution hidden behind a trusted local worker assumption.
- “Independent review” lacking a separate trusted verifier boundary.
- Monitoring ingestion marked complete before real application tracing and runbook automation exist.
- “All verified” reporting without proof freshness and precise incident/test/build linkage.
- Remote-ready interfaces that still depend on local paths, a developer account's environment and shared ADB state.

### 12.5 Proposed next review order

1. Agree on the real target projects, task classes, permitted actions and minimum useful operator workflow.
2. Correct result/incident semantics and define the portable run/evidence/verification contracts.
3. Decide the host execution and device broker boundary; validate isolation and partition behavior.
4. Implement/assess one outward MCP/CLI surface and a curated skill pack.
5. Run the controlled model/cost and behavior experiments.
6. Use results to choose optional services and whether any worker language migration is worthwhile.
7. Only then produce the detailed Phase 2 remote rollout plan.

This sequence emphasizes evidence and boundaries before remote deployment. It does not require another broad installation sprint.

## 13. Source and revision appendix

### 13.1 Local evidence for another reviewer

All links below are local; a reviewer receiving only this Markdown file will need repository access to re-audit them. The factual snapshot above is included so that the file is still useful without that access. Do not send `.secrets`, raw traces, screenshots or private source to another service without the applicable project data policy.

| Evidence | Location |
|---|---|
| Current implementation/rules | [AGENTS.md](/home/dabs/coding/testingagent/AGENTS.md), [architecture](/home/dabs/coding/testingagent/docs/ARCHITECTURE.md), [implementation ledger](/home/dabs/coding/testingagent/docs/IMPLEMENTATION.md) |
| Public interfaces/schema | [contracts](/home/dabs/coding/testingagent/packages/contracts/src/index.ts), [CLI](/home/dabs/coding/testingagent/packages/cli/src/index.ts) |
| Deployments/profiles | [Compose](/home/dabs/coding/testingagent/compose.yaml), [infra generator](/home/dabs/coding/testingagent/scripts/infra.py), [Containerfile](/home/dabs/coding/testingagent/Containerfile) |
| Inventory | [tools.lock.json](/home/dabs/coding/testingagent/tools.lock.json), [image lock](/home/dabs/coding/testingagent/infra/images.lock.json), [native lock](/home/dabs/coding/testingagent/infra/native-tools.lock.json), [npm inventory](/home/dabs/coding/testingagent/infra/npm-components.lock.json) |
| Results | [readiness JSON](/home/dabs/coding/testingagent/.state/reports/readiness.json), [readiness HTML](/home/dabs/coding/testingagent/.state/reports/readiness.html), [resources](/home/dabs/coding/testingagent/.state/reports/resources.json), [free-model probes](/home/dabs/coding/testingagent/.state/reports/model-capabilities-free.json) |
| Failure/recovery | [queue checks](/home/dabs/coding/testingagent/.state/reports/queue-checks.json), [worker recovery](/home/dabs/coding/testingagent/.state/reports/recovery-checks.json), [disconnect](/home/dabs/coding/testingagent/.state/reports/disconnect-check.json), [spool](/home/dabs/coding/testingagent/.state/reports/spool-check.json), [cold restart](/home/dabs/coding/testingagent/.state/reports/cold-restart.json) |
| Tests/report logic | [permission tests](/home/dabs/coding/testingagent/tests/permissions.test.ts), [verify](/home/dabs/coding/testingagent/scripts/verify.ts), [readiness seal](/home/dabs/coding/testingagent/scripts/seal-readiness.ts), [integration exercises](/home/dabs/coding/testingagent/scripts/integrations.ts) |

### 13.2 Pinned source revisions

These are **source checkout revisions**, not automatically the version of an independently downloaded executable/container. Use the release/image locks to establish the executed artifact. Upstream feature and license review should use these immutable commits when assessing what the prototype actually included.

| Upstream | Repository at pinned commit |
|---|---|
| pi | [8b0caefc2260a28d2cec0a7ce3daef1d3de24776](https://github.com/earendil-works/pi/tree/8b0caefc2260a28d2cec0a7ce3daef1d3de24776) |
| artemis | [351ca8422f7b5b54e80a9c1ce03a222e02415b6b](https://github.com/google/artemis/tree/351ca8422f7b5b54e80a9c1ce03a222e02415b6b) |
| maestro | [0df4cf3c8cad946e0494f462c6ce4987145cd36f](https://github.com/mobile-dev-inc/Maestro/tree/0df4cf3c8cad946e0494f462c6ce4987145cd36f) |
| playwright | [b8336b3b7207be8af5439bf5de53252edde158cf](https://github.com/microsoft/playwright/tree/b8336b3b7207be8af5439bf5de53252edde158cf) |
| postgres | [cf765d6e1451c133f131b2ce8aa2cdc306f451b9](https://github.com/postgres/postgres/tree/cf765d6e1451c133f131b2ce8aa2cdc306f451b9) |
| seaweedfs | [74abcb630e8e6595d14c3a33f0123ab22034a194](https://github.com/seaweedfs/seaweedfs/tree/74abcb630e8e6595d14c3a33f0123ab22034a194) |
| rclone | [1d11d94927304e801b951f5360b59eab57209418](https://github.com/rclone/rclone/tree/1d11d94927304e801b951f5360b59eab57209418) |
| openbao | [9381054a7f11912003501efe5c335afb54b70a36](https://github.com/openbao/openbao/tree/9381054a7f11912003501efe5c335afb54b70a36) |
| sops | [453e7e6ab01b1340dca9f9025fd8430229320f97](https://github.com/getsops/sops/tree/453e7e6ab01b1340dca9f9025fd8430229320f97) |
| age | [b74dce4cdbe35b5e5f66c06d9612b72f89028758](https://github.com/FiloSottile/age/tree/b74dce4cdbe35b5e5f66c06d9612b72f89028758) |
| passbolt | [5de65b8491b925fdf500e1b06e1f6fafa3b7bc29](https://github.com/passbolt/passbolt_api/tree/5de65b8491b925fdf500e1b06e1f6fafa3b7bc29) |
| passbolt-cli | [5ad2e0f1b19c53aec5e228226f3e708097adf92d](https://github.com/passbolt/go-passbolt-cli/tree/5ad2e0f1b19c53aec5e228226f3e708097adf92d) |
| restic | [dd09b6bd01af220b1d5d95c0d4d7d472e05e05c4](https://github.com/restic/restic/tree/dd09b6bd01af220b1d5d95c0d4d7d472e05e05c4) |
| prometheus | [8d8dc0ccc564c9c350c403326839e16a0a07c185](https://github.com/prometheus/prometheus/tree/8d8dc0ccc564c9c350c403326839e16a0a07c185) |
| grafana | [82187be1b526e498be30fe081c63a2b21c4a550f](https://github.com/grafana/grafana/tree/82187be1b526e498be30fe081c63a2b21c4a550f) |
| node_exporter | [32d5bccdaff4ede0b0412af4536ce83ee7ab5f6e](https://github.com/prometheus/node_exporter/tree/32d5bccdaff4ede0b0412af4536ce83ee7ab5f6e) |
| alertmanager | [f4ef433b5d55e6d2395166d4ee40e73866e34507](https://github.com/prometheus/alertmanager/tree/f4ef433b5d55e6d2395166d4ee40e73866e34507) |
| otel-collector | [9ba242a9ccf30502da4b93ba2af22d7d5265a688](https://github.com/open-telemetry/opentelemetry-collector-contrib/tree/9ba242a9ccf30502da4b93ba2af22d7d5265a688) |
| signoz | [1e89b49ecfea7cd6fb64d044d7ae5ac1fcccefbc](https://github.com/SigNoz/signoz/tree/1e89b49ecfea7cd6fb64d044d7ae5ac1fcccefbc) |
| signoz-foundry | [0b874c0d7ddf0a689b1853d8fdb8efb72cd284d8](https://github.com/SigNoz/foundry/tree/0b874c0d7ddf0a689b1853d8fdb8efb72cd284d8) |
| gatus | [fae6edef2f288c47c294fbe55453b92390551869](https://github.com/TwiN/gatus/tree/fae6edef2f288c47c294fbe55453b92390551869) |
| schemathesis | [5415fd739ac0c58be4ad52b2f7b5fb48620ed529](https://github.com/schemathesis/schemathesis/tree/5415fd739ac0c58be4ad52b2f7b5fb48620ed529) |
| k6 | [8ba085f9e15cb059ba82a1ef91e76d056da63d99](https://github.com/grafana/k6/tree/8ba085f9e15cb059ba82a1ef91e76d056da63d99) |
| toxiproxy | [49299d8838525126e09c85ebe0ba89940a3261e5](https://github.com/Shopify/toxiproxy/tree/49299d8838525126e09c85ebe0ba89940a3261e5) |
| gitleaks | [5f6ec56cfa6f8c67648d863582c7ae2f206d5c1c](https://github.com/gitleaks/gitleaks/tree/5f6ec56cfa6f8c67648d863582c7ae2f206d5c1c) |
| trivy | [4e948808830af7bc0f02c9f8107ab0e9d2d4efce](https://github.com/aquasecurity/trivy/tree/4e948808830af7bc0f02c9f8107ab0e9d2d4efce) |
| ansible | [c7f8de207a51ba73f49e10e4e9e3d9fdcc709088](https://github.com/ansible/ansible/tree/c7f8de207a51ba73f49e10e4e9e3d9fdcc709088) |
| caddy | [71c5812cfeb7ce9ab471d323ccd98e6fb7cf8d26](https://github.com/caddyserver/caddy/tree/71c5812cfeb7ce9ab471d323ccd98e6fb7cf8d26) |
| scrcpy | [a60891aea193d92e7e5c3942700eca63f9d19a5f](https://github.com/Genymobile/scrcpy/tree/a60891aea193d92e7e5c3942700eca63f9d19a5f) |
| mailpit | [537308555e84010801cea9486a532676bce3abf4](https://github.com/axllent/mailpit/tree/537308555e84010801cea9486a532676bce3abf4) |

### 13.3 Research limits and evidence disagreements

- Primary documentation was checked on 27 October 2026. Prices, API stages, capability flags and aliases can change; retain date/version in any implementation decision.
- No benchmarks here establish that Luna, Jev, Rust, Go, CodeRabbit, Sentry or any managed product is superior on this company's workload.
- Native TypeSafe versus OpenRouter multimodal/long-context documentation differs in capability stage and limits. Confirm the exact route contract and run probes before advertising support.
- Direct OpenAI model/API and OpenRouter routes may expose different reasoning/function-calling behavior. A common model name is not proof of protocol equivalence.
- The chat-model catalog does not enumerate all typed Decisions IDs. Do not use that catalog alone to reject or approve a Decisions model.
- The stored readiness verdict is valid only as a report of its recorded pilot checks. A future production readiness decision needs fresh workload, isolation, restore and identity evidence.
- License labels are based on pinned local source files. Product editions, deployment templates, binaries, images and transitive components need their own inventory before redistribution or a broader deployment.
- This research added only this document. No runtime configuration, keys, model aliases, services, source repairs or integration status were changed.

## 14. Copyable independent-review prompt

The following prompt is intended for Claude or another capable research agent. Give it this **whole document**. Repository access is helpful but optional; do not include secrets or raw private evidence by default.

```text
Act as an independent CTO and principal engineer reviewing TestingAgent.
Research first. Do not implement, install, deploy, change model settings,
run paid inference, contact anyone, or operate devices. Do not delegate
without explicit human authorization. Produce one Markdown research file.

Context:
- This is a company-internal testing, evidence and source-repair capability,
  intended to be a detachable tool in company Pi workflows and external
  coding/review agents such as Codex or Claude.
- Phase 1 already exists at /home/dabs/coding/testingagent. Audited baseline:
  9b3fee2a7f1e0f33809c23deed5d5e96888bd51e. It runs on Fedora rootless Podman
  with an Android 13 USB phone. Only internal.testingagent.pilot is authorized.
- The implementation is TypeScript/Node/Fastify/PostgreSQL/React, a serial
  outbound host worker, SeaweedFS evidence, OpenBao runtime secrets, Pi SDK
  repair, Playwright web execution, Artemis Android exploration and Maestro
  Android regression.
- Current model policy is free-only through OpenRouter. An earlier $10
  allowance is historical; do not treat it as permission to spend now.
  No own-model training/hosting is requested.
- Stored evidence records 10/10 pilot acceptance and 30/30 selected tool
  exercises. This is not production certification. Model use after the
  free-only switch recorded 54 calls at $0. A short soak recorded about
  295 MiB peak worker RSS and 117 MiB coordinator RSS. Trivy findings remain.
- No commercial tenancy, Penpot/canvas, Minitap, external production actions,
  remote pushes, or automatic Phase 2 rollout. The current task is research.

Read the attached CTO_RESEARCH_AND_HANDOFF.md critically. Treat its code
observations as claims to verify where source is available, and its
recommendations as hypotheses. Do not simply endorse the prior agent.
If a path/source/account is unavailable, mark the conclusion unverified.

Questions to answer in depth:
1. Reconstruct what actually runs, why each choice was made, and which
   requirements are demonstrated versus only suggested by interfaces.
   Inspect the current source and evidence before accepting "complete".
2. Compare three concrete architectures: improved TypeScript modular core;
   TypeScript control with a Go or Rust execution worker; and one justified
   alternative orchestration approach. Explain C/Python/React Native roles.
   Identify measured replacement triggers, migration cost and failure modes.
3. Audit every one of the 30 selected upstreams and all direct libraries:
   Pi, Artemis, Maestro, Playwright, PostgreSQL, SeaweedFS, rclone, OpenBao,
   SOPS, age, Passbolt CE/CLI, restic, Prometheus, Grafana, node_exporter,
   Alertmanager, OTel Collector, SigNoz/Foundry, Gatus, Schemathesis, k6,
   Toxiproxy, Gitleaks, Trivy, Ansible, Caddy, scrcpy and Mailpit.
   Recommend core, optional, replacement or removal, with actual use case,
   integration depth, resource/dependency burden and version/license facts.
   Group transitive dependencies honestly; do not claim a full audit from
   a lockfile or a --help result.
4. Research current official Luna Decisions, TypeSafe Jev, OpenRouter
   Decisions and cheaper generative/expert models. Distinguish model,
   provider, router, endpoint, capability stage, pricing and account access.
   Correct outdated or contradictory sources. Evaluate whether typed
   decisions improve routing, skill selection, evidence relevance and
   probable-cause triage. Never treat confidence as authorization or proof.
5. Design a bounded multi-model cascade and selective parallel specialists.
   Compare cheap-only, senior-only and cascades using cost per independently
   verified resolution, latency, escalation, false passes and operator cost.
   Challenge the premise that ten models must be faster/cheaper.
   Propose a reproducible labeled evaluation before recommending switches.
6. Define learning from verified history without training owned weights:
   lesson provenance, relevance, prompt/runbook optimization, model-policy
   evaluation, drift, memory poisoning, promotion and rollback.
   Distinguish predicted causes from controlled causal evidence.
7. Define an agent-independent workflow, evidence and verifier contract.
   Show Pi as an adapter, plus tools-as-service and managed-repair modes.
   Explain CLI/JSONL, REST/events, webhooks, MCP, skills/plugins, A2A, ACP
   and vendor SDK integration only where each solves a necessary problem.
   Avoid nested agents competing for the same source/device/browser.
8. Explain remote and multiple-device operation concretely: companion host,
   ADB ownership, wireless pairing, personal-device limits, outbound pairing,
   TLS/revocation, disconnected leases, local spool, multi-resource
   scheduling, reboot recovery and plug-and-play installation. Distinguish
   commands that exist from proposed commands. Assess WebRTC as optional
   observation, not authorization or durable control.
9. Use Ito.ai, Datadog, Sentry/Seer, Cypress, CodeRabbit and Forgejo/Gitea/
   GitLab as precise comparisons. Prefer one necessary tool per job.
   Explain which existing company capabilities should be integrated rather
   than duplicated. Do not infer proprietary algorithms from marketing.
10. Recheck Aaru's supplied population-simulation research. Explain why
    persona-driven app testing does or does not match its method, and define
    a test-diversity model grounded in explicit assumptions or measured
    aggregate behavior rather than demographic stereotypes.

Pay particular attention to:
- host imports of browser test code and inherited process environments;
- overly broad incident closure and arithmetic-specific repair prompts;
- verifier trust and immutable acceptance/build identity;
- lease expiry while an old remote controller is still alive;
- screenshots/DOM/traces as secret and prompt-injection surfaces;
- sparse real tracing versus successful synthetic ingestion;
- cached acceptance evidence and reporting that mutates incident state;
- broad monitoring credentials, local unseal material, same-host backups;
- whether large frameworks/services solve a present problem.

Method:
- Use current primary sources; cite exact URLs near claims and record dates.
- Separate observed code, stored exercise, documented upstream capability,
  inference, recommendation and unknown.
- No fabricated benchmark, cost saving, security assurance or functionality.
- Preserve original failed attempts and immutable checks; never change
  acceptance to make a repair pass.
- Do not copy credentials, private source, raw screenshots or traces into
  prompts/reports. Keep all device/package and Phase 1 constraints intact.

Output:
- Lead with a clear architecture recommendation and the strongest dissent.
- Include a factual current-state table, per-tool/library assessment,
  alternative designs, example portable contracts, realistic workflows,
  security/correctness priorities, cost model and evaluation plan.
- For each change: problem, impact here, why this approach, simpler option,
  cost/risk, migration condition and evidence required.
- Add a disagreement ledger: prior claim, new evidence, corrected
  conclusion, confidence and remaining uncertainty.
- End with a compact next-round research prompt focusing only on unresolved
  decisions. Do not start a build or declare Phase 2 approved.

Stop the research loop once remaining decisions have an owner and a
testable experiment. Another long list of tools is not a substitute for
an engineering decision.
```
