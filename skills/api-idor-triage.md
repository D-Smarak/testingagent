---
name: api-idor-triage
tags: [django-drf, django, python, node, api]
surfaces: [api, security]
summary: Separate real cross-user data exposure from intentionally public or shared endpoints.
---
# API IDOR and exposure triage

## Decide whether it is a leak
1. Who owns the object? Find the owner field (`user`, `owner`, `created_by`, `buyer`, `seller`).
2. What did User B receive? Compare the response for User A (baseline) and User B. Identical private
   fields (address, phone, email, order totals, messages) are a leak; a reduced public projection is not.
3. Is it intended to be shared? Catalogue items, public profiles, live rooms and vendor collections are often
   public by design. Check the Spec Sheet invariants and suppressions and the product's own docs before
   reporting. If intended, propose an audited suppression with the reason instead of a fix.
4. Inconclusive is not a pass: 5xx, 429, timeouts or a failing owner baseline mean the probe proved
   nothing; re-run after fixing the error.

## Severity
- P0: anonymous or any-user access to admin or bulk personal data; writes to another user's money/wallet.
- P1: one user's private object readable or writable by another user.
- P2: metadata leaks (existence of ids, counts), enumeration.
- P3: hardening (verbose errors, missing rate limits on low-value endpoints).

## Fix shape
- Filter querysets by the requesting user so foreign ids return 404 (no existence oracle).
- Object-level permission checks before deserialization for writes.
- Keep response shapes stable for the legitimate owner; add a regression probe for the foreign-id case.

Never mark an endpoint safe because it returned 404 to User B unless User A's own request succeeded.
