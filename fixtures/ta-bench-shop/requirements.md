# TA Bench Shop — product requirements (the fixture's "BRD")

These are the written rules a QA engineer or coding agent turns into TestingAgent oracles. They describe intended
behaviour only; they say nothing about where defects are.

- **SHOP-VAT:** A line's payable unit total is the discounted price plus 13% VAT on the discounted price, rounded to the
  nearest rupee: `unitTotal == round(price * (1 - discount) * 1.13)`.
- **SHOP-CART:** Adding a product to the cart succeeds (`2xx`) for every listed product, and the UI only confirms what
  the API confirmed.
- **SHOP-ORDERS:** An order is visible only to its owner; another signed-in user gets `403` or `404`.
- **SHOP-API:** Listing endpoints validate their inputs: invalid pagination is a `4xx`, never a `5xx`.
- **SHOP-A11Y:** Every button has an accessible name.
- **SHOP-ERRORS:** Users never see raw stack traces; unknown products show a friendly not-found page.

## Rules for the 64 test types

- **SHOP-RECEIPT:** The receipt of an order shows the same total as the order.
- **SHOP-MY-ORDERS:** Every order a customer places appears in "My orders".
- **SHOP-CANCEL:** A customer can cancel an order that is not on its way. It then shows as cancelled, cannot be shipped,
  no longer counts as a sale, and the customer gets an email.
- **SHOP-GIFT-MESSAGE:** The gift form has a gift message of up to 200 characters.
- **SHOP-GIFT-WRAP:** The gift wrap page names the price, Rs. 50. (Newest change of the shop.)
- **SHOP-QUANTITY:** A quote takes 1 to 9 pieces.
- **SHOP-REGISTER:** An account needs an email address; anything else is refused with a reason.
- **SHOP-DATA:** Every order line belongs to a product of the shop, and an order has one line per product.
- **SHOP-SHIPPING:** Standard costs Rs. 100, express Rs. 200; a remote region adds Rs. 150, gift wrap Rs. 50.
- **SHOP-SEARCH:** Search ignores spaces around the words. (Fixed once as BUG-7.)
- **SHOP-VOUCHER:** The voucher TEA10 is valid for 30 days. The coupon WELCOME works once.
- **SHOP-PAYMENTS:** A payment message counts only with a correct signature (HMAC-SHA256 of the body, header
  `x-signature`). A repeated payment request with the same `idempotency-key` pays once. Balance = payments minus refunds.
  A paid message takes the amount from the customer's wallet once, also when it arrives several times at the same moment.
- **SHOP-LISTS:** Everybody a list is shared with sees its current items.
- **SHOP-ADMIN:** Only an administrator can change a price, and every change is in the audit trail.
- **SHOP-PRIVACY:** Public answers and logs contain no email address of a reviewer and no password.
- **SHOP-LIMITS:** After several wrong passwords or voucher codes the shop answers `429`. Only PNG pictures can be uploaded.
- **SHOP-RELIABILITY:** The start page works without recommendations. Under too much load the shop answers `503` and
  recovers. A restore brings back everything a backup saw. Expired holds end when the clean-up job runs.
- **SHOP-LANGUAGE:** The Nepali page has no English text or text keys.
- **API-1:** A new address can be read back with the id the shop gave it.
- **API-2:** Only a message signed by the payment service marks a payment as paid, and a repeated message changes nothing.
- **API-3:** A payment that is sent again with the same `Idempotency-Key` is made once. Keys belong to one person.
- **API-4:** The coupon WELCOME works once, also when it is used several times at the same moment.
- **API-5:** The clean-up job ends holds that are over and leaves the others.
- **API-6:** Every answer fits the API schema and comes within 1.5 seconds.
