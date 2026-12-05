# TestingAgent tool and model radar

Last review: 2026-11-26. Review the radar after each weekly `testingagent digest` and prune it every quarter.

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
| Google AI Studio free tier (`aistudio/`): Gemini 3.5 Flash, Gemini 3.5 Flash-Lite, Gemini 3.1 Flash-Lite | Second \$0 provider (A4). Live free-tier attestation passed (refreshed 2026-11-24); image probes passed; golden suite 10/10, 10/10, 9/10. Leads `vision` role and backs `light`/`standard`/`deep`/`vision` failover pools | `A4/gemini-attestation.json`, `A4/gemini-probes.json`, `A4/gemini-golden-benchmark.json`, `A4/provider-live.json` |
| Experiential Labs free tier (`explabs/`): `gpt-6-luna`, `deepseek-v4.1-flash`, `clef` (`/v1/systemone`) | Third \$0 provider (1M free input+output tokens/day UTC, 10 RPM/model, `allowedFreeModels` locked to `clef,deepseek-v4.1-flash,gpt-6-luna`). Live chat probes passed (`gpt-6-luna` vision `imageVerdict: true`, both **10/10** on frozen golden suite). `clef` (Cloudflare 27B System One Jev-style decision model) now wired via native `/model/v1/systemone` + `/api/v1/models/decision-probe` (kept separate from chat tiers): live probe **passed** (`1,390 ms`, `432` input tokens, `0` output tokens, `cost: 0`, resisted prompt injection: `noul=0.979`, `choice=billing_defect @ 99.0%`, `score=1.48`) | `M5/explabs-probes.json`, `M5/explabs-vision-probe.json`, `M5/explabs-golden-benchmark.json`, `M5/explabs-clef-decision-probe.json` |
| Visual UX review (`ux-review`) and grounded diagnosis (`diagnose`) | A4 model engines with deterministic grounding and injection controls | `A4/summary.json` |
| TestingAgent-owned Tier 2 AVDs (`ta-*`) | Local development emulators across 4 display profiles, boot gated at 2 GiB available (D-33; 6 GiB when the evidence was taken) and 1 running AVD (up to 4 on `mac-lab` when configured, D-36) (`-gpu guest`, `--abi arm64-v8a`) | `A5/avd-sweep.tsv`, `A5/avd-repeats.txt` |
| APK audit (`apk-audit`) | Deterministic manifest, signing and bundled-content audit. Live on 701 MB dev APK: 35 checks, 8 P3 findings, values redacted | `A4/apk-audit-live.json` |
| `fast-check` 4.11.0 (MIT) | Seeded stateful command walks (`fc.commands` + `fc.asyncModelRun`), Nepali Unicode/edge inputs, double-tap/rapid-back stresses, and bounded minimal-repro trace shrinking inside `mobile-explore` | `M2/pilot-3arm.json`, `M2/arm-fast-check.json` |
| TestingAgent Flutter bridge (`ext.testingagent.*`) | Dependency-free, SHA-256-pinned VM-service bridge (`route`, `semantics`, `enterText`, `routes`, `navigate`) + `ImperativeRouteMatch`-aware `TA_ROUTE` logging + chained `TA_FLUTTER_ERROR` capture; swept 210 live GoRouter paths on `ta-small-phone` (`180` clean, `1` redirect, `29` error/`requires-extra`) and drove 3/3 deterministic replays at 0 LLM calls. Bridge updated 2026-11-24 (SHA-256 `3a94d766…`); rebuild dev APK before next on-device run | `M1/summary.md`, `M3/m3-live-proof.json`, `M3/route-catalog-audit.json` |

| M9 Postgres LISTEN/NOTIFY + SSE (in-house) | Dispatch p50 1,552 → 11.7 ms, dashboard lag 5,536 → 9.9 ms; admin-only, loopback, redacted payloads | `M9/9a-dispatch-*.json`, `M9/m9-summary.md` |
| M9 ADB smart-socket transport (zero-dependency, behind DeviceBroker) | Observe 434 → 159 ms, actions 513 → 164 ms, 0/901 errors on `ta-small-phone` (v1 rejected, v2 adopted after the in-app IME pivot). **Physical-phone proof pending**; `TESTINGAGENT_ADB_TRANSPORT=subprocess` is the rollback | `M9/9a-protocol-bench*.json` |
| M9 intent locator cache + clean-room gate | Web warm 100% hit at 10 ms with in-run healing; Flutter 100% at 18 ms; ta-bench B 5/6 at 100% precision, gated 3/3 | `M9/9b-*.json`, `M9/ta-bench-scorecard.md` |
| Tailwind CSS v4 + lucide-react (dashboard, build-time, bundled) | M9 Benchmarks & Experiments view; no preflight so earlier views are untouched; no CDN | `M9/dashboard/dashboard-check.json` |

## Trial (integrated or approved for immediate live trial; value being measured)

- **M9 Harness² v2 structural rescue (candidate_ready, owner gate).** Live: heal-run model calls 5 → 3 with equal success; default off. Weight/threshold mutations: no live gain (pivoted); one structural-weight mutation rejected for 2 false hits.
- **M9 developer MCP (`testingagent mcp`) and agent skills.** Integration-tested; full coding-agent session proof is an open item.

- **Scheduler and retention.** 6.25-hour soak passed (374 samples, zero false-pass closures, $0 spend); scheduled-only retention removed 34 artifacts while 778 protected artifacts matched. See `A5/soak-verdict.json` and `A5/retention-run.json`.
- **Investigation, two-peer messaging and dossier replay.** Eleven local recipes ran; synthetic WS delivery/reconnect passed; 6-route dossier replay matched. Keep model synthesis strictly grounded. See `overnight/product-questions.md` and `overnight/live-verification.md`.
- **Flutter profile capture.** Offline dev profile APK passed 12 keyboard steps; cold start captured 50/50 per-frame build/raster/total timings, package PSS and CPU. See `overnight/live-verification.md`.
- **GET-only Schemathesis shards.** Private filtered schema sent zero requests to excluded templates; 437/437 eligible GET templates covered with paced retries. Needs upstream-aware admission control before broader scheduling. See `overnight/live-verification.md`.
- **Flutter `integration_test` + `meetsGuideline` + `watchPerformance` (trial, M3).** `compileFlutterIntegrationTest()` exports quarantined, secret-free Dart tests (`replay_journey_test.dart`) with `androidTapTargetGuideline`, `labeledTapTargetGuideline`, `textContrastGuideline`, and `watchPerformance` (persisted into Postgres quarantine queue). Live execution on device awaits target `pubspec.yaml` adding `integration_test` to `dev_dependencies`. See `M3/m3-live-proof.json`.
- **Perfetto & `dumpsys gfxinfo framestats` (trial, M3).** `android-profile` now supports physical-device parity (`resolveDeviceProfile`) plus package-scoped `gfxinfo` jank histograms and honest `/system/bin/perfetto` detection without mutating global trace daemon state. Live on `ta-small-phone` (`46483be1`): 189 frames, `buildP95 12.18 ms`, `rasterP95 38.12 ms`, `totalP95 93.49 ms`, `PSS 535,301 KiB`, `perfettoAvailable: true`. See `M3/m3-live-proof.json`.
- **LeanCode `Patrol` (trial adapter implemented M3; blocked on target dependency).** Fail-closed adapter (`packages/worker/src/engines/flutter/patrol.ts`) + `<grantedPkg>.test` allowlist in `DeviceBroker`. Live readiness probe against NepoLive reported `status: "missing-dependency"` (`patrol` and `integration_test` absent from target `pubspec.yaml`, `patrol_cli` not installed); stays deferred in favor of package-scoped `pm grant`/`pm revoke` + `--activity-clear-task` until target adopts Patrol. See `M3/m3-live-proof.json`.
- **`marionette_flutter` (evaluated M1; not adopted yet).** It is not in the offline pub cache, and adding it would change NepoLive's `pubspec.yaml`/`pubspec.lock`, which the pinned build installs with `pub get --offline --enforce-lockfile`. The same transport (Dart VM-service extensions) is now provided by the pinned overlay bridge (`ext.testingagent.route|semantics|enterText|routes|navigate`) with no dependency.
- **Claude Code CLI as a sandboxed subscription model (trial, M1).** Adapter and admission probe exist; refused until the owner's `claude setup-token` file exists and the probe passes. See `M1/subscription-probes.json`.
- **Bug dossier HTML and SARIF export, Job MCP tools, diff guard & taint boundary, provider-quota failover, LFM 3 1.7B.** Under active measurement; see prior evidence in `.state/reports/phase-a/`.

- **M7 SkillTree + Hermes memory across engines (trial, 2026-11-25).** Route-scoped `targets/<app>/skills/*.md` plus `MEMORY.md` in `mobile-explore`, `diagnose` (surface-scoped stack skills) and `ux-review` (human notes only), with a CI hygiene guard and Dashboard pruning. Gate: `M7/radar-gate-knowledge.md`.
- **M7 System One placements (`explabs/clef`, trial, 2026-11-25).** Explore pick, diagnose triage, card triage and UX pre-check (shadow-only), default shadow, fail-closed fallback. Live golden-decision score **10/10**, 0 output tokens, p50 1.02 s (`M7/clef-golden-decision.json`). Act mode per placement needs ≥ 90% shadow agreement over ≥ 30 decisions plus owner approval. Gate: `M7/radar-gate-system-one.md`.
- **M7 Harness² offline tutor + `prompt-tune` engine (trial, 2026-11-25).** Only `EXPLORER_GUIDANCE` is tunable; guardrails and oracles are hash-locked; output goes to `.state/harness2/` for human review. Gate: `M7/radar-gate-harness2.md`.
- **M7 persona × AVD-only display matrix (trial, 2026-11-25).** Font scale and dark mode on verified `ta-*` AVDs only, with a restore marker; skipped on physical phones. Gate: `M7/radar-gate-display-matrix.md`.
- **Watch: `aistudio/gemini-decision-1` as a second System One provider.** Not trialed. It must first appear free in the live AI Studio catalog, then pass the 3-primitive decision probe and beat clef on the golden-decision benchmark. AI Studio's non-ZDR terms still apply.

**Data retention, AI Studio free tier (recorded 2026-11-21).** Unpaid AI Studio usage allows prompts/responses to be reviewed or used to improve Google products (not zero data retention). Permitted only under Phase A because every prompt carries redacted, synthetic-account evidence from a local stack (no secrets, no real user data). Never route production/Phase B evidence here without paid zero-data-retention routing.
- Quotas are per model and per project (resets midnight Pacific). Gemini 3.5 Flash hit its daily cap at ~20 requests; OpenRouter caps at 50 free requests/day account-wide; Google 503 "high demand" is the next most common failure.
- Redaction covers both `AIza` and newer `AQ.` Google keys.

## Watch (candidate open-source tools & models; not yet trialed live)

- **AndroidX Macrobenchmark:** Startup/scrolling macrobenchmarks alongside `android-profile` / Perfetto once a physical benchmark baseline is established.
- **Maestro CLI (v2.7+) on isolated AVDs:** Already installed locally; keep `DeviceBroker` for physical devices (no helper APKs or global IME swaps on team phones), and revisit Maestro CLI only if our YAML subset needs features cheaper to delegate than maintain.
- **DeepSeek API (prepaid, direct):** Verify zero-data-retention terms and spend caps before enabling paid routing.
- **Google Gemma 4 (26B/31B), Ling 3.2 Flash, Particle 1, Gemini 3.6/3.7/3.8 Flash:** Free and tool-capable, previously rate-limited or timed out during probing; re-benchmark off-peak.
- **Biome / ESLint for TypeScript:** Superseded for architecture/security boundaries by our zero-dependency TypeScript Compiler API AST guard (`scripts/arch-guard.ts`, `npm run lint:arch`, adopted 2026-11-25); revisit Biome only for stylistic formatting if needed.
- **TLA+ TLC runner (`tla2tools.jar`):** Formal `.tla`/`.cfg` specs (`specs/formal/CoordinatorLifecycle.tla`, `PrivateMessagingMonotonicity.tla`) are committed and checked exhaustively in CI via our zero-dependency TypeScript BFS mirror (`tests/unit/formal-model-check.test.ts`, adopted 2026-11-25); run TLC directly if/when `tla2tools.jar` is added locally.
- **M8 AST architecture guard, Feature Map/skill drift guard, offline SVG Statechart & Bombadil-style temporal invariants (adopted, 2026-11-25):** Zero new npm dependencies; live-verified across 227 source files (0 violations), 178/178 unit + 112/112 isolated integration tests, and live Coordinator `/knowledge` + `/replay` endpoints (`M8/live-proof-m8.json`).
- **Local Ollama:** Only if hosted/Codex capacity blocks triage and host RAM/GPU headroom supports running alongside AVD + stack.
- **Hermes closed-loop memory & `mobile-agent-testers` personas (trial, 2026-11-24):** `memory-reflect.ts` implements Hermes frozen-snapshot route slicing + 0-LLM post-run reflection (`memory-reflection.md` + non-destructive, redacted `## Learned (Auto-Distilled)` updates to `targets/<app>/MEMORY.md`), paired with 5 app-agnostic personas (`default`, `first-time-user`, `unicode-a11y`, `impatient-buyer`, `edge-input`) steering both AI planning and `fast-check` command/input weights.
- **Temporary Codemagic iOS build helper (`scripts/ios-codemagic.mjs`, trial, 2026-11-24):** Minimal decoupled REST helper (`apps`/`trigger`/`status`/`download`) backed by OpenBao `providers/codemagic` (live `GET /apps` HTTP 200 verified, 0 apps connected yet). **Retirement trigger:** delete once local Mac mini replaces temporary cloud iOS builds.
- **M6 In-App Flutter `uiHealth` + `setDisplayOverrides` + Chained Live Android Vision UX v3 (adopted, 2026-11-25):** Zero-external-APK VM-service extensions (`ext.testingagent.uiHealth`, `ext.testingagent.setDisplayOverrides`) plus `details.capturedScreens` auto-chaining into `ux-review` v3 (`explabs/gpt-6-luna`, \$0 spend). Live-proven on `ta-small-phone` (`d8b85342` → `57719e4d`): 49 `uiHealth` snapshots, 12 adaptability routes (`1.3x-light`/`1x-dark`), and 8/8 conclusive live Android vision reviews catching 5 genuine Flutter layout/runtime defects with zero global device mutations.
- **M6 Opt-in Loopback Toxiproxy Fault-UX Pass (`fault-ux.ts`, trial, 2026-11-25):** Scoped strictly to local loopback Toxiproxy (`127.0.0.1:18474`) with guaranteed `finally` toxic cleanup; unit-tested with mock Toxiproxy (`slow-3g`/`http-500`/`timeout`), ready for live resilience schedules once Toxiproxy proxy is enabled in local compose.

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
