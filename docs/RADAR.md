# TestingAgent tool and model radar

Last review: 2026-11-21. Review the radar after each weekly `testingagent digest` and prune it every quarter.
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
| Free tier pools: Nemotron 3.5 Lightning, LFM 3 1.7B, ERNIE 5.5 Flash, Nemotron 3 Ultra, Nemotron 3 Nano Omni, dots-3-note, Nemotron 3.5 Super VL | All passed live probes on 2026-11-21. Golden suite: Nemotron 3 Ultra 8/10, ERNIE 5.5 Flash 8/10; the others are not yet scored | `wave-1/model-probe-*.json`, `final/golden-benchmark*.json` |

## Trial (integrated; live value still being measured)

- **Bug dossier HTML and SARIF export:** check whether developers act on it directly. Retire the HTML if SARIF in an IDE turns out to be enough.
- **Job MCP tools:** `search_code`, `lookup_openapi`, `get_correlated_logs` and `get_incident_history`. Correlated logs stay empty until NepoLive logs `X-TestingAgent-Run`.
- **Diff guard and taint boundary:** measure false rejects on real Pi repairs. It accepted 7 of 7 historical patches.
- **Account-quota-aware failover:** the free account limit of 50 requests per day is now the main model bottleneck.
- **LFM 3 1.7B in `light`:** it serves live, but its golden run was 7/10 inconclusive because of upstream 429s. Benchmark it again before it moves ahead of other candidates.

## Watch (not integrated; reasons to look again)

- **DeepSeek API (prepaid, direct):** the owner plans to buy it. Before it is wired in, check the data-retention terms against the AGENTS.md rule that paid routing must be zero-data-retention, and add spend caps.

- **Google Gemma 4 (26B/31B), Ling 3.2 Flash, Particle 1:** free and tool-capable, but rate limited during probing. Probe and benchmark them again.
- **Emulator tier (Android AVD profiles):** a second Tier 2 device source when no physical phone is attached.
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
- **Retired 2026-11-21:** `recursive/flint-v1.0:free`. It lacks forced tool choice. The owner replaced it as the verification role with GPT-6 Luna through Codex.

## Quarterly pruning checklist

Remove models whose probes have failed for 30 days. Remove rules with dismissal rates above 50% in the digest. Remove optional profiles that have not started in 90 days. Keep coordinator RSS near 120 MiB and worker RSS near 300 MiB.
