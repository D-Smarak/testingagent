# A5 handoff (2026-11-21, end of session 1)

**State.** Branch `feat/phase-a-nepolive`, commit `97058b6` "A5 (in progress)". The owner said A5 may be completed without a further review stop, but there is **no A6**: the approved plan ends Phase A at A5, and AGENTS.md does not authorise Phase B or C. Finish A5, commit locally, and stop. Do not push.

## Owner decisions for A5
- Scope:
  - the full scheduler stack plus the dashboard views
  - Tier 2 AVDs installed and run
  - a generic paid adapter with ZDR enforced; DeepSeek refused, `freeOnly` stays true
- **Ignore the phone.** The `regression-phone` schedule is disabled. Report Tier 3 from the existing A3 phone runs, not from new live runs.
- The remaining A3 backlog belongs to another agent. Do not refactor `mobile-flow`; record findings in `.state/reports/phase-a/A5/a3-backlog-notes.md`.

## Done
- Scheduler, breakers, lanes, retention, budget caps, paid adapter, CI envelope and dashboard. All are deployed; migration 0006 was applied after `pre-a5-0006.dump` and the rollback image `rollback-pre-a5`.
- Tier 2: `ta-small-phone`, `ta-foldable`, `ta-tablet` and `ta-large-phone` pass startup and keyboard. Evidence: `A5/avd-sweep.tsv`, `A5/avd-repeats.txt`. Two cold-start artifacts were dismissed with an audited reason.
- CI envelope run: `A5/ci-run.json`. Retention dry run: `A5/retention-plan.json` (0 eligible under the 7-day policy). Dashboard check: `A5/dashboard/`.
- Unit tests 70/70; scheduler integration tests 9/9.

## Running when session 1 ended
- **Scheduler soak.** The scheduler was enabled at about 17:10 UTC on 2026-11-21. The sampler `scripts/phase-a/a5-soak.ts 6.25 60` was started from session 1 and may have died with that session.
  - Check `.state/reports/phase-a/A5/soak.json`: `complete`, `durationHours`, `verdict`.
  - If the sampler stopped early, keep the partial file as `soak-partial-1.json`. The scheduler keeps running inside the coordinator, so rerun the sampler for a full window: `npx tsx scripts/phase-a/a5-soak.ts 6.25 60` in the background. The plan requires at least 6 h, sampled resources and zero false-pass closures.

## Remaining
1. **Soak verdict.** Inspect slots, engines, breakers and `falsePassClosures` in `soak.json`. Fix real breakage only, with a test, and record it honestly.
2. **Retention.** `testingagent retention plan --project nepolive --scheduled-only --days 0.1`, saved as `A5/retention-plan-scheduled.json`. Then `retention run --project nepolive --scheduled-only --days 0.1`, saved as `A5/retention-run.json`. Never prune A2–A4 evidence.
3. **Dossier.** `testingagent report dossier --project nepolive --format html,sarif,json --out .state/reports/phase-a/A5/dossier`.
4. **Full suite.** Build, `npm test`, `npm run test:integration`, `scripts/core-checks.ts`, `scripts/queue-checks.ts`, `scripts/credential-leak-check.py`, `testingagent doctor`. Write the results to `A5/suites.json` as `{name: {ok, log, summary}}` for the readiness generator.
5. **Readiness.** `npx tsx scripts/phase-a/a5-readiness.ts` writes `A5/readiness.{json,html}` and `A5/bugs.json`. Check each status by hand; never upgrade `unverified` or `blocked`.
6. **Docs.**
   - Add an A5 section to `docs/IMPLEMENTATION.md`. It must include:
     - the 20:33 local OOM incident: an emulator boot with about 3.7 GB available crashed the owner's desktop session and stopped all rootless containers; it is now guarded
     - the A1 rehearsal-report overwrite and the script fix
     - the emulator fixes (`-gpu guest`, `--abi arm64-v8a`, hierarchy backoff)
   - Update `docs/RADAR.md`: AVDs from Watch to Adopt, scheduler and retention to Trial.
   - Remove the "in progress" wording.
7. **Final commit** on the branch. Do not push. Then stop.

## Safety reminders from this session
- Never read `.secrets/*` or NepoLive `.env*`. Query the DB with `podman exec testingagent-postgres-1 psql -U testingagent testingagent`.
- Only one AVD at a time. `avd start` refuses below 6 GB available; never override that with the owner's desktop running.
- If a desktop-session restart stops the containers, recover with `testingagent up`, `bash targets/nepolive/local-stack.sh up`, and `testingagent up --profile health` / `--profile mail-test`.
- Never edit files with a script that opens a file for writing before reading it (that emptied `mobile.ts` once; it was restored from Git).
- AI Studio free tier: Gemini 3.5 Flash hits its per-day quota after about 20 requests, and Google 503 "high demand" is common. Inconclusive model results are `blocked`, never pass.
- The Gemini key was pasted into chat in session 1. Its rotation is the owner's call.
