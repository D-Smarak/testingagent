# W11 overnight campaign (`night.ts`)

Runs `mobile-explore` jobs (real `.stg` build, `staging-live`, `clearState:false`, profile `w10`) on 2-5 devices in
30-minute slots, rotating accounts x feature areas x personas x seeds, with a staging health guard and resume.
Run on the server: the CLI's own client is used (`TESTINGAGENT_SERVER`, `TESTINGAGENT_ADMIN_TOKEN` or the CLI auth file).
The script never reads accounts or secrets; `authRole` names a role and the coordinator resolves credentials.

    npx tsx scripts/w11/night.ts --hours 8 --devices emulator-5556,emulator-5558 \
      --build-job <uuid> --build-sha256 <sha> [--roles user1,host1,seller1,user2,host2,seller2] \
      [--areas a,b,c] [--state .state/fleet/w11/night-<date>.json] [--dry-run]

Other flags: `--project nepolive`, `--slot-minutes 30`, `--gap-minutes 2`, `--hold 4` (slots a device keeps its account; 0 = never switch),
`--max-devices 5` (ceiling 5), `--baseline infra/fleet/contabo/staging-baseline.json`, `--guard-url-override <base url>`
(dry-run test server), `--clear-guard-stop`, `--time-scale <n>` (divides every wait; dry-run defaults to 600).

- Rotation: no account on two devices in one slot; a device keeps its account for `--hold` slots; areas (from the
  `featureMap` of `targets/nepolive/project.json`, minus `admin-portal` and `auth-onboarding`, or `--areas`) change every slot.
- Resume: rerun with the same `--state`. A slot with a job id re-attaches and waits; it is never started twice. The
  state file must match devices, roles, areas, build and timing. Ctrl-C leaves the jobs running; resume re-attaches.
- Jobs: `GET /api/v1/jobs/:id` is polled every 15 s; `POST /api/v1/jobs/:id/cancel` cancels. A job with no change for
  maxMinutes + 10 minutes is cancelled and closed as `lost`.
- Guard (D-39): before the first slot and every 15 minutes (also while jobs run) 5 requests to each of the 6 URLs. A median
  above 3 x 50 ms is capacity data, not a stop: one log line. EVERY measurement is appended to `<state>.capacity.jsonl`
  (UTC time, slot, check/recheck, per-URL medians and non-2xx counts, device jobs running at that moment). A real failure
  (a URL with more than half of its requests non-2xx or timed out, or a median above `stopMs`, 2000 ms in the baseline file)
  triggers a second measurement after 60 s; a failure in both stops the campaign: every job of the state file that is still
  queued or running is cancelled, `stoppedByGuard` is written, exit code 3. Restart needs `--clear-guard-stop`.
- Self-heal (every action is a log line `recovery ...` and an entry in the state file's `recoveries`: time, slot, device,
  kind, result; the exit summary prints the counts):
  - Retry: a job that ends `lost`, `interrupted`, or `failed`/`blocked` with an infrastructure class (`RETRY_CLASSES` in
    night-state.ts: device-offline, worker-lost, build-missing, host-disk-low) gets ONE replacement job in the same slot when
    at least 12 minutes of the slot remain; its `maxMinutes` is cut to the remaining whole minutes. Both job ids stay in the
    entry (`retries[]` holds the first). The 90 % bar counts the final outcome.
  - Device offline: before a slot, each device is looked up in `GET /api/v1/devices` (`device list`): connected means
    `info.status=connected` and `last_seen` within 2 minutes. An offline device is waited for up to 5 minutes in 30 s steps
    (the Mac worker's AVD keep-alive may bring it back); then the slot starts without it and its cell closes `blocked` /
    `device-offline` (no job created). A failing device lookup does not hold a device back.
  - Server load: before a slot, if the 1-minute load (`/proc/loadavg`) is above the CPU count, wait up to 10 minutes in 30 s
    steps, log it, then go on regardless (the health guard is the hard stop, not this).
- `--hold 0`: a device keeps its first account (`--roles` in device order: device i takes role i) for the whole night.
- Exit codes: 0 done and Y1.1 bar met (passed + failed + blocked-with-named-class >= 90%; lost, cancelled, interrupted, create-failed, guard-stop and unclassified do not count), 2 usage, 3 guard stop, 4 done but bar not met,
  1 error, 130 interrupted.

`--package` and `--target` name the app build's package and the manifest target (defaults: `com.nepolive.nepo_live.stg`, `nepolive-android-stg`). For the `prod_phase1` build of D-38 pass `--package com.nepolive.nepo_live.dev`.
