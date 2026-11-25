---
name: django-drf-authz
tags: [django-drf, django, python]
surfaces: [api, websocket, security]
summary: Root-cause DRF authentication, permission, IDOR, throttling and serializer-leak findings.
---
# Django REST Framework authorization triage

Use for `authn-missing`, `authz-admin-exposed`, `authz-admin-denied`, `idor-read`, `idor-write-suspect`,
`user-enumeration`, `no-login-rate-limit` and `http-5xx` on API probes.

## Locate the view
- Map the probe path to `urls.py` → view class; read `permission_classes`, `authentication_classes`,
  `get_queryset`, `get_object` and the serializer. Project defaults live in
  `settings.REST_FRAMEWORK` (`DEFAULT_PERMISSION_CLASSES`; when absent DRF allows anyone).
- drf-spectacular omits `security` for custom authentication classes it cannot describe; do not infer
  "public" from a missing security block.

## Patterns
1. Anonymous 2xx on a private endpoint: missing `IsAuthenticated` (or a view-level `AllowAny` override).
2. Regular user reads admin data: `IsAuthenticated` where `IsAdminUser`/a role permission was intended.
3. IDOR: `get_queryset()` returns `Model.objects.all()` instead of filtering by `request.user`; or
   `get_object()` is overridden without `check_object_permissions`. Correct fix filters the queryset so a
   foreign id yields 404.
4. Write accepted for another user's object (2xx/400 before 403/404): ownership is checked after
   validation or not at all; check permissions before `serializer.is_valid()`.
5. Enumeration: sign-in returns different status/message for unknown vs known accounts; unify both.
6. No throttling: add `ScopedRateThrottle` on auth views with a `DEFAULT_THROTTLE_RATES` scope.
7. 5xx for anonymous callers: the view touches `request.user` attributes before the permission check
   (e.g. in `get_queryset`), so `AnonymousUser` raises; the permission must run first.
8. Serializer leakage: `fields = '__all__'` exposing email/phone/tokens; list fields explicitly.

## Rules
- Distinguish intended public endpoints (catalogues, public profiles) from leaks: confirm with the Spec
  Sheet invariants and suppressions before calling something a vulnerability.
- Never weaken a permission to make a test pass; never add broad `except` blocks to hide a 500.
