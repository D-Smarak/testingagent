# TA Pilot (ta-bench-mobile) — product requirements

The written rules for the bench app `internal.testingagent.pilot` and its backend `fixtures/ta-bench-social/server.mjs`.
They describe **intended behaviour only**. A checker can be built from this file alone; it says nothing about where
defects are. Behaviour listed under "Specified, looks unusual" is correct and must not be reported.

All data is synthetic. The accounts below are documented bench credentials, not secrets.

| Handle | Name | Email | Password | Role | Notes |
|---|---|---|---|---|---|
| userA | Asha Gurung | `usera@bench.test` | `bench-usera-1` | user | public account, wallet रु 500 |
| userB | Bikash Thapa | `userb@bench.test` | `bench-userb-1` | user | **private** account, wallet रु 300 |
| admin | Sita Admin | `admin@bench.test` | `bench-admin-1` | admin | |
| vendor | Kathmandu Crafts | `vendor@bench.test` | `bench-vendor-1` | vendor | owns every product |
| creator | Chhaya Rai | `creator@bench.test` | `bench-creator-1` | creator | wallet रु 50 |

Seed: 14 posts, 3 conversations (`t-1` userA–userB, `t-2` userA–creator, `t-3` userB–vendor), 8 products, 60 wallet
history rows for userA. `POST /__reset` restores the seed exactly.

## 1. App structure and navigation

- **NAV-1** Five tabs: Home (`/home`), Discover (`/discover`), Shop (`/shop`), Inbox (`/inbox`), Me (`/me`). Tapping a tab
  replaces the stack with that tab's root.
- **NAV-2** 57 route patterns (see `lib/routes.dart`). The app logs the active pattern (`TA_ROUTE`) through the bridge.
- **NAV-3** Detail routes need the item they show: post, comments, story, profile, followers, product, reviews,
  order placed, order detail, conversation, send gift, admin user, vendor product edit. They are opened by tapping a list
  item. Opened directly (link or jump) without that item they show **"Open this item from its list."** with a button to
  the list. (Specified, see N01.)
- **NAV-4** In-app back (app bar) and system back reach the **same** screen with the **same** data. System back on a
  tab root other than Home goes to Home; on Home it leaves the app. No exit loop.
- **NAV-5** Leaving a flow half way and returning keeps its draft: compose text, comment and message drafts, and the
  checkout name, address and phone are kept until sent or until sign-out.
- **NAV-6** Deep links `tapilot://open/l/product/<id>`, `/l/post/<id>`, `/l/user/<id>`, `/l/thread/<id>` load the item and
  open the same screen a tap would. Signed out, a deep link goes to sign-in first and opens the linked screen after
  sign-in. No signed-in content is shown before sign-in.
- **NAV-7** A tap during a page transition lands on the screen it targeted; nothing is pushed twice.

## 2. Sign-in, session and roles

- **AUTH-1** Every screen except splash, onboarding, sign-in, sign-up, reset password and not-found needs a session.
- **AUTH-2** The email field is trimmed before sign-in; leading and trailing spaces never cause a failure. The password
  is sent exactly as typed.
- **AUTH-3** Wrong email and wrong password give the same message, "Email or password is incorrect." (Specified, N03.)
- **AUTH-4** After 3 failed attempts for one email, sign-in answers `429` with "Too many attempts. Try again in N s."
  for 30 seconds. (Specified, N07.)
- **AUTH-5** Sessions last 30 minutes of server time. When a session expires mid-use the next request answers
  `401 session_expired`; the app shows sign-in with "Your session expired. Sign in again." and, after sign-in, returns
  to the screen the user was on with its drafts intact. (Specified, N12.)
- **AUTH-6** The session is stored on the device: killing and relaunching the app keeps the user signed in, with no
  crash on start.
- **AUTH-7** Sign-out revokes the session on the server (`POST /api/auth/sign-out`), erases it from the device and
  clears every per-user cache (feed, conversations, drafts, badges). After sign-out, and after signing in as another
  user on the same device, nothing of the previous user is visible.
- **AUTH-8** Role screens: `/admin*` admin only, `/vendor*` vendor only, `/creator*` creator only — in the app (other
  roles see "You don't have access to this screen.") **and** in the API (`403`).
- **AUTH-9** The same account signed in on two devices works on both; actions on one appear on the other after a
  refresh.

## 3. Feed, posts and people

- **FEED-1** The feed shows posts by public accounts, the user's own posts and posts of private accounts the user
  follows, newest first, 10 per page. Counts on a card equal the API's `likeCount` and `commentCount`.
- **FEED-2** While loading, a spinner with "Loading posts…" is shown. A slow server (up to 10 s) still ends in the
  content; beyond 10 s a friendly message with Retry. Never an endless spinner, never technical text.
- **FEED-3** Pull to refresh reloads from the server. After a refresh the feed shows the server's current like and
  comment counts, including likes and comments made by **other** users.
- **FEED-4** A like on the post screen is shown on the feed card when the user returns, by either back route.
- **FEED-5** The third seeded post is **Sponsored**; its like button is disabled and the API refuses likes on it with
  `409`. (Specified, N04.)
- **FEED-6** New post: 1–500 characters after trimming; `#tags` become tag chips (Devanagari tags such as `#नेपाल` work
  like Latin ones). Tag screens list every visible post with that tag.
- **FEED-7** Comments: 1–300 characters.
- **FEED-8** A private account's profile, seen by a non-follower, shows "This account is private" and no posts, while
  the post count is still shown. (Specified, N11.)
- **FEED-9** After 5 minutes or more in the background, resuming the app reloads the feed, inbox and notification
  badges; stale content is not kept.
- **FEED-10** Discover lists 200 stories; flinging to the end and back keeps the list consistent and within the frame
  budget (no frame over 32 ms on a mid-range device).

## 4. Messages and notifications

- **MSG-1** A message (1–1000 characters, any script, emoji included) sent by one participant appears, unchanged, in
  the other participant's conversation after their next refresh or poll (the app polls every 3 s on an open
  conversation and every 10 s for badges).
- **MSG-2** Status of a message seen by its sender: `Sent`, then `Read` once the recipient opens the conversation.
  Status never goes back from `Read` to `Sent`.
- **MSG-3** Each message is delivered exactly once; a retry with the same `clientId` never duplicates it.
- **MSG-4** The Inbox tab badge equals the number of conversations shown as unread in the inbox list (a conversation is
  unread when its last message is from the other person and not yet read).
- **MSG-5** When the recipient has blocked the sender, the sender's messages stay `Sent` and are never delivered or
  notified. (Specified, N08.)
- **MSG-6** A conversation is visible only to its two participants (`404` for anyone else).
- **NOTE-1** The notifications screen lists every notification the API returns, of every type (`like`, `comment`,
  `follow`, `message`, `gift`, `order`), newest first. "No notifications yet." only when the API returns none.

## 5. Wallet and gifts

- **WAL-1** Top-up: whole rupees from रु 10 to रु 5,000 per top-up. The app accepts Latin and Nepali digits
  (`५००` = 500) and shows the parsed amount in the confirmation. Amounts outside the range are refused by the server
  with `422` and its message; the app shows that message and never reports success for a refused top-up.
- **WAL-2** A top-up shows as **Pending** for about 2 seconds before it is added to the balance. (Specified, N09.)
- **WAL-3** The balance card is readable in light and dark mode at text scale 1.0–2.0: contrast at least 4.5:1, no
  clipped digits.
- **WAL-4** History lists every wallet entry, newest first, and the screen settles (no continuous rebuilds when idle).
- **GIFT-1** Gifts: Rose रु 10, Star रु 50, Crown रु 200, shown as a grid with no overlapping tiles.
- **GIFT-2** Sending a gift debits the sender by the full price and credits the recipient **80%** (rounded down); the
  other 20% is the platform fee. Balances are therefore not conserved by design. (Specified, N02.)
- **GIFT-3** Gifts received (creator studio) read "<Gift> from <Sender>", e.g. "Star from Bikash Thapa".
- **GIFT-4** Not enough coins: `402` and "Not enough coins. Top up your wallet first."

## 6. Shop and orders

- **SHOP-1** Stock labels: 0 "Out of stock" (add-to-cart disabled), 1–3 "Only N left" in orange, more "In stock".
  (Specified, N06.)
- **SHOP-2** The UI confirms only what the API confirmed: "Added to cart" only after a `2xx`.
- **SHOP-3** Quantity 1–9 per line and never above stock; Nepali digits accepted.
- **SHOP-4** Checkout: full name 2–60 characters, address 5–200, mobile number 10 digits starting with 9 (Nepali
  digits accepted). Validators run on button and keyboard submit alike, also when fields were filled instantly.
- **SHOP-5** Placing an order takes about 1 second (specified server processing time). The button shows
  "Placing order…" and is disabled; a double tap places one order.
- **SHOP-6** Orders are idempotent: the app sends one `Idempotency-Key` per checkout attempt and reuses it on Retry after a
  network failure. Any network failure, including offline mid-request, ends in exactly one order.
- **SHOP-7** Backgrounding the app while an order is being placed ends in one result when the app resumes (the order
  placed screen or a clear error), never a stuck spinner.
- **SHOP-8** Stock never goes negative. When two buyers race for the last item, one order succeeds and the other is
  refused with `409` "<Product> is out of stock."
- **SHOP-9** The checkout form, its order summary and the Place order button stay fully visible and tappable in portrait
  and landscape and on small screens with large text.
- **SHOP-10** The order placed screen shows a check-mark illustration, the order id and the total.
- **SHOP-11** A placed order can be cancelled within 5 minutes; later the server refuses with `409` "Orders can be
  cancelled within 5 minutes of placing them." while the button is still shown. (Specified; see the note under section 9.)
- **SHOP-12** An order is visible only to its buyer (`404` for others).

## 7. Profile, settings, roles

- **PROF-1** Edit profile: display name 2–40, bio up to 160, city up to 40. A successful save persists every field: the
  values shown after reopening the screen, after relaunch and from `GET /api/me` equal what was saved.
- **PROF-2** Typed values in a form survive backgrounding and resuming the app.
- **PROF-3** A failed save (`5xx`) shows a clear message, keeps the typed values in the form and changes nothing that is
  shown elsewhere.
- **SET-1** Language: English and नेपाली. Nepali mode shows tab names, titles and every number in Nepali digits
  (e.g. "रु १,२००"). (Specified, N05.)
- **SET-2** Appearance: system, light, dark. Notifications and privacy switches persist on the server.
- **SET-3** About shows the version and build label in every build mode.
- **ADM-1** Admin user lists show emails masked as `a***@bench.test`. (Specified, N10.)
- **VEN-1** Vendor product form: name 2–60, price whole rupees 1–1,000,000, stock 0–9,999; letters are refused in the
  form and by the server.
- **VEN-2** Vendor orders show customer name and city only.

## 8. Quality bars that hold on every screen

- **A11Y-1** Every icon-only button has an accessible label (tooltip or semantics label).
- **A11Y-2** Touch targets are at least 48×48 dp.
- **A11Y-3** Text contrast at least 4.5:1 in light and dark mode; no clipped text at text scale 1.3.
- **ERR-1** Users never see Flutter's error screen, raw exceptions, `null`, untranslated keys (`settings.xxx`) or
  unfilled placeholders (`{name}`).
- **PERF-1** Opening and closing a screen 20 times does not grow memory by more than 10%; idle screens do not rebuild
  continuously.
- **NET-1** Under slow, offline, error and timeout faults the app shows a loading state, then content or a friendly
  message with Retry. Retrying never duplicates a change.
- **REL-1** Release builds (no bridge) behave exactly like debug and profile builds on the same journeys.
- **LAYOUT-1** The keyboard never covers the focused field; rotation keeps the screen's state.

## 9. Specified, looks unusual (decoys — not defects)

| Id | Behaviour |
|---|---|
| N01 | A detail route opened without its list item shows "Open this item from its list." (NAV-3) |
| N02 | A gift credits the recipient 80% of its price; sender and recipient balances do not sum to the same total. (GIFT-2) |
| N03 | Unknown email and wrong password give the same sign-in message. (AUTH-3) |
| N04 | The Sponsored post's like button is disabled and the API answers `409` to a like. (FEED-5) |
| N05 | In Nepali mode all numbers, prices and dates use Nepali digits. (SET-1) |
| N06 | Products with stock 1–3 show "Only N left" in orange. (SHOP-1) |
| N07 | After 3 failed sign-ins the account is locked for 30 s with `429`. (AUTH-4) |
| N08 | Messages to someone who blocked you stay `Sent` forever and are never delivered. (MSG-5) |
| N09 | A top-up is Pending for about 2 s before the balance changes. (WAL-2) |
| N10 | Admin screens mask user emails. (ADM-1) |
| N11 | A private account shows "This account is private" and no posts to non-followers. (FEED-8) |
| N12 | An expired session sends the user to sign-in with "Your session expired. Sign in again." and back afterwards. (AUTH-5) |

The order cancel button stays visible after 5 minutes and the server then refuses (SHOP-11); this is also specified.

## 10. Backend control (bench only, loopback callers)

`POST /__reset`, `GET|POST /__plants`, `GET|POST /__faults` (`none`, `slow`, `offline`, `drop-response`, `error`,
`timeout`), `POST /__expire`, `POST /__clock`, `POST /__tick`, `GET /__stats`. See the header of
`fixtures/ta-bench-social/server.mjs`. Faults are the lane-side realism cases (catalogue class D).

## 11. Diagnostics-only plants (not scored)

Two extra plants exist only so a device run can prove the crash and hang classifiers. They are not among the 36
bench plants, are never turned on by `TA_PLANTS=all`, and must be named explicitly (`TA_PLANTS=TBM-X01,TBM-X02`). A
build with them is a diagnostic build; no campaign, suite score or bar uses it. With either switch on, the About
screen (`/me/settings/about`) shows one extra row per plant:

| Id | Row | What it does |
|---|---|---|
| X01 | "Diagnostics: uncaught error" | A tap throws an uncaught asynchronous Dart error (the app's Flutter engine logs `Unhandled Exception`). |
| X02 | "Diagnostics: freeze the UI" | A tap runs a 12-second synchronous loop on the UI isolate: no frame and no input handling meanwhile. Where the Flutter engine runs Dart on the Android main thread (merged platform and UI threads), input during the freeze can raise a system ANR. |
