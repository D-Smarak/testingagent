# Bill Bahadur: what testers need to know

- The app is a Laravel and React site. Pages come from the server; writes go to `/actions/...`, JSON reads to `/api/restaurant/...`.
- Writes need the session cookie, the CSRF header and, for anything with money or stock, an `Idempotency-Key` header (8 to 80 letters, digits, `-`, `_`).
- Three sign-in pages: `/login` (restaurant people), `/salesman`, `/superadmin`. An account works on its own page only.
- Money is a string with two decimals in rupees. Inside it is whole paisa.
- The bench: `scripts/local.sh web|reset|stop` in the app repository, at http://127.0.0.1:8091. It holds 45 days of made-up trading for outlet 1; outlet 2 is empty.
- Six seeded cash closings have a difference on purpose.
- Sign-in allows 5 wrong tries a minute per name and answers 429 to JSON clients.
