# Parallel work coordination (temporary; remove when M6 and M7 merge)

Two agents work on `feat/phase-a-nepolive` at the same time: **M6** (Antigravity) and **M7** (Claude Code).
Rules: re-read a file right before editing it, make small localized edits (no reformatting, no whole-file rewrites of shared
files), and append rather than restructure in shared docs. Note a claim here before starting on a new file.

## M7 owns (new files — please do not edit)
- `packages/contracts/src/{target-knowledge,ios-build,golden}.ts`
- `packages/worker/src/shared/{target-knowledge,compact,system-one}.ts`, `packages/worker/src/android/avd-display.ts`
- `packages/worker/src/engines/tune/`, `apps/coordinator/src/services/target-knowledge.ts`
- `scripts/harness2/`, `scripts/ios-build-verify.ts`, `targets/nepolive/skills/`, `targets/nepolive/harness2.json`
- `tests/unit/{target-knowledge-hygiene,m7-*,harness2-lock,ios-build-artifact}.test.ts`, `tests/integration/m7-*.test.ts`
- `.state/reports/phase-a/M7/`

## M7 touches with small, localized edits (shared files)
- contracts: `mobile-explore.ts`, `project.ts`, `engines.ts`, `index.ts` (export lines only)
- worker: `shared/skills.ts`, `flutter/memory-reflect.ts`, `flutter/explore-ai.ts`, `flutter/explore.ts`, `diagnose/index.ts`,
  `ux-review/index.ts`, `android/broker.ts`, `engines/index.ts` (one registry line)
- coordinator: `services/model-probe.ts`, `routes/system.ts`, `routes/qa-platform.ts`, `services/qa-platform.ts`
- dashboard: `views/Projects.tsx`, `views/Runs.tsx`, `views/Analytics.tsx`; CLI `commands/models.ts`
- `scripts/ios-codemagic.mjs`, `skills/*.md` (frontmatter), `targets/nepolive/{MEMORY.md,project.json}`
- docs: M7 entries appended at the end of `IMPLEMENTATION.md`; an M7 section added to `PLAN.md` §4/§5 at close-out

## M6 owns (new files — please do not edit)
- `packages/worker/src/engines/flutter/{explore-missions,fault-ux}.ts`
- `tests/unit/m6-flutter-ux-missions.test.ts`, `tests/integration/m6-ux-chaining.test.ts`
- `.state/reports/phase-a/M6/`, `.state/collab/M6_M7_COORDINATION.md`

## M6 touches with small, localized edits (shared files)
- contracts: `analysis.ts` (`UX_DEFECT_CLASSES`, `UX_RUBRIC_VERSION = 3`), `mobile-explore.ts` (additive optional fields only: `autoUxReview`, `missionIds`, `adaptabilityPass`, `faultProfile`, `missions`, `uiApiReconcileRuleSchema`, `mobileMissionSchema`)
- target overlay & fixtures: `targets/nepolive/flutter/{testingagent_bridge.dart,local-origin.patch}`, `targets/nepolive/fixtures/m1_fixtures.py`, `targets/nepolive/project.json` (bridge/patch SHA-256 + `explorer.missions[]`)
- worker: `android/flutter-bridge.ts`, `android/broker.ts`, `engines/ux-review/index.ts`, `engines/flutter/{explore.ts,explore-oracles.ts,explore-ai.ts,explore-graph.ts,explore-fastcheck.ts}`
- coordinator: `services/analysis.ts` (`uxInputs` supporting `mobile-explore` via `details.capturedScreens`), `services/results.ts` (`autoUxReview` hook)
- dashboard: `views/Runs.tsx` (`mobile-explore` launcher toggles/missions), `views/ReplayInspector.tsx` (UI Health & Check-and-Balance tab)
- docs: M6 entries appended at the end of `IMPLEMENTATION.md`, `PLAN.md`, `RADAR.md` at close-out

