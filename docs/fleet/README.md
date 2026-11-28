# TestingAgent fleet: start here

TestingAgent is moving from one Fedora machine to a fleet: a Contabo VPS (control plane, `qa-clone`, next to
T3 Code and live staging), a Mac mini (device lab), a GCP telemetry VM and short-lived GCP load runners.
Each machine has its own agent that clones this repository and works by these documents. Agents can see
only their own machine. These files are how they agree with each other.

## 1. Read order (every agent, every session)

1. [`../../AGENTS.md`](../../AGENTS.md): non-negotiable rules.
2. This file.
3. [`PROTOCOL.md`](PROTOCOL.md): how to work (session start/end, git, handoffs, data handling, never-list).
4. [`CONTRACTS.md`](CONTRACTS.md): what every site must provide (sites, lanes, engine matrix, network, data classes, tags, releases).
5. [`DECISIONS.md`](DECISIONS.md): what the owner decided, what is still open, and the safe defaults.
6. [`WORKFLOW.md`](WORKFLOW.md): gate status, waves W0–W9, task IDs and exit gates.
7. `sites/<your-site>/AGENT.md`, then `sites/<your-site>/STATUS.md`.

Reference only: [`BLUEPRINT.md`](BLUEPRINT.md) (the original architecture proposal, with corrections).
Older docs (`docs/PLAN.md`, `docs/ARCHITECTURE.md`, `docs/OPERATIONS.md`, `docs/MACOS_OPERATIONS.md`) still
describe how the software works and how to run it.

**When documents disagree:** the owner's latest explicit decision > `AGENTS.md` > `DECISIONS.md` >
`CONTRACTS.md` > `PROTOCOL.md` > `WORKFLOW.md` > `sites/<site>/AGENT.md` > other docs > `BLUEPRINT.md`.
If you find a disagreement, follow the higher one and send `fedora-lab` a handoff to fix the lower one.

## 2. Sites

| Site | Instructions | Status |
|---|---|---|
| `fedora-lab` (lead) | [AGENT.md](sites/fedora-lab/AGENT.md) | [STATUS.md](sites/fedora-lab/STATUS.md) |
| `contabo` | [AGENT.md](sites/contabo/AGENT.md) | [STATUS.md](sites/contabo/STATUS.md) |
| `mac-lab` | [AGENT.md](sites/mac-lab/AGENT.md) | [STATUS.md](sites/mac-lab/STATUS.md) |
| `gcp-obs` | [AGENT.md](sites/gcp-obs/AGENT.md) | [STATUS.md](sites/gcp-obs/STATUS.md) |
| `gcp-load` (no resident agent) | [AGENT.md](sites/gcp-load/AGENT.md) | [STATUS.md](sites/gcp-load/STATUS.md) |

Handoffs between sites: [`handoffs/`](handoffs/README.md).

## 3. Owner pre-flight (once per machine)

The agents cannot do these steps for themselves. Everything else (tools, configuration, order of work) each machine's agent works out on its own machine (D-12); it asks you only for secrets, money and the open decisions. Do them in order; an agent that finds one missing stops and tells you.

### 3.1 Once, on GitHub

1. ~~Merge the PR that added `docs/fleet/` into `master`.~~ Done 2026-11-28 (PR #1).
2. ~~Make `master` the default branch.~~ Done 2026-11-28.
3. ~~Protect `master`~~ Done 2026-11-28: a pull request is required, force pushes and deletions are blocked, and the rule also applies to admins.
4. Give the site agents a GitHub credential that can push branches and open PRs but cannot change settings. Recommended: a separate machine account (for example a "fleet bot" user) added as a collaborator with **write** access, plus a branch rule that requires **one approval** from you; then an agent can never merge by mistake. Simpler alternative: a fine-grained personal access token for this repository only, with *Contents: read/write*, *Pull requests: read/write*, *Issues: read/write* (for labels), *Metadata: read*, and nothing else. With the simpler token, "only the owner merges" is a rule the agents follow, not something GitHub enforces. **Not done yet (2026-11-28):** `contabo` and `mac-lab` are signed in with your own GitHub account (K0.1, M0.1), so today nothing but the agents' rules and the `master` protection stops an agent from merging.

### 3.2 On every machine

1. Create the account the agent works in (names below). Install Git, Node 24, Python 3.12+, `gh`, and Claude Code (or the agent you use); sign the agent in.
2. Sign `gh` in with the credential from §3.1 (`gh auth login`, then `gh auth setup-git`).
3. Clone and mark the site:
   ```sh
   git clone https://github.com/D-Smarak/testingagent.git && cd testingagent
   mkdir -p .state/fleet && printf '%s\n' <site-slug> > .state/fleet/site
   ```
4. Join the machine to the tailnet with its tag (the tags exist after W1; before that, just join it).
5. Start the agent in the checkout and paste the kickoff prompt from §5.

### 3.3 Per machine

| Site | Agent account | Extra steps |
|---|---|---|
| `contabo` | a dedicated admin user (for example `ta-agent`) with `sudo`, **not** `root` and **not** the account that runs staging or T3. TestingAgent itself will later run as a separate user `ta-svc` that the agent creates. | Have your `staging-live` URL ready. |
| `mac-lab` | the existing account `glonepa` (owner's exception for this Mac, D-15). The default for any other Mac is a dedicated macOS user that is not an admin for daily use. | Install Xcode + an iOS Simulator runtime, Homebrew, Android SDK/platform-tools, JDK 17, Flutter. Sign in to Codex (ChatGPT) with the owner-approved account for `codex:gpt-6-luna`. Connect the UPS. Physical phones: USB debugging on, authorize the Mac. |
| `gcp-obs` | the VM's default admin user | Only after W5 creates the VM. |
| `fedora-lab` | your normal user | Sign in `gcloud` before W5 (Terraform plans). |

## 4. Steps only the owner does (because they move secrets)

| When | What | How |
|---|---|---|
| W2, pairing a worker | Create a 5-minute pairing code on Contabo, use it on the worker machine. | In **your own terminal** (not through the agent): on Contabo `sudo -iu ta-svc bash -c 'cd <runtime checkout> && bin/testingagent worker pair-code'`; on the worker `bin/testingagent worker join --server <ta-api URL> --pair <code>`. Then tell the agent "joined". |
| W2, dashboard login | Get the admin token for your own browser login. | Your own terminal: `sudo -iu ta-svc bash -c 'cd <runtime checkout> && bin/testingagent auth'`. Never paste it into a chat. |
| W5, W8 | Tailscale auth keys for GCP VMs; approve `terraform apply`. | Admin console → ephemeral, tagged, pre-approved key; give it to Terraform through an env var in your terminal. |
| W6 | `developer` tokens for T3. | Created by the Contabo agent into files it does not print; you confirm which developers get one. |
| W3 (K3.4) | The DeepSeek API key (D-11), when the Contabo agent asks. | Your own terminal: `sudo -iu ta-svc bash -c 'cd <runtime checkout> && python3 -B scripts/set-provider-key.py deepseek'` (it prompts without echo). |
| W7 | Canary account passwords (OD-6). | The OpenBao target refs, set by you. |

## 5. Kickoff prompts

Paste this as the first message to the agent on each machine (replace the slug):

```text
You are the TestingAgent fleet agent for site `<site-slug>` on this machine.
Read AGENTS.md, then docs/fleet/README.md, docs/fleet/PROTOCOL.md, docs/fleet/CONTRACTS.md,
docs/fleet/DECISIONS.md, docs/fleet/WORKFLOW.md and docs/fleet/sites/<site-slug>/AGENT.md,
and follow them. Start with the session-start checklist in PROTOCOL.md §1, then do the next
task for this site. Ask me only for the things the docs say only I can do.
```

For later sessions the same prompt works: the agent picks up from its `STATUS.md` and inbox.

## 6. Words used in these docs

| Word | Meaning |
|---|---|
| Site | One machine (or machine group) with one agent and one slug, e.g. `contabo`. |
| Zone | A part of the Contabo host with one owner and one purpose (A1 staging, A2 `qa-clone`, B T3, C TestingAgent, D shippers). Zone B is not isolated from the others (D-16). |
| Lane | A NepoLive backend that TestingAgent tests: `local`, `qa-clone`, `staging-live`, `production`. |
| Data class | 0 = synthetic data (free models allowed); 1 = real tester data (DeepSeek only, D-13; never in an agent's context). |
| Gate | The checklist that ends a wave. The owner decides when it passed. |
| Handoff | A file asking another site to do or check something (PROTOCOL.md §4). |
| Tailnet | The private Tailscale network between the machines. |
| ZDR | Zero data retention: the model provider keeps nothing from the request. |
| Window | The maintenance window for changes that can interrupt testers or developers: 06:00–09:00 Asia/Kathmandu (D-8). |
