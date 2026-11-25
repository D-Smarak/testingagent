---
name: ecom
summary: Shop, product detail, search, store and wishlist screens (EC-05).
routes: [/ecom-*, /e-store, /product*, /view-product, /search-product, /search-result, /store, /view-store, /view-category, /category-list, /wishlist, /following-stores, /api/v1/ecom/, /api/v1/ecommerce/]
surfaces: [mobile-explore, diagnose, ux-review]
---
- Seeded test products are named `TA M1 ...` (VAT-registered and non-VAT vendor variants, discounted and out-of-stock items). Search "TA M1" to reach them.
- Out-of-stock items must be rejected when added to the cart (EC-05); verify against backend state, not the UI alone.
- Cart and checkout need an authenticated buyer session (`userA`).
- Product, price and feed labels are volatile; prefer stable control labels when recording steps.
