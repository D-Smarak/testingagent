# Site `gcp-load`: rules for the ephemeral load runners

There is **no resident agent** here. Load runners are short-lived GCP machines, defined by
`fedora-lab`'s Terraform (`infra/fleet/gcp/terraform/load/`, task F8.2), created and destroyed per run by the
`contabo` worker, and driven by the TestingAgent `load` engine with its watchdog (task C10). `fedora-lab` owns this folder and its STATUS.md.

Rules for whatever runs here (Terraform, startup scripts, k6, browsers, and any agent that is ever logged in):

1. **Target `qa-clone` only,** through `qa-clone-tailnet` (CONTRACTS.md §5). Never `staging-live` (OD-8 is "prohibited"), never the Mac mini, never any public host except package mirrors needed at boot.
2. Every request carries `traffic_source=gcp_load_sim`, `env_lane=staging_qa_clone` and `X-TestingAgent-Run: <job UUID>`. Users are synthetic (`@sim.testingagent.invalid`).
3. Hard limits from the job: maximum duration (≤ 30 minutes), VU cap, and an abort from the `contabo` worker on `load-control` (CONTRACTS.md §5) honored within 60 seconds. **Dead-man switch:** a runner that receives no heartbeat on `load-control` for 60 seconds stops its load by itself. Runners never connect to `ta-api`.
4. Runners join the tailnet with an **ephemeral, tagged** (`tag:gcp-load`) auth key, have no public inbound ports, and are destroyed after the run. Nothing is kept on them.
5. Metrics go to `gcp-obs` (remote write). The `contabo` worker collects the run summary over `load-control` and stores it as job evidence.
6. A budget alert (D-10, informational at $120/month) exists before the first runner is created, and each run records its projected cost.
