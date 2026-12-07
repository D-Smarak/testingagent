# contabo: back up and redeploy

The owner, 2026-12-07: the Contabo server will be destroyed; back up everything and make the redeploy one click
on a new machine. Scope: **TestingAgent's part only** (`ta-svc`, the agent account, the host settings they need).
`staging-live`, T3 Code and the `nepolive` user are not covered; the NepoLive team keeps those.

## Where things live

| What | Where |
|---|---|
| Code, the redeploy script, these instructions | GitHub (this repository) |
| Secrets, OpenBao and SeaweedFS data, the coordinator database dump, artifacts, Claude/Codex sign-ins, Claude memory, git bundle of every local branch, `qa-src` | one GPG-encrypted archive on the owner's Fedora **hard disk** (not the SSD), never in git |
| The archive's passphrase | the owner's password manager, apart from the archive |

Not backed up because the redeploy rebuilds them: container images, `node_modules`, `.tools`, `upstreams`,
the `qa-clone` data volumes (synthetic; `up.sh` seeds them again).

## Make a backup (on the old host)

```sh
infra/fleet/contabo/offsite-backup.sh
```

It takes a fresh restore-checked TestingAgent snapshot, exports the two volumes, packs everything above, encrypts
it with a new random passphrase, and checks that the result decrypts. Output in `~/offsite-backup/`:
`<name>.tar.zst.gpg`, `<name>.sha256`, `<name>.passphrase`.

Pull it to the Fedora hard disk (run on Fedora; `lsblk -o NAME,ROTA,SIZE,MOUNTPOINT` shows the hard disk as
`ROTA 1`):

```sh
rsync -av --progress ta-agent@contabo:offsite-backup/ /path/to/hdd/contabo-backup/
```

## Redeploy (on a new Ubuntu 24.04 host)

As an admin user with `sudo`, with the archive and passphrase copied over:

```sh
git clone https://github.com/D-Smarak/testingagent.git && cd testingagent
infra/fleet/contabo/redeploy.sh /path/contabo-testingagent-<stamp>.tar.zst.gpg /path/contabo-testingagent-<stamp>.passphrase
```

Set `TS_AUTHKEY=<key>` first to join the tailnet without a browser login. The script is idempotent; after a failure,
fix the cause and run it again. In order, it: checks and unpacks the archive; installs Podman, bubblewrap, Node 22
and Tailscale; joins the tailnet; creates `ta-svc`, the `ta-share` group, the sandbox profile and the cgroup ceiling;
checks out the backed-up runtime commit and its local `compose.yaml` edit; restores secrets, state, configs, the
share folder and `qa-src`; imports the OpenBao and SeaweedFS volumes; runs `scripts/bootstrap` and loads the
database dump; installs the user units, the model CLIs and `qa-clone`; sets up `tailscale serve` (443 → 18401,
TCP 9443); and restores the admin user's Claude memory, `gh` login and branches (as `contabo-backup/*` remote
branches).

Steps that still need a person: name the new node `contabo` in the Tailscale console if it got another name;
check the Claude/Codex sign-in for `ta-svc` with `bin/testingagent doctor`; re-pair workers only if the
coordinator URL changed.

**Not proven yet:** the redeploy has not run on a fresh host. The archive was checked to decrypt and to contain
every part, and the database dump inside it passed the restore check on the old host.
