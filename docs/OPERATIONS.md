# Local operation

Run commands from `/home/dabs/coding/testingagent`. The project-local entry point is `bin/testingagent`; add its absolute `bin` directory to PATH if desired. No shell profile changes are required.

```
bin/testingagent bootstrap
bin/testingagent up
bin/testingagent doctor --json
bin/testingagent device attach --android auto
bin/testingagent pilot init
bin/testingagent pilot start
bin/testingagent pilot register
bin/testingagent test pilot-web --wait
bin/testingagent test pilot-android --wait
bin/testingagent test pilot-android --engine artemis --wait
bin/testingagent incident show INCIDENT_ID --evidence
bin/testingagent repair INCIDENT_ID --wait
bin/testingagent budget --limit 10 --parallel 2
bin/testingagent backup --restore-check
bin/testingagent verify --scope core
```

The dashboard is at http://127.0.0.1:18401. `bin/testingagent auth` intentionally displays the private administrator token for interactive login; do not put its output in logs or chat. Caddy forwards the same authenticated API at http://127.0.0.1:18400. Worker tokens cannot read administrator APIs. Pairing codes expire and worker identities can be revoked in the dashboard.

`up` starts the core and application containers and the outbound host worker. The physical Android worker stays on the host to reuse the existing ADB server. `down` stops only this Compose project and the recorded TestingAgent native processes. Named volumes persist. Never use global Podman prune commands.

Project registration accepts a JSON manifest through `bin/testingagent project add --file /absolute/path/project.json`. Example:

```json
{
  "name": "disposable-project",
  "baseUrl": "http://127.0.0.1:18510",
  "sourcePath": "/home/dabs/coding/disposable-project",
  "writablePaths": ["src"],
  "testCommand": ["npm", "test"],
  "startCommand": ["npm", "start"],
  "requirements": "Describe intended application behavior and invariants",
  "browserTest": "/absolute/path/to/external-browser-check.mjs",
  "repairPolicy": "branch",
  "autoRepair": false
}
```

Browser checks export `async function check(page, baseUrl)`. Acceptance files must live outside agent-writable paths. `report` rejects source editing, `branch` preserves a verified branch, and `integrate` permits a clean unchanged destination to fast-forward. `autoRepair: true` queues bounded repairs after a failed test. This is trusted internal project onboarding: administrator-specified build/test code must be reviewed before execution. External production deployment and remote pushes are excluded.

Android is restricted to `internal.testingagent.pilot`. ADB reverse forwards the pilot API port; only that package is installed and reset. The device must be authorized and charged. Do not expose ADB on the public internet. A future remote host uses an outbound worker beside its USB device; pairing interfaces exist, but internet TLS, packaging, and reconnect acceptance are Phase 2 work.

Evidence stays under `.state/spool/JOB/FENCE/` and is uploaded to SeaweedFS. Failed uploads retain a pending manifest and retry. Original attempts use separate directories. Access evidence through the authenticated dashboard/API. A run with pending evidence cannot resolve a repair incident.

Recovery: rerun `up` after host/container restart. It unseals the existing OpenBao instance using private MVP recovery material. Expired job leases reconcile with bounded retries; previously completed jobs stay completed. An interrupted repair's worktree and branch are preserved for investigation. Do not delete a worktree containing unreviewed changes. Check `.state/logs/worker.log`, `.state/logs/container-up.log`, and `podman logs testingagent-coordinator-1`.

Supporting profiles: `bin/testingagent up --profile metrics`, `telemetry`, `sharing`, or `resilience`. SigNoz uses `python3 scripts/infra.py signoz`, adapted from the recorded Foundry source. Stop heavy profiles after their exercises. Local restic restore checks are not off-site disaster recovery. Never commit `.secrets`, downloaded tools, state, private keys, or upstream clones.

Readiness is generated at `.state/reports/readiness.html` and `.json`. Missing exercises remain unverified. Phase 2 cannot begin before MVP review.

Free-only operation is enabled following the user's execution update. The budget display separates settled usage from conservative reservations. Existing paid demonstration records remain visible. `testingagent models set ROLE MODEL_ID` changes an alias, but the gateway continues to reject priced models while free-only policy is enabled. No automatic paid fallback is permitted. Free provider rate limits can leave a model task blocked.

For a failed/interrupted job with attempts remaining, `testingagent retry JOB_ID --wait` preserves the original attempt and evidence. A physical USB reconnection may require unplugging/reconnecting the cable; only the authorized device transport is targeted, never a shared ADB server restart. The pilot installer itself uses a queued exclusive device lease and validates the APK manifest's package before installation.
