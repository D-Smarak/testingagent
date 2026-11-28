# Future Roadmap (Post-Phase A / Phase B & Phase 2)

> **Superseded for Phase B:** the multi-machine fleet (Contabo, Mac mini, GCP) is now specified and authorized in [`docs/fleet/`](fleet/README.md). Items below that are not in `docs/fleet/WORKFLOW.md` remain unauthorized.

Work in this file is **not yet authorized** under Phase A local loopback scope. Tracked here so Phase A design stays portable without building remote/production infrastructure prematurely.

## Planned post-Phase-A milestones

1. **Contabo Staging & Production Monitoring (Phase B):**
   - Controlled local-to-Contabo runs with environment safety ceilings (`allowMutatingHttp=false`, `allowFuzz=false`, `allowRace=false`, canary accounts required), correlated server logs, and strict opt-in before enabling `settings.execution.productionEnabled`.
2. **Always-On Home Lab (Apple Silicon Mac mini) + iOS Testing (Phase 2):**
   - Host coordinator/worker 24/7 with private HTTPS access over Tailscale (no public ports).
   - Add `platform: 'ios'` for Flutter iOS/iPadOS Simulators and dedicated physical iPhones/iPads alongside physical Android devices.
   - Dedicated remote physical-device hosts should own their own ADB server so USB transport recovery can restart ADB cleanly without disrupting unrelated devices.
3. **Paid Zero-Data-Retention (ZDR) Models & Local GPU:**
   - Enable the prepared `paidProviders` adapter only with explicit spend caps and confirmed ZDR contracts (required before routing any non-synthetic staging/production evidence).
4. **Licensed Media & Network Shaping:**
   - Licensed Tencent TRTC sandbox (`SDKAppID` + short-lived synthetic `UserSig`) for live publisher/viewer streaming metrics.
   - Toxiproxy network impairment for reproducing delayed chat echoes and slow WebSocket/WebRTC reconnects.
5. **Production Hardening & Off-Site Recovery:**
   - Off-site encrypted restic backups + production OpenBao key custody (replacing local unattended MVP unseal material).
   - Base-image CVE remediation for the restricted job container (58 high/critical OS-package Trivy records remain from Phase 1).
   - Actual Docker Engine compatibility verification alongside rootless Podman.
   - Preserve Pi native MCP `session_shutdown` lifecycle checks on SDK upgrades.
   - Multi-project non-Node build/test image selection and dependency caching.
