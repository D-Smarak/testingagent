import crypto from 'node:crypto';
import path from 'node:path';
import type {Page} from 'playwright';
import {redactSecretValues, redactText, registerSecretValues} from '../../shared/redact.ts';
import {writePng} from './compare-rules.ts';
import {openPage} from './navigate.ts';
import {pageOracleFindings} from './page-oracles.ts';
import {describeInvalidPlaceholders, onlyPlaceholders, secretsPromptBlock, substituteInvalidPlaceholders, substituteSecretPlaceholders, substituteTestPlaceholders, describeTestPlaceholders, type SecretEntry} from '../../shared/secret-placeholders.ts';
import {cleanUntrusted, UNTRUSTED_RULE, untrustedLabel, untrustedSnippet} from '../../shared/untrusted.ts';
import type {WebAssertion, WebOutcome, WebSpec} from './types.ts';

type Action = {id: string; role: string; name: string; index: number; href?: string; password?: boolean; place?: number; options?: string[]};
type Ctx = {spec: WebSpec; secrets: any; url: (r: string) => string; routeOf: (u: string) => string; add: (a: WebAssertion) => void; outcome: WebOutcome; deadline: number};

const hash = (s: string) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);
/** Screen fingerprint for change detection: visible text plus accessibility tree. */
const fingerprint = async (page: Page) =>
  hash((await page.evaluate(() => document.body?.innerText ?? '').catch(() => '')) + '\u0000' + (await page.locator('body').ariaSnapshot().catch(() => '')));
const INPUT_SELECTOR = 'input:not([type]), input[type=text], input[type=email], input[type=password], input[type=search], input[type=tel], input[type=url], input[type=number], textarea';
const FIELD_SELECTOR = 'input[type=checkbox]:not([role]), input[type=radio]:not([role]), select:not([multiple]), input[type=date], input[type=datetime-local], input[type=month], input[type=time], input[type=file]';
const INPUT_ID_BASE = 10000, FIELD_ID_BASE = 20000;
/** Things that are filled in rather than pressed. They are offered only when a model steers: a form needs a purpose. */
const isField = (role: string) => role === 'textbox' || role.endsWith('-field');
const SELECTOR = 'a[href], button, [role=button], [role=tab], [role=menuitem], [role=link], [role=switch], [role=checkbox]', OPTION_SELECTOR = ', summary, [role=option], [role=radio], [role=combobox]:not(input), [role=menuitemradio], [role=menuitemcheckbox]';

const DIALOG_SELECTOR = '[role=dialog], [role=alertdialog], dialog[open]';
/**
 * Marks where every control is: 0 in the open dialog, 1 in the main part of the page, 2 elsewhere. Answers whether the
 * dialog is modal: then nothing behind it can be used.
 */
const markPlaces = (page: Page) => page.evaluate(selector => {
  document.querySelectorAll('[data-ta-place]').forEach(e => e.removeAttribute('data-ta-place'));
  const dialog = [...document.querySelectorAll(selector)].filter(d => d.getClientRects().length && getComputedStyle(d).visibility !== 'hidden').at(-1);
  document.querySelector('main, [role=main]')?.setAttribute('data-ta-place', '1');
  dialog?.setAttribute('data-ta-place', '0');
  return {open: !!dialog, modal: !!dialog && (dialog.matches(':modal') || dialog.getAttribute('aria-modal') === 'true' || !!document.querySelector('[data-aria-hidden=true]'))};
}, DIALOG_SELECTOR).catch(() => ({open: false, modal: false}));

const DATE_LENGTH: Record<string, number> = {date: 10, month: 7, 'datetime-local': 16};
/** What a date field gets: a number of days from today, because the privacy filter may take a written date for something else. */
export function dateFor(type: string, text: string | undefined, now = Date.now()): {value: string; typed: string} {
  const days = /^\s*[+-]?\d{1,4}\s*$/.test(text ?? '') ? Number(text) : 7;
  if (type === 'time') return {value: '10:00', typed: '10:00'};
  return {value: new Date(now + days * 86_400_000).toISOString().replace(/T.*/, 'T10:00').slice(0, DATE_LENGTH[type] ?? 10), typed: `${days} days from today`};
}
/** A plain picture for upload fields, made here, so nothing real is ever sent. */
const testPicture = () => ({name: 'ta-check.png', mimeType: 'image/png', buffer: writePng({w: 800, h: 600, rgba: Buffer.alloc(800 * 600 * 4, 200)})});

/**
 * Enumerate visible, allowed controls. What is inside a closed <details> has a size but no visible text and cannot be used,
 * so checkVisibility decides; a model can open it by its summary. The model may only pick one of these ids.
 */
async function enumerate(page: Page, ctx: Ctx, withInputs = false): Promise<Action[]> {
  const deny = new RegExp(ctx.spec.explorer!.denyActionPattern, 'i');
  // With a model an open dialog stays open (it may be the form the goal needs), so its controls come first.
  const dialog = withInputs ? await markPlaces(page) : {open: false, modal: false};
  // Typing candidates: visible, enabled, writable text inputs. Offered only when a model chooses (it supplies the text).
  const inputs = !withInputs ? [] : (await page.$$eval(INPUT_SELECTOR, (els, base) =>
    els.slice(0, 20).map((el: any, i) => {
      const index = base + i;
      el.setAttribute('data-ta-explore-id', String(index));
      const r = el.getBoundingClientRect();
      const visible = r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden' && (el as any).checkVisibility();
      const label = el.labels?.[0]?.innerText || '';
      const name = (el.getAttribute('aria-label') || label || el.getAttribute('placeholder') || el.getAttribute('name') || el.getAttribute('id') || '').trim().replace(/\s+/g, ' ').slice(0, 80);
      return {index, visible, name, disabled: el.disabled || el.readOnly, password: String(el.type).toLowerCase() === 'password', place: Number(el.closest('[data-ta-place]')?.getAttribute('data-ta-place') ?? 2)};
    }), INPUT_ID_BASE).catch(() => []))
    .filter(a => a.visible && !a.disabled && a.name && !deny.test(a.name))
    .map(a => ({id: `textbox:${a.name}:${a.index}`, role: 'textbox', name: a.name, index: a.index, password: a.password, place: a.place} as Action));
  // Native checkboxes, radio buttons and lists: without them a form with "I accept the terms" can never be sent.
  const fields = !withInputs ? [] : (await page.$$eval(FIELD_SELECTOR, (els, base) =>
    els.slice(0, 30).map((el: any, i) => {
      const index = base + i;
      el.setAttribute('data-ta-explore-id', String(index));
      const r = el.getBoundingClientRect();
      // An upload field is often hidden behind its label or a drop area.
      const seen = el.type === 'file' ? (el.labels?.[0] ?? el.parentElement ?? el).getBoundingClientRect() : r;
      const visible = seen.width > 0 && seen.height > 0 && (el.type === 'file' ? (el.labels?.[0] ?? el.parentElement ?? el).checkVisibility() : getComputedStyle(el).visibility !== 'hidden' && el.checkVisibility());
      // A label around a list holds the texts of all its options too.
      const around = el.tagName === 'SELECT' && el.labels?.[0]?.contains(el) ? el.labels[0].cloneNode(true) as HTMLElement : undefined;
      around?.querySelectorAll('select').forEach(e => e.remove());
      const name = (el.getAttribute('aria-label') || (around ? around.textContent : el.labels?.[0]?.innerText) || el.getAttribute('name') || el.getAttribute('id') || '').trim().replace(/\s+/g, ' ').slice(0, 80);
      // A chosen radio button cannot be unchosen, and a list needs a second option to choose.
      const usable = !el.disabled && (el.tagName === 'SELECT' ? el.options.length > 1 : !(el.type === 'radio' && el.checked));
      const options = el.tagName === 'SELECT' ? [...el.options].slice(0, 30).map((o: any) => (o.selected ? '(chosen) ' : '') + o.label.trim().slice(0, 60)) : undefined;
      return {index, visible, name, usable, options, role: el.tagName === 'SELECT' ? 'select-field' : ['checkbox', 'radio', 'file'].includes(el.type) ? el.type + '-field' : 'date-field', place: Number(el.closest('[data-ta-place]')?.getAttribute('data-ta-place') ?? 2)};
    }), FIELD_ID_BASE).catch(() => []))
    .filter(a => a.visible && a.usable && a.name && !deny.test(a.name))
    .map(a => ({id: `${a.role}:${a.name}:${a.index}`, role: a.role, name: a.name, index: a.index, place: a.place, options: a.options} as Action));
  const raw = await page.$$eval(SELECTOR + (withInputs ? OPTION_SELECTOR : ''), els =>
    els.slice(0, 400).map((el, index) => {
      el.setAttribute('data-ta-explore-id', String(index));
      const r = el.getBoundingClientRect();
      const visible = r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden' && (el as any).checkVisibility();
      const name = (el.getAttribute('aria-label') || (el as HTMLElement).innerText || el.getAttribute('title') || '').trim().replace(/\s+/g, ' ').slice(0, 80);
      return {index, visible, name, role: el.getAttribute('role') || el.tagName.toLowerCase(), href: (el as HTMLAnchorElement).href || undefined, disabled: (el as HTMLButtonElement).disabled, place: Number(el.closest('[data-ta-place]')?.getAttribute('data-ta-place') ?? 2)};
    }),
  );
  const base = new URL(ctx.url('/')).origin;
  return raw
    .filter(a => a.visible && !a.disabled && a.name && !deny.test(a.name) && !/log\s?out|sign\s?out/i.test(a.name))
    .filter(a => {
      if (!a.href || a.href.startsWith('javascript:')) return true;
      try {
        const u = new URL(a.href);
        return u.origin === base && ctx.spec.explorer!.allowedPathPrefixes.some(p => ctx.routeOf(u.toString()).startsWith(p)) && !/logout/i.test(u.pathname);
      } catch {
        return false;
      }
    })
    .sort((a, b) => withInputs ? a.place - b.place : 0)
    .slice(0, 60)
    .map(a => ({id: `${a.role}:${a.name}:${a.index}`, role: a.role, name: a.name, index: a.index, href: a.href, place: a.place} as Action))
    .concat(inputs, fields)
    .filter(a => !dialog.modal || a.place === 0);
}

/**
 * The id a model sees for an action. Names come from the page: one that the privacy filter changes (an email address, a
 * phone number) must not leave in the answer schema, and could not come back unchanged either. It gets a plain number id.
 */
export const modelActionId = (a: Pick<Action, 'id' | 'name' | 'index'>) =>
  untrustedLabel(a.name) === a.name && cleanUntrusted(a.id) === a.id ? a.id : `action:${a.index}`;

/** Waits until the page stops changing, 4 seconds at most: a page can be drawn first without its texts, and then again. */
async function settle(page: Page) {
  let last = '';
  for (let i = 0; i < 10; i++) {
    const now = await fingerprint(page);
    if (now === last) return;
    last = now;
    await page.waitForTimeout(400);
  }
}
/** The app may draw the page again while the model thinks; the mark is then gone. Finds the same control by role and name. */
async function markAgain(page: Page, ctx: Ctx, action: Action): Promise<Action> {
  if (await page.locator(`[data-ta-explore-id="${action.index}"]`).count().catch(() => 1)) return action;
  const same = (await enumerate(page, ctx, true)).filter(a => a.role === action.role && a.name === action.name && a.href === action.href);
  return same.find(a => a.index === action.index) ?? same[0] ?? action;
}

/** What the model reads: the open dialog or the main part of the page, with messages shown elsewhere. The frame would use up the space. */
async function modelSnapshot(page: Page, whole: string): Promise<string> {
  const dialog = page.locator('[data-ta-place="0"]');
  const part = await dialog.count() ? dialog : page.locator('[data-ta-place="1"]');
  if (!await part.count()) return whole;
  const shown = await part.first().ariaSnapshot({timeout: 3000}).catch(() => '');
  if (!shown) return whole;
  const messages = await page.evaluate(() => [...document.querySelectorAll('[role=alert], [role=status], [aria-live]')]
    .filter(e => !e.closest('[data-ta-place]')).map(e => (e as HTMLElement).innerText?.trim()).filter(Boolean).join(' | ').slice(0, 500)).catch(() => '');
  return messages ? `Messages on the page: ${messages}\n${shown}` : shown;
}

/** Shared with the subscription relay: without the second half a model reports its own plans as findings. */
export const SUSPICION = 'a defect of the app that is visible on the page now: a wrong number or total, a contradiction, a missing or untranslated text, a message that does not fit what was done. Say what and where, quoting the page. Leave it out (null) in most steps: never write that nothing is wrong, what you plan, what your own steps did, or that text is hidden or redacted';
const quoted = (text: string) => [...text.matchAll(/["\u201c]([^"\u201c\u201d]{4,})["\u201d]/g)].map(m => m[1]!.toLowerCase());
type Choice = {id: string; text?: string; reason?: string; suspicion?: string; goalReached?: boolean};
async function chooseWithModel(ctx: Ctx, route: string, snapshot: string, actions: Action[], history: string[], noted: string[]): Promise<Choice | null> {
  const {modelToken, gatewayUrl} = ctx.secrets;
  const model = ctx.spec.explorer?.model;
  if (!modelToken || !gatewayUrl || !model) return null;
  const offered = new Map(actions.map(a => [modelActionId(a), a.id]));
  const body = {
    model, max_tokens: 400,
    tools: [{type: 'function', function: {name: 'choose_action', description: 'Choose the next UI action most likely to reveal a bug or unvisited screen.', parameters: {type: 'object', properties: {actionId: {type: 'string', enum: [...offered.keys()]}, reason: {type: 'string'}, text: {type: 'string', maxLength: 200, description: 'Only for textbox, select-field and date-field actions: the text to type, the option to choose, or for a date-field a number of days from today. Use {{secret:NAME}} for a listed secret; {{invalid:password}} or {{invalid:email}} for a deliberately wrong login.'}, suspicion: {type: 'string', maxLength: 300, description: SUSPICION}, goalReached: {type: 'boolean', description: 'true only when the page now shows that the operator goal is done.'}}, required: ['actionId', 'reason'], additionalProperties: false}}}],
    tool_choice: {type: 'function', function: {name: 'choose_action'}},
    messages: [
      {role: 'system', content: 'You explore a web app to find broken pages, dead buttons and errors. Never choose destructive actions. Prefer unvisited areas. Reply only with the choose_action tool. For textbox actions also give the text to type; never invent credentials, use only listed {{secret:NAME}} placeholders for passwords; for a negative test (wrong credentials) you may type {{invalid:password}} / {{invalid:email}}, which become obviously fake values. A checkbox-field or radio-field is ticked and for a select-field the text is the option to choose, a file-field gets a test picture, and for a date-field the text is a number of days from today, for example 7; fill in what a form needs before you press its button. For an ordinary contact field on a form that is not a sign-in, type harmless test data; for an email address type {{test:email}} and for a phone number {{test:phone}}, because real ones are removed from your answer. Use your earlier steps: do not repeat what changed nothing, and carry on a form or journey you have begun. ' + UNTRUSTED_RULE},
      {role: 'user', content: redactSecretValues(`${secretsPromptBlock(ctx.spec.explorer?.secrets ?? [])}${ctx.spec.explorer?.teamKnowledge ? `Team knowledge (owner-authored terms, rules and known behaviour; do not report known behaviour as a bug):\n${ctx.spec.explorer.teamKnowledge}\n` : ''}${ctx.spec.explorer?.goal ? `Operator goal for this run (prefer actions that make progress on it): ${ctx.spec.explorer.goal}\n` : ''}${history.length ? `Your last steps, oldest first:\n${untrustedSnippet(history.join('\n'), 'explorer:history', 4000)}\n` : ''}${noted.length ? `Already noted as wrong, never report these again, also not on another page:\n${untrustedSnippet(noted.join('\n'), 'explorer:noted', 2500)}\n` : ''}It is now ${new Date().toISOString().slice(0, 16)} UTC; the pages may show local time, so a date one day away is no defect.\nRoute: ${untrustedLabel(route, 200)}\nAccessibility snapshot of the current page:\n${untrustedSnippet(snapshot, 'dom:accessibility-snapshot', 8000)}\nCandidate actions (choose one id):\n${untrustedSnippet(JSON.stringify(actions.map(a => ({id: modelActionId(a), role: a.role, name: untrustedLabel(a.name), ...(a.role === 'textbox' ? {password: a.password === true} : {}), ...(a.options ? {options: a.options.map(o => untrustedLabel(o, 70))} : {})}))), 'dom:actions', 12000)}`)},
    ],
  };
  try {
    const r = await fetch(gatewayUrl + '/chat/completions', {method: 'POST', headers: {authorization: 'Bearer ' + modelToken, 'content-type': 'application/json'}, body: JSON.stringify(body), signal: AbortSignal.timeout(60000)});
    if (!r.ok) return null;
    const j: any = await r.json();
    const call = j.choices?.[0]?.message?.tool_calls?.find((t: any) => t.function?.name === 'choose_action');
    const args = call ? JSON.parse(call.function.arguments) : null;
    const id = offered.get(args?.actionId);
    return id ? {id, text: typeof args.text === 'string' ? args.text.slice(0, 200) : undefined, reason: typeof args.reason === 'string' ? args.reason : undefined,
      suspicion: typeof args.suspicion === 'string' && args.suspicion.trim() && !/^(?:nothing|none|no\b|null)/i.test(args.suspicion.trim()) ? args.suspicion.trim() : undefined, goalReached: args.goalReached === true} : null;
  } catch {
    return null;
  }
}

const SEARCH_NAME = /\b(?:search|find|filters?|look ?up)\b/i;
/** Types into the first empty text field that belongs to a search button; false when there is none, or one is already filled. */
async function fillEmptySearch(page: Page, index: number): Promise<boolean> {
  const marked = await page.locator(`[data-ta-explore-id="${index}"]`).first().evaluate((el: any, selector) => {
    // The form, or the nearest of three surrounding elements that holds a text field.
    let scope = el.form ?? el.closest('form, [role=search]');
    for (let p = el.parentElement, i = 0; !scope && p && p !== document.body && i < 3; p = p.parentElement, i++) if (p.querySelector(selector)) scope = p;
    const fields = scope ? [...scope.querySelectorAll(selector)].filter((f: any) => f.getClientRects().length && !f.disabled && !f.readOnly) as any[] : [];
    if (!fields.length || fields.some(f => f.value)) return false;
    fields[0].setAttribute('data-ta-search-field', '');
    return true;
  }, 'input:not([type]), input[type=text], input[type=search]').catch(() => false);
  if (!marked) return false;
  const field = page.locator('[data-ta-search-field]').first();
  const ok = await field.fill('TA-Check', {timeout: 5000}).then(() => true, () => false);
  await page.evaluate(() => document.querySelectorAll('[data-ta-search-field]').forEach(f => f.removeAttribute('data-ta-search-field'))).catch(() => {});
  await page.waitForTimeout(500);
  return ok;
}

/** Bounded exploration: ≤ maxSteps actions, cycle avoidance, dead-control detection, model optional. */
export async function explore(page: Page, events: any, ctx: Ctx) {
  const ex = ctx.spec.explorer!;
  const tried = new Map<string, Set<string>>();
  // Screen-state keys alone cannot stop cycles when a live element (clock, status badge) changes the snapshot
  // every step: a control (role + label + href) is also tried at most once per route.
  const routeTried = new Map<string, Set<string>>();
  const control = (a: Action) => `${a.role}\u0000${a.name}\u0000${a.href ?? ''}`;
  // Controls used anywhere, by role and label: the menus and switches of the page frame come back on every page.
  const usedAnywhere = new Set<string>();
  // The first path segment of the start pages is the area under test, for example /vendor.
  const area = (route: string) => route.split(/[/?#]/)[1] ?? '';
  const areas = new Set(ex.startRoutes.map(area));
  const visits = new Map<string, number>();
  const stats = {steps: 0, modelChoices: 0, fallbackChoices: 0, routes: new Set<string>(), deadControls: 0};
  const frontier = [...ex.startRoutes];
  const deadCandidates = new Map<string, {route: string; action: Action}>();
  // A control that changed the screen once on a route is proven live; idempotent re-clicks are not dead.
  const provenLive = new Map<string, {route: string; action: Action}>();
  /** Actions that changed something without a script or server error. */
  const watched = new Set<string>();
  const trace: {route: string; action: string; changed: boolean; clicked: boolean; landed: string; typed?: string; by: 'model' | 'fixed-order'; reason?: string}[] = [];
  const refusals = new Map<string, number>();
  const secretEntries: SecretEntry[] = Array.isArray(ctx.secrets?.sessionSecrets) ? ctx.secrets.sessionSecrets : [];
  const secretsByName = new Map(secretEntries.map(e => [e.name.toLowerCase(), e]));
  const modelAvailable = Boolean(ctx.secrets?.modelToken && ctx.secrets?.gatewayUrl && ex.model);
  const oracleSeen = new Set<string>();
  let invalidCount = 0;
  // What the model found odd. Leads for a person or a later check: never a finding, an incident or a failed run by themselves.
  const suspicions: {route: string; step: number; text: string; before: string[]; page: string; screenshot?: string}[] = [];
  let goalReached: {route: string; step: number; reason?: string} | undefined;
  const history = () => trace.slice(-12).map(t => `${untrustedLabel(t.route, 100)}: ${untrustedLabel(t.action)}${t.typed ? ` typed ${untrustedLabel(t.typed)}` : ''} -> ${t.typed === '[refused]' ? 'text refused' : !t.clicked ? 'could not be used' : t.landed !== t.route ? 'went to ' + untrustedLabel(t.landed, 100) : /^(?:textbox|[a-z]+-field) /.test(t.action) ? 'done' : t.changed ? 'page changed' : 'nothing changed'}`);
  const dialogsClosed = new Set<string>();
  const fieldRounds = new Map<string, number>();
  const runOracles = async (route: string) => {
    for (const f of await pageOracleFindings(page, route, ctx.spec.viewports[0], oracleSeen))
      ctx.add({probe: {surface: 'web', location: route, deviceProfile: ctx.spec.viewports[0], defectClass: f.defectClass}, status: 'failed', severity: 'P2', signature: f.signature, title: f.title});
  };
  // A filled field can change what a button does ("Buy now" pressed too early), so buttons used on this page may be
  // used again. Fields stay used, so this happens at most once per field.
  const offerAgain = (route: string, wanted: (role: string) => boolean) => {
    for (const c of routeTried.get(route) ?? []) if (wanted(c.split('\u0000')[0]!) && c.endsWith('\u0000')) routeTried.get(route)!.delete(c);
    for (const [k, ids] of tried) if (k.startsWith(route + '#')) for (const i of ids) if (wanted(i.split(':')[0]!)) ids.delete(i);
  };
  const offerButtonsAgain = (route: string) => offerAgain(route, role => !isField(role));
  // Downloads and the print window leave no trace on the page, but they are what such a button is for.
  let effects = 0;
  page.on('download', () => effects++);
  page.on('console', m => m.text() === '__ta_print__' && effects++);
  // A button that opens the file window: with a model it gets the same test picture as an upload field.
  page.on('filechooser', chooser => (effects++, modelAvailable && void chooser.setFiles(testPicture()).catch(() => {})));
  await page.addInitScript(() => { window.print = () => console.debug('__ta_print__'); });
  await openPage(page, ctx.url(frontier.shift() ?? '/')).catch(() => {});
  while (stats.steps < ex.maxSteps && Date.now() < ctx.deadline) {
    const route = ctx.routeOf(page.url());
    stats.routes.add(route);
    await runOracles(route);
    if (modelAvailable) await settle(page);
    const snapshot = await page.locator('body').ariaSnapshot().catch(() => '');
    const key = route + '#' + hash(snapshot);
    visits.set(key, (visits.get(key) ?? 0) + 1);
    const done = tried.get(key) ?? new Set<string>();
    tried.set(key, done);
    const routeDone = routeTried.get(route) ?? new Set<string>();
    routeTried.set(route, routeDone);
    // Deterministic order: new controls on this screen, then links to unvisited pages in the area under test. After
    // that the remaining start pages come first; last are unvisited pages elsewhere, repeated controls and other links.
    // Links to the current page are skipped. Each action is tried at most once per screen state and per route.
    const rank = (a: Action) => {
      if (!a.href) return usedAnywhere.has(a.role + a.name) ? 3 : 0;
      const target = ctx.routeOf(a.href);
      return stats.routes.has(target) ? 4 : areas.has(area(target)) ? 1 : 2;
    };
    const actions = (await enumerate(page, ctx, modelAvailable))
      .filter(a => !done.has(a.id) && !routeDone.has(control(a)) && !(a.href && ctx.routeOf(a.href) === route))
      .sort((a, b) => rank(a) - rank(b));
    // Everything in an open dialog was used: close it, once per state, and go on with the page behind it.
    if (modelAvailable && !actions.length && !dialogsClosed.has(key) && await page.locator('[data-ta-place="0"]').count()) {
      dialogsClosed.add(key);
      await page.keyboard.press('Escape').catch(() => {});
      await page.waitForTimeout(500);
      continue;
    }
    while (frontier.length && stats.routes.has(ctx.routeOf(ctx.url(frontier[0])))) frontier.shift();
    if (!actions.length || (visits.get(key) ?? 0) > 6 || (!modelAvailable && frontier.length && rank(actions[0]) > 1)) {
      const next = frontier.shift();
      if (!next) break;
      await openPage(page, ctx.url(next)).catch(() => {});
      continue;
    }
    const seen = redactSecretValues(modelAvailable ? await modelSnapshot(page, snapshot) : snapshot);
    const choice = await chooseWithModel(ctx, route, seen, actions, history(), suspicions.map(s => s.text));
    if (choice?.suspicion && suspicions.length < 10) {
      const text = redactText(redactSecretValues(choice.suspicion)).slice(0, 300);
      // The same words quoted from the page are the same observation, however the model puts it.
      const quotes = quoted(text);
      if (!suspicions.some(s => s.text === text || quoted(s.text).some(q => quotes.includes(q)))) {
        const shot = path.join(ctx.spec.outDir, `suspicion-${suspicions.length + 1}.png`);
        // A picture cannot be redacted, and a secret typed into a plain field is readable in it.
        const saved = !secretEntries.length && await page.screenshot({path: shot, fullPage: true, animations: 'disabled', timeout: 10_000}).then(() => (ctx.outcome.files.push(shot), true), () => false);
        suspicions.push({route, step: stats.steps, text, before: history().slice(-4), page: redactText(seen).slice(0, 3500), ...(saved ? {screenshot: path.basename(shot)} : {})});
      }
    }
    if (choice?.goalReached && ex.goal && stats.steps > 0) {
      goalReached = {route, step: stats.steps, ...(choice.reason ? {reason: redactText(redactSecretValues(choice.reason)).slice(0, 240)} : {})};
      const shot = path.join(ctx.spec.outDir, 'goal-reached.png');
      if (!secretEntries.length) await page.screenshot({path: shot, timeout: 10_000}).then(() => ctx.outcome.files.push(shot), () => {});
      break;
    }
    let id = choice?.id;
    if (id) stats.modelChoices++;
    else {
      // Without a model nothing supplies text, so the deterministic fallback only clicks.
      const clickable = actions.filter(a => !isField(a.role));
      if (!clickable.length) {
        for (const a of actions) done.add(a.id);
        continue;
      }
      (id = clickable[0].id), stats.fallbackChoices++;
    }
    const listed = actions.find(a => a.id === id)!;
    const action = choice ? await markAgain(page, ctx, listed) : listed;
    // Who chose this step, and the model's own words for why: without it a report cannot tell a steered step from a fallback.
    const decided = () => choice ? {by: 'model' as const, ...(choice.reason ? {reason: redactText(redactSecretValues(choice.reason)).slice(0, 240)} : {})} : {by: 'fixed-order' as const};
    done.add(listed.id);
    routeDone.add(control(action));
    usedAnywhere.add(action.role + action.name);
    stats.steps++;
    const before = {url: page.url(), snap: await fingerprint(page), requests: events.requests, effects};
    const errorsBefore = {responses: events.responses.length, pageErrors: events.pageErrors.length};
    let typed: string | undefined;
    if (action.role === 'textbox') {
      // Typing: placeholders are substituted here and nowhere else; the trace keeps the placeholder, never the value.
      const raw = (choice?.text ?? (action.password ? '' : 'TA-Check')).slice(0, 200);
      const secretSub = substituteSecretPlaceholders(raw, secretsByName);
      const sub = {...secretSub, ...substituteInvalidPlaceholders(substituteTestPlaceholders(secretSub.text, ex.testPhone))};
      // A redaction marker is what the privacy filter left of a model's answer, not something to type into the app.
      const refuse = !raw.trim() || /\[(?:REDACTED|SECRET:)/.test(raw) || sub.unknown.length > 0 || (action.password && !onlyPlaceholders(raw)) || (!action.password && sub.kinds.includes('password'));
      if (refuse) {
        trace.push({route, action: `textbox "${action.name}"`, changed: false, clicked: false, landed: route, typed: '[refused]', ...decided()});
        stats.steps--;
        // A refused attempt does not burn the field outright: the model may retry once with a valid placeholder, never more.
        const n = (refusals.get(control(action)) ?? 0) + 1;
        refusals.set(control(action), n);
        if (n < 2) (done.delete(listed.id), routeDone.delete(control(action)));
        continue;
      }
      // Generated invalid values are scrubbed from every later string (page echo in prompts, findings, outcome).
      if (sub.generated.length) registerSecretValues(`invalid-${invalidCount++}`, sub.generated);
      typed = describeTestPlaceholders(describeInvalidPlaceholders(redactSecretValues(raw)));
      const ok = await page.locator(`[data-ta-explore-id="${action.index}"]`).first().fill(sub.text, {timeout: 5000}).then(() => true, () => false);
      await page.waitForTimeout(500);
      if (ok) offerButtonsAgain(route);
      const changedByTyping = page.url() !== before.url || events.requests > before.requests;
      trace.push({route, action: `textbox "${action.name}"`, changed: changedByTyping, clicked: ok, landed: ctx.routeOf(page.url()), typed, ...decided()});
      continue;
    }
    if (isField(action.role)) {
      const field = page.locator(`[data-ta-explore-id="${action.index}"]`).first();
      const date = action.role === 'date-field' ? dateFor(await field.getAttribute('type').catch(() => null) ?? 'date', choice?.text) : undefined;
      const ok = await (date ? field.fill(date.value, {timeout: 5000}).then(() => true)
        : action.role === 'file-field' ? field.setInputFiles(testPicture(), {timeout: 5000}).then(() => true)
        : action.role === 'select-field'
        // The option the model named; otherwise the next one, and after the last the first.
        ? field.evaluate((el: any, wanted) => {
          const usable = [...el.options].map((o: any, i) => ({i, label: o.label.trim().toLowerCase(), ok: !o.disabled && o.value !== '' && i !== el.selectedIndex})).filter(o => o.ok);
          return (usable.find(o => o.label === wanted) ?? usable.find(o => wanted && o.label.includes(wanted)) ?? usable.find(o => o.i > el.selectedIndex) ?? usable[0])?.i ?? -1;
        }, (choice?.text ?? '').replace(/^\(chosen\)/, '').trim().toLowerCase())
          .then(index => index < 0 ? false : field.selectOption({index}, {timeout: 5000}).then(() => true))
        : field.click({timeout: 5000}).then(() => true)).catch(() => false);
      await page.waitForTimeout(500);
      if (ok) offerButtonsAgain(route);
      const chosen = ok && action.role === 'select-field' ? await field.evaluate((el: any) => el.selectedOptions?.[0]?.label?.trim() ?? '', undefined, {timeout: 1000}).catch(() => '') : '';
      // A tick always shows, so it says nothing about the app: never a pass, and never a dead control.
      trace.push({route, action: `${action.role} "${action.name}"`, changed: page.url() !== before.url || events.requests > before.requests, clicked: ok, landed: ctx.routeOf(page.url()), ...(date ? {typed: date.typed} : chosen ? {typed: redactText(redactSecretValues(chosen)).slice(0, 80)} : {}), ...decided()});
      continue;
    }
    // A failed click (element hidden/detached) is "not actionable", never evidence of a dead control.
    const click = async () => page.locator(`[data-ta-explore-id="${action.index}"]`).first().click({timeout: 5000}).then(() => true, () => false);
    // Choosing the tab or option that is already chosen rightly changes nothing.
    const alreadyChosen = await page.locator(`[data-ta-explore-id="${action.index}"]`).first()
      .evaluate(el => ['aria-selected', 'aria-pressed', 'aria-checked'].some(a => el.getAttribute(a) === 'true') || ![null, 'false'].includes(el.getAttribute('aria-current'))).catch(() => false);
    let clicked = await click();
    await page.waitForTimeout(2000);
    let changed = page.url() !== before.url || (await fingerprint(page)) !== before.snap || events.requests > before.requests || effects > before.effects;
    if (!changed && clicked) {
      clicked = await click();
      await page.waitForTimeout(2000);
      changed = page.url() !== before.url || (await fingerprint(page)) !== before.snap || events.requests > before.requests || effects > before.effects;
    }
    // Searching for nothing rightly changes nothing, so a search or filter button is judged with text in its empty field.
    if (!changed && clicked && !action.href && SEARCH_NAME.test(action.name)) {
      const text = () => page.evaluate(() => document.body?.innerText ?? '').catch(() => '');
      const emptyText = await text();
      if (await fillEmptySearch(page, action.index)) {
        typed = 'TA-Check';
        const filled = await fingerprint(page);
        clicked = await click();
        await page.waitForTimeout(2000);
        changed = page.url() !== before.url || events.requests > before.requests || (await text()) !== emptyText || (await fingerprint(page)) !== filled;
      }
    }
    trace.push({route, action: `${action.role} "${action.name}"`, changed, clicked, landed: ctx.routeOf(page.url()), ...(typed ? {typed} : {}), ...decided()});
    const probe = {surface: 'web' as const, location: route, deviceProfile: ctx.spec.viewports[0], defectClass: 'dead-control'};
    // The next step of a form, or the form again after it was sent, has fields to fill. Without a model there are none.
    // Three times at most per page: enough for a wizard, too little to try the same filters for the rest of the run.
    if (changed && choice && !action.href && (fieldRounds.get(route) ?? 0) < 3) {
      fieldRounds.set(route, (fieldRounds.get(route) ?? 0) + 1);
      offerAgain(route, isField);
    }
    if (changed) provenLive.set(route + action.name, {route, action});
    // Decided at the end: a control proven live anywhere on this route later is not dead.
    // A submit control on a form the browser itself reports as invalid (empty required fields) is blocked by native
    // validation — expected behaviour, not a dead control. (Found as a false positive on a checkout form, 2026-11-26.)
    const blockedByValidation = !changed && clicked && !action.href && await page.locator(`[data-ta-explore-id="${action.index}"]`).first()
      .evaluate((el: any) => !!(el.form ?? el.closest?.('form')) && ['submit', ''].includes(String(el.type ?? '').toLowerCase()) && !(el.form ?? el.closest('form')).checkValidity())
      .catch(() => false);
    if (blockedByValidation) (trace[trace.length - 1] as any).blockedByValidation = true;
    if (!changed && clicked && !action.href && !blockedByValidation && !alreadyChosen) deadCandidates.set(route + action.name, {route, action});
    for (const r of events.responses.slice(errorsBefore.responses).filter((r: any) => r.status >= 500))
      ctx.add({probe: {...probe, defectClass: 'http-5xx'}, status: 'failed', severity: 'P1', signature: `${r.method} ${r.template} ${r.status}`, title: `${r.method} ${r.template} returned ${r.status} after "${action.name}"`});
    // An action that was done and watched is an answer too. The control is part of the place, so it closes no finding about the page.
    if (clicked && changed && events.pageErrors.length === errorsBefore.pageErrors && !events.responses.slice(errorsBefore.responses).some((r: any) => r.status >= 500))
      watched.add(`${route} ${action.role} "${action.name}"`.slice(0, 300));
    for (const m of events.pageErrors.slice(errorsBefore.pageErrors))
      ctx.add({probe: {...probe, defectClass: 'page-error'}, status: 'failed', severity: 'P1', signature: m, title: `Uncaught exception after "${action.name}" on ${route}`});
    // A model may need the dialog it opened. One that hides the chosen control, or that nobody steers, is closed.
    if ((!choice || !clicked) && await page.locator('[role=dialog]').count()) await page.keyboard.press('Escape').catch(() => {});
    const landed = ctx.routeOf(page.url());
    if (landed !== route) ctx.outcome.coverage.push({surface: 'web', location: landed, deviceProfile: ctx.spec.viewports[0]});
  }
  await runOracles(ctx.routeOf(page.url()));
  for (const location of watched) ctx.add({probe: {surface: 'web', location, deviceProfile: ctx.spec.viewports[0], defectClass: 'page-error'}, status: 'passed'});
  for (const [key, c] of deadCandidates) {
    if (provenLive.has(key)) continue;
    stats.deadControls++;
    ctx.add({probe: {surface: 'web', location: c.route, deviceProfile: ctx.spec.viewports[0], defectClass: 'dead-control'}, status: 'failed', severity: 'P2', signature: `${c.action.role} "${c.action.name}"`, title: `Control "${c.action.name}" on ${c.route} does nothing (clicked twice, no screen, URL or network change)`});
  }
  // The control is part of the place, so that a control seen working never closes a finding about another one on its page.
  for (const c of provenLive.values())
    if (!c.action.href) ctx.add({probe: {surface: 'web', location: `${c.route} ${c.action.role} "${c.action.name}"`.slice(0, 300), deviceProfile: ctx.spec.viewports[0], defectClass: 'dead-control'}, status: 'passed'});
  ctx.outcome.explorer = {...stats, routes: [...stats.routes], trace, ...(suspicions.length ? {suspicions} : {}), ...(goalReached ? {goalReached} : {})};
}
