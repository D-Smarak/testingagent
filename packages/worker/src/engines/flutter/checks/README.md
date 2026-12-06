# Check families (W10 X4.2, plan Appendix D)

Twelve pure, deterministic detectors. They see independent observations only (screen labels, driver act results,
API facts, screenshots, logs, journey outcomes), never the explorer's own state, and never call a model.

Each family exports a `CheckFamily<I>` with:

- `analyze(input)`: the pure batch detector over the family's own input (a timeline, a run pair, a baseline...).
- `createCheck()`: a fresh `ExploreCheck` for the `CheckRegistry`. Families whose input is not a single-device
  step stream are batch-only, and their `ExploreCheck` has no hooks.

`defaultCheckFamilies()` lists all twelve in Appendix D order. `registerDefaultChecks(registry)` registers them.
Findings use the `CheckFinding` shape from `../explore-driver.ts`. Signatures look like
`family/kind@route-shape:normalised-detail`, and the ladder in `packages/contracts/src/finding-rank.ts` clusters them.

All tests are in `tests/unit/w10-check-families.test.ts`. The "Plant test" and "Decoy test" columns give the test
names (prefix `F<n>`).

| # | Family id | Detector (file) | Streaming hook | Plant test (must fire) | Clean + decoy test (must not fire) | Reuses |
|---|---|---|---|---|---|---|
| 1 | `ui-backend` | `detectUiBackend` (`f01-ui-backend.ts`) | `onAct`, reading `apiFacts` or `apiOps` | F1 plant: error on success, "no items" with data, count mismatch, offline while online | F1 clean + decoys: a deliberate "0 items" with an empty list; a validation hint; a paginated total; really offline; no API facts | `parseLooseNumber` (explore-missions) |
| 2 | `nav-consistency` | `detectNavConsistency` (`f02-nav-consistency.ts`) | `onAct` on back, pull-to-refresh and relaunch | F2 plant: cart count resets on back; a like disappears after refresh | F2 clean + decoys: a mutation in between; volatile time labels; a session-only key; scrolled out of view; a different screen | `routeShape` (finding-rank) |
| 3 | `lifecycle` | `detectLifecycle` (`f03-lifecycle.ts`) | `onAct` on relaunch (crash on relaunch) | F3 plant: form cleared on resume; crash on resume while a request is in flight | F3 clean + decoys: kept on resume; cleared after kill and relaunch; sign-in after a session timeout; obscured fields | — |
| 4 | `visual-diff` | `detectVisualDiff`, plus `dHash` and `decodePngGray` (`f04-visual-diff.ts`) | batch only | F4 plant: an overlapped button; a missing image | F4 clean + decoys: a masked clock; pixel noise; a different screen size | — (no PNG decoder existed; `node:zlib` only) |
| 5 | `accessibility` | `detectAccessibility`, plus `contrastRatio` (WCAG) (`f05-accessibility.ts`) | `onObservation`: unlabeled controls, and size only when the logical size is known | F5 plant: a 30 dp target, an unlabeled icon button, low contrast, text clipped at 1.3× | F5 clean + decoys: a padded hit area; a disabled control; a decorative image; clipped only at 2×; ellipsis by design; large text at 3:1 | — |
| 6 | `performance` | `detectPerformance` (`f06-performance.ts`) | batch only | F6 plant: a janky list, a frozen frame, a slow cold start, a leak over repeated visits | F6 clean + decoys: warm-up jank frames; one isolated slow frame; first-visit cache warm-up | — |
| 7 | `technical-text` | `detectTechnicalText` (`f07-technical-text.ts`) | `onObservation` (labels + `uiHealth`) | F7 plant: error screen, "null" / NaN / `Instance of`, raw exception, untranslated key | F7 clean + decoys: prose "Null and void", "Error: enter 6 digits", domains, files, versions, `e.g.` | bridge `uiHealth.rawErrorText` / `errorScreen` |
| 8 | `client-security` | `detectClientSecurity` (`f08-client-security.ts`) | batch only | F8 plant: a deep-link bypass, data and a token left after sign-out, a bearer/JWT and a password in logs (redacted only) | F8 clean + decoys: a public deep link; a protected link redirected to sign-in; harmless storage keys; words like "token" in logs | `redactText` (shared/redact), `routePrefixScore` (target-knowledge) |
| 9 | `input-locale` | `detectInputLocale` (`f09-input-locale.ts`) | batch only | F9 plant: a price field accepts letters; Nepali digits rejected; Nepali digits mis-summed; a mangled value | F9 clean + decoys: an ASCII-only OTP field; a free-text field; grouped `1,25,000` / `रू १,२५०` amounts | `parseLooseNumber` (explore-missions) |
| 10 | `cross-device` | `detectCrossDevice` (`f10-cross-device.ts`) | batch only (two-device timeline) | F10 plant: never delivered; a duplicate; out of order; read status goes backwards | F10 clean + decoys: offline, then delivered once; unsent; a forward skip; the window not yet over | `checkLiveTemporalGuard` + `MonotonicStatusRule` (temporal-invariants) |
| 11 | `release-parity` | `releaseParity(bridgeRun, blackBoxRun)` (`f11-release-parity.ts`) | batch only | F11 plant (X4.3 contract): a crash only in release; passes with the bridge and fails without it | F11 clean + decoys: bridge-only steps; blocked; an unknown black-box route; a missing journey | — |
| 12 | `network-faults` | `detectNetworkFaults` (`f12-network-faults.ts`) | batch only (fault schedule + request log) | F12 plant: an endless spinner after the fault clears; a duplicate order after a retry | F12 clean + decoys: a slow spinner that clears; offline with feedback; an idempotent retry; two real orders far apart | fault profiles from `fault-ux.ts` (input side) |

## D-42 changes

- `ui-backend` also exports `detectApiHealth`: HTTP 5xx/4xx after an action, identical repeated requests in one screen
  visit, and slow responses. Input comes from the driver's per-action `apiOps`, or from logcat via `apiEventsFromAppLog`.
- `accessibility` reports touch targets, contrast and clipped text once per screen route, with a count and three
  examples. Touch targets are low severity, and a target within 2 dp of 48 dp does not count.
- Titles never carry user content. A control is named by its role unless the label is plain app chrome. Free text
  goes through `maskUserText` and endpoints through `endpointShape` (`../finding-text.ts`). A message states only what
  was observed. A claim such as "no request in between" is made only when requests were observable.
- Tests: `tests/unit/d42-findings-quality.test.ts`.

## What is not here

- **Fixture plants.** Plants in fixture Suite C/D (X1) and scoring on the held-out set (bars B1 and B2) are separate
  work. These detectors are the oracles those runs use.
- **Real release-build replay (X4.3).** It runs on a device or simulator through the black-box driver. Here we have
  only the comparator.
- **Explorer wiring.** The explorer runs the streaming adapters only after the core loop calls
  `CheckRegistry.observation/act`, which is outside this track. The batch families need their producers (the bridge
  semantics pass, the VM-service frame/memory sampler, the fault pass, the X5 scenario runner) to call `analyze`.
