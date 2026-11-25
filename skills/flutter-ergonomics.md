---
name: flutter-ergonomics
tags: [flutter, dart, android]
surfaces: [flutter, android]
summary: Diagnose Flutter layout, keyboard, safe-area and frame-time findings without redesigning the app.
---
# Flutter ergonomics triage

Use when a finding comes from the Flutter matrix (`layout-ergonomics`), an Android flow (`keyboard-occlusion`,
`scroll-did-not-move`, `control-visibility`) or Flutter logcat counters (`overflow`, `layout-error`,
`framework-exception`, `disposed-state`, `uncaught-exception`).

## Read the evidence first
- Matrix case ids are `TA|<screen>|<profile>|<textScale>|<keyboard>`; compare the failing profiles. Only
  small phones or only text scale 1.3 points at fixed heights; only `open` keyboard points at missing insets.
- `RenderFlex overflowed by N pixels on the bottom` names the direction; the widget creation location in the
  full `E/flutter` block is the file:line to open.
- `Another exception was thrown:` lines are repeats; the first `EXCEPTION CAUGHT BY ... LIBRARY` block holds
  the real stack.
- Frame timings: p95 above 16.7 ms on a static screen means rebuild or layout cost, not animation.

## Common root causes (check in this order)
1. `Column` inside a fixed-height parent without `SingleChildScrollView`/`Expanded` → overflow on small
   phones and with the keyboard open.
2. `Scaffold(resizeToAvoidBottomInset: false)` or a bottom sheet without
   `MediaQuery.viewInsetsOf(context).bottom` padding → focused field or primary button under the keyboard.
3. Hard-coded sizes from `flutter_screenutil` (`.h`, `.w`, `.sp`) multiplied by text scale → clipping at 1.3x.
   Prefer constraints (`ConstrainedBox`, `Flexible`) over scaled absolutes for text containers.
4. Missing `SafeArea` or ignoring `MediaQuery.paddingOf(context)` → controls under notches, gesture bars or a
   foldable hinge (`MediaQuery.displayFeaturesOf`).
5. Touch targets below 48×48 dp: wrap icons in `IconButton` or `SizedBox(width: 48, height: 48)`; do not
   enlarge the visual icon.
6. `setState() called after dispose()` → an awaited future completes after the widget left; guard with
   `if (!mounted) return;` (or `ref.mounted` in Riverpod notifiers).

## Fix rules
- Preserve the design system: spacing, colors, typography and component choices stay as they are.
- Smallest change that makes the failing profile pass; rerun the whole matrix, not just the failing case.
- Never widen a test tolerance, never delete a matrix profile, never edit the harness to pass.
- Keyboard fixes must be verified on a physical device flow as well as in the matrix.
