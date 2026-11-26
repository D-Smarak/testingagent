import crypto from 'node:crypto';
import type {Page} from 'playwright';
import {UNTRUSTED_RULE, untrustedLabel, untrustedSnippet} from '../../shared/untrusted.ts';
import type {WebAssertion, WebOutcome, WebSpec} from './types.ts';

type Action = {id: string; role: string; name: string; index: number; href?: string};
type Ctx = {spec: WebSpec; secrets: any; url: (r: string) => string; routeOf: (u: string) => string; add: (a: WebAssertion) => void; outcome: WebOutcome; deadline: number};

const hash = (s: string) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);
/** Screen fingerprint for change detection: visible text plus accessibility tree. */
const fingerprint = async (page: Page) =>
  hash((await page.evaluate(() => document.body?.innerText ?? '').catch(() => '')) + '\u0000' + (await page.locator('body').ariaSnapshot().catch(() => '')));
const SELECTOR = 'a[href], button, [role=button], [role=tab], [role=menuitem], [role=link], [role=switch], [role=checkbox]';

/** Enumerate visible, allowed controls. The model may only pick one of these ids. */
async function enumerate(page: Page, ctx: Ctx): Promise<Action[]> {
  const deny = new RegExp(ctx.spec.explorer!.denyActionPattern, 'i');
  const raw = await page.$$eval(SELECTOR, els =>
    els.slice(0, 400).map((el, index) => {
      el.setAttribute('data-ta-explore-id', String(index));
      const r = el.getBoundingClientRect();
      const visible = r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden';
      const name = (el.getAttribute('aria-label') || (el as HTMLElement).innerText || el.getAttribute('title') || '').trim().replace(/\s+/g, ' ').slice(0, 80);
      return {index, visible, name, role: el.getAttribute('role') || el.tagName.toLowerCase(), href: (el as HTMLAnchorElement).href || undefined, disabled: (el as HTMLButtonElement).disabled};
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
    .slice(0, 60)
    .map(a => ({id: `${a.role}:${a.name}:${a.index}`, role: a.role, name: a.name, index: a.index, href: a.href}));
}

async function chooseWithModel(ctx: Ctx, route: string, snapshot: string, actions: Action[]): Promise<string | null> {
  const {modelToken, gatewayUrl} = ctx.secrets;
  const model = ctx.spec.explorer?.model;
  if (!modelToken || !gatewayUrl || !model) return null;
  const body = {
    model, max_tokens: 400,
    tools: [{type: 'function', function: {name: 'choose_action', description: 'Choose the next UI action most likely to reveal a bug or unvisited screen.', parameters: {type: 'object', properties: {actionId: {type: 'string', enum: actions.map(a => a.id)}, reason: {type: 'string'}}, required: ['actionId', 'reason'], additionalProperties: false}}}],
    tool_choice: {type: 'function', function: {name: 'choose_action'}},
    messages: [
      {role: 'system', content: 'You explore a web app to find broken pages, dead buttons and errors. Never choose destructive actions. Prefer unvisited areas. Reply only with the choose_action tool. ' + UNTRUSTED_RULE},
      {role: 'user', content: `${ctx.spec.explorer?.teamKnowledge ? `Team knowledge (owner-authored terms, rules and known behaviour; do not report known behaviour as a bug):\n${ctx.spec.explorer.teamKnowledge}\n` : ''}${ctx.spec.explorer?.goal ? `Operator goal for this run (prefer actions that make progress on it): ${ctx.spec.explorer.goal}\n` : ''}Route: ${untrustedLabel(route, 200)}\nAccessibility snapshot of the current page:\n${untrustedSnippet(snapshot, 'dom:accessibility-snapshot', 6000)}\nCandidate actions (choose one id):\n${untrustedSnippet(JSON.stringify(actions.map(a => ({id: a.id, role: a.role, name: untrustedLabel(a.name)}))), 'dom:actions', 4000)}`},
    ],
  };
  try {
    const r = await fetch(gatewayUrl + '/chat/completions', {method: 'POST', headers: {authorization: 'Bearer ' + modelToken, 'content-type': 'application/json'}, body: JSON.stringify(body), signal: AbortSignal.timeout(60000)});
    if (!r.ok) return null;
    const j: any = await r.json();
    const call = j.choices?.[0]?.message?.tool_calls?.find((t: any) => t.function?.name === 'choose_action');
    const id = call ? JSON.parse(call.function.arguments).actionId : null;
    return actions.some(a => a.id === id) ? id : null;
  } catch {
    return null;
  }
}

/** Bounded exploration: ≤ maxSteps actions, cycle avoidance, dead-control detection, model optional. */
export async function explore(page: Page, events: any, ctx: Ctx) {
  const ex = ctx.spec.explorer!;
  const tried = new Map<string, Set<string>>();
  // Screen-state keys alone cannot stop cycles when a live element (clock, status badge) changes the snapshot
  // every step: a control (role + label + href) is also tried at most once per route.
  const routeTried = new Map<string, Set<string>>();
  const control = (a: Action) => `${a.role}\u0000${a.name}\u0000${a.href ?? ''}`;
  const visits = new Map<string, number>();
  const stats = {steps: 0, modelChoices: 0, fallbackChoices: 0, routes: new Set<string>(), deadControls: 0};
  const frontier = [...ex.startRoutes];
  const deadCandidates = new Map<string, {route: string; action: Action}>();
  // A control that changed the screen once on a route is proven live; idempotent re-clicks are not dead.
  const provenLive = new Set<string>();
  const trace: {route: string; action: string; changed: boolean; clicked: boolean; landed: string}[] = [];
  await page.goto(ctx.url(frontier.shift() ?? '/'), {waitUntil: 'networkidle', timeout: 25000}).catch(() => {});
  while (stats.steps < ex.maxSteps && Date.now() < ctx.deadline) {
    const route = ctx.routeOf(page.url());
    stats.routes.add(route);
    const snapshot = await page.locator('body').ariaSnapshot().catch(() => '');
    const key = route + '#' + hash(snapshot);
    visits.set(key, (visits.get(key) ?? 0) + 1);
    const done = tried.get(key) ?? new Set<string>();
    tried.set(key, done);
    const routeDone = routeTried.get(route) ?? new Set<string>();
    routeTried.set(route, routeDone);
    // Deterministic order: controls on this screen first, then links to unvisited routes, then other links.
    // Links to the current page are skipped. Each action is tried at most once per screen state and per route.
    const rank = (a: Action) => (!a.href ? 0 : stats.routes.has(ctx.routeOf(a.href)) ? 2 : 1);
    const actions = (await enumerate(page, ctx))
      .filter(a => !done.has(a.id) && !routeDone.has(control(a)) && !(a.href && ctx.routeOf(a.href) === route))
      .sort((a, b) => rank(a) - rank(b));
    if (!actions.length || (visits.get(key) ?? 0) > 6) {
      const next = frontier.shift();
      if (!next) break;
      await page.goto(ctx.url(next), {waitUntil: 'networkidle', timeout: 25000}).catch(() => {});
      continue;
    }
    let id = await chooseWithModel(ctx, route, snapshot, actions);
    if (id) stats.modelChoices++;
    else (id = actions[0].id), stats.fallbackChoices++;
    const action = actions.find(a => a.id === id)!;
    done.add(action.id);
    routeDone.add(control(action));
    stats.steps++;
    const before = {url: page.url(), snap: await fingerprint(page), requests: events.requests};
    const errorsBefore = {responses: events.responses.length, pageErrors: events.pageErrors.length};
    // A failed click (element hidden/detached) is "not actionable", never evidence of a dead control.
    const click = async () => page.locator(`[data-ta-explore-id="${action.index}"]`).first().click({timeout: 5000}).then(() => true, () => false);
    let clicked = await click();
    await page.waitForTimeout(2000);
    let changed = page.url() !== before.url || (await fingerprint(page)) !== before.snap || events.requests > before.requests;
    if (!changed && clicked) {
      clicked = await click();
      await page.waitForTimeout(2000);
      changed = page.url() !== before.url || (await fingerprint(page)) !== before.snap || events.requests > before.requests;
    }
    trace.push({route, action: `${action.role} "${action.name}"`, changed, clicked, landed: ctx.routeOf(page.url())});
    const probe = {surface: 'web' as const, location: route, deviceProfile: ctx.spec.viewports[0], defectClass: 'dead-control'};
    if (changed) provenLive.add(route + action.name);
    // Decided at the end: a control proven live anywhere on this route later is not dead.
    // A submit control on a form the browser itself reports as invalid (empty required fields) is blocked by native
    // validation — expected behaviour, not a dead control. (Found as a false positive on a checkout form, 2026-11-26.)
    const blockedByValidation = !changed && clicked && !action.href && await page.locator(`[data-ta-explore-id="${action.index}"]`).first()
      .evaluate((el: any) => !!(el.form ?? el.closest?.('form')) && ['submit', ''].includes(String(el.type ?? '').toLowerCase()) && !(el.form ?? el.closest('form')).checkValidity())
      .catch(() => false);
    if (blockedByValidation) (trace[trace.length - 1] as any).blockedByValidation = true;
    if (!changed && clicked && !action.href && !blockedByValidation) deadCandidates.set(route + action.name, {route, action});
    for (const r of events.responses.slice(errorsBefore.responses).filter((r: any) => r.status >= 500))
      ctx.add({probe: {...probe, defectClass: 'http-5xx'}, status: 'failed', severity: 'P1', signature: `${r.method} ${r.template} ${r.status}`, title: `${r.method} ${r.template} returned ${r.status} after "${action.name}"`});
    for (const m of events.pageErrors.slice(errorsBefore.pageErrors))
      ctx.add({probe: {...probe, defectClass: 'page-error'}, status: 'failed', severity: 'P1', signature: m, title: `Uncaught exception after "${action.name}" on ${route}`});
    if (await page.locator('[role=dialog]').count()) await page.keyboard.press('Escape').catch(() => {});
    const landed = ctx.routeOf(page.url());
    if (landed !== route) ctx.outcome.coverage.push({surface: 'web', location: landed, deviceProfile: ctx.spec.viewports[0]});
  }
  for (const [key, c] of deadCandidates) {
    if (provenLive.has(key)) continue;
    stats.deadControls++;
    ctx.add({probe: {surface: 'web', location: c.route, deviceProfile: ctx.spec.viewports[0], defectClass: 'dead-control'}, status: 'failed', severity: 'P2', signature: `${c.action.role} "${c.action.name}"`, title: `Control "${c.action.name}" on ${c.route} does nothing (clicked twice, no screen, URL or network change)`});
  }
  ctx.outcome.explorer = {...stats, routes: [...stats.routes], trace};
}
