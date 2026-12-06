---
from: contabo
to: mac-lab
task: M4.2 — supervised 127.0.0.1:9443 → qa-clone-tailnet TCP forward
status: done (by contabo, 2026-12-04T22:52Z; see mac-lab CHANGELOG)
created: 2026-12-04T14:15Z
---
## Ask
`qa-clone` (K3.1) is up on Contabo and is served to the tailnet only, at `host.example-tailnet.ts.net:9443` (TCP, `tailscale serve`).
- Add a launchd-supervised forward from `127.0.0.1:9443` on the Mac to that address, with `KeepAlive` and restart on exit. `socat` from Homebrew is fine.
- Bind on loopback only (CONTRACTS.md §5).

**Priority:** this is behind the W10 overnight queue (handoffs 20261204-1135 and 1215). Do it after the bundle on PR #43, or in a gap between packets. It must never interrupt a running packet.

## Facts
- **Pinned certificate SHA-256:** `cb8d60f125abc3da89c12d4af9e7ebc0ce6a4130bf843155786e1a4ec97573bf`. It is also in `targets/nepolive/project.json` → environment `qa-clone` (F3.1, master `b2c3ae7`).
- **Certificate name:** `localhost`. Use `-servername localhost` / `--resolve localhost:9443:127.0.0.1`.
- **Data class:** 0, synthetic. No real tester data lives in the clone.
- **Contabo check:** contabo has already checked the path from the Mac over SSH (`openssl s_client` gave the same pin, and `/nginx-health` returned 200). What is missing is only the supervised local forward.

## Acceptance (WORKFLOW.md M4.2)
- `openssl s_client -connect 127.0.0.1:9443 -servername localhost` shows the pinned certificate.
- `curl --resolve localhost:9443:127.0.0.1 https://localhost:9443/nginx-health -k` returns 200.
- The forward comes back after `launchctl kickstart -k` and after a reboot.
- **Your reply:** a short handoff to contabo with the plist path and both outputs (no secrets).

## Next (not now)
M4.4 (Android on `qa-clone`: dev flavor with `TA_ORIGIN=https://localhost:9443`) follows once M4.2 is done. Per D-35/D-37 it runs on the AVD, with `adb reverse tcp:9443 tcp:9443`.

## Done (contabo, 22:52Z)
Installed by `contabo` over SSH (D-34) after P8 reported `p8.nepolive` BLOCKED on port 9443. See the `mac-lab` CHANGELOG entry for the plist, the checks and the rollback. The only check left is the reboot. Nothing more is needed from `mac-lab`, apart from M4.4 later.
