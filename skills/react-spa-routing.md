---
name: react-spa-routing
tags: [react-spa, typescript, node]
surfaces: [web]
summary: Diagnose SPA dead routes, auth redirects, persisted-state races and drawer/modal layout findings.
---
# React SPA routing and layout triage

Use for web findings `auth-redirect`, `navigation-failed`, `error-boundary`, `infinite-spinner`,
`clipped-dialog`, `horizontal-overflow`, `dead-control`, `a11y-violation` and console/page errors.

## Routing
- `auth-redirect` on a route that navigation links to: compare the link target with the router table
  (`createBrowserRouter`/`<Routes>`). A catch-all `*` route that sends signed-in users to `/login` turns every
  undefined route into a fake logout; the fix is either the missing route or a 404 page, not a redirect.
- Links built from string concatenation drift from the router: search for the path literal in both places.
- After login, an immediate navigation can run before persisted auth state (e.g. redux-persist) rehydrates;
  guards should wait for rehydration instead of treating "unknown" as "logged out".

## Data and spinners
- `infinite-spinner` usually means a query that never settles (request error swallowed, `enabled` false,
  missing error state). Pair it with the HAR: a 4xx/5xx without an error UI is the real defect.
- Error boundaries showing "Something went wrong" need the console/page error stack to find the component.

## Layout
- Off-canvas drawers parked outside the viewport are not clipped dialogs; a dialog that is visible and
  partly off-screen is. Check `max-width: 100vw`/`max-height: 100dvh` and scroll containers.
- Horizontal overflow at mobile widths: fixed-width tables/grids; give them their own horizontal scroll
  container rather than shrinking text.

## Accessibility (axe)
- `button-name`: icon-only buttons need `aria-label`; `label`: inputs need a visible or programmatic label;
  `color-contrast`: adjust within the existing palette, never redesign.

Rules: keep the existing component library and styling; smallest fix; rerun the same route × viewport set.
