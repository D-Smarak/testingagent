/**
 * Family 1 — UI against backend: what the screen says against the API responses it depends on.
 * Plants: error shown on a success; "no items" with data; count differs from list; "offline" while requests succeed.
 * Decoys: a deliberate empty state with an empty API list; a validation hint; a paginated count that matches `total`;
 * an offline banner while requests really fail.
 */
import {parseLooseNumber} from '../explore-missions.ts';
import type {CheckFinding} from '../explore-driver.ts';
import {dedupe, finding, type ApiFact, type CheckFamily, type FactfulActResult} from './common.ts';

export const UI_BACKEND = 'ui-backend';

export type UiBackendInput = {route: string | null; step: number; labels: string[]; api: ApiFact[]};

/** Load/operation failure phrases (not field validation: "required", "invalid email" are specified hints). */
const FAILURE_RE = /\b(?:something went wrong|failed to (?:load|fetch|save|send|update)|could ?n[o']t (?:load|fetch|save|send)|unable to (?:load|fetch|save|send)|an error (?:has )?occurred|error (?:loading|fetching)|server error|request failed)\b/i;
const EMPTY_RE = /^(?:no (?:items?|results?|orders?|products?|messages?|data|records?|posts?|notifications?)(?: (?:yet|found|here))?|nothing (?:here|to show|found)|(?:the )?list is empty|0 (?:items?|results?|orders?|products?))[.!]?$/i;
const OFFLINE_RE = /\b(?:you(?:'re| are) offline|no internet(?: connection)?|no (?:network )?connection|check your (?:internet|connection)|offline mode)\b/i;
const COUNT_RE = /^(?:.*?\(\s*([\d०-९]+)\s*\)|([\d०-९][\d०-९,]*)\s+(?:items?|results?|orders?|products?|messages?|posts?|records?))$/i;

const ok = (a: ApiFact) => a.status >= 200 && a.status < 300 && !a.networkError;
const failed = (a: ApiFact) => a.networkError || a.status === 0 || a.status >= 500;

export function detectUiBackend(input: UiBackendInput): CheckFinding[] {
  const {route, step, api} = input;
  if (!api.length) return []; // nothing to compare against: never guess
  const labels = input.labels.map(l => l.trim()).filter(Boolean);
  const out: CheckFinding[] = [];
  const allOk = api.every(ok);
  const lists = api.filter(a => ok(a) && a.method.toUpperCase() === 'GET' && typeof a.itemCount === 'number');

  const failure = labels.find(l => FAILURE_RE.test(l));
  if (failure && allOk) {
    out.push(finding(UI_BACKEND, 'error-on-success', 'high', `Screen shows a failure ("${failure.slice(0, 60)}") while all ${api.length} API responses succeeded`, route, step, failure));
  }
  const empty = labels.find(l => EMPTY_RE.test(l));
  const withData = lists.find(a => (a.total ?? a.itemCount ?? 0) > 0);
  if (empty && withData) {
    out.push(finding(UI_BACKEND, 'empty-with-data', 'high', `Screen says "${empty.slice(0, 60)}" while ${withData.method} ${withData.pathShape} returned ${withData.itemCount} item(s)`, route, step, withData.pathShape));
  }
  // Count shown vs list returned: only when exactly one list response is on the screen (no guessing which one).
  if (lists.length === 1) {
    const list = lists[0];
    for (const l of labels) {
      const m = COUNT_RE.exec(l);
      if (!m) continue;
      const shown = parseLooseNumber(m[1] ?? m[2]);
      const expected = list.total ?? list.itemCount!;
      if (shown === undefined || shown === expected) continue;
      // A partial page shows the page size only when the server gave no total; both agree then.
      if (list.total === undefined && shown === list.itemCount) continue;
      out.push(finding(UI_BACKEND, 'count-mismatch', 'medium', `Screen count "${l.slice(0, 40)}" differs from ${list.method} ${list.pathShape} (${expected})`, route, step, `${list.pathShape} ${l.replace(/[\d०-९,]+/g, '#')}`));
      break;
    }
  }
  const offline = labels.find(l => OFFLINE_RE.test(l));
  if (offline && api.some(ok) && !api.some(failed)) {
    out.push(finding(UI_BACKEND, 'offline-while-online', 'medium', `Screen says "${offline.slice(0, 60)}" while API requests succeed`, route, step, offline));
  }
  return dedupe(out);
}

export const uiBackendFamily: CheckFamily<UiBackendInput> = {
  n: 1, family: UI_BACKEND, title: 'UI against backend',
  analyze: detectUiBackend,
  createCheck: () => {
    const seen = new Set<string>();
    return {
      family: UI_BACKEND,
      onAct(_step, result, _before, after, index) {
        const facts = (result as FactfulActResult).apiFacts
          ?? (result.apiOps ?? []).map(o => ({method: o.method, pathShape: o.pathShape, status: o.status, ms: o.ms}));
        const found = detectUiBackend({route: after.route, step: index, labels: after.labels, api: facts}).filter(f => !seen.has(f.signature));
        for (const f of found) seen.add(f.signature);
        return found;
      },
    };
  },
};
