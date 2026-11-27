# Testing the same app in Momentic and in TestingAgent

Status 2026-11-27: **first comparison run** (web, admin sign-in) — see `.state/reports/momentic/2026-11-27-admin-signin/comparison.md`. Owner signed in with `qa login` on 2026-11-26 (`~/.momentic/auth.json`); tunnel `nepolive-ta` started by the owner. Source: https://momentic.ai/docs
(`/docs/mo/quickstart`, `/docs/account/api-keys-and-team`, `/docs/quickstart/android`, `/docs/mo/integrations/mcp`).

## What you (the owner) must do — Momentic forbids agents from doing it
1. Sign in once: `npx -y qa login --server https://api.momentic.ai` (browser), **or** create a key at
   https://app.momentic.ai/settings/api-keys and `export MOMENTIC_API_KEY=…` in the terminal *before* starting the agent.
   Never paste the key into chat: chat text is sent to the model and kept in the session transcript (AGENTS.md: no secrets in model prompts).
2. Momentic's cloud cannot reach `127.0.0.1`. Start a tunnel on this machine (keep it open):
   `npx -y qa tunnel start --name nepolive-ta https://localhost:8443` (web admin) or `… --name ta-bench-shop http://127.0.0.1:18480` (benchmark fixture).
   This is an explicit owner exception to "loopback only": it exposes the isolated synthetic stack, never the owner's real data.

Then the agent runs (CLI path from the docs): `npx -y qa whoami --server <server>` → `qa start … --tunnel <tunnelId>` with the same
goal typed into TestingAgent's **New session** box → follow → `qa report` → `qa stop <id> --subagents`, and compares both reports
(findings, false positives, time, steps) in `.state/reports/momentic/`.

## Android: what has to change before Momentic can run our app
| Momentic requirement | Our current dev build | Needed |
|---|---|---|
| APK ≤ 500 MB, uploaded with `npx momentic-mobile assets upload <apk> --channel dev --tag <x.y.z>` | ~705 MB debug | release-mode or split-per-ABI build |
| Runs on Momentic's remote (cloud) emulators | ARM64-only (`android-arm64`) | add an `x86_64` build (or ask Momentic which ABIs their emulators run) |
| App must reach its backend from the cloud | API origin baked in as `https://localhost:8443` | a flavor whose origin is the tunnel URL |
Our own Android runs need none of this: they use real devices — a USB phone or a local `ta-*` AVD — through the same `DeviceBroker`.

## Web comparison (works as soon as the credential and tunnel exist)
Use the same plain-language goal on both sides, e.g. on `ta-bench-shop`: "Add Himalayan Tea to the cart, open the cart and check
the total". TestingAgent's side: dashboard → New session → Web → paste goal → Start (or `POST /api/v1/jobs` engine `web`, `mode: explore`, `goal`).
