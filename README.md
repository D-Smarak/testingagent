# TestingAgent

Internal full-stack QA, autonomous exploration, grounded diagnosis, and verified repair platform. Operates locally on Fedora (rootless Podman + host worker for physical Android devices and local AVDs) with an app-agnostic core and NepoLive as the primary target.

```sh
bin/testingagent bootstrap
bin/testingagent up
bin/testingagent doctor --json
```

Open the dashboard at http://127.0.0.1:18401 (or via Caddy at http://127.0.0.1:18400). Use `bin/testingagent auth` locally to retrieve the administrator login token; never paste it into chat or logs.

## Documentation

- [AGENTS.md](AGENTS.md) — non-negotiable safety boundaries and agent rules
- [Active Plan & Owner Decisions](docs/PLAN.md) — current roadmap, mobile exploration & dashboard plans, and locked NepoLive business rules
- [Architecture](docs/ARCHITECTURE.md) — current coordinator, worker, `DeviceBroker`, model gateway, and engine architecture
- [Tool & Model Radar](docs/RADAR.md) — Adopt / Trial / Watch / Skip status and the 5-line admission gate
- [Operations Runbook](docs/OPERATIONS.md) — local setup, schedules, AVD/physical-device commands, and recovery
- [Implementation Ledger](docs/IMPLEMENTATION.md) — chronological delivery and evidence record
- [NepoLive Changes & Leads](docs/NEPOLIVE_CHANGES.md) — approved local-branch changes to NepoLive repos and open leads
- [Fleet workflow (Phase B)](docs/fleet/README.md) — Contabo control plane + `qa-clone`, Mac mini device lab, GCP telemetry and load: protocol, contracts, waves and per-machine agent instructions
- [Future Roadmap (Post-Phase A)](docs/PHASE2.md) — older roadmap notes; Phase B is now specified in `docs/fleet/`

Readiness reports and live evidence live under `.state/reports/` (private and Git-ignored). Hosted API calls remain free-only (`budget.freeOnly=true`) alongside sandboxed `codex:gpt-6-luna` for verification and exploration; production execution remains disabled (`productionEnabled=false`).
