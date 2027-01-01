---
name: selling
summary: Orders, kitchen, payment, bills and voids.
routes: [/app/orders, /app/kitchen, /app/bills*]
surfaces: [diagnose, ux-review]
---
- An order reserves its ingredients when it is placed and uses them up when it is paid. A cancelled order gives them back, unless the kitchen had started.
- A paid bill is never changed. A void books a credit note and, when money went back, a refund.
- A bill above Rs 10,000 needs a full tax invoice with the buyer's name; a discount is limited by the owner's policy.
