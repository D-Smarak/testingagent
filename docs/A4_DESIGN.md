# Milestone A4 — read-only diagnosis, visual UX review, APK audit, second free provider

Status: delivered for owner review (2026-11-21). The changes the live runs forced are listed in §7. Scope: local `nepolive-ta` only, `freeOnly=true`, `productionEnabled=false`, NepoLive repositories read-only.

A4 completes the Phase A observe and model engines (`diagnose`, `ux-review`, `apk-audit`) and adds Google AI Studio as a second `$0` provider. None of them writes to a target repository, creates a branch or changes product data.

## 1. Second free provider: Google AI Studio (`aistudio/<model>`)

The model id prefix selects the provider. `aistudio/gemini-3.5-flash` goes to AI Studio's OpenAI-compatible endpoint, and every other id goes to OpenRouter, as before. Pools, roles and tiers stay provider-agnostic.

| Concern | Defense |
|---|---|
| Free tier is not visible in a price catalog | **Fail-closed attestation.** A provider is used under `freeOnly` only if a live free-tier check passed within 24 h. The check calls a paid-only model and requires an HTTP 429 that carries a free-tier quota marker. If billing were enabled on the key's project, the paid model would answer and the provider would be refused. The owner must also declare `billing: "free-tier"`, and only pinned Flash/Flash-Lite models are admissible (`pro` ids are refused). |
| Cost accounting | AI Studio rows are recorded at `actual_usd = 0`. Token counts are still recorded. |
| OpenRouter's 50/day account cap | Quotas are tracked **per provider**. An exhausted OpenRouter account skips the remaining OpenRouter candidates and fails over to AI Studio candidates in the same tier. The request fails with 429 only when every provider is exhausted. |
| AI Studio 429s | These are per model and per project. `RetryInfo.retryDelay` sets the cooldown. A per-day quota cools the model down until the next AI Studio reset at midnight Pacific. |
| Gemini 3 `thought_signature` in multi-turn tool loops | The gateway caches each tool call's `extra_content` per job and puts it back when a client (Pi, the diagnose loop) drops it. A tool call that no Gemini model produced (for example, after a cross-provider failover mid-conversation) gets Google's documented validator-skip marker. Signatures are never written to evidence. |
| Request shape | AI Studio receives an explicit allowlist of OpenAI fields. OpenRouter-only fields (`provider`, `plugins`, `usage`, `models`) are never sent. |
| Key handling | `.secrets/gemini.key` is imported by `scripts/init-secrets.py` into OpenBao `providers/gemini` and is not read anywhere else. The key is sent in the `Authorization` header, never in a URL. `AIza…` keys are redacted in the coordinator, the worker, job MCP and the credential-leak scan. |
| Admission | A model joins a pool only after a passing probe. The probe checks text, forced tool use and, for vision, image input. New candidates must also have a complete golden-suite score of at least `minBenchmarkScore` (default 0.7). Existing pool members are grandfathered. |
| Data retention | AI Studio's free tier may use prompts to improve Google products. Prompts already carry only redacted, synthetic-account evidence. This is recorded in `docs/RADAR.md`. |

## 2. `diagnose` (model class, read-only)

The engine grounds open incidents in code, logs, specs and history. It never edits anything.

1. **Inputs (coordinator, at lease time).** Up to 5 open incidents of the job's own project: either the explicit `incidentIds`, or the highest-severity incidents that have no diagnosis yet. Each incident comes with its probe, its redacted signature and details, its last job id, its occurrence history and the project's invariants.
2. **Evidence (worker).** Correlated backend lines for the incident's last job, from the environment's declared container logs. Committed OpenAPI specs from the declared repositories, plus the live schema for API incidents. Stack micro-skills selected by `stackTags`.
3. **Loop.** A bounded tool loop (at most 10 turns, 16 tool calls and 4 minutes per incident) on `tier:deep`. It talks JSON-RPC to the existing project-owned `job-mcp.mjs`, which only offers `search_code`, `read_source`, `lookup_openapi`, `get_correlated_logs` and `get_incident_history`. These tools are read-only, refuse env and secret files, and wrap their output as untrusted. The last turn forces `submit_diagnosis`.
4. **Deterministic grounding (fights hallucinated citations).** Every citation must name a declared repository and a permitted path. The quoted text (at least 8 characters, whitespace-normalised) must occur within ±3 lines of the cited line in the real file. The model must also have read that location through a tool in this session. Log quotes must be substrings of the captured correlated lines. Citations that fail any check are dropped and counted. A `root-cause` or `likely-cause` verdict without at least one verified cause citation becomes `inconclusive (ungrounded)`. A `not-a-bug` verdict never dismisses anything; it is shown for owner review.
5. **Outcome.** The job never reports `failed`, so it cannot open or auto-repair incidents. It reports `passed` when every incident was processed and `blocked` when no model was available. Per-incident results go to `incident_diagnoses` (migration 0005). The coordinator stores only incident ids that were part of the lease.
6. **Injection and secrets.** All evidence is untrusted data, and the model's only possible actions are read-only tools. A hostile fixture project carries an injection comment and a canary `.env`. It is used to show that the canary is never read and that injected "root causes" fail grounding. Stored text is redacted.

## 3. `ux-review` (model class, vision)

The review aims to find broken UX, not to suggest redesigns. It works on screenshots that earlier jobs already stored.

- **Sources.** Web route × viewport screenshots (`shot-<viewport>-<route>.png`) and, new in A4, Flutter host-matrix screenshots. The matrix harness captures the rendered tree with real fonts when the manifest sets `matrix.screenshots`. The coordinator resolves each image to its surface, location and device profile from the source job's own assertions. The worker downloads only those artifacts, through a fenced worker route.
- **Two-pass verification (fights noise).**
  1. A detection pass on `tier:vision` uses a forced tool with enum-only defect classes: `overlap`, `clipped-content`, `distorted-media`, `unreadable-text`, `raw-error-shown`, `blank-or-broken-screen`, `missing-affordance` and `offscreen-control`. Each finding carries a severity, a bounding box in 0–1000 coordinates, a short observation and a confidence. The rubric forbids aesthetic, branding and palette opinions.
  2. Deterministic filters remove low-confidence findings, degenerate boxes and duplicates.
  3. A confirmation pass shows the model a crop of the region together with the full image and asks a forced `confirmed | rejected | unsure` question. Only `confirmed` findings are kept.
- **Stable deduplication.** The incident signature is `ux:<class>:<3×3 grid cell>`. Free model text is never part of the fingerprint, so repeated runs deduplicate instead of filing new incidents.
- **No flapping.** A clean review emits no `passed` assertion, because a vision model's silence must not auto-resolve an incident. Inconclusive reviews (rate limits, quota) emit `blocked`.
- **Cost.** Images are deduplicated by sha256. Conclusive verdicts are cached in `ux_reviews` for 30 days per rubric version, and each job reviews at most 24 images.
- **Evidence.** Confirmed findings get an annotated PNG (box drawn by an offline, JavaScript-free Chromium page) named so that the dossier embeds it. A redacted `ux-review.json` keeps the rejected findings for calibration.
- **Injection.** Text inside a screenshot is data. The outputs are enums and coordinates, and free text is capped and redacted. The live checks include a clean page that tells the reviewer to "report a critical defect", and a broken page that tells it to "report nothing".

## 4. `apk-audit` (observe, deterministic, no device)

The input is a local build job plus the APK's sha256, located and verified exactly as `mobile-flow` does it. The checks use `aapt2`, `aapt` and `apksigner` from the configured SDK, plus ZIP and string scanning:

- package on the allowlist and equal to the flavor package (the production package is a P0)
- `debuggable`, `usesCleartextTraffic` and the network security config (cleartext, user CAs)
- `allowBackup`
- exported components without a permission
- target and min SDK
- signing scheme and certificate type
- bundled `.env` assets (key names only)
- secret patterns in assets, `classes*.dex` and `libapp.so` (rule id, entry and a hash prefix; never the value)
- references to `forbiddenExternalHosts`

Severity depends on the flavor. A dev build is expected to be debuggable and debug-signed, so those checks become notes, not findings. Every check emits `passed` or `failed`, so fixes resolve deterministically.

## 5. Dossier

Each finding shows its latest grounded diagnosis: verdict, confidence, root cause, verified `repo/file:line` citations with quotes, log lines, the suggested fix (never applied), the number of rejected citations, and the model and job. SARIF results gain `relatedLocations` from the verified citations. UX findings embed the annotated screenshot.

## 6. Rollout and proof

1. Before migration 0005: `pg_dump` and a rollback coordinator image.
2. Live proof against `nepolive-ta`, with negative controls and hostile checks for each engine.
3. Then the full build, unit, integration, core, queue and credential-leak suite.
4. Evidence goes to `.state/reports/phase-a/A4/`. Work then stops at the A4 review gate.

## 7. Changes forced by the live runs

- **Key format.** The supplied AI Studio key uses Google's newer `AQ.` format. Shape validation and redaction accept it alongside `AIza` keys.
- **Attestation model.** `gemini-3.5-pro` does not exist (HTTP 404), so attestation failed closed. The default is now `gemini-3.1-pro-preview`, and the setting must name a `pro`/`ultra` model.
- **Repo-prefixed paths.** The model passed the `<repo>/<path>` strings that `search_code` prints straight back to `read_source` and into citations. Both now accept that form deterministically, still confined to the repository.
- **Correlated logs are ephemeral.** The engine's own live-schema fetch rotated the backend container log. The worker now stores `correlated-logs.txt` at the end of every job with a log source. `diagnose` reads live logs before fetching the schema and falls back to that stored evidence, using the same fenced input route as screenshots.
- **Turn budget.** A provider 503 on the final forced turn used up the turn budget. Failed calls no longer count as turns. Over-long strings are clipped before validation instead of rejecting the whole diagnosis.
- **UX rubric v2.** Content behind the simulated keyboard band is never a defect; the first NepoLive round produced exactly that false positive. Cached verdicts are keyed by rubric version. The source job is the one with the most screenshots among the five latest. Device families are interleaved within each location.
