# NepoLive change log (TestingAgent-made changes)

This is the handoff record for the NepoLive-working agent. It lists every change TestingAgent made to NepoLive repositories, with the owner's approval. NepoLive repos are otherwise read-only inputs.

Rules for these changes:
- They live only on local `testingagent/phase-a-<topic>` branches (Phase B: `testingagent/phase-b-<topic>`, D-6). They are **never pushed**.
- They are made in TestingAgent-owned git worktrees under `.state/worktrees/`, so the owner's NepoLive working trees and uncommitted work are never touched.
- Merging, rebasing or porting a change is the NepoLive owner's decision.

## 1. Opt-in `X-TestingAgent-Run` request correlation logging (2026-11-21)

| | |
|---|---|
| Repo | `NepoLiveServer` (submodule of `nepolive-infra`) |
| Branch | `testingagent/phase-a-correlation-logging`, one commit `38996b0d` on top of `main` `918003bc` |
| Worktree | `testingagent/.state/worktrees/nepolive-server-correlation` |
| Approved | Owner, 2026-11-21 ("whatever we need, just log it") |

**Why:** TestingAgent sends `X-TestingAgent-Run: <uuid>` on every request of a test run. When it investigates a failure, it reads the backend container logs for that UUID. The job-scoped MCP tool for this is `get_correlated_logs`. NepoLive never logged the header, so that evidence was always empty.

**What changed** (4 files, about 160 lines including tests):
- `Nepolive/middleware/testingagent_run.py` (new): `TestingAgentRunMiddleware` and `TestingAgentRunFilter`.
- `Nepolive/middleware/test_testingagent_run.py` (new): 3 DB-free tests.
- `Nepolive/settings/__init__.py`: the middleware is inserted **first** in `MIDDLEWARE`.
- `Nepolive/settings/logging.py`: a `testingagent_run` filter on the `console` and `file` handlers. The `verbose` format now ends with `{testingagent_run}`.

**Behaviour:**
- It is active only when the process environment has `TESTINGAGENT_CORRELATION_LOGGING=1`. Production, staging and the owner's dev stack never set it, so there they see no change: the format suffix is an empty string.
- It accepts the header only as a canonical UUID. Anything else, such as newlines or extra text, is ignored, so the header cannot be used for log injection.
- While a correlated request is handled, every log line ends with ` testingagent_run=<uuid>`. That includes `django.request` errors and tracebacks.
- It writes one access line per correlated request: `testingagent request method=POST path=/api/v1/... status=401 duration_ms=557`. The query string, body and headers are never logged.
- The run id is reset after each request, so it never leaks into later work on the same thread.

**Verification:**
- `python -m unittest Nepolive.middleware.test_testingagent_run`: 3/3 pass (run in the TA API image with the worktree mounted read-only).
- `python manage.py check`: no issues, in the rebuilt TA API container.
- Live on TestingAgent's isolated `nepolive-ta` stack:
  - A request with a valid run id produced one tagged access line.
  - Its `?probe=secret-q` query string was not logged.
  - An invalid header produced no tagged line.
  - A real `infra-security` job (`226ff7bc-…`) yielded 22 correlated backend lines through `get_correlated_logs`, where it had yielded 0 before.

**Deployment (TestingAgent's isolated stack only):**
- `targets/nepolive/local-stack.sh` now builds the four NepoLiveServer services (`api`, `celery_worker`, `celery_beat`, `user_data_consumer`) from this worktree when it exists. Override the source with `TA_NEPOLIVE_SERVER_DIR`.
- Only the TA stack sets `TESTINGAGENT_CORRELATION_LOGGING=1`, through `compose.ta-local.override.yaml`.
- Targeted redeploy: `targets/nepolive/local-stack.sh rebuild nepolive_api nepolive_celery_worker nepolive_celery_beat nepolive_user_data_consumer`. It also reloads the TA nginx, because nginx caches upstream IPs.
- Rollback images: `localhost/nepolive-ta-<service>:rollback-pre-correlation`.
- The owner's own `nepolive-infra` containers and volumes were not touched.

**If NepoLive adopts it:** cherry-pick `38996b0d`. It is inert until someone sets `TESTINGAGENT_CORRELATION_LOGGING=1`. If the logging config is restructured later, keep the filter on every handler that uses the `verbose` formatter. Otherwise `{testingagent_run}` will be missing from records and logging will raise a formatting error.

## 2. iOS dev bundle ID (2026-11-28)

Recorded by `fedora-lab` from the `mac-lab` handoff `20261128-1850-mac-lab-to-fedora-lab-ios-od3-and-findings.md`. The change and its evidence are on the Mac; `fedora-lab` has not seen the branch.

| | |
|---|---|
| Repo | `Nepolive-Flutter` |
| Branch | `testingagent/phase-b-ios-bundle-ids`, one commit `d7c11a57` on top of `main` `c97c121b` |
| Worktree | `testingagent/.state/worktrees/nepolive-flutter-ios-bundle-ids` on `mac-lab` (a local clone; the owner's checkout is untouched) |
| Approved | Owner, 2026-11-28 (OD-3, now D-22 in `docs/fleet/DECISIONS.md`: ".dev / .stg suffixes") |

**Why:** every iOS configuration built `com.nepolive.nepoLive`, the production bundle ID, so a dev build could replace the production app on a phone.

**What changed:** `ios/Runner.xcodeproj/project.pbxproj`, the 6 `*-dev` build configurations: Runner → `com.nepolive.nepoLive.dev`, RunnerTests → `com.nepolive.nepoLive.dev.RunnerTests`. The prod and prod_phase1 configurations are unchanged. A `stg` iOS scheme does not exist yet.

**If NepoLive adopts it:** cherry-pick `d7c11a57`. For push on dev builds, add the `.dev` App ID's capabilities (push, Sign in with Apple, associated domains) to the Firebase and APNs setup.

## 3. Android `prod_phase1` as the `.dev` package, for staging tests (2026-12-05)

Owner, in session: "Make new branch or worktree for nepolive code change for test … run on actual staging server … flavor prod_phase1 that use actual keys" and "or make dev flavour same as prod_phase1 too so its on sync".

| | |
|---|---|
| Repo | `Nepolive-Flutter` |
| Branch | `testingagent/phase-a-staging-prod-phase1`, three commits, `11adc9d0`, `0e10bf05` and `2e459adc`, on top of `feat/party-live-api` `4d8b103f` (committed state only; the owner's uncommitted edits stay in their checkout) |
| Worktree | `~/work/misc/Nepolive-Flutter-ta-staging` on `mac-lab` (`git worktree`; the owner's checkout is untouched) |
| Pushed | no |

**What changed:**
- `android/app/build.gradle.kts`: `prod_phase1` `applicationIdSuffix` `""` → `".dev"`. The build installs as `com.nepolive.nepo_live.dev`, which is allowlisted; the production ID `com.nepolive.nepo_live` stays prohibited on every device.
- `android/app/src/prod_phase1/google-services.json`: replaced by the `dev` flavor's file, so Firebase matches the `.dev` package.
- `lib/firebase_options.dart` (`0e10bf05`): `AppFlavor.dev || AppFlavor.prodPhase1 => androidDev`. Without it, the app stopped at start with "NepoLive could not start" (FirebaseException), because the Dart-side Firebase options were still the production app's while the native side used the `dev` file.
- `2e459adc` (bridge build for staging exploration): adds `lib/testingagent_bridge.dart` (the same file as the target overlay). `main_prod_phase1.dart` calls `WidgetsFlutterBinding.ensureInitialized(); installTestingAgentBridge();`. `app_bootstrap.dart` wraps the app in `TestingAgentDisplayHost`. `dio_instance.dart` sends an `X-TestingAgent-Run` header from `TA_RUN_ID`. It changes no origin, keys, Firebase, certificate pin or transport. Without the bridge, uiautomator could not read the Reels screen on staging (it never goes idle). APK `nepolive-prod_phase1-dev-bridge-2e459adc.apk`, sha256 `754d58fd6875ea955e4d64bfcdfb67524adff0c66baecd767cc1b1357d3af722`, profile mode. It reported `TA_ROUTE /welcome` on `emulator-5554` on 2026-12-05.


So `prod_phase1`'s entry point and code run under the `dev` package, and both talk to staging (lead 7: every flavor's endpoints already point there). The untracked `.env` was copied from the owner's checkout so the build has the real keys. It was copied, never read, and it is not in the commit. It is bundled as an asset in the APK, so the APK itself must never be published or attached to a PR or handoff.

**Build:** a profile build: `flutter build apk --profile --flavor prod_phase1 -t lib/main_prod_phase1.dart --target-platform android-arm64`. APK `nepolive-prod_phase1-dev-0e10bf05.apk`, sha256 `70b6a794bc1e4cb646ce95379f5e800d7e5f361db9381cbbf14713d211619fcd`, kept on mac-lab under `.state/fleet/w10-nepolive/`. It reached the onboarding screen on `emulator-5554` on 2026-12-05. W11 uses it for staging tests.

**If NepoLive adopts it:** not intended for NepoLive; it exists so TestingAgent can install the `prod_phase1` app on test devices without the production package ID.

## Leads found by TestingAgent (not changed; for the NepoLive owner to decide)

Ordered by severity. Evidence is in TestingAgent's `.state/reports/phase-a/` (dossier, wave-2, final).

1. **Collections read route lacks the vendor check.** `GET /api/v1/administrator/collection/vendor/collections/active/` (open P0 in the dossier) and `…/vendor/collections/<id>/products/` only require `IsAuthenticated`. Their write siblings (`add-product`, `remove-product`) require `IsAuthenticated, IsVendorUser`. Any signed-in user can list active admin collections (id, name, description, type, created_at). The data looks low-sensitivity, but the inconsistency suggests the vendor check was missed. Likely fix: add `IsVendorUser`. This was **not** suppressed, because the evidence does not show the behaviour is intended.
2. **Dead links in the Admin sidebar.** `src/foundation/layout/Sidebar.tsx` still links to 14 routes that the router no longer defines, for example `/admin/host/hostList`, `/admin/agency/agencyHistory` and `/admin/gift/giftCategory`. Clicking them lands on the login redirect (56 `auth-redirect` findings across viewports).
3. **Undefined name in the backend.** `user_vip` is used but never defined at `apps/UserManagement/submodules/vip/views.py:389` (Ruff F821). That code path will raise a `NameError`.
4. **Admin client storage.** Auth tokens are stored in `localStorage` (`interceptors.ts:318`). The Admin app sends no Content-Security-Policy, and some icon buttons have no accessible name (axe).
5. **Debug overlay on the Admin sign-in page.** A "Connection Status" panel ("Server Reachable ❌ / Disconnected") overlaps the logo. It also changes the page every second, which made TestingAgent's explorer loop (fixed on TestingAgent's side).
6. **Fuzzing:** 43 `fuzz-server-error` (P1) results, for example `POST /api/v1/ecom/apply-vendor/` and `POST /api/v1/ecom/vendors/calculate-delivery-fee/`. These are 500s under schema-generated input.
7. **Every app flavor calls staging.** `lib/api/endpoints.dart` in `Nepolive-Flutter` sets `kUrlBase`, `kUrlBaseDev`, `kUrlBaseStg` and the WebSocket URLs to `https://dev.nepolive.com`, so a `dev` build and a `stg` build both talk to `staging-live` (found by `mac-lab`, 2026-11-28). TestingAgent builds replace the origin with its own overlay; nothing was changed in NepoLive.
