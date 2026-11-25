---
name: ecom-checkout
summary: Cart, checkout, VAT and order confirmation (EC-07, EC-08, EC-10, VAT Act 2052).
parent: ecom
routes: [/cart, /checkout, /order-confirmed, /order-details, /my-order-screen, /payment-method, /add-shipping-address, /edit-shipping-address, /api/v1/ecom/cart, /api/v1/ecom/orders/, /api/v1/ecommerce/cart/]
surfaces: [mobile-explore, diagnose, ux-review]
---
- VAT (Nepal VAT Act 2052 Sec. 12(3)): 13% applies only when the vendor is VAT-registered, on the discounted subtotal (Rs. 100 → Rs. 80 gives Rs. 10.40 VAT, not Rs. 13.00).
- Non-VAT vendors or exempt goods must not show or charge a fixed "VAT (13%)".
- Checkout must have 3 steps: Shipping Address → Delivery/Payment Selection → Confirm Order. A 2-step flow is a gap to flag.
- Checkout must be idempotent (EC-07), and the order snapshot must be immutable after confirmation (EC-08).
- Never tap "Pay now" or complete external payment (PayPal web checkout) during exploration.
