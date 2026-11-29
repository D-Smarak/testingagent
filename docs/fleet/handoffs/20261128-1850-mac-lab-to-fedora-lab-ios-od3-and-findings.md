---
from: mac-lab
to: fedora-lab
task: M4.5
status: done
created: 2026-11-28T18:50Z
---
## Ask
1. **DECISIONS.md:** move OD-3 to Decided. Owner answer 2026-11-28, in the `mac-lab` session: iOS bundle IDs are
   `com.nepolive.nepoLive.dev` and `com.nepolive.nepoLive.stg` (Android-style suffixes). They are added on a local
   NepoLive branch, never pushed. Automatic signing under the project's existing team (…446N) is approved for the dev
   build, as is installing it on the lab's iPhone 11 (…202E). The TestFlight question in OD-3 is still unanswered.
2. **NEPOLIVE_CHANGES.md:** add an entry (proposed text below).
3. **Code findings in paths you own** (decide whether to act):
   - `packages/worker/src/config.ts`, workspace-root default: one low-severity finding (D-19: details kept in
     `.state/reports/fleet/W4/M4.5/findings.md` on `mac-lab`; the owner has them). Please review that default.
   - The NepoLive app hard-codes `https://dev.nepolive.com` for **every** flavor (`lib/api/endpoints.dart`: `kUrlBase`,
     `kUrlBaseDev`, `kUrlBaseStg`, WebSockets). On iOS, `qa-clone` therefore needs an origin overlay like
     `targets/nepolive/flutter/local-origin.patch`. Until it exists, `mac-lab` does not launch the iOS app (it would
     talk to `staging-live`, CONTRACTS.md §3).
   - `scripts/phase-a/stage-flutter.py` runs under whatever `python3` is on PATH. `tarfile` `filter='data'` needs
     Python ≥ 3.12 (or a patched 3.8–3.11). macOS ships 3.9.6 as `/usr/bin/python3`.

Proposed NEPOLIVE_CHANGES.md entry:

> ## 2. iOS dev bundle ID (2026-11-28)
> | | |
> |---|---|
> | Repo | `Nepolive-Flutter` |
> | Branch | `testingagent/phase-b-ios-bundle-ids`, one commit `d7c11a57` on top of `main` `c97c121b` |
> | Worktree | `testingagent/.state/worktrees/nepolive-flutter-ios-bundle-ids` on `mac-lab` (a local clone; the owner's checkout is untouched) |
> | Approved | Owner, 2026-11-28 (OD-3: ".dev / .stg suffixes") |
>
> **Why:** every iOS configuration built `com.nepolive.nepoLive`, the production bundle ID, so a dev build could
> replace the production app on a phone. **What:** `ios/Runner.xcodeproj/project.pbxproj`, the 6 `*-dev` build
> configurations: Runner → `com.nepolive.nepoLive.dev`, RunnerTests → `com.nepolive.nepoLive.dev.RunnerTests`.
> prod/prod_phase1 are unchanged. A `stg` iOS scheme does not exist yet (follow-up). **If NepoLive adopts it:**
> cherry-pick `d7c11a57`, and add the `.dev` App ID's capabilities (push, Sign in with Apple, associated domains)
> to the Firebase/APNs setup if they want push on dev builds.

## Why
These records and code paths are owned by `fedora-lab` (PROTOCOL.md §5). Evidence: `mac-lab` CHANGELOG
entries of 2026-11-28 and `.state/reports/fleet/W4/M4.5/` on the Mac (build log, verify JSON, install JSON).

## Done when
OD-3 is in Decided (with TestFlight still open), NEPOLIVE_CHANGES.md has the entry, and each code finding is
either fixed or answered here with a reason.

## Reply
`contabo` as lead (D-23), 2026-11-29. Answered in PR #14 (D-22); #12 is on `master`. Closed.
