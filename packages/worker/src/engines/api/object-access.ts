import crypto from 'node:crypto';
import {conclusive, tryRequest} from './common.ts';

/** Items of a listing, for the envelopes APIs commonly use. */
export const listItems = (json: any): any[] =>
  [json, json?.results, json?.items, json?.data, json?.data?.items, json?.data?.results].find(Array.isArray) ?? [];

/** Items of a listing, then the answer itself as one record: an order with lines also names its payment. */
const records = (json: any): any[] => [...listItems(json), ...[json?.data, json].filter(v => v && typeof v === 'object' && !Array.isArray(v))];

/** The first item whose fields have the given values (`['A','B']` = one of them) and that has the id. */
export const pickItem = (json: any, idField: string, where: Record<string, unknown> = {}, itemsField?: string) =>
  records(itemsField ? json?.data?.[itemsField] ?? json?.[itemsField] : json).find(item => item?.[idField] != null && Object.entries(where).every(([k, v]) => Array.isArray(v) ? v.includes(item[k]) : item[k] === v));

/** Fill a path template: the parameter of the parent by name, every other parameter with the object's own id. */
export const fillPath = (template: string, id: string | undefined, parent?: {param: string; id: string}) =>
  template.replace(/\{([^}]+)\}/g, (whole, name) => parent && name === parent.param ? encodeURIComponent(parent.id) : id === undefined ? whole : encodeURIComponent(id));

/** In a request body `{id}` and `{parent}` become the real ids, and a value that is only `{item.field}` that field of the listed object. */
export const fillBody = (value: any, id: string, parent?: string, item: any = {}): any => {
  if (Array.isArray(value)) return value.map(v => fillBody(v, id, parent, item));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fillBody(v, id, parent, item)]));
  if (typeof value !== 'string') return value;
  const field = value.match(/^\{item\.([^}]+)\}$/)?.[1];
  return field ? item?.[field] : value.replaceAll('{id}', id).replaceAll('{parent}', parent ?? '{parent}');
};

/**
 * What the answer to a request for somebody else's real object proves. The address exists and the object is real, so 404
 * is a refusal too. A refusal with a blanket code (an account that may do nothing at all) says nothing about the object.
 */
export function objectVerdict(status: number, text: string, blanket: string[] = []): 'passed' | 'failed' | 'blocked' {
  if (!conclusive(status)) return 'blocked';
  if (status < 300) return 'failed';
  if (![401, 403, 404].includes(status)) return 'blocked';
  return blanket.some(code => text.includes(code)) ? 'blocked' : 'passed';
}

const shape = (path: string) => path.split('?')[0]!.replace(/\{[^}]+\}/g, '{}');

/** Private objects: the id comes from the owner's listing, then other accounts try to read it and, where allowed, to change it. */
export async function objectAccess({env, target, client, assertions, pass, fail, block}: any, ops: {method: string; path: string}[], t: Record<string, string>) {
  const report: any[] = [], seen = new Map<string, string>();
  const ok = (status: number) => status >= 200 && status < 300;
  const blanket: string[] = target.blanketRefusals ?? [];
  const mayWrite = client.mutatingAllowed && env.kind !== 'production';
  for (const pattern of target.idor ?? []) {
    const owner: string = pattern.owner ?? 'userA', lister: string = pattern.lister ?? owner;
    const others = [...new Set<string>(pattern.others?.length ? pattern.others : [pattern.other ?? 'userB'])].filter(role => t[role]);
    // An account the entry names but that has no session leaves its checks undone: say so, or a typing mistake looks like a pass.
    for (const role of new Set<string>([pattern.owner, pattern.lister, ...(pattern.others ?? [pattern.other])].filter(r => r && !t[r])))
      block({surface: 'api', location: `GET ${pattern.detail}`, deviceProfile: `${role} for ${owner}`, defectClass: 'idor-no-session'}, `Not tried: no session for ${role}, which this entry names`);
    if (!t[owner] || !t[lister] || !others.length) continue;
    // The same address may be tried for several owners: each combination keeps its own result.
    const profile = (location: string, role: string) => {
      const first = seen.get(`${location} ${role}`) ?? owner;
      seen.set(`${location} ${role}`, first);
      return first === owner ? role : `${role} for ${owner}`;
    };
    const loc = `GET ${pattern.detail}`;
    const reads = others.map(role => ({role, probe: {surface: 'api' as const, location: loc, deviceProfile: profile(loc, role), defectClass: 'idor-read'}}));
    const writes = mayWrite ? [
      ...(pattern.writeMethod ? [{method: pattern.writeMethod, path: pattern.detail, legacy: true}] : []),
      // Complete requests with a real id can really change the object of a faulty app: local copies only.
      ...(env.kind === 'local' ? pattern.writes ?? [] : []),
    ].flatMap((w: any) => others.map(role => {
      const location = `${w.method} ${w.path}${w.label ? ` (${w.label})` : ''}`;
      return {w, role, probe: {surface: 'api' as const, location, deviceProfile: profile(location, role), defectClass: w.legacy ? 'idor-write-suspect' : 'idor-write'}};
    })) : [];
    const allBlocked = (reason: string) => { for (const {probe} of [...reads, ...writes]) block(probe, 'Inconclusive: ' + reason); };
    const find = async (list: string, idField = 'id', where?: any, itemsField?: string) => {
      const r = await tryRequest(client, 'GET', list, {token: t[lister], identity: lister});
      const item = ok(r.status) ? pickItem(r.json, idField, where, itemsField) : undefined;
      return {status: r.status, item, id: item?.[idField]};
    };
    let parent: {param: string; id: string} | undefined, found: {status: number; id?: unknown; item?: any};
    let listed = pattern.list;
    if (pattern.parent) {
      listed = pattern.parent.list;
      found = await find(listed, pattern.parent.idField, pattern.parent.where);
      if (ok(found.status) && found.id !== undefined) {
        parent = {param: pattern.parent.param, id: String(found.id)};
        listed = pattern.list;
        found = await find(fillPath(listed, undefined, parent), pattern.idField, pattern.where, pattern.itemsField);
      }
    } else found = await find(listed, pattern.idField, pattern.where, pattern.itemsField);
    if (!ok(found.status)) {
      allBlocked(`${lister}'s listing ${listed} answered ${found.status || 'transport error'}`);
      continue;
    }
    if (found.id === undefined) {
      report.push({owner, op: loc, verdict: 'skipped', listed, where: pattern.where});
      for (const {probe} of [...reads, ...writes]) assertions.push({probe, status: 'skipped', title: `${lister} has no object to probe in ${listed}`});
      continue;
    }
    const id = String(found.id), detail = fillPath(pattern.detail, id, parent);
    // The owner's own read is the baseline: without it, a refusal proves nothing about ownership checks.
    const own = await tryRequest(client, 'GET', detail, {token: t[owner], identity: owner});
    if (!ok(own.status)) {
      allBlocked(`owner baseline ${loc} answered ${own.status || 'transport error'}`);
      continue;
    }
    for (const {role, probe} of reads) {
      const r = await tryRequest(client, 'GET', detail, {token: t[role], identity: role});
      const verdict = objectVerdict(r.status, r.text, blanket);
      report.push({owner, role, op: loc, status: r.status, verdict});
      // A read that is answered with 400 or 409 did not hand the object out; that has always counted as refused.
      if (verdict === 'failed') fail(probe, 'P1', 'other user 2xx', `${role} can read ${owner}'s object via ${loc}`);
      else if (verdict === 'blocked' && (!conclusive(r.status) || [401, 403, 404].includes(r.status))) block(probe, `Inconclusive: ${role}'s read answered ${r.status || 'transport error'}${conclusive(r.status) ? ' for a reason that is not about the object' : ''}`);
      else pass(probe);
    }
    for (const {w, role, probe} of writes) {
      if (!w.legacy && !ops.some(o => o.method === w.method && shape(o.path) === shape(w.path))) {
        block(probe, `Not sent: the live schema has no ${w.method} ${w.path}, so a 404 would prove nothing`);
        continue;
      }
      const body = w.legacy ? {} : w.body === undefined ? undefined : fillBody(w.body, id, parent?.id, found.item);
      const r = await tryRequest(client, w.method, fillPath(w.path, id, parent), {token: t[role], identity: role, body, ...(w.idempotencyHeader ? {headers: {[w.idempotencyHeader]: crypto.randomUUID()}} : {})});
      let verdict = objectVerdict(r.status, r.text, blanket);
      // Authorization should reject an empty write before validation: 400 for another user's object suggests a missing ownership check.
      if (w.legacy && r.status === 400) verdict = 'failed';
      else if (w.legacy && conclusive(r.status) && r.status !== 422 && verdict === 'blocked' && ![401, 403, 404].includes(r.status)) verdict = 'passed';
      report.push({owner, role, op: probe.location, status: r.status, verdict});
      if (verdict === 'failed') fail(probe, w.legacy ? 'P1' : 'P0', `other user ${r.status}`, w.legacy ? `${role}'s write to ${owner}'s object is not rejected (${r.status})` : `${role} can change ${owner}'s object via ${probe.location}`);
      else if (verdict === 'blocked') block(probe, `Inconclusive: ${role}'s write answered ${r.status || 'transport error'}, which is not a refusal of the object`);
      else pass(probe);
    }
    if (writes.some(({w}) => !w.legacy)) {
      const probe = {surface: 'api' as const, location: loc, deviceProfile: profile(loc + ' after', owner), defectClass: 'idor-write-effect'};
      const again = await tryRequest(client, 'GET', detail, {token: t[owner], identity: owner});
      if (ok(again.status)) pass(probe);
      else if (conclusive(again.status)) fail(probe, 'P0', `owner ${again.status}`, `${owner} can no longer read the object after other accounts tried to change it (${loc})`);
      else block(probe, `Inconclusive: the owner's second read answered ${again.status || 'transport error'}`);
    }
  }
  return report;
}
