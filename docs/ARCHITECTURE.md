# Architecture decisions

1. One modular TypeScript/Fastify coordinator, PostgreSQL durable queue, React dashboard and CLI.
2. SeaweedFS stores immutable evidence; PostgreSQL stores its checksum and lifecycle.
3. Pi owns repair; Artemis owns Android exploration; Maestro owns saved Android checks; Playwright owns browser execution.
4. Native host worker reuses the authorized ADB daemon; every device has one fenced controller.
5. OpenRouter calls pass through one metered transport; agents receive job-scoped tokens, never the provider key.
6. Core is loopback-only. Worker HTTP polling, authentication and capability contracts remain transport-portable for Phase 2.
7. Heavy integrations are explicit, memory-admitted profiles. Existing user services and containers are untouched.
8. Repairs occur in isolated git worktrees. Criteria remain outside writable source paths. Dirty or advanced destinations block integration, not preservation of the verified branch.
9. Local unattended OpenBao unseal keys are a Phase 1 convenience and not production key custody.
10. No simulated integration success: reports distinguish unavailable, configured, exercised-pass and exercised-fail.

## Free-only operation (user update during implementation)

Ongoing system model calls must be free. `budget.freeOnly` is persisted and enabled. The gateway rejects nonzero catalog prices and forces OpenRouter provider `max_price` to zero for prompt, completion, request and image pricing. It strips fallback model lists and paid search plugins. Existing paid demonstration usage remains in the audit trail; it is never reset to hide prior usage. A free model being unavailable is a blocking model outcome, never authorization to use a paid fallback. The initial five-role capability probes remain separate from current free-model probes.

Current free aliases are configuration, not application code dependencies. All are validated against catalog capabilities; actual tool/image probes are recorded. See the official provider price-cap contract: https://openrouter.ai/docs/guides/routing/provider-selection#max-price
