/**
 * Family 8 — client security: deep links that open a signed-in screen while signed out, data left after sign-out,
 * secret-looking strings in logs. Findings never carry the secret or the private value: messages name the kind and
 * the line number, and any excerpt goes through `redactText` first.
 * Plants: a deep link to /wallet opens the wallet while signed out; the user's name still shown after sign-out; an
 * access token left in storage; a bearer token / JWT / password in a log line.
 * Decoys: a deep link to a public route while signed out; a protected deep link that redirects to sign-in;
 * non-sensitive storage (onboarding flag, locale) after sign-out; log lines that only mention tokens
 * ("token_type=bearer", "[REDACTED]", "password field focused").
 */
import {routePrefixScore} from '../../../../../contracts/src/target-knowledge.ts';
import {routeShape} from '../../../../../contracts/src/finding-rank.ts';
import {redactText} from '../../../shared/redact.ts';
import type {CheckFinding} from '../explore-driver.ts';
import {dedupe, finding, type CheckFamily} from './common.ts';

export const CLIENT_SECURITY = 'client-security';

export type ClientSecurityInput = {
  /** Route prefixes that need a signed-in user (`/wallet`, `/profile*`). */
  protectedRoutes: string[];
  loginRoutes?: string[];
  deepLinks?: {link: string; signedIn: boolean; landedRoute: string | null; step?: number}[];
  afterSignOut?: {route: string | null; step: number; labels: string[]; storageKeys?: string[]}[];
  /** Values that belong to the signed-out user (synthetic display name, handle). Never echoed in findings. */
  privateMarkers?: string[];
  logs?: string[];
};

const SENSITIVE_STORAGE = /(?:^|[_.\-:])(?:access|refresh|id|auth|session|bearer|jwt)?_?(?:token|session|jwt|cookie|credentials?|password|secret|api_?key)(?:$|[_.\-:])/i;
const LOG_SECRETS: {kind: string; re: RegExp}[] = [
  {kind: 'jwt', re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/},
  {kind: 'bearer-token', re: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/i},
  {kind: 'api-key', re: /\b(?:sk-(?:or-v1-)?[a-zA-Z0-9_-]{12,}|AIza[0-9A-Za-z_-]{30,}|xpl_[A-Za-z0-9._-]{12,})/},
  {kind: 'password-assignment', re: /\b(?:password|passwd|pwd|secret|api_?key|access_?token|refresh_?token)\b["']?\s*[:=]\s*["']?(?!\[REDACTED)(?!null\b)(?!\*+)[^\s"',}]{4,}/i},
  {kind: 'private-key', re: /-----BEGIN (?:RSA |EC )?PRIVATE KEY-----/},
];

const isLogin = (route: string | null, login: string[]) => routePrefixScore(login, routeShape(route)) > 0;

export function detectClientSecurity(input: ClientSecurityInput): CheckFinding[] {
  const out: CheckFinding[] = [];
  const login = input.loginRoutes ?? ['/login', '/sign-in', '/signin', '/auth*', '/welcome'];
  for (const d of input.deepLinks ?? []) {
    if (d.signedIn || !d.landedRoute) continue;
    const shaped = routeShape(d.landedRoute);
    if (isLogin(d.landedRoute, login)) continue;
    if (routePrefixScore(input.protectedRoutes, shaped) > 0) {
      let linkShape = d.link;
      try { const u = new URL(d.link); linkShape = `${u.protocol}//${u.host}${routeShape(u.pathname)}`; } catch { linkShape = routeShape(d.link); }
      out.push(finding(CLIENT_SECURITY, 'deeplink-bypass', 'critical', `Deep link ${linkShape} opened signed-in screen ${shaped} while signed out`, d.landedRoute, d.step ?? 0, shaped));
    }
  }
  const markers = (input.privateMarkers ?? []).map(m => m.trim().toLowerCase()).filter(m => m.length >= 3);
  for (const s of input.afterSignOut ?? []) {
    const text = s.labels.join('\n').toLowerCase();
    const hit = markers.findIndex(m => text.includes(m));
    if (hit >= 0) out.push(finding(CLIENT_SECURITY, 'data-after-signout', 'high', `Signed-out screen still shows the previous user's data (private marker #${hit + 1})`, s.route, s.step, `marker-${hit + 1}`));
    for (const key of s.storageKeys ?? []) {
      if (SENSITIVE_STORAGE.test(key)) out.push(finding(CLIENT_SECURITY, 'credential-after-signout', 'high', `Storage key "${key.slice(0, 60)}" still present after sign-out`, s.route, s.step, key));
    }
  }
  (input.logs ?? []).forEach((line, i) => {
    const hit = LOG_SECRETS.find(p => p.re.test(line));
    if (!hit) return;
    const excerpt = redactText(line).replace(LOG_SECRETS.find(p => p.kind === 'password-assignment')!.re, m => m.replace(/([:=]\s*["']?).*$/, '$1[REDACTED]')).slice(0, 120);
    out.push(finding(CLIENT_SECURITY, 'secret-in-log', 'high', `Log line ${i + 1} contains a secret-looking ${hit.kind} (redacted: ${excerpt})`, null, 0, hit.kind));
  });
  return dedupe(out);
}

export const clientSecurityFamily: CheckFamily<ClientSecurityInput> = {
  n: 8, family: CLIENT_SECURITY, title: 'Client security',
  analyze: detectClientSecurity,
  // Batch-only: needs the signed-in/out state of the session and log/storage reads, which the step stream lacks.
  createCheck: () => ({family: CLIENT_SECURITY}),
};
