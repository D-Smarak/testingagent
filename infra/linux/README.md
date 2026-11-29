# Linux service supervision (task C4)

**Status: installed on Contabo for `ta-svc` and proven across a service restart (K2.1, 2026-11-28). Not proven
across a reboot yet.**

`scripts/linux-service.sh` is the Linux counterpart of `scripts/macos-service.sh`: systemd **user** units for
the stack and one foreground worker, plus the resource ceiling of `docs/fleet/CONTRACTS.md` §2.

| File | Purpose |
|---|---|
| `testingagent-stack.service.template` | Reconcile loop: `bin/testingagent up --no-worker`, then `doctor` every 60 s; a failed check runs `up` again. |
| `testingagent-worker.service.template` | One foreground worker (`packages/worker/src/index.ts`). |
| `testingagent-ceiling.conf.template` | Drop-in for `user-<uid>.slice`: CPU quota, CPU/IO weight, `MemoryHigh`, `MemoryMax`, no swap. |

## Use

Once per service user, as an administrator (changes the host: change protocol, PROTOCOL.md §8):

```sh
sudo scripts/linux-service.sh host-setup ta-svc --dry-run   # show the drop-in and the commands
sudo scripts/linux-service.sh host-setup ta-svc             # ceiling 8 CPUs / 20 GiB, linger on
sudo scripts/linux-service.sh host-remove ta-svc --disable-linger   # rollback
```

`--cpus`, `--memory-gib` and `--cpu-weight` can lower the ceiling. The script refuses more than 8 CPUs or
20 GiB: raising the ceiling needs a contract PR.

Then as the service user, from the runtime checkout:

```sh
scripts/linux-service.sh install            # or: install --worker-only (after pairing)
scripts/linux-service.sh status
scripts/linux-service.sh restart
scripts/linux-service.sh uninstall          # containers and volumes stay; `bin/testingagent down` stops them
```

`install` copies tool locations and the coordinator origins (`TA_PUBLIC_URL`, `TA_ALLOWED_ORIGINS`,
`TESTINGAGENT_SITE`, `TESTINGAGENT_CONTAINER_ENGINE`, …) from the calling shell into
`.state/linux-service.env` (mode 0600). Set them before `install`. No secret belongs in that file.
Logs: `journalctl --user -u testingagent-stack -u testingagent-worker`; doctor reports in `.state/logs/`.

## What is proven and what is not

Proven without changing a host (evidence: `.state/reports/fleet/W2/C4/` on Contabo):

- shell syntax; usage; every refusal path (above the contract ceiling, too little memory, unknown or system user, not root, run as root, bad mode);
- `host-setup`/`host-remove --dry-run` output;
- rendered units and the ceiling keys pass `systemd-analyze verify` on systemd 255, and a misspelt key is caught;
- the environment file is written 0600, quotes values, drops keys outside the list, and refuses a TCP container socket or a line break;
- the stack loop stops its step in flight when it is stopped.

Proven on Contabo (K2.1, 2026-11-28; Ubuntu 24.04, systemd 255, Podman 4.9.3, evidence in `.state/reports/fleet/W2/K2.1/`):

- `host-setup`: the slice shows the ceiling in `cpu.max`, `memory.max`, `memory.high` and `memory.swap.max`; linger is on;
- `install` → `status` → `restart` on a real service user; the worker pairs with the local coordinator and sends heartbeats;
- rootless Podman under these units: the user's `podman.socket` starts, and containers live in their own scopes inside the user's slice, so the ceiling covers them;
- the ceiling held during the bootstrap (peak 10.8 of 20 GiB) and staging stayed at its baseline.

Not proven yet:

- the units across a reboot (a reboot of this host stops staging, so it waits for a maintenance window);
- a first start through the units alone. The units run with `UMask=0077`. The configuration files that non-root containers read were created by the bootstrap with the normal file mode; a file first created by the unit would be private to `ta-svc`.

Known defects, found in K2.1:

- **Every `up` recreates all containers on Podman 4.9.3** (volumes are kept; the API is away for about 40 s). Podman 4.9.3 reports the network *name* as a container's `NetworkID` in its Docker-compatible API; Compose 5.6.1 compares it with the real network ID and treats each container as changed. A Podman that reports real IDs, or an older Compose placed in the service user's own `~/.docker/cli-plugins/` (Podman looks there before the host-wide plugin), should avoid it. Neither is tested: this session's permission check refused the download of another Compose binary, so it is the owner's call.
- **`TA_PUBLIC_URL` and `TA_ALLOWED_ORIGINS` did not reach compose** through `bin/testingagent up`: the child environment allow-list dropped them. Fixed by PR #17.
- `bin/testingagent bootstrap` cannot run on a fresh clone; use `bash scripts/bootstrap`.

## Known limit: CPU weight against staging

The contract asks for "a lower CPU weight than staging". The drop-in sets `CPUWeight=50` on the service
user's slice, but that weight only competes with **other login users**. Staging's containers live in
`system.slice`, and between `system.slice` and `user.slice` the kernel uses their own weights (both 100
by default). What protects staging today is the hard part: `CPUQuota` leaves at least 4 of 12 CPUs free
and `MemoryMax` is a hard limit. A real weight below staging means changing `user.slice` (affects every
login session on the host) or staging's own units. That is a contract and owner question, not done here.
