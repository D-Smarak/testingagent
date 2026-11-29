# Enhancements: exploration, flow testing, telemetry

Owner's request to the `contabo` agent, 2026-11-28: "Explore together what can be enchanced to make exploration,
and flow testing, telemetry better." This is the shared work list for `contabo` (server side) and `mac-lab`
(phones, iOS). `contabo` keeps it up to date.

**How it was made.** Three code studies on `master` `7bef53f` (2026-11-28), by reading code and
`docs/IMPLEMENTATION.md`; nothing was run on a device. The full studies with file and line references are on
Contabo under `.state/reports/fleet/enhance/` (git-ignored). A claim is **checked** when the `contabo` agent
read the code itself; the rest is **from the study** and must be checked before anyone builds on it.

**Where things stand today (from the studies).**
- Mobile exploration: about 8–11 actions per minute and 7–10 of 213 routes per run. No exploration run on a
  physical phone is recorded yet.
- Flow testing: four mobile flows exist (startup, text input, keyboard, invite link); no business journey.
  There is no scripted web journey engine and no iOS flow driver.
- Telemetry: correlation is per job (a run header and a trace parent), not per step. `/metrics` has seven
  gauges. None of the telemetry tags of CONTRACTS.md §7 is in the code, and Sentry is not connected.

## 1. Work list

Size: S = hours, M = a day or two, L = more. Where: **server** = can be built and tested on Contabo or Fedora
without a phone; **Mac** = needs a phone or the Mac for the proof; **GCP** = needs the telemetry VM.

| # | Area | Enhancement | Size | Where | State |
|---|---|---|---|---|---|
| 1 | Exploration | Crash, ANR and native-fault detection. Checked: the crash check reads only the tags `AndroidRuntime` and `flutter`, so its `SIGSEGV`/`SIGABRT` patterns cannot match, and ANRs are not detected (`explore.ts`, the block after "Check whether the app crashed"). | S–M | server, proof on Mac | draft PR #20: tests pass, **needs a device run** (`mac-lab`) |
| 2 | Telemetry | Pipeline metrics: jobs by engine, queue age, worker last-seen, spend by model. Checked: `/metrics` has only totals (`routes/system.ts`). | M | server | PR #19: tests pass; all queries ran on the live TestingAgent database on Contabo |
| 3 | Telemetry | Backend log reading: one engine choice for both readers, and "could not read" must not look like "nothing found". From the study. | S | server | PR #21: tests pass; both defects confirmed in the code |
| 4 | Telemetry | Mobile runs carry the job's run ID. From the study: the app is built with the build ID, and the worker searches the logs for the job ID, so mobile jobs find no backend lines. | S–M | server, proof on Mac | PR #22 (on top of #21): confirmed in the code; tests pass; a phone run must show the lines |
| 5 | Flow | Fleet routing (task C2) and enforcing an engine's `requires`. From the study: `matchesWorkerRequirements` has no caller outside tests and every worker offers every engine. Needed before a job created on Contabo can go to the Mac (M4.4). | S–M | server | draft PR #24: unit tests pass; the SQL and the integration suite have not run against a database |
| 6 | Flow | Infrastructure errors (engine exception, schema fetch error, browser crash, timeout) become `blocked` with an error class, not product incidents. | S–M | server | draft PR #23: tests pass; changes when incidents open, so it needs the owner's yes |
| 7 | Flow | Re-run a failed flow from a clean state before opening an incident; classify confirmed, flaky or not reproducible. | M | server, proof on Mac | open |
| 8 | Exploration | Re-login when the session is lost in the middle of a run (the login check runs once, after start). | S | server, proof on Mac | open |
| 9 | Exploration | Keyboard check from the app bridge, not from `dumpsys` plus a UI dump per text field (4.4 s on Android 15). | S–M | Mac | open |
| 10 | Exploration | Wait for the screen to settle instead of fixed 650–1400 ms sleeps. Target: 20 actions per minute. | M | Mac | open |
| 11 | Exploration | Leave a stalled screen by jumping to an unvisited route; stop early on a plateau and spend the time on missions. | S–M | server, proof on Mac | open |
| 12 | Flow | Evidence on a failed mobile step: screenshot on physical phones, log and hierarchy dump, per-step timing. | M | Mac | open |
| 13 | Flow | A path for the APK from the building worker to the running worker (today the flow reads it from a worker-local folder). Needed for M4.4. | M | server, proof on Mac | open |
| 14 | Telemetry | Step-level correlation: a step header, a span per step under the job's trace, backend logs cut to the failing step's time window, a per-step table in the dossier. | M–L | server for web and API, Mac for mobile | open |
| 15 | Telemetry | Alert rules and "pipeline", "cost" and "quality" dashboards; daily quality numbers (flake rate, coverage, yield, cost per defect). | M | server | open, after 2 |
| 16 | Flow | Enforce the manifest's `timeoutMinutes` (checked: defined in `engines/index.ts`, read nowhere in the worker). Set the values from measured run times first, so no healthy run is cut. | S | server | open |
| 17 | Exploration | A device-driver seam so iOS can be explored and the loop can be unit-tested with a fake driver (31 direct `adb` calls today). | L | Mac | open (`mac-lab`, C6) |
| 18 | Flow | A scripted web journey engine; flow lint and dry run; first business journeys. | L | server | open |
| 19 | Telemetry | Sentry and the §7 tags end to end (`traffic_source`, `env_lane`, `ta_run_id`). | L | GCP, Mac | open (W5) |

## 2. Order

1. Now, on the server: rows 1 to 4 and 6 have PRs (#20, #19, #21, #22, #23). Row 5 (task C2) is draft PR #24. Next: 8, 11, 16.
2. As soon as the Mac worker is joined: device proofs for 1 and 4; then 9, 10 and 12 on a physical phone, each
   with a before and after number (actions per minute, routes reached, seconds per text field).
3. With `qa-clone` up (K3.1): 7, 13, then the first business journey from a job created on Contabo (M4.4).
4. With the telemetry VM (W5): 14, 15, 19.

## 3. What `mac-lab` adds

`mac-lab` has the phones, so it knows what the studies cannot: where a real run loses time, which dialogs and
keyboards break a run, and what a physical phone does differently from an emulator. Its notes go into this
list through a handoff to `contabo`; rows 9, 10, 12 and 17 are its to lead.

## 4. Rules that do not move

Every item keeps the never-list of PROTOCOL.md §9: allowlisted apps only, an explicit grant per device, no
phone setting changed, Class 1 data never in a model context, no test or gate weakened. A change that needs a
new `adb` command, video recording on a phone or a permission dialog policy is an owner decision first.
