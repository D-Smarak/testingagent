# NepoLive — NEW bugs only (found 2026-11-24, M3–M5 sweeps + audit + live verification)

Baseline excluded: everything in `.state/reports/phase-a/2026-11-23-nepolive-bug-list.md` / `2026-11-23-nepolive-bug-report.html` (M1, incl. Appendix A's 147 HTTP 500s) **and** the M2 pilot items `M2-1`…`M2-7` in `NEPOLIVE_FIX_HANDOFF.md`.

Audited commits (unchanged, all repos clean): NepoLiveServer `dde93587`, Nepolive-Flutter `9de16689`, Nepo-Live-Chat `cfc990c`, NepoLive-Admin `a8bbe7c`, nepolive-infra `342f3d7`.

Verification ledger: every item below was checked against NepoLive source (read-only) by Claude and Gemini (`@audit-nepolive-diff`), deduplicated against the full 2026-11-23 baseline, and where preconditions existed on `nepolive-ta` (`post-pull-seed-2026-11-23`), live-verified in `.state/reports/phase-a/M5/live-verify-new-bugs-2026-11-24.json` and `.state/reports/phase-a/M5/api-coverage-live-fixed-2026-11-24.json`.

---

## Part 1 — Confirmed (live evidence on `nepolive-ta` + source)

### N1. Product search v2 crashes (HTTP 500) on every non-empty search — HIGH
- **Where:** `NepoLiveServer/apps/Ecommerce/submodules/product/views.py:547` uses `name__trigram_similar`; `Nepolive/settings/__init__.py:91` `INSTALLED_APPS` has no `django.contrib.postgres`, so the lookup is never registered.
- **Proof:** M3 sweep log: `GET /api/v1/ecommerce/products/search/v2/ … status=500` (job `66fee5be`). Unit tests pass only because they run on SQLite.
- **Fix:** Add `"django.contrib.postgres"` to `INSTALLED_APPS`; run search-v2 tests on PostgreSQL.
- **Checked:** source ✔, M3 log ✔.

### N2. Anyone (no login) can read any user's email by ID — HIGH (security / PII)
- **Where:** `NepoLiveServer/apps/UserManagement/submodules/authentication/views.py:1213` `user_info` has `@api_view` with no `@permission_classes`; settings define no `DEFAULT_PERMISSION_CLASSES`, so DRF defaults to `AllowAny`. Route: `GET /api/v1/usermanagement/auth/api/user-info/<id>/`.
- **Proof:** Live on `nepolive-ta` (`live-verify-new-bugs-2026-11-24.json`): unauthenticated `GET https://127.0.0.1:8443/api/v1/usermanagement/auth/api/user-info/1/` returned **HTTP `200 OK`** with keys `["id", "username", "full_name", "email", "thumbnail", "is_vendor"]` (including `ta_user_a`'s email).
- **Impact:** Enumerating `id=1..N` exposes username, full name, **email**, and vendor flag for every user.
- **Fix:** Require an internal service token (used by `Nepolive-Private-Messaging/chat/utils/user_info.py`) or `IsAuthenticated`, and omit `email` for non-self requests.
- **Checked:** source ✔, live `nepolive-ta` ✔.

### N3. Admin "delete promotion submission" always crashes (HTTP 500) — MEDIUM
- **Where:** `NepoLiveServer/apps/administrator/submodules/agency/views.py:55,85-87`: `PromotionSubmissionViewSet(ReadOnlyModelViewSet)` defines a copied `destroy()` calling `super().destroy()`, which `ReadOnlyModelViewSet` does not implement → `AttributeError`.
- **Proof:** Live M5 sweeps (`d96982a1` and unmasked `2077d0f0`): `DELETE /api/v1/administrator/agency/promotion-submissions/{id}/` → **HTTP `500`**.
- **Fix:** Remove the stray `destroy()` (→ 405), or switch to a viewset supporting delete if intended.
- **Checked:** source ✔, live M5 (`2077d0f0`) ✔.

### N4. Admin product collections: create always 500s; delete deletes nothing but logs "Deleted" — HIGH
- **Where:** `NepoLiveServer/apps/administrator/submodules/ecommerce_management/views.py:128,151,274,292,302` has `# response = super().destroy(...)` commented out at line `292` → returns `200`, writes audit log `"Deleted product collection"`, and leaves the row untouched. `create()` inherits `stores/serializers.py:247` (`request.user.vendor`) → crashes for admin users.
- **Proof:** Live M5 (`2077d0f0`): `POST /api/v1/administrator/ecommerce-management/collections/` → **HTTP `500`**; `DELETE /api/v1/administrator/ecommerce-management/collections/999999999/` (nonexistent ID) → **HTTP `200`**.
- **Fix:** Restore `super().destroy()` with 404 handling before audit logging; give the admin serializer an explicit `vendor` field / dedicated `create()`.
- **Checked:** source ✔, live M5 (`2077d0f0`) ✔.

### N5. Agency launch-entry / application status calls go to `/api/v1/api/v1/…` (always 404) — HIGH (feature broken)
- **Where:** `Nepolive-Flutter/lib/features/agencies/repositories/agency_programs_repository.dart:114,122,130,138,375` hard-code `'/api/v1/agent/…'` on a Dio client whose base URL already ends in `/api/v1` (`repository_provider.dart:27`). Line `378` converts the 404 into `null`, silently showing "no application".
- **Proof:** M3 log: `GET /api/v1/api/v1/agent/launch-policy/ 404`.
- **Fix:** Use `'/agent/…'` like the rest of the file.
- **Checked:** source ✔, M3 log ✔.

### N6. `/collection-detail/:index` crashes and shows placeholder data — MEDIUM
- **Where:** `Nepolive-Flutter/lib/features/vendor/vendor_collection/view/screen/collection_detatil_screen.dart:26,39,77` runs `collectionList[int.parse(widget.index)]` with no parse/bounds check and hard-codes `'Fitness Tracker N'` names and `'Summer Collection'` title.
- **Fix:** Route by collection ID and fetch if absent; use `int.tryParse` + bounds check; render real fields.
- **Checked:** source ✔, M3 sweep error ✔.

### N7. Live-chat PK battle & stream broadcast endpoints have no auth — HIGH (security)
- **Where:** `nepolive-infra/Nepo-Live-Chat/livechat_app/views.py`: `end_pk_battle` (line `101`), `test_create_pk_battle`, `test_pk_battle`, `simulate_stream_created`, and `simulate_stream_ended` are `@csrf_exempt` with zero auth; `trigger_pk_battle` checks only that a `token` field is non-empty, never validates it.
- **Proof:** Live on `nepolive-ta` (`live-verify-new-bugs-2026-11-24.json`, NO `Authorization` header):
  - `POST /chat/trigger-pk-battle/` (`{"stream_id":"ta_probe_1","user1_id":1,"user2_id":2,"token":"fake-unverified"}`) → **HTTP `200 OK`** (`"PK battle created for stream ta_probe_1"`).
  - `POST /chat/end-pk-battle/` (`{"stream_id":"ta_probe_1","winner_id":2}`) → **HTTP `200 OK`** (`"PK battle ta_probe_1 ended"`).
  - `POST /chat/simulate-stream-created/` (`{"stream_id":"ta_fake_stream",...}`) → **HTTP `200 OK`** (`"Stream creation event published..."`).
- **Fix:** Authenticate all endpoints properly; remove test/simulate routes outside dev.
- **Checked:** source ✔, live `nepolive-ta` ✔.

### N8. PayPal capture endpoint: unauthenticated `GET` leaks `AnonymousUser` exception + `POST` cross-user IDOR — HIGH (security / payment)
- **Where:** `NepoLiveServer/apps/Ecommerce/submodules/order/views.py:2924-2958` (`POST` uses `[IsAuthenticated()]`, `GET` returns `[]` empty permissions) and `:3014-3078`.
  - On `GET`, unauthenticated requests reach `get_object_or_404(Order, id=order_id_param, user=request.user)` (`:3024`, `:3052`) with `AnonymousUser`, raising `TypeError`, caught at `:3043`/`:3076` and leaked in `?details=...` redirect (also explains the bare M1 Appendix A #40 entry).
  - On `POST` (`:2940-2958`), `PaymentTransaction` is looked up without checking `transaction.user == request.user` and executes capture as `user = transaction.user` (`:2949`) — any authenticated user with another user's `order_id` can capture it.
- **Proof:** Live on `nepolive-ta` (`live-verify-new-bugs-2026-11-24.json`): unauthenticated `GET https://127.0.0.1:8443/api/v1/ecommerce/orders/paypal/capture-payment/?token=TA_FAKE&order_id=1` returned **HTTP `302`** with `Location: https://dev.nepolive.com/payment-status?status=error&message=Error+capturing+payment&details=Field%20'id'%20expected%20a%20number%20but%20got%20%3Cdjango.contrib.auth.models.AnonymousUser%20object...%3E`.
- **Fix:** Filter `PaymentTransaction` & `EcommercePayment` by `user=request.user` on `POST`; validate signed callback state / authentication on `GET` and never reflect raw exception strings in redirect query parameters.
- **Checked:** source ✔ (`POST` IDOR + `GET` leak), live `nepolive-ta` ✔ (`GET` leak).

---

## Part 2 — Confirmed in source, live preconditions not yet seeded on `nepolive-ta`

### N9. Free diamonds: wallet top-up with no payment credits the wallet — CRITICAL (money) **[LIVE-CONFIRMED 2026-11-25 on `m6-rich-seed`]**
- **Where:** `NepoLiveServer/apps/UserManagement/submodules/wallet/views.py:746-760` (`elif not has_payment_data:` → "Manual top-up" executes `wallet.add_diamonds(diamonds)`). The view requires only `IsAuthenticated`, and `has_payment_data = bool(transaction_id or paypal_order_id)` (line `552`).
- **Live proof (`m6-rich-seed`, `.state/reports/phase-a/M6/live-verify-m6-rich-seed.json`):** Authenticated `ta_user_a` sent `POST /api/v1/usermanagement/wallet/topup/` with `packageId: 1` (`TA 100 Diamonds`) and **zero payment data** → returned **HTTP `200 OK`**: `{"status":"success","message":"Wallet topped up","data":{"diamonds_balance":200},"payment_info":{}}` (credited `+100` free diamonds immediately from `100 → 200`).
- **Checked:** source ✔, live `nepolive-ta` (`m6-rich-seed`) ✔.

### N10. eSewa amount check compares the amount to itself (+ Stripe top-up ignores `amount`/`currency`/`metadata`) — CRITICAL (payment fraud)
- **Where:**
  - `NepoLiveServer/apps/Payment/services.py:445,447,464-466`: overwrites `payment_data["amount"]` with the gateway's `totalAmount`, then compares against that same `totalAmount` (can never fail; also indexes `verification_data[0]`, breaking dict-shaped Khalti responses).
  - Companion gap: `NepoLiveServer/apps/UserManagement/submodules/wallet/views.py:618-636` (Stripe wallet top-up checks only `intent.status == "succeeded"`, never verifying `intent.amount`, `intent.currency`, or `intent.metadata` against the requested package/user).
- **Fix:** Compare gateway-verified amount and currency against the **server-side expected price** of the package/order; handle dict responses.
- **Checked:** source ✔ (live requires mocked payment gateway).

### N11. Rejecting a streamer withdrawal never refunds the rupins; any status can jump to "completed" — HIGH (money)
- **Where:** `NepoLiveServer/apps/UserManagement/submodules/wallet/serializers.py:182-183` deducts rupins on creation; `wallet/views.py:1636-1645` `reject` only sets `status="rejected"` with no refund; `process`/`complete` has no from-state check (`rejected` → `completed` allowed).
- **Live check note:** Synthetic accounts on `post-pull-seed-2026-11-23` are not streamers (`400: "User must be a streamer to request withdrawals"`). Seed a synthetic `StreamerProfile` + rupins to run the live round-trip.
- **Checked:** source ✔.

### N12. Buyers can mark their own order items "shipped" → "delivered" — HIGH
- **Where:** `NepoLiveServer/apps/Ecommerce/submodules/order/views.py:1074-1075,1098-1099,1134-1165`: `UpdateOrderStatusView` (`IsAuthenticated`) filters `order__user=request.user` (the buyer) and allows `pending/paid → shipped → delivered`. Note the mounted URL has a double prefix (`Ecommerce/urls.py:35` + `order/urls.py:42`): `PATCH /api/v1/ecommerce/orders/orders/<order_item_id>/status/`.
- **Live check note:** `ta_user_a` has 0 seeded `OrderItem` rows on `post-pull-seed-2026-11-23` (`404: "You have not placed any orders yet"`).
- **Checked:** source ✔.

### N13. `POST /api/v1/ecommerce/cart/checkout/` can never succeed and burns the transaction — HIGH
- **Where:** `NepoLiveServer/apps/Ecommerce/submodules/cart/views.py:842-845` sends only `transaction_id` + `token` (omitting `order_id`) to `verify_and_process_payment`. Verified downstream: `NepoLiveServer/apps/Payment/services.py:478` persists `PaymentTransaction` *before* lines `:503-506` check `payment_data.get("order_id")` and reject with `"Order ID is required for ecommerce payments."` — so retries then fail as already processed.
- **Checked:** source ✔ (both caller and `Payment/services.py:478,503-506` confirmed).

### N14. App auto-retries non-idempotent POSTs (checkout, top-up, VIP upgrade, cart add) — MEDIUM
- **Where:** `Nepolive-Flutter/lib/api/dio_instance.dart:107+`: `isSafeToRetry` uses a small deny-list; all other POSTs auto-retry on network errors / HTTP 502 (frequent under M1 `I1`).
- **Fix:** Allow-list idempotent methods / idempotency-keyed endpoints only.
- **Checked:** source ✔.

### Camera runtime crash lead (verified in source, needs debug-build stack trace on device)
- `/standard-camera` native crash (`NoClassDefFoundError: XmagicApi$XmagicAIDataListener` — `android/app/build.gradle.kts:152` `compileOnly` TencentEffect) seen in M3 `flutter-errors.log`; `/make-reel-camera` (`make_reel_camera_screen.dart:211`) and `/tiktok-camera` (`tiktok_camera_screen.dart:107,116,144,163,170,180,272`) lack `mounted` guards after permission awaits.

---

## Extensions of already-reported 2026-11-23 bugs (same root cause, new surface; fix together)
- **M1 Appendix A #121 (`VendorBankDetailsView`):** `PUT` and `PATCH` `/api/v1/ecom*/vendors/vendor/bank-details/` crash with HTTP 500 on the same 1-line `VendorBankDetailsView.get_object()` (`vendor/views.py:2423,2425,2438`) as `GET` (missing `IsVendorUser`).
- **M2-4 Firebase guard:** also crashes `/live-streams-home` (6 errors) via `explore_live_streams_provider.dart` used by `live_streams_list.dart`. One guard in the provider fixes both Shop and Live Streams.
- **M1 B1 VAT base:** pre-discount VAT is also computed at `order/services.py:223,235`, `order/serializers.py:452,462`, `cart/serializers.py:107`, `product/models.py:237`, `product/serializers.py:284`. Fix every site, not just `cart/views.py:1008`.
- **M2-6 accessibility:** additional doubled labels in `tiktok_feed/view/screens/reel_post_capture_editor_screen.dart:1133-1174` ("Trim Trim", "Text Text", …), and small touch targets e.g. `nepal_address_form.dart:363`, `edit_bank_account.dart:141`.

## NOT bugs (rejected on review — do not hand these to NepoLive)
- **25 of the 29 "crashing routes"** (`/checkout`, `/edit-product`, `/rank-*`, `/view-store`, `/payment-method`, …): the sweep opened them without their required `state.extra` argument (TestingAgent harness artifact; low-priority defensive-guard cleanup at most).
- **325 of the 345 API "5xx" in earlier run `d96982a1`:** nginx 502s during one M1 `I1` outage window. After fixing TestingAgent's `UpstreamGate` 502 retry/backoff and re-running the full unmasked sweep (`2077d0f0`), **all 1,142/1,142 ops reached the app with 0 nginx 502s and 0 errors**, confirming **27 real Django 500s** (all 7 newly unmasked 500s beyond `d96982a1`'s 20 — including `POST /api/v1/ecom*/orders/delivery/calculate-multi-vendor/` `Vendor.delivery_settings` defer+`select_related` `FieldError`, `POST .../paypal/create-order/`, `POST .../vendors/warehouse/`, `POST .../events/{id}/judges/`, `POST .../drafts/{id}/publish/`, `POST .../topup/requests/{id}/cancel/`, and `GET .../delivery/vendor-options/` — were already cataloged in `2026-11-23-nepolive-bug-report.html` Appendix A).
- **"M2-8/9/10" polling storms** (`levels/me` 13×, `level-events` 11×, `user-profile` 10×): once-a-minute refreshes or normal navigation across a 12-minute 210-route sweep, not storms (TestingAgent now enforces a 60-second sliding window `>= 10` calls and excludes synthetic sweep traffic).
- **Raw accessibility totals `214 / 278 / 52`:** inflated by nested semantics nodes and shared bottom-nav chrome counted on every screen (TestingAgent now reports deduplicated `uniqueTotals` alongside `perRouteOccurrences`).
