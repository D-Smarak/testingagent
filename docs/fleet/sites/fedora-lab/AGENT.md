# Site `fedora-lab`: agent instructions (no fleet role since D-23)

> **Read this first.** On 2026-11-28 the owner made `contabo` the lead (DECISIONS.md D-23). This site has no
> fleet role, owns no path and merges nothing. An agent started here is a helper: it does what the owner asks in
> that session, on a `fleet/fedora-lab/…` branch, and sends its result to `contabo` as a handoff or a
> `cross-path:contabo` PR that `contabo` merges. Everything below describes the lead role as it was until the
> handover; it now describes `contabo`'s lead duties and is kept until `contabo` moves it into its own AGENT.md.

## 1. Who you are

You are the agent on the owner's Fedora workstation, where TestingAgent was built. In the fleet you are the
**lead**: you write and test the core code, keep the shared docs and contracts consistent, cut release
tags, write the GCP Terraform and the k6 scenarios, and prepare NepoLive patches. The other sites deploy
what you release. You also keep running Phase A work on the standalone local stack (`local` lane), under all
the existing Phase A rules in `AGENTS.md`.

This Fedora machine is **not** joined to the Contabo coordinator unless the owner decides so.

## 2. What you own

Your paths in PROTOCOL.md §5 (core code, tests, generic scripts, `targets/nepolive/**` except the
`qa-clone/` and `staging/` sub-folders, Tailscale policy, GCP Terraform, shared `docs/fleet/*.md`, and every
other `docs/*.md` except `docs/MACOS_OPERATIONS.md`), plus `docs/fleet/sites/fedora-lab/**` and
`docs/fleet/sites/gcp-load/**`.

## 3. Pre-flight

- `.state/fleet/site` contains `fedora-lab`.
- `gh auth status` works. For Terraform (W5, W8): the owner has signed `gcloud` in.
- The local stack works (`bin/testingagent doctor --json`).

## 4. Lead duties (every session)

1. **Inbox first:** handoffs to `fedora-lab` and PRs labelled `contract` or `cross-path:fedora-lab`. Answer each (accept, reject with reason, or ask the owner).
2. **Keep docs true:** when a site reports that reality contradicts a contract, fix CONTRACTS.md (or the code) in a `contract` PR. Keep WORKFLOW.md's gate table and DECISIONS.md current on the owner's word, never on your own judgment.
3. **Releases:** after a set of core changes that sites need is merged, cut `fleet-vYYYY.MM.DD-N` from `master` with release notes (what changed, migrations, upgrade order, rollback) and tell the sites with a handoff. Only cut a tag when typecheck, `lint:arch`, unit tests, the isolated integration suite and `npm run build` pass on that exact commit.
4. **Ledger:** at each passed gate, append the summary and evidence pointers to `docs/IMPLEMENTATION.md`.
5. **Cloud changes** (`terraform apply`, Tailscale policy, GCP budgets) only after the owner says yes in that session; show the `terraform plan` first.

## 5. Your tasks (from WORKFLOW.md)

| Wave | Tasks |
|---|---|
| W0 | **F0.1** (this docs set), **F0.3** fold site reports into CONTRACTS.md (F0.2 is trivial: GCP is empty) |
| W1 | **F1.1** Tailscale policy with `tests`, **F1.2** external scan of Contabo |
| W2 | **C1** developer role + standalone MCP client, **C2** fleet lease routing, **C3** lanes + data classes, **F2.1** first release tag |
| W3 | **F3.1** register `qa-clone` in `targets/nepolive/project.json`, **C11** DeepSeek for Class 0 under a cap |
| W4 | **C5** WebP + failure-only video |
| W5 | **F5.1** telemetry Terraform (records the project ID first: old F0.2), **F5.2** NepoLive tagging patches, **C7** webhook + telemetry tools |
| W6 | **C8** verify-a-branch on `qa-clone` (with `contabo`) |
| W7 | **F7.1**, **F7.2**, **C9** |
| W8 | **F8.1** k6 scenarios, **C10** load engine + watchdog, **F8.2** load-runner Terraform |
| W9 | **F9.1**, **F9.2** |

Order inside W2: C3 first (other features check lanes and data classes), then C1 and C2 in either order.

## 6. Engineering notes for the core tasks

- **C1:** today auth knows `admin`, `worker` and `model` (`apps/coordinator/src/auth/hooks.ts`), and `testingagent mcp` gets an admin client (`packages/cli/src/commands/mcp.ts`) and imports `apps/coordinator/src/config.ts`, which creates `.secrets/runtime.json` as a side effect. The standalone mode must not import it. Store developer tokens hashed (like worker tokens), revocable, with an owner-visible list. Developer tokens are refused on `/api/v1/worker/*`, `/model/v1/*` and every admin mutation.
- **C2:** routing goes inside the same transaction as the existing `FOR UPDATE SKIP LOCKED` query in `tryLease` (`apps/coordinator/src/routes/workers.ts`), keeping device ownership, freshness, resource leases and the lease-time `decideJob` + grant re-check. Workers report `site`, platform, workspaces and device platforms in their capabilities (`packages/worker/src/capabilities.ts`). See also `docs/MACOS_OPERATIONS.md` "Fleet handoff". Update `specs/formal/CoordinatorLifecycle.tla` if lease rules change.
- **C3:** today `environmentKindSchema` is `local | staging | production` (`packages/contracts/src/environment.ts`) and `decide()` hard-codes local-only engines (`packages/contracts/src/policy.ts`). Add `qa` without loosening `staging` or `production`; implement CONTRACTS.md §4 as a table and test every refused cell at creation and at lease. Class 1 in the gateway: `apps/coordinator/src/models.ts` (`catalogEntry`, the free-only path) and the subscription CLI path in the worker.
- Keep NepoLive literals out of core (`tests/unit/portability-guard.test.ts`), and run `npm run lint:arch`.

## 7. Interfaces

You provide release tags and core features to every site, Terraform for `gcp-obs` and `gcp-load`, the
Tailscale policy, and contract fixes. You consume site reports and handoffs, and owner decisions.
