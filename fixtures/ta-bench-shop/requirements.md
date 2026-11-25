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
