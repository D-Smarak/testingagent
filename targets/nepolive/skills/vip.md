---
name: vip
summary: VIP tiers, privileges and level screens (UM-09).
routes: [/vip*, /privilege-setting, /level, /api/v1/usermanagement/vip/]
surfaces: [mobile-explore, diagnose, ux-review]
---
- The exact permission labels on the frontend VIP screens are the source of truth for tier entitlements.
- Verify a single active tier, renewal/upgrade transitions and lower-tier refusal against backend state; the seeded userB is a VIP 2 member.
