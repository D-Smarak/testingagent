# TestingAgent tool and model radar

Last review: 2026-11-21 (A4). Review the radar after each weekly `testingagent digest` and prune it every quarter.
TestingAgent is an internal debugging system. The radar exists to keep its tools proven and useful, not to collect them; resource size alone is never a reason to reject one.

## Admission gate: a cloned tool is not an integrated tool

An item moves from **Trial** to **Adopt** only when all five lines are recorded in `.state/reports/`:

1. **Problem:** the digest gap or target need it closes.
2. **Cost:** memory cap and operating cost, recorded for awareness. The owner decided on 2026-11-21 that disk, RAM and server specs must not keep a useful tool out. Prefer a stateless CLI over a resident daemon when both are equally capable.
3. **Risk:** policy class, egress, secret or taint exposure, and license.
4. **Live proof:** a run against a fixture or local target with measured precision, runtime and failures.
5. **Retirement trigger:** the condition that removes it. The default is 90 days unused or superseded.

Models enter a tier pool only after `testingagent models probe` passes ($0 price, tools and forced tool choice, a structured verdict and an image verdict for vision). They also need a score on the frozen golden suite (`testingagent models benchmark`, `tests/golden/cases.json`, sha256 in `tests/golden/cases.sha256`). Do not edit the suite in place; add a new version.

## Adopt (in use, evidence recorded)

| Item | Why | Evidence |
|---|---|---|
| Playwright + in-page axe-core 4.14 | Route × viewport matrix, accessibility, Web Vitals, header and cookie checks in one session | `wave-2/live-b3-web.json` |
| Semgrep OSS 1.186 (offline curated rules, metrics off) | Cross-language SAST leads | `wave-2/live-b6-static.json` |
| Ruff 0.17.6 (E9, F), Bandit 1.9.4 | Python undefined names, injection and crypto leads | same |
| `tsc --noEmit`, `dart analyze` (project toolchains) | Stack-native type and analyzer errors | same |
| Gitleaks, Trivy, Schemathesis | Secrets, dependency CVEs, schema fuzzing (A2) | `A2/verification.json` |
| GPT-6 Luna via the owner's Codex sign-in (`codex:gpt-6-luna`, verification role only) | Independent patch review; golden suite 10/10; isolated in bubblewrap | `final/codex-review-live.json` |
| Gatus (`health`, 96 MiB) and Mailpit (`mail-test`, 64 MiB) | Health probes; local OTP and reset email flows | `wave-1/mailpit-live.json` |
| Free tier pools: Nemotron 3.5 Lightning, LFM 3 1.7B, ERNIE 5.5 Flash, Nemotron 3 Ultra, Nemotron 3 Nano Omni, Nemotron 3.5 Super VL | All passed live probes on 2026-11-21. Golden suite: Nemotron 3 Ultra 8/10, ERNIE 5.5 Flash 8/10; the others are not yet scored | `wave-1/model-probe-*.json`, `final/golden-benchmark*.json` |
| Google AI Studio free tier (`aistudio/`): Gemini 3.5 Flash, Gemini 3.5 Flash-Lite, Gemini 3.1 Flash-Lite | Second $0 provider (A4). Live free-tier attestation passed (paid-only `gemini-3.1-pro-preview` refused with a free-tier 429, limit 0). Probes with image verdicts passed. Golden suite 10/10, 10/10 and 9/10, the best scores recorded. They lead the `deep`/`vision` (Flash) and `light`/`standard` (Flash-Lite) pools; the OpenRouter models remain failover | `A4/gemini-attestation.json`, `A4/gemini-probes.json`, `A4/gemini-golden-benchmark.json`, `A4/provider-live.json` |
| Visual UX review (`ux-review`) and grounded diagnosis (`diagnose`) | A4 model engines. Live controls passed: clean pages produced no findings, injected instructions were ignored, a hostile repository's canary was never read, and an incident with no code behind it stayed inconclusive | `A4/summary.json` |
| TestingAgent-owned Tier 2 AVDs | Startup and keyboard on four display profiles, boot gated at 6 GiB available and one running AVD | `A5/avd-sweep.tsv`, `A5/avd-repeats.txt` |
| APK audit (`apk-audit`) | Deterministic manifest, signing and bundled-content audit. Live on the 701 MB dev APK: 35 checks, 8 P3 findings, no values emitted | `A4/apk-audit-live.json` |

## Trial (integrated; live value still being measured)

- **Scheduler and retention.** The 6.25-hour scheduled run passed with 374 samples, zero false-pass closures and $0 model spend. Scheduled-only retention removed 34 artifacts while the fingerprint for 778 protected artifacts matched. See `A5/soak-verdict.json` and `A5/retention-run.json`.
- **Investigation, two-peer messaging and dossier replay.** Eleven local recipes ran through the installed worker. A real synthetic message produced a delivery receipt and a reconnect measurement. A dossier command replayed a saved six-route job. Keep live model interpretations subject to grounding and owner review. See `overnight/product-questions.md` and `overnight/live-verification.md`.
- **Flutter profile capture.** A staged offline dev profile build passed the same granted-device keyboard scenario as debug. A live cold start captured the per-frame Flutter timeline, package PSS and CPU. RTC benchmarking, DevTools and Perfetto remain candidates for a licensed sandbox exercise. See `overnight/live-verification.md`.
- **GET-only Schemathesis shards.** The first run exposed a CLI exclusion mismatch. The worker now supplies a filtered private schema, and an actual Schemathesis fixture sent zero requests to an excluded template. The corrected run reached all 437 eligible templates with nine paced retries after upstream errors. Broader scheduled use still needs an upstream-aware admission control and representative developer replays. See `overnight/live-verification.md`.
- **Bug dossier HTML and SARIF export:** check whether developers act on it directly. Retire the HTML if SARIF in an IDE turns out to be enough.
- **Job MCP tools:** `search_code`, `lookup_openapi`, `get_correlated_logs` and `get_incident_history`. Correlated logs stay empty until NepoLive logs `X-TestingAgent-Run`.
- **Diff guard and taint boundary:** measure false rejects on real Pi repairs. It accepted 7 of 7 historical patches.
- **Account-quota-aware failover across providers:** live on 2026-11-21, OpenRouter's `free-models-per-day` quota tripped mid-job and the same request was served by Gemini 3.5 Flash-Lite (`A4/ux-review` job `852aec4d`). Free capacity is now the sum of per-model AI Studio quotas and the OpenRouter account quota. Google's 503 "high demand" errors are the next most common failure.
- **LFM 3 1.7B in `light`:** it serves live, but its golden run was 7/10 inconclusive because of upstream 429s. Benchmark it again before it moves ahead of other candidates.

**Data retention, AI Studio free tier (recorded 2026-11-21).** Google's terms for unpaid AI Studio usage allow prompts and responses to be used to improve Google products, and human reviewers may read them. That is the opposite of zero data retention. It is allowed here only because Phase A stays free-only and every prompt carries redacted evidence from synthetic accounts on a local stack: no secrets, no real user data. Do not route production evidence (Phase B) to this tier. A paid zero-data-retention route needs an owner decision under AGENTS.md. Other notes:
- Quotas are per model and per project. The per-day quota resets at midnight Pacific time; the gateway cools down only the affected model.
- On 2026-11-21, Gemini 3.5 Flash reached its per-day limit after about 20 requests.
- The key uses Google's newer `AQ.` format; redaction covers it next to `AIza` keys.

## Watch (not integrated; reasons to look again)

- **DeepSeek API (prepaid, direct):** the owner plans to buy it. Before it is wired in, check the data-retention terms against the AGENTS.md rule that paid routing must be zero-data-retention, and add spend caps.

- **Google Gemma 4 (26B/31B), Ling 3.2 Flash, Particle 1:** free and tool-capable, but rate limited during probing. Gemma 4 on AI Studio passed the live probes on 2026-11-21, including images. Its golden runs were inconclusive because of Google 503 "high demand" errors, so it has no score and no pool place yet. Benchmark again off-peak.
- **AI Studio Gemini 3.6 Flash:** passed the probe, then answered 429 on all 10 golden cases (its free quota appears tiny). **Gemini 3.7/3.8 Flash:** probes timed out at 90 s. Look again after the next quota reset.
- **Biome / ESLint for TypeScript:** only if `tsc` leaves real gaps. Do not run both.
- **Local Ollama for the `light` tier:** useful only if account quota keeps blocking triage. Measure RAM against value first.

## Reject / retire (do not add without a new owner decision)

- SaaS features: multi-tenancy, billing, client portals, public sign-up.
- Resident security or observability stacks: ZAP daemon, SonarQube, DefectDojo, always-on SigNoz, ELK.
- Third-party MCP servers with ambient filesystem, shell, database or browser access.
- LLM orchestration frameworks such as LangChain, CrewAI and AutoGen, and agent swarms for routine runs.
- Lighthouse on every route. axe and Web Vitals in the session cover this.
- Vision-only GUI agents that replace deterministic checks.
- Provider-side model fallbacks and auto routers such as `openrouter/free` and `*/auto`. The gateway refuses them.
- Unbounded AI pentesting, aggressive Nuclei templates, `autoRepair: true`, auto-merge and weakened assertions.
- **Retired 2026-11-21 (A4):** `dots-studio/dots-3-note-preview:free`. OpenRouter removed it from the catalog, and the tier admission check refused it.
- **Retired 2026-11-21:** `recursive/flint-v1.0:free`. It lacks forced tool choice. The owner replaced it as the verification role with GPT-6 Luna through Codex.

## Quarterly pruning checklist

Remove models whose probes have failed for 30 days. Remove rules with dismissal rates above 50% in the digest. Remove optional profiles that have not started in 90 days. Keep coordinator RSS near 120 MiB and worker RSS near 300 MiB.
