# Bill Bahadur: what testers need to know

- The app is a Laravel and React site. Pages come from the server; writes go to `/actions/...`, JSON reads to `/api/restaurant/...`.
- Writes need the session cookie, the CSRF header and, for anything with money or stock, an `Idempotency-Key` header (8 to 80 letters, digits, `-`, `_`).
- Three sign-in pages: `/login` (restaurant people), `/salesman`, `/superadmin`. An account works on its own page only.
- Money is a string with two decimals in rupees. Inside it is whole paisa.
- The bench: `scripts/local.sh web|reset|stop` in the app repository, at http://127.0.0.1:8091. It holds 45 days of made-up trading for outlet 1; outlet 2 is empty.
- Six seeded cash closings have a difference on purpose.
- Sign-in allows 5 wrong tries a minute per name and answers 429 to JSON clients.

## Orders, forms and language

- Changing an order (`status`, `cancel`, `transfer-table`) needs `expected_version`, read from `data.order.version` just before; 422 means it was not sent, 409 that the screen is out of date. The new state is `target_status`.
- A wrong form answers with a redirect back to the form (302) and the errors, so look for the text on the screen and never for the status.
- The language belongs to the account and not to the device: the cookie `bb_locale` alone changes nothing after sign-in. `web/login-nepali.mjs` picks it as a person does, `web/login.mjs` picks English again.
- App screens say `noindex`; only `/` and `/userguide` are for search engines.
- `advance` moves the days of free access only. 14 days are left in the seeded data, then 7 days of grace.
