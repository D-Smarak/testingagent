// Browser windows for the `page` steps of scenarios (engines/api/scenario.ts). One window per person, open for the whole
// scenario. Runs inside pages-child.ts; the unit tests use it directly.
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {chromium, type Browser, type BrowserContext, type Locator, type Page, type Request, type Response} from 'playwright';
import {WEB_VIEWPORTS} from '../../../../contracts/src/device-profiles.ts';
import type {FormField} from '../../../../contracts/src/derived-tests.ts';
import type {PageAction, PageLocator, PageStep} from '../../../../contracts/src/scenario-steps.ts';
import {pathTemplate, RUN_HEADER, traceparent} from '../../shared/correlation.ts';
import {redactText} from '../../shared/redact.ts';
import {egressArgs, httpOrigin, isSelfBlockedMessage, onRedirect} from './egress.ts';
import {findTextLeaks} from './page-oracles.ts';

export type PagesSpec = {
  jobId: string; origin: string; basePath: string; firstPartyOrigins: string[]; ignoreHTTPSErrors: boolean;
  /** Absolute path of the reviewed sign-in script per role. */
  signIn: Record<string, string>; actionTimeoutMs?: number;
};
/** Something the window noticed by itself. `at` is the page, without ids. */
export type PageNote = {defectClass: string; at: string; signature: string; title: string; severity: 'P1' | 'P2' | 'P3'};
export type PageAnswer = {
  path: string; title: string; text: string; values: Record<string, string>; caught: unknown;
  calls: {method: string; path: string; status: number}[];
};
export type PageResult = {answer: PageAnswer; notes: PageNote[]; viewport: string; problem?: {check: string; text: string}; screenshot?: string};
/** One attempt to send a form: open it, fill it in, press the button, look. `wrong` names the field with a wrong value. */
export type FormTry = {
  role?: string; viewport: PageStep['page']['viewport']; open: PageAction[]; submit: PageLocator; wrong?: string;
  fields: {name: string; at: PageLocator; as: FormField['as']; value: string}[];
  accepted: {see?: string; at?: string; call?: {method: string; path: string}};
};
export type FormAnswer = {
  /** What showed that the form was accepted. */
  accepted?: string;
  /** What a person reads about the refusal. */
  reason?: string;
  disabled: boolean;
  /** The field did not take the value: a number field and letters, or more characters than it holds. */
  impossible: boolean;
  /** Fields that no longer hold what was typed. Passwords do not count. */
  lost: string[];
  screenshot?: string;
};
/** One action while the connection fails; see `network` in contracts/api-faults.ts. */
export type WeakTry = {
  role?: string; viewport: PageStep['page']['viewport']; open: PageAction[]; press: PageLocator; again?: PageLocator; call: {method: string; path: string};
  /** `lost-refresh`: the answer is lost and the user opens the page again; `remembers` says what it must show then. */
  condition: 'offline' | 'lost-answer' | 'lost-refresh'; remembers?: string[]; seconds: number;
};
export type WeakAnswer = {
  at: string;
  /** The page did not let the user press the button without a connection. */
  unusable: boolean;
  /** New text after the press: about the problem, a claim of success, "please wait", and anything else. */
  told?: string; claimed?: string; busy?: string; other?: string;
  /** Fields that no longer hold what was typed. */
  lost: string[];
  /** Status of the page's request whose answer was thrown away. */
  hidden?: number;
  /** After the connection was back: whether a button was there to go on, and what the server then answered. */
  retry?: {pressed: boolean; status?: number};
  remembered?: boolean;
  screenshot?: string;
};
type Window = {
  context: BrowserContext; page: Page; viewport: string; pending: Set<Request>; last: number;
  calls: {method: string; path: string; status: number; write: boolean; response: Response}[];
  console: {text: string; url: string}[]; errors: string[]; blocked: Set<string>;
};
class NotSeen extends Error {
  constructor(readonly check: string, message: string) { super(message); }
}

const flat = (s: string) => s.replace(/\s+/g, ' ').trim();
const samePath = (pattern: string, path: string) =>
  new RegExp('^' + pattern.split('*').map(p => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]+') + '/?$').test(path);
const nameOf = (l: PageLocator) => l.role ? `${l.role}${l.name ? ` "${l.name}"` : ''}` : l.label ? `field "${l.label}"` : l.text ? `text "${l.text}"` : l.placeholder ? `field "${l.placeholder}"` : l.css!;
const SUCCESS = /\b(added|saved|sent|success(ful(ly)?)?|created|updated|deleted|removed|placed|confirmed|completed|paid|done)\b/i;
const REFUSED = /\b(not|no|never|error|fail(ed|ure)?|wrong|invalid|again|sorry|cannot|unable)\b|n['’]t\b/i;
const BUSY = /^(\S+ ){0,4}\S*(ing|wait)\b[^.!?]{0,30}(…|\.\.\.)$|\bplease wait\b|^(loading|saving|sending|processing|submitting|working)\b[ .…]*$/i;
const PROBLEM = /\b(offline|connect(ion|ed)?|internet|network|try again|retry|reach|unfinished|pending|unknown|not (yet )?(sure|confirmed)|went wrong)\b/i;
/** Sorts the lines that are new on a page after an action that got no answer. */
export function sortLines(lines: string[]): Pick<WeakAnswer, 'told' | 'claimed' | 'busy' | 'other'> {
  const busy = lines.find(l => BUSY.test(l)), rest = lines.filter(l => !BUSY.test(l));
  const told = rest.find(l => PROBLEM.test(l) || REFUSED.test(l)), claimed = rest.find(l => claimsSuccess(l) && !PROBLEM.test(l));
  return {told, claimed, busy, other: rest.find(l => l !== told && l !== claimed)};
}
/** A message that claims success. A refusal that names the action ("could not be saved") does not. */
export const claimsSuccess = (message: string) => SUCCESS.test(message) && !REFUSED.test(message);

export class Pages {
  private browser?: Browser;
  private windows = new Map<string, Window>();
  private readonly origin: string;
  private readonly base: string;
  private readonly allowed: Set<string>;
  constructor(private readonly spec: PagesSpec, private readonly credentials: Record<string, Record<string, string>> = {}) {
    this.origin = new URL(spec.origin).origin;
    this.base = spec.basePath.replace(/\/$/, '');
    this.allowed = new Set([this.origin, ...spec.firstPartyOrigins.map(o => new URL(o).origin)]);
  }
  private url = (route: string) => {
    const u = new URL(this.origin + this.base + route);
    if (u.origin !== this.origin) throw Error('A page step stays on the web app');
    return u.href;
  };
  private pathOf(u: string) {
    const p = URL.canParse(u) ? new URL(u).pathname : '/';
    return p.startsWith(this.base) ? p.slice(this.base.length) || '/' : p;
  }

  private async open(viewport: string): Promise<Window> {
    this.browser ??= await chromium.launch({headless: true, args: egressArgs(this.origin, [...this.allowed]), executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined});
    const vp = WEB_VIEWPORTS.find(v => v.id === viewport)!;
    const context = await this.browser.newContext({viewport: {width: vp.w, height: vp.h}, isMobile: vp.mobile, hasTouch: vp.mobile, ignoreHTTPSErrors: this.spec.ignoreHTTPSErrors, serviceWorkers: 'block'});
    await context.addInitScript({content: 'globalThis.__name = globalThis.__name || ((f) => f);'});
    await context.route('**/*', async route => {
      const target = new URL(route.request().url());
      if (target.origin === this.origin) return route.continue({headers: {...route.request().headers(), [RUN_HEADER.toLowerCase()]: this.spec.jobId, traceparent: traceparent(this.spec.jobId)}});
      if (['data:', 'blob:'].includes(target.protocol) || this.allowed.has(target.origin)) return route.continue();
      w.blocked.add(target.href);
      return route.abort('blockedbyclient');
    });
    const page = await context.newPage();
    const w: Window = {context, page, viewport, pending: new Set(), last: Date.now(), calls: [], console: [], errors: [], blocked: new Set()};
    const ended = (r: Request) => void (w.pending.delete(r) && (w.last = Date.now()));
    page.on('request', r => (w.pending.add(r), w.last = Date.now()));
    page.on('requestfinished', ended).on('requestfailed', ended);
    page.on('framenavigated', f => f === page.mainFrame() && (w.pending.clear(), w.last = Date.now()));
    page.on('response', r => {
      // A live event stream never ends; it does not keep the page busy.
      if (/^text\/event-stream\b/i.test(r.headers()['content-type'] ?? '')) ended(r.request());
      const kind = r.request().resourceType();
      if (!this.allowed.has(new URL(r.url()).origin) || !['document', 'xhr', 'fetch'].includes(kind) || r.request().method() === 'OPTIONS') return;
      w.calls.push({method: r.request().method(), path: new URL(r.url()).pathname, status: r.status(), write: kind !== 'document' && r.request().method() !== 'GET', response: r});
    });
    page.on('websocket', ws => { if (!this.allowed.has(httpOrigin(ws.url()))) w.blocked.add(ws.url()); });
    page.on('console', m => m.type() === 'error' && w.console.push({text: m.text(), url: m.location().url}));
    page.on('pageerror', e => w.errors.push(redactText(e.message).slice(0, 400)));
    page.on('dialog', d => void d.accept());
    await onRedirect(page, next => { if (!this.allowed.has(next.origin)) w.blocked.add(next.href); });
    return w;
  }

  /** Waits until the window has had no open request for a moment. A page that never rests is judged as it is then. */
  private async quiet(w: Window, limitMs = 10_000) {
    for (const end = Date.now() + limitMs; Date.now() < end && (w.pending.size || Date.now() - w.last < 400);) await delay(80);
  }
  private find(w: Window, l: PageLocator): Locator {
    let scope: Page | Locator = w.page;
    if (l.inside) scope = w.page.locator(l.inside).filter(l.insideText ? {hasText: l.insideText} : {}).first();
    const o = {exact: l.exact};
    const all = l.role ? scope.getByRole(l.role, {name: l.name, ...o}) : l.label ? scope.getByLabel(l.label, o) : l.text ? scope.getByText(l.text, o)
      : l.placeholder ? scope.getByPlaceholder(l.placeholder, o) : scope.locator(l.css!);
    return l.nth === undefined ? all.filter({visible: true}).first() : all.nth(l.nth);
  }
  private text = async (w: Window, inside?: string) => flat(await (inside ? w.page.locator(inside).first() : w.page.locator('body')).innerText({timeout: 2000}).catch(() => ''));
  private async until(seconds: number, done: () => Promise<boolean>) {
    for (const end = Date.now() + seconds * 1000; ;) {
      if (await done()) return true;
      if (Date.now() >= end) return false;
      await delay(150);
    }
  }
  /** Status messages, the way a screen reader gets them. */
  private messages = (w: Window) => w.page.locator('[role=status],[role=alert],[aria-live=polite],[aria-live=assertive]').allInnerTexts().then(t => t.map(flat).filter(Boolean)).catch(() => [] as string[]);

  private async act(w: Window, a: PageAction, values: Record<string, string>, notes: PageNote[]) {
    const timeout = this.spec.actionTimeoutMs ?? 15_000;
    /** The control must be there and usable; Playwright waits for both. */
    const use = async (l: PageLocator, what: string, go: (x: Locator) => Promise<unknown>) => {
      try {
        await go(this.find(w, l));
      } catch (e) {
        const there = await this.find(w, l).count().catch(() => 0);
        throw new NotSeen(`${what} ${nameOf(l)}`, `Cannot ${what} ${nameOf(l)} on ${this.pathOf(w.page.url())}: ${there ? redactText((e as Error).message.split('\n')[0]).slice(0, 120) : 'it is not there'}`);
      }
    };
    /** Does something and compares what the page then says with what the server answered. */
    const claimed = async (go: () => Promise<unknown>) => {
      const before = await this.messages(w), from = w.calls.length, at = pathTemplate(this.pathOf(w.page.url()));
      await go();
      await delay(100);
      await this.quiet(w);
      const refused = w.calls.slice(from).filter(c => c.write && c.status >= 400), writes = w.calls.slice(from).filter(c => c.write);
      if (!refused.length || refused.length !== writes.length) return;
      const claim = (await this.messages(w)).find(m => !before.includes(m) && claimsSuccess(m));
      if (claim) notes.push({defectClass: 'false-success-message', at, severity: 'P1', signature: redactText(claim).slice(0, 200),
        title: `${at} says "${redactText(claim).slice(0, 80)}" although ${refused[0].method} ${pathTemplate(refused[0].path)} answered ${refused[0].status}`});
    };
    if ('open' in a) {
      const place = pathTemplate(this.pathOf(this.url(a.open)));
      let r: Response | null;
      try {
        r = await w.page.goto(this.url(a.open), {waitUntil: 'load', timeout: 25_000});
      } catch (e) {
        throw new NotSeen(`open ${place}`, `${place} did not open: ${redactText((e as Error).message.split('\n')[0]).slice(0, 160)}`);
      }
      await this.quiet(w);
      const status = r?.status() ?? 200;
      if (a.status ? status !== a.status : status >= 400) throw new NotSeen(`open ${place}`, `${place} answered ${status}`);
    } else if ('click' in a) await claimed(() => use(a.click, 'click', x => x.click({timeout})));
    else if ('fill' in a) await use(a.fill, 'fill', x => x.fill(a.with, {timeout}));
    else if ('choose' in a) await use(a.choose, 'choose from', x => x.selectOption({label: a.option}, {timeout}));
    else if ('tick' in a) await use(a.tick, 'tick', x => x.check({timeout}));
    else if ('press' in a) await claimed(() => w.page.keyboard.press(a.press));
    else if ('reload' in a) (await w.page.reload({waitUntil: 'load', timeout: 25_000}), await this.quiet(w));
    else if ('back' in a) (await w.page.goBack({waitUntil: 'load', timeout: 25_000}), await this.quiet(w));
    else if ('see' in a) {
      if (!await this.until(a.within, async () => (await this.text(w, a.inside)).includes(flat(a.see)))) throw new NotSeen(`see "${a.see}"`, `${this.pathOf(w.page.url())} does not show "${a.see}"`);
    } else if ('notSee' in a) {
      await this.quiet(w);
      if (!await this.until(a.within, async () => !(await this.text(w, a.inside)).includes(flat(a.notSee)))) throw new NotSeen(`not see "${a.notSee}"`, `${this.pathOf(w.page.url())} still shows "${a.notSee}"`);
    } else if ('at' in a) {
      if (!await this.until(a.within, async () => samePath(a.at, this.pathOf(w.page.url())))) throw new NotSeen(`at ${a.at}`, `The page is ${this.pathOf(w.page.url())}, expected ${a.at}`);
      await this.quiet(w);
    } else await use(a.of, 'read', async x => {
      await x.waitFor({state: 'visible', timeout});
      values[a.read] = flat(await x.inputValue({timeout: 500}).catch(() => x.innerText()));
    });
  }

  /** Errors of the pages since the last look. */
  private async look(w: Window, from: number): Promise<PageNote[]> {
    const at = pathTemplate(this.pathOf(w.page.url())), notes: PageNote[] = [];
    const add = (defectClass: string, severity: PageNote['severity'], signature: string, title: string, place = at) => {
      if (!notes.some(n => n.defectClass === defectClass && n.signature === signature && n.at === place)) notes.push({defectClass, at: place, severity, signature, title});
    };
    for (const c of w.calls.slice(from)) if (c.status >= 500) add('http-5xx', 'P1', `${c.method} ${pathTemplate(c.path)} ${c.status}`, `${c.method} ${pathTemplate(c.path)} returned ${c.status} on ${at}`);
    for (const m of w.errors.splice(0)) add('page-error', 'P1', m, `Uncaught exception on ${at}`);
    for (const m of w.console.splice(0)) if (!isSelfBlockedMessage(m.text, m.url, w.blocked)) add('console-error', 'P3', redactText(m.text).slice(0, 400), `Console error on ${at}`);
    const text = await w.page.locator('body').innerText({timeout: 2000}).catch(() => '');
    for (const leak of findTextLeaks(text)) add('technical-error-shown', 'P2', leak, `Technical error text shown to users on ${at}: "${leak}"`);
    if (/something went wrong|unexpected application error|cannot read propert/i.test(text)) add('error-boundary', 'P1', 'error text visible', `Error screen shown on ${at}`);
    return notes;
  }

  /** Runs one step. A thrown error means that no answer is possible (no browser, no sign-in); `problem` is an answer. */
  async step(step: PageStep['page'], shot?: string): Promise<PageResult> {
    const name = step.window ?? step.role ?? 'visitor', from0 = this.windows.get(name)?.calls.length ?? 0;
    let w = this.windows.get(name);
    if (w && w.viewport !== step.viewport) throw Error(`The window ${name} is already open as ${w.viewport}`);
    if (!w) {
      w = await this.open(step.viewport);
      this.windows.set(name, w);
      if (step.role) {
        const script = this.spec.signIn[step.role], credentials = this.credentials[step.role];
        if (!script || !credentials) throw Error(`No ${script ? 'account' : 'sign-in script'} for ${step.role}`);
        try {
          await (await import(pathToFileURL(script).href)).login(w.page, {url: this.url, credentials});
        } catch (e) {
          // The window is not signed in; the next step must not use it as if it were.
          this.windows.delete(name);
          await w.context.close();
          throw Error(`${step.role} could not sign in: ${redactText((e as Error).message.split('\n')[0]).slice(0, 160)}`);
        }
        await this.quiet(w);
      }
      w.errors.length = w.console.length = 0;
    }
    const from = from0 || w.calls.length, values: Record<string, string> = {}, notes: PageNote[] = [];
    let problem: PageResult['problem'], caught: unknown, seen = from;
    try {
      for (const a of step.do) {
        await this.act(w, a, values, notes);
        // Look before the next action leaves this page.
        notes.push(...await this.look(w, seen));
        seen = w.calls.length;
      }
      const want = step.catch;
      if (want) {
        const hit = () => w!.calls.slice(from).findLast(c => c.method === want.method && samePath(want.path, c.path));
        if (!await this.until(15, async () => !!hit())) throw new NotSeen(`call ${want.method} ${want.path}`, `The page did not call ${want.method} ${want.path}`);
        caught = await hit()!.response.json().catch(() => undefined);
      }
    } catch (e) {
      if (!(e instanceof NotSeen)) throw e;
      problem = {check: e.check, text: e.message};
      notes.push(...await this.look(w, seen));
    }
    let screenshot: string | undefined;
    if (shot) screenshot = await w.page.screenshot({path: shot, fullPage: true, timeout: 10_000}).then(() => shot, () => undefined);
    return {viewport: w.viewport, notes, problem, screenshot, answer: {path: this.pathOf(w.page.url()), title: await w.page.title(), text: (await this.text(w)).slice(0, 20_000), values, caught,
      calls: w.calls.slice(from).map(({method, path, status}) => ({method, path: pathTemplate(path), status}))}};
  }

  /** Tries a form once. An error means that the form could not be used at all, so there is nothing to judge. */
  async form(f: FormTry, shot?: string): Promise<FormAnswer> {
    const opened = await this.step({role: f.role, viewport: f.viewport, do: f.open});
    if (opened.problem) throw Error(opened.problem.text);
    const w = this.windows.get(f.role ?? 'visitor')!, timeout = this.spec.actionTimeoutMs ?? 15_000;
    const lines = async () => (await w.page.locator('body').innerText({timeout: 2000}).catch(() => '')).split('\n').map(flat).filter(l => /\p{L}{2}/u.test(l));
    const before = new Set(await lines()), from = w.calls.length;
    const answer: FormAnswer = {disabled: false, impossible: false, lost: []}, typed = new Map<string, string>();
    for (const x of f.fields) {
      const field = this.find(w, x.at);
      try {
        await field.waitFor({state: 'visible', timeout});
        if (x.as === 'tick') { await field.setChecked(x.value !== '', {timeout}); continue; }
        if (x.as === 'choose') { await (x.value ? field.selectOption({label: x.value}, {timeout}) : field.selectOption({index: 0}, {timeout})); continue; }
        // `fill` goes past maxlength; a person cannot.
        const most = Number(await field.getAttribute('maxlength') ?? NaN), value = most >= 0 ? x.value.slice(0, most) : x.value;
        if (value !== x.value && x.name === f.wrong) return {...answer, impossible: true};
        await field.fill(value, {timeout});
        const got = await field.inputValue();
        // A field may tidy the value up (spaces, capitals); one that drops it did not take it.
        if (x.name === f.wrong && x.value !== '' && got === '') return {...answer, impossible: true};
        if (await field.getAttribute('type') !== 'password') typed.set(x.name, got);
      } catch (e) {
        const why = (e as Error).message.split('\n')[0];
        if (x.name === f.wrong && /Cannot type text|Malformed value/.test(why)) return {...answer, impossible: true};
        throw Error(`Cannot fill in "${x.name}" on ${this.pathOf(w.page.url())}: ${redactText(why).slice(0, 160)}`);
      }
    }
    const wrong = f.fields.find(x => x.name === f.wrong);
    const button = this.find(w, f.submit), start = this.pathOf(w.page.url());
    await button.waitFor({state: 'visible', timeout}).catch(() => { throw Error(`The button ${nameOf(f.submit)} is not on ${start}`); });
    if (wrong) await this.find(w, wrong.at).blur({timeout: 1000}).catch(() => {});
    answer.disabled = !await this.until(wrong ? 1 : 5, () => button.isEnabled());
    if (!answer.disabled) {
      await button.click({timeout});
      await delay(150);
      await this.quiet(w);
    }
    const accepted = async () => {
      const {see, at, call} = f.accepted;
      const hit = call && w.calls.slice(from).find(c => c.method === call.method && samePath(call.path, c.path) && c.status < 400);
      if (hit) return `${hit.method} ${pathTemplate(hit.path)} answered ${hit.status}`;
      if (at && samePath(at, this.pathOf(w.page.url()))) return `the page is now ${at}`;
      return see && !before.has(flat(see)) && (await this.text(w)).includes(flat(see)) ? `the page says "${see}"` : undefined;
    };
    await this.until(wrong ? 1.5 : 15, async () => answer.disabled || !!(answer.accepted = await accepted()));
    if (!answer.accepted) {
      // The server took the right values, only the declared sign is missing: a mistake in the scenario or a missing message, not a refusal.
      const saved = !wrong && w.calls.slice(from).find(c => c.write && c.status < 300);
      if (saved) throw Error(`${saved.method} ${pathTemplate(saved.path)} answered ${saved.status}, but the declared sign of success did not show; check \`accepted\``);
      const native = wrong && !answer.disabled ? await this.find(w, wrong.at).evaluate((el: any) => el.form && !el.form.noValidate && el.validity && !el.validity.valid ? el.validationMessage : '').catch(() => '') : '';
      const fresh = (await lines()).filter(l => !before.has(l));
      answer.reason = redactText(native || fresh.find(l => l.length < 300) || '').slice(0, 200) || undefined;
      if (this.pathOf(w.page.url()) === start) for (const x of f.fields) if (typed.has(x.name) && await this.find(w, x.at).inputValue({timeout: 1000}).catch(() => undefined) !== typed.get(x.name)) answer.lost.push(x.name);
    }
    if (shot) answer.screenshot = await w.page.screenshot({path: shot, fullPage: true, timeout: 10_000}).then(() => shot, () => undefined);
    return answer;
  }

  /** Does one action while the connection fails, then goes on as a person would. An error means that nothing can be judged. */
  async weak(t: WeakTry, shot?: string): Promise<WeakAnswer> {
    const opened = await this.step({role: t.role, viewport: t.viewport, do: t.open});
    if (opened.problem) throw Error(opened.problem.text);
    const w = this.windows.get(t.role ?? 'visitor')!, timeout = this.spec.actionTimeoutMs ?? 15_000, offline = t.condition === 'offline';
    // A clock on the page changes by itself; its numbers do not count as new text.
    const plain = (l: string) => l.replace(/\d+/g, '#');
    const lines = async () => (await w.page.locator('body').innerText({timeout: 2000}).catch(() => '')).split('\n').map(flat).filter(l => /\p{L}{2}/u.test(l));
    const button = this.find(w, t.press);
    await button.waitFor({state: 'visible', timeout}).catch(() => { throw Error(`The button ${nameOf(t.press)} is not on ${this.pathOf(w.page.url())}`); });
    if (!await this.until(5, () => button.isEnabled())) throw Error(`The button ${nameOf(t.press)} cannot be pressed with a good connection either`);
    const before = new Set((await lines()).map(plain)), start = this.pathOf(w.page.url()), from = w.calls.length;
    const answer: WeakAnswer = {at: start, unusable: false, lost: []}, typed: [PageLocator, string][] = [];
    for (const a of t.open) if ('fill' in a) {
      const field = this.find(w, a.fill);
      if (await field.count() && await field.getAttribute('type') !== 'password') typed.push([a.fill, await field.inputValue().catch(() => '')]);
    }
    const isCall = (method: string, url: string) => method === t.call.method && this.allowed.has(new URL(url).origin) && samePath(t.call.path, new URL(url).pathname);
    let hide = !offline;
    if (offline) await w.context.setOffline(true);
    else await w.page.route(url => this.allowed.has(url.origin), async route => {
      const r = route.request();
      if (!hide || !isCall(r.method(), r.url())) return route.fallback();
      hide = false;
      answer.hidden = await route.fetch().then(x => x.status(), () => 0);
      return route.abort('connectionreset');
    });
    try {
      // Some pages notice the lost connection first and lock the button; that is a good answer.
      if (offline) await delay(500);
      const usable = () => button.isEnabled({timeout: 500}).catch(() => false);
      answer.unusable = !await usable() || await button.getAttribute('aria-disabled', {timeout: 500}).catch(() => null) === 'true';
      if (!answer.unusable) await button.click({timeout}).catch(async e => { if (!(answer.unusable = !await usable())) throw Error(`Cannot press ${nameOf(t.press)}: ${redactText((e as Error).message.split('\n')[0]).slice(0, 120)}`); });
      const look = async () => {
        const seen = sortLines((await lines()).filter(l => !before.has(plain(l))));
        Object.assign(answer, {told: undefined, claimed: undefined, busy: undefined, other: undefined}, Object.fromEntries(Object.entries(seen).map(([k, v]) => [k, v && redactText(v).slice(0, 160)])));
      };
      await this.until(t.seconds, async () => (await look(), !!(answer.told || answer.claimed) && (offline || answer.hidden !== undefined)));
      if (!offline && answer.hidden === undefined) throw Error(`The page did not call ${t.call.method} ${t.call.path}`);
      if (shot) answer.screenshot = await w.page.screenshot({path: shot, fullPage: true, timeout: 10_000}).then(() => shot, () => undefined);
      if (this.pathOf(w.page.url()) === start) for (const [l, value] of typed) {
        const now = await this.find(w, l).inputValue({timeout: 500}).catch(() => undefined);
        if (now !== undefined && now !== value) answer.lost.push(nameOf(l));
      }
    } finally {
      if (offline) await w.context.setOffline(false);
    }
    if (t.condition === 'lost-refresh') {
      await w.page.reload({waitUntil: 'load', timeout: 25_000});
      await this.quiet(w);
      answer.remembered = await this.until(t.seconds, async () => { const text = await this.text(w); return t.remembers!.some(m => text.includes(flat(m))); });
      if (shot) await w.page.screenshot({path: shot, fullPage: true, timeout: 10_000}).catch(() => {});
      return answer;
    }
    await delay(800);
    const done = () => w.calls.slice(from).findLast(c => c.method === t.call.method && samePath(t.call.path, c.path));
    answer.retry = {pressed: false};
    // A page may send it again by itself.
    if (!done()) for (const l of [t.again, t.press]) {
      if (!l || !await this.until(5, () => this.find(w, l).isEnabled({timeout: 300}).catch(() => false))) continue;
      await this.find(w, l).click({timeout});
      answer.retry.pressed = true;
      break;
    }
    if (answer.retry.pressed || done()) await this.until(t.seconds, async () => !!done());
    answer.retry.status = done()?.status;
    await this.quiet(w);
    return answer;
  }

  /** Closes every window, so the next scenario starts with nobody signed in. */
  async clear() {
    await Promise.all([...this.windows.values()].map(w => w.context.close().catch(() => {})));
    this.windows.clear();
  }
  async close() {
    await this.clear();
    await this.browser?.close();
  }
}
