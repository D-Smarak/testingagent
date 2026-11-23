# TestingAgent tool and model radar

Last review: 2026-11-22. Review the radar after each weekly `testingagent digest` and prune it every quarter.

TestingAgent is an internal QA and debugging platform. Open-source tools, plugins, and spec sheets are encouraged when they improve reliability, coverage, or autonomy. Because the system is strictly internal, tools are evaluated on **engineering quality, real-device safety, and live proof** — not on disk/RAM size or license restrictions alone.

## Admission gate: a cloned tool is not an integrated tool

An item moves from **Trial** to **Adopt** only when all five lines are recorded in `.state/reports/`:

1. **Problem:** the digest gap or target need it closes.
2. **Cost:** memory cap and operating cost, recorded for awareness. Prefer a stateless CLI or in-process library over a resident daemon when both are equally capable.
3. **Risk:** policy class, device safety (must remain safe for physical Android devices as well as AVDs), egress, secret/taint exposure, and maintenance quality.
4. **Live proof:** a run against a fixture or local target with measured precision, runtime, and failures.
5. **Retirement trigger:** the condition that removes it. The default is 90 days unused or superseded.

Hosted API models enter a tier pool only after `testingagent models probe` passes ($0 price while `freeOnly=true`, tools and forced tool choice, structured verdict, and image verdict for vision) plus a complete golden-suite score (`testingagent models benchmark`, `tests/golden/cases.json`, sha256 in `tests/golden/cases.sha256`). Never edit a frozen golden suite in place; add a new version.

## Adopt (in use, evidence recorded)

| Item | Why | Evidence |
|---|---|---|
| Playwright + in-page axe-core 4.14 | Route × viewport matrix, accessibility, Web Vitals, header and cookie checks in one session | `wave-2/live-b3-web.json` |
| Semgrep OSS 1.186 (offline curated rules, metrics off) | Cross-language SAST leads | `wave-2/live-b6-static.json` |
| Ruff 0.17.6 (E9, F), Bandit 1.9.4 | Python undefined names, injection and crypto leads | same |
| `tsc --noEmit`, `dart analyze` (project toolchains) | Stack-native type and analyzer errors | same |
| Gitleaks, Trivy, Schemathesis | Secrets, dependency CVEs, schema fuzzing (A2) | `A2/verification.json` |
| GPT-6 Luna via the owner's Codex sign-in (`codex:gpt-6-luna`) | Independent verification **and** autonomous exploration (owner approved 2026-11-22; `explorer` role enabled in M1); golden suite 10/10; isolated in bubblewrap; M1 admission probe passed (ChatGPT sign-in, exact structured answer, injection ignored) | `final/codex-review-live.json`, `M1/subscription-probes.json` |
| Gatus (`health`, 96 MiB) and Mailpit (`mail-test`, 64 MiB) | Health probes; local OTP and reset email flows | `wave-1/mailpit-live.json` |
| Free tier pools: Nemotron 3.5 Lightning, LFM 3 1.7B, ERNIE 5.5 Flash, Nemotron 3 Ultra, Nemotron 3 Nano Omni, Nemotron 3.5 Super VL | Passed live probes on 2026-11-21. Golden suite: Nemotron 3 Ultra 8/10, ERNIE 5.5 Flash 8/10; others pending | `wave-1/model-probe-*.json`, `final/golden-benchmark*.json` |
| Google AI Studio free tier (`aistudio/`): Gemini 3.5 Flash, Gemini 3.5 Flash-Lite, Gemini 3.1 Flash-Lite | Second $0 provider (A4). Live free-tier attestation passed; image probes passed; golden suite 10/10, 10/10, 9/10. Lead `deep`/`vision` (Flash) and `light`/`standard` (Flash-Lite) pools; OpenRouter remains failover | `A4/gemini-attestation.json`, `A4/gemini-probes.json`, `A4/gemini-golden-benchmark.json`, `A4/provider-live.json` |
| Visual UX review (`ux-review`) and grounded diagnosis (`diagnose`) | A4 model engines with deterministic grounding and injection controls | `A4/summary.json` |
| TestingAgent-owned Tier 2 AVDs (`ta-*`) | Local development emulators across 4 display profiles, boot gated at 6 GiB available and 1 running AVD (`-gpu guest`, `--abi arm64-v8a`) | `A5/avd-sweep.tsv`, `A5/avd-repeats.txt` |
| APK audit (`apk-audit`) | Deterministic manifest, signing and bundled-content audit. Live on 701 MB dev APK: 35 checks, 8 P3 findings, values redacted | `A4/apk-audit-live.json` |

## Trial (integrated or approved for immediate live trial; value being measured)

- **Scheduler and retention.** 6.25-hour soak passed (374 samples, zero false-pass closures, $0 spend); scheduled-only retention removed 34 artifacts while 778 protected artifacts matched. See `A5/soak-verdict.json` and `A5/retention-run.json`.
- **Investigation, two-peer messaging and dossier replay.** Eleven local recipes ran; synthetic WS delivery/reconnect passed; 6-route dossier replay matched. Keep model synthesis strictly grounded. See `overnight/product-questions.md` and `overnight/live-verification.md`.
- **Flutter profile capture.** Offline dev profile APK passed 12 keyboard steps; cold start captured 50/50 per-frame build/raster/total timings, package PSS and CPU. See `overnight/live-verification.md`.
- **GET-only Schemathesis shards.** Private filtered schema sent zero requests to excluded templates; 437/437 eligible GET templates covered with paced retries. Needs upstream-aware admission control before broader scheduling. See `overnight/live-verification.md`.
- **`fast-check` model-based testing (approved trial, M1/M2).** Seeded stateful command walks (`fc.commands`), realistic input variations (including Unicode/Nepali), BRD invariants, and automatic minimal-repro shrinking in TypeScript. Zero device footprint; works identically on physical phones and AVDs.
- **Flutter `integration_test` + `meetsGuideline` + `watchPerformance` (approved trial, M1–M3).** In-process Flutter replay, exact Unicode `enterText`, 48×48 touch target / label / WCAG contrast audits, and frame timelines inside the allowlisted dev package (works on both physical phones and AVDs).
- **`marionette_flutter` (evaluated M1; not adopted yet).** It is not in the offline pub cache, and adding it would change NepoLive's `pubspec.yaml`/`pubspec.lock`, which the pinned build installs with `pub get --offline --enforce-lockfile`. The same transport (Dart VM-service extensions) is now provided by a ~160-line pinned overlay bridge with no dependency. Revisit if the bridge needs tap/scroll/screenshot primitives that marionette already provides.
- **TestingAgent Flutter bridge (trial, M1).** `TA_ROUTE` route-pattern logging plus `ext.testingagent.route|semantics|enterText`. Live on `ta-small-phone`: Devanagari `enterText` accepted and independently confirmed by UIAutomator in 3/3 flows, semantics rects matched UIAutomator centres at 0 px for 6/7 labelled nodes, ~140 ms per snapshot, forward removed after every run. Cold start with the bridge: p95 total 181–256 ms, PSS 484–485 MiB (earlier builds 170–322 ms, 455–469 MiB; not a controlled A/B). Physical-phone proof pending. See `M1/summary.md`.
- **Claude Code CLI as a sandboxed subscription model (trial, M1).** Adapter and admission probe exist; refused until the owner's `claude setup-token` file exists and the probe passes. See `M1/subscription-probes.json`.
- **Bug dossier HTML and SARIF export, Job MCP tools, diff guard & taint boundary, provider-quota failover, LFM 3 1.7B.** Under active measurement; see prior evidence in `.state/reports/phase-a/`.

**Data retention, AI Studio free tier (recorded 2026-11-21).** Unpaid AI Studio usage allows prompts/responses to be reviewed or used to improve Google products (not zero data retention). Permitted only under Phase A because every prompt carries redacted, synthetic-account evidence from a local stack (no secrets, no real user data). Never route production/Phase B evidence here without paid zero-data-retention routing.
- Quotas are per model and per project (resets midnight Pacific). Gemini 3.5 Flash hit its daily cap at ~20 requests; OpenRouter caps at 50 free requests/day account-wide; Google 503 "high demand" is the next most common failure.
- Redaction covers both `AIza` and newer `AQ.` Google keys.

## Watch (candidate open-source tools & models; not yet trialed live)

- **LeanCode `Patrol` (M3 candidate):** Best-in-class Flutter + native Android permission dialog / WebView / notification testing on both physical devices and AVDs via `<package>.test` instrumentation. Trial after M2 pilot if `pm grant`/`pm revoke` leaves real dialog gaps.
- **Perfetto & AndroidX Macrobenchmark:** Deep system/frame-timeline profiling alongside `android-profile` once playable local media / RTC fixtures exist.
- **Maestro CLI (v2.7+) on isolated AVDs:** Already installed locally; keep `DeviceBroker` for physical devices (no helper APKs or global IME swaps on team phones), and revisit Maestro CLI only if our YAML subset needs features cheaper to delegate than maintain.
- **DeepSeek API (prepaid, direct):** Verify zero-data-retention terms and spend caps before enabling paid routing.
- **Google Gemma 4 (26B/31B), Ling 3.2 Flash, Particle 1, Gemini 3.6/3.7/3.8 Flash:** Free and tool-capable, previously rate-limited or timed out during probing; re-benchmark off-peak.
- **Biome / ESLint for TypeScript:** Only if `tsc` leaves real gaps.
- **Local Ollama:** Only if hosted/Codex capacity blocks triage and host RAM/GPU headroom supports running alongside AVD + stack.

## Skip / retire (do not adopt directly without a new owner decision)

- **Mobilerun Portal (`com.mobilerun.portal`), raw Artemis, raw Appium:** Device-wide Accessibility/Overlay/IME helper APKs and heavy agent loops (Artemis burned 14 vision calls on 1 tap and its `uiautomator2` fallback uninstalls Maestro); unsafe for physical team phones and blind to Flutter internals & backend/BRD state. Reuse only their good *ideas* (app cards, macro replay, `type_secret`).
- **Android Monkey:** `-p` does not stop random top-edge swipes from opening Notification Shade / Quick Settings and mutating phone settings.
- **Kea2 / Fastbot / DroidBot / DroidAgent binaries:** Blind to Flutter's single-Activity canvas (without Flutter-aware state hashing) and rely on external helper APKs; reuse only their *ideas* (DroidBot/Ape screen graphs, Kea property preconditions/invariants, LLMDroid stall-only AI guidance, AutoDroid cached UI graphs, AndroidWorld system-state oracles).
- SaaS features (multi-tenancy, billing, public sign-up).
- Resident heavyweight security/observability stacks (ZAP daemon, SonarQube, DefectDojo, always-on SigNoz, ELK).
- Third-party MCP servers with ambient filesystem, shell, database, or browser access.
- Generic LLM swarm frameworks (LangChain, CrewAI, AutoGen) for routine test runs.
- Lighthouse on every route (in-session axe + Web Vitals cover this).
- Vision-only GUI agents that replace deterministic checks or grade their own pass/fail.
- Provider-side opaque auto-routers (`openrouter/free`, `*/auto`).
- Unbounded AI pentesting, aggressive Nuclei templates, `autoRepair: true`, auto-merge, and weakened assertions.
- **Retired 2026-11-23: Gemini CLI as a subscription model.** Google's account sign-in is not offered for the owner's individual account; API-key mode would only duplicate the attested AI Studio free tier the gateway already uses (`aistudio/gemini-3.5-flash`, golden 10/10).
- **Retired 2026-11-21:** `dots-studio/dots-3-note-preview:free` (removed by OpenRouter), `recursive/flint-v1.0:free` (no forced tool choice; replaced by `codex:gpt-6-luna`).

## Quarterly pruning checklist

Remove models whose probes fail for 30 days. Remove rules with dismissal rates above 50% in the digest. Remove optional profiles unused for 90 days. Keep coordinator RSS near 120 MiB and worker RSS near 300 MiB.
