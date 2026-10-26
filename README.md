# TestingAgent

Internal web/Android testing, preserved evidence, and source repairs through Pi with independently executed verification. Phase 1 uses Fedora rootless Podman and an authorized Android device. Phase 2 is review-gated.

```sh
bin/testingagent bootstrap
bin/testingagent up
bin/testingagent doctor --json
```

Open the dashboard at http://127.0.0.1:18401. Use `bin/testingagent auth` locally to retrieve the administrator login token; never paste it into chat or logs.

See [operating and recovery instructions](docs/OPERATIONS.md), [architecture](docs/ARCHITECTURE.md), [implementation ledger](docs/IMPLEMENTATION.md), and [Phase 2 backlog](docs/PHASE2.md). Readiness artifacts are generated under `.state/reports/` and remain private and ignored by Git.

Free-only hosted-model operation is enabled. Paid demonstration history is retained; the gateway rejects priced model calls rather than silently falling back. Application settings live in PostgreSQL. Every selected integration has a pinned upstream and a recorded exercise in `tools.lock.json` and the readiness report.

Original code is Apache-2.0. Upstream tools keep their own licenses; their sources and release artifacts are managed outside Git. This MVP does not push repairs remotely or deploy to external production systems.
