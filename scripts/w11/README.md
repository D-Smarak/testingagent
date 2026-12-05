# W11 overnight campaign (`night.ts`)

Runs `mobile-explore` jobs (real `.stg` build, `staging-live`, `clearState:false`, profile `w10`) on 2-5 devices in
30-minute slots, rotating accounts x feature areas x personas x seeds, with a staging health guard and resume.
Run on the server: the CLI's own client is used (`TESTINGAGENT_SERVER`, `TESTINGAGENT_ADMIN_TOKEN` or the CLI auth file).
The script never reads accounts or secrets; `authRole` names a role and the coordinator resolves credentials.

    npx tsx scripts/w11/night.ts --hours 8 --devices emulator-5556,emulator-5558 \
      --build-job <uuid> --build-sha256 <sha> [--roles user1,host1,seller1,user2,host2,seller2] \
      [--areas a,b,c] [--state .state/fleet/w11/night-<date>.json] [--dry-run]

Other flags: `--project nepolive`, `--slot-minutes 30`, `--gap-minutes 2`, `--hold 4` (slots a device keeps its account),
`--max-devices 5` (ceiling 5), `--baseline infra/fleet/contabo/staging-baseline.json`, `--guard-url-override <base url>`
(dry-run test server), `--clear-guard-stop`, `--time-scale <n>` (divides every wait; dry-run defaults to 600).

- Rotation: no account on two devices in one slot; a device keeps its account for `--hold` slots; areas (from the
  `featureMap` of `targets/nepolive/project.json`, minus `admin-portal` and `auth-onboarding`, or `--areas`) change every slot.
- Resume: rerun with the same `--state`. A slot with a job id re-attaches and waits; it is never started twice. The
  state file must match devices, roles, areas, build and timing. Ctrl-C leaves the jobs running; resume re-attaches.
- Jobs: `GET /api/v1/jobs/:id` is polled every 15 s; `POST /api/v1/jobs/:id/cancel` cancels. A job with no change for
  maxMinutes + 10 minutes is cancelled and closed as `lost`.
- Guard: before the first slot and every 15 minutes (also while jobs run) 5 requests to each of the 6 URLs; a median above
  3 x 50 ms triggers a second measurement after 60 s; still slow, or a URL mostly non-2xx in both, stops the campaign:
  every job of the state file that is still queued or running is cancelled, `stoppedByGuard` is written, exit code 3. Restart
  needs `--clear-guard-stop`.
- Exit codes: 0 done and Y1.1 bar met (passed + failed + blocked-with-named-class >= 90%; lost, cancelled, interrupted, create-failed, guard-stop and unclassified do not count), 2 usage, 3 guard stop, 4 done but bar not met,
  1 error, 130 interrupted.

`--package` and `--target` name the app build's package and the manifest target (defaults: `com.nepolive.nepo_live.stg`, `nepolive-android-stg`). For the `prod_phase1` build of D-38 pass `--package com.nepolive.nepo_live.dev`.
