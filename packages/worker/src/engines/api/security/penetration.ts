import {tokens, initialLiveOperations, tryRequest} from '../common.ts';
import {SeedBag, deref, extractCatalogOperations, harvestSeedsFromResponse, isDestructiveOperation, substitutePathParams, synthesizeRequestBody, type CatalogOperation} from '../coverage.ts';
import {pageBrowser} from '../scenario.ts';
import {withRealIds} from '../odd-values.ts';
import {fill, isHtml, noSession, openSession, patient, probeAt, refused, succeeded, type Answer, type Setup, type SuiteResult} from './context.ts';

const TAG = 'ta-probe-tag', EVIL = 'https://evil.testingagent.invalid/';
/** One text for three questions: does a quote reach the database, does a template work it out, does a page show it as code. */
export const COMBINED = `ta'"<${TAG}>{{7*191}}\${7*191}`;
const SQL_ERROR = /syntax error at or near|unterminated quoted string|SQLSTATE\[?|psycopg2?\.|asyncpg\.|sqlalche\.me|You have an error in your SQL syntax|ORA-\d{5}|SQLITE_ERROR|sqlite3\.OperationalError|near "[^"]*": syntax error|Unclosed quotation mark/i;
const PASSWD = /root:[^:\n]*:0:0:/;
const TRAVERSAL = '../../../../../../../../etc/passwd';
const FILE_NAME = /file|path|name|template|document|page|dir|folder|key|download/i, ADDRESS_NAME = /url|uri|next|redirect|return|callback|continue|dest|target/i;

/** What an answer to the combined text gives away. `{{7*191}}` is 1337; the text itself never contains that number. */
export function gaveAway(r: Pick<Answer, 'status' | 'headers' | 'text'>): {cls: string; severity: 'P1' | 'P2'; title: string}[] {
  return [
    ...(SQL_ERROR.test(r.text) ? [{cls: 'sql-injection', severity: 'P1' as const, title: 'a quote reaches the database as code (its error message came back)'}] : []),
    ...(/ta-probe-tag(>|&gt;|&#62;|\\u003e)[^]{0,20}1337/i.test(r.text) ? [{cls: 'template-injection', severity: 'P1' as const, title: 'the server works out a formula that a visitor typed'}] : []),
    ...(isHtml(r) && r.text.includes(`<${TAG}>`) ? [{cls: 'reflected-script', severity: 'P1' as const, title: 'text from the address becomes code of the page'}] : []),
  ];
}

/**
 * Whether two answers that differ only in an always-true and an always-false condition show that the database read them.
 * An ordinary search treats both as text, finds the same (usually nothing) and answers alike.
 */
export const conditionDecides = (plain: Answer, yes: Answer, no: Answer) =>
  [plain, yes, no].every(r => r.status === 200) && size(yes) > size(no) + 40 && Math.abs(size(no) - size(plain)) <= 40;
/** The length without the tried text, which an answer may repeat. */
const size = (r: Answer) => r.text.replaceAll(/ta-none[^"<&]*/g, '').length;

type Place = {op: CatalogOperation; name: string; where: 'query' | 'path'};

export async function penetrationSuite(s: Setup): Promise<SuiteResult> {
  const p = s.security.penetration, skip = p.excludePathRegex ? new RegExp(p.excludePathRegex) : undefined;
  const {spec} = await initialLiveOperations(s.client, s.target.schemaPath, {undeclaredSecurity: s.target.undeclaredSecurity});
  const ops = extractCatalogOperations(spec, {undeclaredSecurity: s.target.undeclaredSecurity}).filter(o => !skip?.test(o.fullPath));
  const admin = (path: string) => (s.target.adminPathPrefixes ?? []).some((a: string) => path.startsWith(a));
  const {tokens: sessions, missing} = await tokens(s.job, s.client, p.roles), calm = patient(s);
  const people = p.roles.filter(r => sessions[r]), allowed = new Map<string, string>(), key = (op: CatalogOperation) => `${op.method} ${op.fullPath}`;
  const roleFor = (op: CatalogOperation) => op.public ? undefined : allowed.get(key(op)) ?? (admin(op.fullPath) && sessions.admin ? 'admin' : people[0]);
  const ask = (op: CatalogOperation, path: string, body?: unknown, timeoutMs?: number) => {
    const role = roleFor(op);
    return calm.ask(op.method, path, {token: role && sessions[role], identity: role ?? 'visitor', body, timeoutMs});
  };
  /** The first request of an operation finds the account that may use it. Without one, the usual account stays. */
  const askAsSomebody = async (op: CatalogOperation, path: string, body?: unknown) => {
    const first = await ask(op, path, body), usual = roleFor(op);
    if (op.public || ![401, 403].includes(first.status)) return first;
    for (const role of people.filter(r => r !== usual)) {
      allowed.set(key(op), role);
      const r = await ask(op, path, body);
      if (![401, 403].includes(r.status)) return r;
    }
    allowed.delete(key(op));
    return first;
  };
  const rows: Record<string, unknown>[] = [], seeds = new SeedBag(), noAnswer: string[] = [];
  const until = Date.now() + 18 * 60_000;
  let reached = 0, tried = 0, cut = 0;

  // Reads: every value of the address, one at a time.
  const reads = ops.filter(o => o.method === 'GET').sort((a, b) => a.params.length - b.params.length);
  for (const op of reads) {
    const at = `GET ${op.fullPath}`;
    if (Date.now() > until) { cut++; continue; }
    const plain = await askAsSomebody(op, substitutePathParams(op, seeds, false).fullUrlPath);
    if (succeeded(plain.status)) harvestSeedsFromResponse(op.fullPath, plain.json, seeds);
    if (plain.stream) continue;
    const params = op.parameters.map(x => deref(x, op.spec)).filter(x => x?.name && ['query', 'path'].includes(x.in));
    const places: Place[] = params.map(x => ({op, name: x.name, where: x.in}));
    const hits = new Set<string>();
    let past = 0;
    for (const place of places) {
      const url = (value: string) => withValue(op, seeds, place, value);
      const hit = (cls: string, severity: 'P1' | 'P2' | 'P3', title: string) => { hits.add(cls); rows.push({operation: at, value: place.name, found: cls}); s.fail(probeAt(at, cls), severity, place.name, `${place.name}: ${title}`); };
      const first = await ask(op, url(COMBINED));
      tried++;
      if (first.status === 0 || first.status === 429) { noAnswer.push(`${at} ${place.name}`); continue; }
      for (const g of gaveAway(first)) hit(g.cls, g.severity, g.title);
      // A value the input check refuses never reaches the code behind it.
      if ([400, 401, 403, 422].includes(first.status)) continue;
      reached++;
      past++;
      if (!hits.has('sql-injection')) {
        const ask3 = async () => [await ask(op, url('ta-none')), await ask(op, url(`ta-none' OR '1'='1' -- `)), await ask(op, url(`ta-none' AND '1'='2' -- `))] as const;
        if (conditionDecides(...await ask3()) && conditionDecides(...await ask3())) hit('sql-injection', 'P1', 'a condition typed into the address decides what the database returns');
        else {
          // The database is asked to wait once, for three seconds; nothing is read or changed.
          const wait = (seconds: number) => ask(op, url(`ta-none' OR (SELECT 1 FROM pg_sleep(${seconds})) IS NOT NULL -- `), undefined, 15_000);
          if ((await wait(3)).ms >= 2900 && (await wait(0)).ms < 1500 && (await wait(3)).ms >= 2900) hit('sql-injection', 'P1', 'the database waits as long as the address tells it to');
        }
      }
      if (FILE_NAME.test(place.name) && PASSWD.test((await ask(op, url(TRAVERSAL))).text)) hit('path-traversal', 'P1', 'a file of the server can be read');
      if (ADDRESS_NAME.test(place.name)) {
        const r = await ask(op, url(EVIL));
        if (r.status >= 300 && r.status < 400 && (r.headers.location ?? '').startsWith(EVIL)) hit('open-redirect', 'P2', 'the address sends a visitor to any other website');
      }
    }
    if (past) for (const cls of ['sql-injection', 'template-injection', 'reflected-script']) if (!hits.has(cls)) s.pass(probeAt(at, cls));
  }

  // Writes: the combined text in every free text field at once, one request for each operation.
  let writes = 0, writesReached = 0;
  for (const op of ops.filter(o => ['POST', 'PUT', 'PATCH'].includes(o.method) && !isDestructiveOperation(o.method, o.fullPath) && !/\/auth\/|password|\/pin\b/i.test(o.fullPath))) {
    if (Date.now() > until) { cut++; continue; }
    const made = synthesizeRequestBody(op, false)?.body;
    if (!made || typeof made !== 'object') continue;
    const at = `${op.method} ${op.fullPath}`, r = await askAsSomebody(op, substitutePathParams(op, seeds, false).fullUrlPath, withText(withRealIds(made, seeds)));
    writes++;
    if (r.status === 0 || r.status === 429) { noAnswer.push(at); continue; }
    const found = gaveAway(r);
    for (const g of found) { rows.push({operation: at, value: 'body', found: g.cls}); s.fail(probeAt(at, g.cls), g.severity, 'body', `Text in the request: ${g.title}`); }
    if (![400, 401, 403, 422].includes(r.status)) { writesReached++; if (!found.length) s.pass(probeAt(at, 'sql-injection')); }
  }

  for (const page of p.pages) {
    const at = page.split('?')[0]!.replace('{{payload}}', '{value}'), name = /([^?&=/]+)=\{\{payload\}\}/.exec(page)?.[1] ?? 'address';
    const r = await tryRequest(s.client, 'GET', page.replace('{{payload}}', encodeURIComponent(COMBINED)), {headers: {accept: 'text/html'}});
    const cls = probeAt(at, 'reflected-script'), found = gaveAway(r);
    if (!r.status || r.status === 429 || !isHtml(r)) s.block(cls, `The page ${at} did not answer with a page (HTTP ${r.status})`);
    else if (!found.some(g => g.cls === 'reflected-script')) s.pass(cls);
    for (const g of found) s.fail(probeAt(at, g.cls), g.severity, name, `${name}: ${g.title}`);
  }

  await foreignRequest(s, rows);
  const shots = await storedText(s, rows);
  const about = `Penetration: ${tried} address values in ${reads.length} reads (${reached} got past the input check), ${writes} writes (${writesReached})`;
  return {report: {found: rows, addressValues: tried, reached, writes, writesReached, noAnswer, unanswered: calm.state.unanswered, notTriedForTime: cut, missingAccounts: missing}, summary: about, evidence: shots,
    blocked: cut ? `The time ended with ${cut} operations left` : noSession(s, p.roles, sessions, ops) ?? calm.gap()};
}

/** The request address with one value replaced and everything else as it should be. */
function withValue(op: CatalogOperation, seeds: SeedBag, place: Place, value: string) {
  if (place.where === 'path') return substitutePathParams({...op, fullPath: op.fullPath.replace(`{${place.name}}`, encodeURIComponent(value))}, seeds, false).fullUrlPath;
  const [path, query] = substitutePathParams(op, seeds, false).fullUrlPath.split('?') as [string, string?], q = new URLSearchParams(query ?? '');
  q.set(place.name, value);
  return `${path}?${q}`;
}
const KEEPS_ITS_FORM = /(^|_)(id|ids|email|phone|date|at|url|uuid|slug|code|currency|status|type|kind|version|hash|password|pin|token|country|locale|language)$/i;
/** The combined text in every field that takes free text. */
export function withText(value: unknown, name = ''): unknown {
  if (Array.isArray(value)) return value.map(v => withText(v, name));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, withText(v, k)]));
  return typeof value === 'string' && !KEEPS_ITS_FORM.test(name) ? COMBINED : value;
}

/** Another website sends a request while the person is signed in: the browser adds cookies by itself, nothing else. */
async function foreignRequest(s: Setup, rows: Record<string, unknown>[]) {
  const c = s.security.session;
  if (!c) return;
  const cls = probeAt(`${c.signOut.method} ${c.signOut.path}`, 'forged-request-accepted'), session = await openSession(s, c.role).catch(e => String((e as Error).message));
  if (typeof session === 'string') return s.block(cls, `Not tried: ${session}`);
  const sent = session.cookies.filter(k => !/;\s*samesite=(lax|strict)/i.test(k)).map(k => k.split(';')[0]!).join('; ');
  if (!sent) return s.pass(cls); // Nothing a browser would send along by itself.
  const r = await tryRequest(s.client, c.signOut.method, c.signOut.path, {body: 'a=1', headers: {cookie: sent, origin: EVIL.slice(0, -1), referer: EVIL, 'content-type': 'application/x-www-form-urlencoded'}});
  rows.push({operation: cls.location, value: 'cookies only', status: r.status});
  if (succeeded(r.status)) s.fail(cls, 'P2', 'cookie', 'Another website can act for a signed-in visitor: the request needs only cookies');
  else if (refused(r.status)) s.pass(cls);
  else s.block(cls, `No answer that says it (HTTP ${r.status})`);
}

/** The start of the text as a person reads it when the page treats it as text. */
const AS_TEXT = '<img src=x';

/** Text of one person on the page of another: its picture fails to load, and what then runs writes a word on the page. */
async function storedText(s: Setup, rows: Record<string, unknown>[]): Promise<string[]> {
  const list = s.security.penetration.stored;
  if (!list.length) return [];
  // The other checks take long enough for a session to end, so everybody signs in again.
  const people = [...new Set(list.flatMap(x => [x.role, ...[...x.before, ...x.after].map(b => b.role)]))].filter((r): r is string => !!r);
  const {tokens: sessions} = await tokens(s.job, s.client, people), calm = patient(s);
  const browser = pageBrowser(s.job, s, [...new Set(list.flatMap(x => x.viewer ?? []))], s.signal);
  type Step = (typeof list)[number]['before'][number];
  const send = async (step: Step | (typeof list)[number]['store'], role: string | undefined, values: Record<string, string>) => {
    if (role && !sessions[role]) throw Error(`no session for ${role}`);
    const r = await calm.ask(step.method, fill(step.path, values), {token: role && sessions[role], identity: role ?? 'visitor', body: step.body && fill(step.body, values), headers: fill(step.headers ?? {}, values)});
    if (succeeded(r.status)) for (const [name, at] of Object.entries(step.keep)) {
      const value = at.split('.').reduce((v: any, k) => v?.[k], r.json);
      if (value === undefined || value === null) throw Error(`${step.method} ${step.path} answered without ${at}`);
      values[name] = String(value);
    }
    return r;
  };
  const chain = async (steps: Step[], values: Record<string, string>) => {
    for (const step of steps) {
      const r = await send(step, step.role, values);
      if (!succeeded(r.status)) throw Error(`${step.method} ${step.path} answered HTTP ${r.status}`);
    }
  };
  try {
    for (const [i, x] of list.entries()) {
      const run = `ta${crypto.randomUUID().slice(0, 6)}`, cls = probeAt(x.page.replaceAll(/\{\{\w+\}\}/g, '{value}'), 'stored-script');
      const payload = `${run}<img src=x onerror="document.body.prepend('RAN'+'${run}')">`;
      const values: Record<string, string> = {run, payload};
      try {
        await chain(x.before, values);
        const kept = await send(x.store, x.role, values);
        if (!succeeded(kept.status)) {
          rows.push({operation: x.name, stored: kept.status});
          // Refusing such a text is a good answer too, as long as an ordinary text is taken.
          const plain = await send(x.store, x.role, {...values, payload: run, run: run + 'b'});
          if (refused(kept.status) && succeeded(plain.status)) s.pass(cls);
          else s.block(cls, `${x.name}: the text was not stored (HTTP ${kept.status}, an ordinary text ${plain.status})`);
          continue;
        }
        values.id ??= String(kept.json?.data?.id ?? kept.json?.id ?? '');
        await chain(x.after, values);
      } catch (e) {
        rows.push({operation: x.name, problem: (e as Error).message});
        s.block(cls, `${x.name}: ${(e as Error).message}`);
        continue;
      }
      const page = fill(x.page, values), look = {role: x.viewer, viewport: 'web-desktop' as const};
      const open = (shot: string) => browser.page({...look, do: [{open: page}, ...fill(x.do, values), {see: run, within: 15}]}, shot)
        .catch(e => ({problem: {check: 'browser', text: String(e.message)}, answer: undefined}));
      // A page that sometimes stays empty says nothing about the text, so it gets a second load. The report says when it needed one.
      let seen = await open(`stored-${i + 1}`), loads = 1;
      if (seen.problem) { seen = await open(`stored-${i + 1}-again`); loads = 2; }
      const text = seen.answer?.text ?? '', ran = text.includes('RAN' + run), asText = text.includes(run + AS_TEXT);
      // The text is there, its tag is not to be read, and nothing ran: is the tag an element of the page now? A security policy can stop its code only.
      const element = !seen.problem && !ran && !asText && !(await browser.page({...look, do: [{read: 'picture', of: {css: 'img[src="x"]'}}]}, `stored-${i + 1}-element`).catch(() => ({problem: true}))).problem;
      rows.push({operation: x.name, page, loads, shown: !seen.problem, asText, element, ran});
      if (ran) s.fail(cls, 'P1', x.name, `${x.name}: text that one person writes runs as code in the browser of another`);
      else if (element) s.fail(cls, 'P2', x.name, `${x.name}: text that one person writes becomes part of the page of another; its code was stopped`);
      else if (seen.problem) s.block(cls, `${x.name}: the text was not seen on ${page} (${seen.problem.text})`);
      else s.pass(cls);
    }
  } finally { await browser.close(); }
  return browser.shots;
}
