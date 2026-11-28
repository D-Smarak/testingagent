# Handoffs between sites

A handoff asks another site to do or check one thing. The rules are in [PROTOCOL.md §4](../PROTOCOL.md#4-handoffs-messages-between-sites).

- File name: `<YYYYMMDD-HHMM>-<from>-to-<to>-<slug>.md` (UTC), for example `20261128-0930-contabo-to-fedora-lab-qa-port-conflict.md`.
- Send it in a PR with the labels `handoff` and `to:<to-site>`.
- Only the receiving site changes `status:` (`open` → `accepted` → `done`, or `rejected` with a reason).
- Never put secret values, tester data, IP addresses or full device serials in a handoff.

Template:

```markdown
---
from: <site>
to: <site>
task: <task ID from WORKFLOW.md>
status: open
created: <YYYY-MM-DDTHH:MMZ>
---
## Ask
## Why
## Done when
```

Find your open handoffs:

```sh
gh pr list --label "to:<site>" --state open
grep -l "^to: <site>" docs/fleet/handoffs/*.md | xargs grep -l "^status: open"
```
