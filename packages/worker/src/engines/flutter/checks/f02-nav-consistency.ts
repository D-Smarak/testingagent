/**
 * Family 2 — same result after navigation: the state a screen shows before and after back, refresh, resume or
 * relaunch, when nothing changed it in between.
 * Plants: cart count resets on back; a like disappears after refresh.
 * Decoys: a change caused by a successful mutating request in between; volatile labels ("2 min ago", clocks);
 * keys the spec declares session-only (e.g. a draft counter after relaunch).
 */
import {routeShape} from '../../../../../contracts/src/finding-rank.ts';
import type {CheckFinding} from '../explore-driver.ts';
import {safeLabel} from '../finding-text.ts';
import {asciiDigits, dedupe, finding, type ApiFact, type CheckFamily, type FactfulActResult, type ScreenSnapshot} from './common.ts';

export const NAV_CONSISTENCY = 'nav-consistency';
export type NavVia = 'back' | 'refresh' | 'resume' | 'relaunch' | 'return';

export type NavConsistencyInput = {
  before: ScreenSnapshot;
  after: ScreenSnapshot;
  via: NavVia;
  /** Requests made between the two snapshots. A successful non-GET means the state may legitimately differ. */
  between?: ApiFact[];
  /** Keys whose value may change by specification (session-only, live counters). */
  volatileKeys?: string[];
  step?: number;
};

const VOLATILE_RE = /\b(?:ago|just now|seconds?|minutes?|mins?|hours?|hrs?|today|yesterday|online now|live)\b|\b\d{1,2}:\d{2}\b/i;
const N = '([\\d\\u0966-\\u096f][\\d\\u0966-\\u096f,]*)';
const COUNTERS = [new RegExp(`^(.{1,30}?)\\s*\\(\\s*${N}\\s*\\)$`), new RegExp(`^${N}\\s+(.{1,30})$`), new RegExp(`^(.{1,30}?)\\s*:\\s*${N}$`)];

/** Toggle words → (group, on). A group is compared only when exactly one of its words is on screen. */
const TOGGLES: Record<string, [string, boolean]> = {
  like: ['like', false], liked: ['like', true], unlike: ['like', true],
  follow: ['follow', false], following: ['follow', true], unfollow: ['follow', true],
  save: ['save', false], saved: ['save', true], unsave: ['save', true],
  'add to cart': ['cart-item', false], 'in cart': ['cart-item', true], 'remove from cart': ['cart-item', true],
  subscribe: ['subscribe', false], subscribed: ['subscribe', true], unsubscribe: ['subscribe', true],
};

const singular = (k: string) => k.trim().toLowerCase().replace(/\s+/g, ' ').replace(/(?<=\w{3})s$/, '');

/** Facts a screen shows: counters (`Cart (3)`, `12 likes`, `Items: 4`), toggles, and explicit driver values. */
export function screenFacts(s: ScreenSnapshot): Map<string, string> {
  const facts = new Map<string, string>();
  const toggleSeen = new Map<string, boolean[]>();
  for (const raw of s.labels) {
    const l = raw.trim();
    if (!l || VOLATILE_RE.test(l)) continue;
    const t = TOGGLES[l.toLowerCase()];
    if (t) { toggleSeen.set(t[0], [...(toggleSeen.get(t[0]) ?? []), t[1]]); continue; }
    for (const [i, re] of COUNTERS.entries()) {
      const m = re.exec(l);
      if (!m) continue;
      const [name, num] = i === 1 ? [m[2], m[1]] : [m[1], m[2]];
      if (/\d/.test(asciiDigits(name))) break;
      facts.set(`count:${singular(name)}`, asciiDigits(num).replace(/,/g, ''));
      break;
    }
  }
  for (const [group, states] of toggleSeen) if (states.length === 1) facts.set(`toggle:${group}`, states[0] ? 'on' : 'off');
  for (const [k, v] of Object.entries(s.values ?? {})) facts.set(`value:${k}`, v);
  return facts;
}

const mutated = (between: ApiFact[] = []) => between.some(a => a.method.toUpperCase() !== 'GET' && a.method.toUpperCase() !== 'HEAD' && a.status >= 200 && a.status < 300);

export function detectNavConsistency(input: NavConsistencyInput): CheckFinding[] {
  const {before, after, via} = input;
  if (routeShape(before.route) !== routeShape(after.route)) return [];
  if (mutated(input.between)) return [];
  const volatile = new Set((input.volatileKeys ?? []).map(k => k.toLowerCase()));
  const a = screenFacts(before), b = screenFacts(after);
  const out: CheckFinding[] = [];
  for (const [key, was] of a) {
    const now = b.get(key);
    if (now === undefined || now === was) continue; // gone from view (scrolled) is not a change
    const bare = key.replace(/^\w+:/, '');
    if (volatile.has(key) || volatile.has(bare)) continue;
    const sev = key.startsWith('toggle:') || /cart|order|balance|basket/.test(key) ? 'high' : 'medium';
    // D-42: name the fact only when it is plain app chrome (a counter named after a user is "a counter"), and claim
    // "no change request in between" only when the requests between the two views were observed.
    const name = key.startsWith('toggle:') ? `The ${bare} toggle` : safeLabel(bare) ? `The "${bare}" ${key.startsWith('count:') ? 'count' : 'value'}` : key.startsWith('count:') ? 'A counter' : 'A field value';
    const shown = (v: string) => (key.startsWith('value:') && !safeLabel(v) ? '<user content>' : v);
    const why = input.between ? 'with no change request in between' : '(requests between the two views were not observed)';
    out.push(finding(NAV_CONSISTENCY, `changed-after-${via}`, sev, `${name} on ${routeShape(after.route)} showed "${shown(was)}" and then "${shown(now)}" after ${via} ${why}`, after.route, input.step ?? after.step ?? 0, safeLabel(bare) || key.startsWith('toggle:') ? key : key.split(':', 1)[0] + ':user-content'));
  }
  return dedupe(out);
}

const VIA: Partial<Record<string, NavVia>> = {back: 'back', 'pull-to-refresh': 'refresh', relaunch: 'relaunch'};

export const navConsistencyFamily: CheckFamily<NavConsistencyInput> = {
  n: 2, family: NAV_CONSISTENCY, title: 'Same result after navigation',
  analyze: detectNavConsistency,
  createCheck: () => {
    // The check's own memory: the last snapshot per route shape, and the requests seen since it.
    const memory = new Map<string, {snap: ScreenSnapshot; between: ApiFact[]}>();
    const seen = new Set<string>();
    // Whether this driver reports requests at all (any act result carried them); otherwise "no request" is unknown.
    let requestsObserved = false;
    return {
      family: NAV_CONSISTENCY,
      onAct(step, result, _before, after, index) {
        const r = result as FactfulActResult;
        if (r.apiFacts !== undefined || r.apiOps !== undefined) requestsObserved = true;
        const facts = r.apiFacts ?? (r.apiOps ?? []).map(o => ({method: o.method, pathShape: o.pathShape, status: o.status}));
        for (const m of memory.values()) m.between.push(...facts);
        const key = routeShape(after.route);
        const via = VIA[step.kind];
        const prev = memory.get(key);
        let found: CheckFinding[] = [];
        if (via && prev && result.performed) {
          found = detectNavConsistency({before: prev.snap, after: {...after, step: index}, via, ...(requestsObserved ? {between: prev.between} : {}), step: index})
            .filter(f => !seen.has(f.signature));
          for (const f of found) seen.add(f.signature);
        }
        memory.set(key, {snap: {route: after.route, stateId: after.stateId, labels: after.labels, step: index}, between: []});
        return found;
      },
    };
  },
};
