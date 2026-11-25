---
name: auth
summary: Sign-in, sign-up, OTP and onboarding screens (UM-01, UM-F01).
routes: [/welcome, /splash, /sign-in*, /sign-up*, /verification-code, /forgotPassword, /reset-pw, /security-*, /api/v1/usermanagement/auth*]
surfaces: [mobile-explore, diagnose, ux-review]
---
- The onboarding intro can be dismissed with "Skip intro" before tapping "Email Login".
- The login form uses standard `Email` and `Password` fields; dismiss the keyboard before tapping "Sign In".
- Locked rules: email OTP resend is required with a 60 s cooldown; passwords need 8+ chars plus upper, lower, digit and special character; Nepali numerals (०–९) must be accepted in phone, age and OTP fields.
- Onboarding location is skippable and must never be a dead end that blocks app entry.
- Never use external OAuth buttons (Apple, Google, Facebook) during exploration.
