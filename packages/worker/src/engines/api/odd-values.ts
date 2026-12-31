// The fixed part of fuzz testing: classic odd values, one at a time, in every declared parameter and body field. The random
// part (Schemathesis) tries more combinations, but whether it meets one certain value is luck.
import crypto from 'node:crypto';
import type {TargetClient} from '../../shared/http-client.ts';
import {tryRequest} from './common.ts';
import {deref, harvestSeedsFromResponse, isDestructiveOperation, SeedBag, singularize, substitutePathParams, synthesizeRequestBody, type CatalogOperation} from './coverage.ts';

const LONG = 'x'.repeat(5000), NUL = 'a\u0000b';
/** Odd values for a declared type. In an address everything is text, so a wrong type is a word there. */
export function oddValues(type: string | undefined, place: 'address' | 'body'): unknown[] {
  const wrongType = place === 'address' ? ['abc', ''] : [null, [], {}];
  if (type === 'integer' || type === 'number') return [-1, 0, 2147483648, place === 'address' ? '9223372036854775808' : 1e19, 1.5, ...wrongType];
  if (type === 'boolean') return ['maybe', -1, ...wrongType];
  if (type === 'array' || type === 'object') return ['abc', -1, ...wrongType, ...place === 'body' ? [[null], {'': ''}] : []];
  return [NUL, LONG, '\'"<>%\\', '🎁 नेपाली', '-1', ...wrongType, ...place === 'body' ? [-1] : []];
}
const shown = (v: unknown) => { const s = typeof v === 'string' ? JSON.stringify(v) : JSON.stringify(v) ?? 'undefined'; return s.length > 40 ? `${s.slice(0, 20)}… (${s.length - 2} characters)` : s; };

export type OddFinding = {operation: string; signature: string; status: number; requestId?: string};
/** What one operation answered: to right values, and how often each status came back for odd ones. */
export type OddOperation = {operation: string; right: number; tries: number; answers: Record<string, number>};
/** Operations with right values that got past the input check, so the odd values met the code behind it as well. */
export const reached = (o: OddOperation) => o.right >= 200 && o.right < 300 || o.right === 409;
export type OddReport = {tried: OddOperation[]; operations: number; requests: number; findings: OddFinding[]; clean: string[]; refused: string[]; noAnswer: string[]; skipped: {operation: string; reason: string}[]; notReached: string[]};

export type OddOptions = {token?: string; identity: string; maxRequests: number; until: number; signal?: AbortSignal;
  /** The data is put back afterwards: also send what removes data or ends sessions, last. `renew` signs in again after that. */
  restorable?: boolean;
  /** Right values only: how far they get, without any odd value. */
  baseOnly?: boolean;
  /** Reads are only called once, for their ids. */
  writesOnly?: boolean; renew?: () => Promise<string | undefined>};

/** Sends the odd values. Only a server error that comes back a second time counts; refusals and even acceptance are not judged here. */
export async function tryOddValues(client: TargetClient, ops: CatalogOperation[], o: OddOptions): Promise<OddReport> {
  const report: OddReport = {tried: [], operations: 0, requests: 0, findings: [], clean: [], refused: [], noAnswer: [], skipped: [], notReached: []}, seeds = new SeedBag(), versions = new Map<string, number>();
  let token = o.token, renewals = 0;
  const own401 = new Set<string>();
  const once = (op: CatalogOperation, path: string, body?: unknown, headers?: Record<string, string>) => {
    o.signal?.throwIfAborted();
    report.requests++;
    return tryRequest(client, op.method, path, {token: op.public ? undefined : token, identity: op.public ? 'anon' : o.identity, body, headers: {...requiredHeaders(op), ...headers}, timeoutMs: 15_000, maxResponseBytes: 1024 * 1024});
  };
  const send = async (op: CatalogOperation, path: string, body?: unknown, headers?: Record<string, string>) => {
    const r = await once(op, path, body, headers);
    // An earlier request ended the session: sign in again, a few times at most, or everything after it only says "sign in".
    if (r.status !== 401 || op.public || !token || !o.renew || renewals >= MAX_RENEWALS || own401.has(op.key)) return r;
    const fresh = await o.renew();
    if (!fresh) return r;
    token = fresh;
    const again = await once(op, path, body, headers);
    // Some operations answer 401 about what was sent, not about the session. Only a sign-in that helped is counted.
    if (again.status === 401) own401.add(op.key);
    else renewals++;
    return again;
  };
  // Lists first: their ids make the addresses of the others real.
  for (const op of [...ops].sort((a, b) => rank(a) - rank(b))) {
    if (report.requests >= o.maxRequests || Date.now() >= o.until) { report.notReached.push(op.key); continue; }
    if (!o.restorable && op.method !== 'GET' && isDestructiveOperation(op.method, op.fullPath)) { report.skipped.push({operation: op.key, reason: 'could end sessions or remove data'}); continue; }
    const right = o.restorable ? withListedIds(op, substitutePathParams(op, seeds, false), seeds) : substitutePathParams(op, seeds, false), made = synthesizeRequestBody(op, false);
    let body = o.restorable && !made?.headers ? withRealIds(made?.body, seeds) : made?.body;
    let base = await send(op, right.fullUrlPath, body, made?.headers);
    // Values the API calls wrong say nothing about the code behind its input check: correct the fields it names.
    if (o.restorable && !made?.headers) for (let round = 0; round < MAX_CORRECTIONS && [400, 409, 422].includes(base.status); round++) {
      const better = correctBody(body, base.json, round, versionFor(right.resolvedPath, versions));
      if (JSON.stringify(better) === JSON.stringify(body)) { if (base.status !== 422) break; continue; }
      const next = await send(op, right.fullUrlPath, better, made?.headers);
      if (next.status === 0 || next.status === 429) break;
      body = better; base = next;
    }
    // Many records have no list: what this run made itself gives the id for the steps that follow.
    if (o.restorable && op.method === 'POST' && base.status >= 200 && base.status < 300) harvestSeedsFromResponse(op.fullPath, base.json, seeds);
    if (op.method === 'GET' && base.status >= 200 && base.status < 300 && base.json !== undefined) {
      harvestSeedsFromResponse(op.fullPath, base.json, seeds);
      const version = findVersion(base.json);
      if (version !== undefined) versions.set(right.resolvedPath, version);
    }
    // An operation that fails with right values is a finding of its own type, and says nothing about odd ones.
    if (o.writesOnly && op.method === 'GET') continue;
    if (base.status >= 500 || base.status === 0) { report.skipped.push({operation: op.key, reason: `answers ${base.status || 'nothing'} to right values too`}); continue; }
    const tries: {name: string; path: string; body?: unknown}[] = [];
    for (const p of op.parameters.map(x => deref(x, op.spec)).filter(x => x?.name)) {
      const type = typeOf(p.schema, op.spec);
      if (p.in === 'query') for (const v of oddValues(type, 'address')) {
        const query = new URLSearchParams(right.queryString);
        query.set(p.name, String(v));
        tries.push({name: `${p.name}=${shown(v)}`, path: `${right.resolvedPath}?${query}`, body});
      }
      if (p.in === 'path') for (const v of oddValues(type, 'address').filter(v => v !== '' && v !== LONG)) {
        const path = op.fullPath.split('/').map((part, i) => part === `{${p.name}}` ? encodeURIComponent(String(v)) : right.resolvedPath.split('/')[i]).join('/');
        tries.push({name: `${p.name}=${shown(v)}`, path: right.queryString ? `${path}?${right.queryString}` : path, body});
      }
    }
    if (body && typeof body === 'object' && !Array.isArray(body) && !made?.headers) {
      const schema = deref(Object.entries<any>(deref(op.requestBody, op.spec)?.content ?? {}).find(([t]) => /json/i.test(t))?.[1]?.schema, op.spec);
      for (const field of new Set([...Object.keys(body), ...Object.keys(schema?.properties ?? {})]))
        for (const v of oddValues(typeOf(schema?.properties?.[field], op.spec), 'body')) tries.push({name: `${field}=${shown(v)}`, path: right.fullUrlPath, body: {...body, [field]: v}});
    }
    report.operations++;
    if (o.baseOnly) tries.length = 0;
    let bad = 0, silent = 0;
    const record: OddOperation = {operation: op.key, right: base.status, tries: 0, answers: {}};
    report.tried.push(record);
    for (const t of tries) {
      if (report.requests >= o.maxRequests || Date.now() >= o.until) { report.notReached.push(op.key); break; }
      const r = await send(op, t.path, t.body, made?.headers);
      record.tries++;
      record.answers[r.status] = (record.answers[r.status] ?? 0) + 1;
      if (r.status === 0 || r.status === 429) { silent++; continue; }
      if (r.status < 500) continue;
      const again = await send(op, t.path, t.body, made?.headers);
      if (again.status < 500) continue;
      // The first failure of a write: do right values fail too when they come a second time? Then the odd value is not the cause.
      if (!bad && op.method !== 'GET' && base.status < 300) {
        const repeat = await send(op, right.fullUrlPath, body, made?.headers);
        if (repeat.status >= 500) {
          bad++;
          report.findings.push({operation: op.key, signature: 'the same right values a second time', status: repeat.status, requestId: repeat.headers['x-request-id']});
          break;
        }
      }
      bad++;
      report.findings.push({operation: op.key, signature: t.name, status: again.status, requestId: again.headers['x-request-id']});
    }
    if (silent > tries.length / 2) report.noAnswer.push(op.key);
    // Refused each time, whatever was sent: the values were never looked at.
    else if (!bad && [base.status, ...Object.keys(record.answers).map(Number)].every(s => s === 401 || s === 403)) report.refused.push(op.key);
    else if (!bad && tries.length && report.notReached.at(-1) !== op.key) report.clean.push(op.key);
  }
  return report;
}
const MAX_RENEWALS = 10, MAX_CORRECTIONS = 4;
const VERSION = /^(?:expected_?)?(?:version|revision)$/i;
/** The version number of the record an address answered with; APIs ask for it to refuse a change made on old data. */
function findVersion(json: any): number | undefined {
  const record = json?.data ?? json;
  const found = record && typeof record === 'object' && !Array.isArray(record) ? Object.entries(record).find(([k, v]) => VERSION.test(k) && Number.isInteger(v)) : undefined;
  return found?.[1] as number | undefined;
}
const versionFor = (path: string, versions: Map<string, number>) =>
  [...versions].filter(([p]) => path === p || path.startsWith(p + '/')).sort((a, b) => b[0].length - a[0].length)[0]?.[1];

/** Likely right values for a field, by its name and by what is there now. The first is tried first. */
function likelyValues(name: string, now: unknown): unknown[] {
  const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString();
  // Many checks refuse the reserved ending .test that the first body uses; example.com is reserved too, but accepted.
  if (/email/i.test(name)) return ['ta-probe@example.com', 'ta.probe@example.org'];
  if (/phone|mobile/i.test(name)) return ['+9779801234567', '9801234567'];
  if (/country/i.test(name)) return ['NP', 'Nepal'];
  if (/currency/i.test(name)) return ['NPR', 'USD'];
  if (/time_?zone/i.test(name)) return ['UTC', 'Asia/Kathmandu'];
  if (/birth/i.test(name)) return ['1990-01-15'];
  if (/_at$|At$/.test(name)) return [day(30), day(-30)];
  if (/^(?:period|month)$|_month$/i.test(name)) return [day(30).slice(0, 7), '2027'];
  if (/date|_on$|expir|deadline/i.test(name)) return [day(30).slice(0, 10), day(30), day(-30).slice(0, 10)];
  if (/pin$|otp|code$/i.test(name) && typeof now === 'string') return ['482913', '4829', 'TA-482913'];
  if (/password/i.test(name)) return ['Ta-Probe-4829-x!'];
  if (/slug/i.test(name)) return ['ta-probe-entry'];
  if (/number$|_no$/i.test(name) && typeof now === 'string') return ['123456789', '1234567890123'];
  if (typeof now === 'number') return [100, 1000, 100_000];
  return typeof now === 'string' ? ['A sample entry for a test run', 'ta-probe-entry', '123456789'] : [];
}
/** The body with another likely value in each field the refusal names (`loc` of FastAPI, also inside an own error format). */
export function correctBody(body: unknown, refusal: any, round: number, version?: number): unknown {
  if (!body || typeof body !== 'object') return body;
  const copy: any = structuredClone(body);
  const errors = [refusal?.detail, refusal?.error?.details?.errors, refusal?.errors].find(Array.isArray) ?? [];
  for (const {loc} of errors.filter((e: any) => Array.isArray(e?.loc))) {
    const path = loc.slice(loc[0] === 'body' ? 1 : 0), name = path.at(-1);
    const parent = path.slice(0, -1).reduce((at: any, k: any) => at && typeof at === 'object' && Object.hasOwn(at, k) ? at[k] : undefined, copy);
    if (!parent || typeof parent !== 'object' || typeof name !== 'string') continue;
    const choices = likelyValues(name, parent[name] ?? '');
    if (choices[round] !== undefined) Object.defineProperty(parent, name, {value: choices[round], enumerable: true, configurable: true, writable: true});
  }
  if (version !== undefined) for (const k of Object.keys(copy)) if (VERSION.test(k)) copy[k] = version;
  return copy;
}
/** Reads, then writes, then what removes data, then what ends sessions or changes how this person signs in. */
const ENDS_SESSION = /logout|sign-?out|password|\/(?:auth|me)\/?$/i;
const rank = (op: CatalogOperation) => (op.method === 'GET' ? 0 : ENDS_SESSION.test(op.fullPath) ? 6 : isDestructiveOperation(op.method, op.fullPath) ? 4 : 2) + (op.params.length ? 1 : 0);
/** Headers the description requires. A key that marks a repeat is new for each request, or the second one is only a repeat. */
function requiredHeaders(op: CatalogOperation): Record<string, string> {
  return Object.fromEntries(op.parameters.map(x => deref(x, op.spec)).filter(x => x?.in === 'header' && (x.required || /idempotency/i.test(x.name)) && !/^authorization$/i.test(x.name))
    .map(x => [String(x.name).toLowerCase(), /idempotency|request-id/i.test(x.name) ? `ta-odd-${crypto.randomUUID()}` : 'ta-probe']));
}
/** `/settlements/{batch_id}`: the list calls the record a settlement, the address a batch. The id its own list gave comes first. */
function withListedIds(op: CatalogOperation, right: ReturnType<typeof substitutePathParams>, seeds: SeedBag) {
  const parts = op.fullPath.split('/');
  const resolvedPath = right.resolvedPath.split('/').map((value, i) => {
    const real = /^\{\w+_id\}$/.test(parts[i]) && parts[i - 1] && !parts[i - 1].startsWith('{') ? seeds.get([`${singularize(parts[i - 1])}_id`], undefined, false) : undefined;
    return real === undefined ? value : encodeURIComponent(real);
  }).join('/');
  return {...right, resolvedPath, fullUrlPath: right.queryString ? `${resolvedPath}?${right.queryString}` : resolvedPath};
}
/** Made-up ids in a body lead only to "not found". Where the lists gave a real id for the same name, use it. */
export function withRealIds(value: unknown, seeds: SeedBag, name = ''): unknown {
  if (Array.isArray(value)) return value.map(v => withRealIds(v, seeds, singularize(name)));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, withRealIds(v, seeds, k)]));
  if (!/(?:^|_)(?:id|uuid|slug)$|(?:Id|Uuid|Slug)$/.test(name)) return value;
  const real = seeds.get([name], typeof value === 'number' ? 'int' : 'string', false);
  return real === undefined ? value : typeof value === 'number' ? Number(real) : real;
}
function typeOf(schema: any, spec: any): string | undefined {
  const s = deref(schema, spec);
  const own = Array.isArray(s?.type) ? s.type.find((t: string) => t !== 'null') : s?.type;
  return own ?? [...s?.anyOf ?? [], ...s?.oneOf ?? [], ...s?.allOf ?? []].map((x: any) => typeOf(x, spec)).find(t => t && t !== 'null');
}
