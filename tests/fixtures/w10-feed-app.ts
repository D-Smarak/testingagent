/**
 * W10 X2.2 scripted fake app (Tier S-style, synthetic data only) for the return-by-recipe measurement.
 *
 * A small social/shop app with a feed, products and chats whose texts (captions, user handles, prices) and order come
 * from a per-build seed. Build "A" and its "drifted" build "B" have the same structure (same screens, same chrome,
 * same number of list items) but different feed texts, a different order, and a promo banner that shifts the lists.
 * Each driver instance also has run-to-run flakiness from its own seed: lists that render late after a navigation,
 * and the occasional tap that does nothing.
 */
import {abstractStateHash, type ExploreAction, type ExploreStepAction, type ExploreStepRecord} from '../../packages/worker/src/engines/flutter/explore-graph.ts';
import type {DriverActResult, DriverObservation, ExploreDriver} from '../../packages/worker/src/engines/flutter/explore-driver.ts';
import {annotateStep, type AddressedRecord} from '../../packages/worker/src/engines/flutter/world-recipes.ts';

export const SCREEN = {width: 1080, height: 2340};
export const SYNTHETIC_PASSWORD = 'Synthetic#Pass1';
const EMAIL = 'ta.user.a@example.test';

export function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13; s >>>= 0; s ^= s >> 17; s ^= s << 5; s >>>= 0;
    return s / 0x100000000;
  };
}

export type BuildSpec = {name: string; seed: number; bannerShiftPx: number};
export const BUILD_A: BuildSpec = {name: 'A', seed: 101, bannerShiftPx: 0};
export const BUILD_B_DRIFTED: BuildSpec = {name: 'B', seed: 977, bannerShiftPx: 60};

type Control = {key: string; kind: ExploreAction['kind']; label: string; hint?: string; obscured?: boolean; x: number; y: number; w: number; h: number; go?: string; list?: boolean};

const WORDS = ['Sunset', 'Momo', 'Trek', 'Festival', 'Coffee', 'Rain', 'Temple', 'Market', 'Football', 'Guitar', 'Lake', 'Garden', 'Street', 'Kite', 'Dance'];
const NAMES = ['aarav', 'sita', 'bikash', 'maya', 'rohan', 'anita', 'kiran', 'nisha', 'suman', 'priya'];

function content(spec: BuildSpec) {
  const r = rng(spec.seed);
  const pick = <T>(a: T[]) => a[Math.floor(r() * a.length)];
  const shuffle = <T>(a: T[]) => { const b = [...a]; for (let i = b.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [b[i], b[j]] = [b[j], b[i]]; } return b; };
  const posts = shuffle([1, 2, 3, 4, 5].map(i => ({id: 100 + i, caption: `${pick(WORDS)} ${pick(WORDS).toLowerCase()} and a long day out with friends by @${pick(NAMES)}`, likes: Math.floor(r() * 900) + 100, author: `@${pick(NAMES)}_${i}`})));
  const products = shuffle([1, 2, 3, 4].map(i => ({id: 500 + i, title: `${pick(WORDS)} pack Rs. ${Math.floor(r() * 4000) + 200}`})));
  const threads = shuffle([1, 2, 3].map(i => ({id: 900 + i, name: `@${pick(NAMES)}${i}`})));
  return {posts, products, threads};
}

/** The screens of the app for a build. Routes with `:id` take the id of the item that opened them. */
function screens(spec: BuildSpec, c: ReturnType<typeof content>): Record<string, (id?: number) => Control[]> {
  const shift = spec.bannerShiftPx;
  const nav: Control[] = ['Home', 'Shop', 'Messages', 'Profile'].map((label, i) => ({key: `nav-${label}`, kind: 'button', label, x: 20 + i * 265, y: 2160, w: 240, h: 140, go: `/${label.toLowerCase()}`}));
  return {
    '/welcome': () => [
      {key: 'signin', kind: 'button', label: 'Sign In', x: 140, y: 1500, w: 800, h: 140, go: '/sign-in'},
      {key: 'create', kind: 'button', label: 'Create account', x: 140, y: 1700, w: 800, h: 140, go: '/sign-up'},
    ],
    '/sign-up': () => [{key: 'su-name', kind: 'textField', label: '', hint: 'Full name', x: 80, y: 600, w: 920, h: 140}, {key: 'su-back', kind: 'button', label: 'Back', x: 20, y: 120, w: 160, h: 120, go: 'back'}],
    '/sign-in': () => [
      {key: 'email', kind: 'textField', label: '', hint: 'Email', x: 80, y: 700, w: 920, h: 140},
      {key: 'password', kind: 'textField', label: '', hint: 'Password', obscured: true, x: 80, y: 900, w: 920, h: 140},
      {key: 'submit', kind: 'button', label: 'Sign In', x: 80, y: 1150, w: 920, h: 140, go: 'login'},
    ],
    '/home': () => [
      {key: 'search', kind: 'button', label: 'Search', x: 900, y: 120, w: 140, h: 120, go: '/search'},
      ...c.posts.flatMap((p, i) => [
        {key: `post-${p.id}`, kind: 'tap' as const, label: p.caption, x: 40, y: 420 + shift + i * 280, w: 1000, h: 180, go: `/post/${p.id}`, list: true},
        {key: `like-${p.id}`, kind: 'button' as const, label: `♥ ${p.likes}`, x: 40, y: 610 + shift + i * 280, w: 200, h: 70, list: true},
      ]),
      ...nav,
    ],
    '/post/:id': () => [
      {key: 'back', kind: 'button', label: 'Back', x: 20, y: 120, w: 160, h: 120, go: 'back'},
      {key: 'comment', kind: 'button', label: 'Comment', x: 40, y: 1500, w: 300, h: 120},
      {key: 'share', kind: 'button', label: 'Share', x: 380, y: 1500, w: 300, h: 120},
      {key: 'comment-field', kind: 'textField', label: '', hint: 'Add a comment', x: 40, y: 1700, w: 1000, h: 140},
    ],
    '/profile': () => [
      {key: 'edit', kind: 'button', label: 'Edit profile', x: 40, y: 500, w: 480, h: 120, go: '/profile/edit'},
      {key: 'settings', kind: 'button', label: 'Settings', x: 560, y: 500, w: 480, h: 120, go: '/settings'},
      ...c.posts.slice(0, 3).map((p, i) => ({key: `mypost-${p.id}`, kind: 'tap' as const, label: p.caption, x: 40, y: 700 + shift + i * 300, w: 1000, h: 250, go: `/post/${p.id}`, list: true})),
      ...nav,
    ],
    '/profile/edit': () => [
      {key: 'back', kind: 'button', label: 'Back', x: 20, y: 120, w: 160, h: 120, go: 'back'},
      {key: 'display-name', kind: 'textField', label: '', hint: 'Display name', x: 40, y: 600, w: 1000, h: 140},
      {key: 'save', kind: 'button', label: 'Save', x: 40, y: 900, w: 1000, h: 140, go: 'back'},
    ],
    '/settings': () => [
      {key: 'back', kind: 'button', label: 'Back', x: 20, y: 120, w: 160, h: 120, go: 'back'},
      ...['Notifications', 'Privacy', 'Language'].map((label, i) => ({key: `set-${label}`, kind: 'button' as const, label, x: 40, y: 500 + i * 200, w: 1000, h: 160, go: `/settings/${label.toLowerCase()}`})),
    ],
    '/settings/notifications': () => [{key: 'back', kind: 'button', label: 'Back', x: 20, y: 120, w: 160, h: 120, go: 'back'}, {key: 'push', kind: 'checkbox', label: 'Push notifications', x: 40, y: 500, w: 1000, h: 140}],
    '/settings/privacy': () => [{key: 'back', kind: 'button', label: 'Back', x: 20, y: 120, w: 160, h: 120, go: 'back'}, {key: 'private', kind: 'checkbox', label: 'Private account', x: 40, y: 500, w: 1000, h: 140}],
    '/settings/language': () => [{key: 'back', kind: 'button', label: 'Back', x: 20, y: 120, w: 160, h: 120, go: 'back'},
      ...['English', 'नेपाली'].map((label, i) => ({key: `lang-${i}`, kind: 'button' as const, label, x: 40, y: 500 + i * 200, w: 1000, h: 160}))],
    '/shop': () => [
      {key: 'cart', kind: 'button', label: 'Cart', x: 900, y: 120, w: 140, h: 120, go: '/cart'},
      ...c.products.map((p, i) => ({key: `prod-${p.id}`, kind: 'tap' as const, label: p.title, x: 40 + (i % 2) * 520, y: 450 + shift + Math.floor(i / 2) * 600, w: 480, h: 520, go: `/product/${p.id}`, list: true})),
      ...nav,
    ],
    '/product/:id': () => [
      {key: 'back', kind: 'button', label: 'Back', x: 20, y: 120, w: 160, h: 120, go: 'back'},
      {key: 'add', kind: 'button', label: 'Add to cart', x: 40, y: 1600, w: 480, h: 140, go: '/cart'},
      {key: 'buy', kind: 'button', label: 'Buy now', x: 560, y: 1600, w: 480, h: 140, go: '/checkout'},
    ],
    '/cart': () => [{key: 'back', kind: 'button', label: 'Back', x: 20, y: 120, w: 160, h: 120, go: 'back'}, {key: 'checkout', kind: 'button', label: 'Checkout', x: 40, y: 1800, w: 1000, h: 140, go: '/checkout'}],
    '/checkout': () => [{key: 'back', kind: 'button', label: 'Back', x: 20, y: 120, w: 160, h: 120, go: 'back'}, {key: 'address', kind: 'textField', label: '', hint: 'Delivery address', x: 40, y: 600, w: 1000, h: 140}],
    '/messages': () => [
      ...c.threads.map((t, i) => ({key: `thread-${t.id}`, kind: 'tap' as const, label: t.name, x: 40, y: 450 + shift + i * 220, w: 1000, h: 180, go: `/chat/${t.id}`, list: true})),
      ...nav,
    ],
    '/chat/:id': () => [
      {key: 'back', kind: 'button', label: 'Back', x: 20, y: 120, w: 160, h: 120, go: 'back'},
      {key: 'msg', kind: 'textField', label: '', hint: 'Message', x: 40, y: 1950, w: 800, h: 140},
      {key: 'send', kind: 'button', label: 'Send', x: 860, y: 1950, w: 180, h: 140},
    ],
    '/search': () => [
      {key: 'back', kind: 'button', label: 'Back', x: 20, y: 120, w: 160, h: 120, go: 'back'},
      {key: 'q', kind: 'textField', label: '', hint: 'Search', x: 200, y: 120, w: 840, h: 120},
    ],
    '/search/results': () => [
      {key: 'back', kind: 'button', label: 'Back', x: 20, y: 120, w: 160, h: 120, go: 'back'},
      ...c.posts.slice(0, 3).map((p, i) => ({key: `res-${p.id}`, kind: 'tap' as const, label: p.caption, x: 40, y: 450 + shift + i * 260, w: 1000, h: 200, go: `/post/${p.id}`, list: true})),
    ],
  };
}

const patternOf = (route: string) => route.replace(/\/\d+$/, '/:id');

export class FeedAppDriver implements ExploreDriver {
  readonly kind = 'fake' as const;
  readonly deviceId: string;
  private stack: string[] = ['/welcome'];
  private loggedIn = false;
  private values = new Map<string, string>();
  /** Observations left before a late-rendering list appears (1 or 2 after a navigation that rendered late). */
  private lateLeft = 0;
  private readonly r: () => number;
  private readonly screens: ReturnType<typeof screens>;
  private clock = 0;
  taps = 0;
  droppedTaps = 0;

  constructor(readonly spec: BuildSpec, readonly flake: {seed: number; lateRenderP: number; dropTapP: number} = {seed: 1, lateRenderP: 0, dropTapP: 0}) {
    this.deviceId = `fake-${spec.name}-${flake.seed}`;
    this.r = rng(flake.seed * 7919 + spec.seed);
    this.screens = screens(spec, content(spec));
  }

  get route() { return this.stack.at(-1)!; }

  private controls(): Control[] {
    const route = this.route;
    const all = this.screens[patternOf(route)]?.() ?? [];
    return this.lateLeft > 0 ? all.filter(c => !c.list) : all;
  }

  private toAction(c: Control): ExploreAction {
    const box = {left: c.x, top: c.y, right: c.x + c.w, bottom: c.y + c.h};
    const value = this.values.get(c.key);
    return {id: c.key, controlKey: c.key, kind: c.kind, label: c.kind === 'textField' ? (c.obscured ? '' : value ?? '') : c.label, hint: c.hint ?? '', identifier: '', obscured: !!c.obscured,
      focused: false, enabled: true, box, center: [c.x + Math.round(c.w / 2), c.y + Math.round(c.h / 2)], ...(c.kind !== 'textField' ? {selector: {text: c.label}} : {})};
  }

  async observe(): Promise<DriverObservation> {
    const actions = this.controls().map(c => this.toAction(c));
    if (this.lateLeft > 0) this.lateLeft--;
    const labels = actions.map(a => a.label).filter(Boolean);
    this.clock += 50;
    return {route: this.route, stateId: abstractStateHash(this.route, actions, false, SCREEN.height).stateId, actions, labels, foreground: true, screen: SCREEN, atMs: this.clock};
  }

  private go(to: string) {
    if (to === 'back') { if (this.stack.length > 1) this.stack.pop(); }
    else if (to === 'login') {
      if (this.values.get('email') === EMAIL && this.values.get('password') === SYNTHETIC_PASSWORD) { this.loggedIn = true; this.stack = ['/home']; }
      else return;
    } else if (/^\/(home|shop|messages|profile)$/.test(to)) this.stack = [to];
    else this.stack.push(to);
    this.values.clear();
    if (this.r() < this.flake.lateRenderP) this.lateLeft = 1 + Math.floor(this.r() * 2);
  }

  async act(step: ExploreStepAction, _target?: ExploreAction): Promise<DriverActResult> {
    this.clock += 300;
    const controls = this.controls();
    if (step.kind === 'tap' || step.kind === 'double-tap' || step.kind === 'long-press') {
      const c = controls.find(x => x.key === step.actionId);
      if (!c) return {performed: false, reason: 'no such control', elapsedMs: 300};
      this.taps++;
      if (this.r() < this.flake.dropTapP) { this.droppedTaps++; return {performed: true, inputVia: 'sim', elapsedMs: 300}; }
      if (c.go) this.go(c.go);
      return {performed: true, inputVia: 'sim', elapsedMs: 300};
    }
    if (step.kind === 'type') {
      const c = controls.find(x => x.key === step.actionId && x.kind === 'textField');
      if (!c) return {performed: false, reason: 'no such field', elapsedMs: 300};
      this.values.set(c.key, step.text);
      return {performed: true, inputVia: 'sim', elapsedMs: 300};
    }
    if (step.kind === 'ime-submit') {
      if (patternOf(this.route) === '/search' && this.values.get('q')) this.go('/search/results');
      return {performed: true, inputVia: 'sim', elapsedMs: 300};
    }
    if (step.kind === 'back') { this.go('back'); return {performed: true, inputVia: 'sim', elapsedMs: 300}; }
    if (step.kind === 'relaunch') { await this.relaunch(); return {performed: true, inputVia: 'sim', elapsedMs: 300}; }
    return {performed: true, inputVia: 'sim', elapsedMs: 300};
  }

  async screenshot() { return {ok: false, reason: 'fake'}; }
  async relaunch() { this.stack = ['/welcome']; this.loggedIn = false; this.values.clear(); this.lateLeft = 0; }
  async close() {}
}

/**
 * A systematic scripted explorer for the fake (stands in for a recorded run): from each screen try the first untried
 * control (typing synthetic text into fields, signing in with the synthetic account), go back when a screen is done,
 * relaunch when stuck. Produces annotated trace records exactly as the live loop would record them.
 */
export async function exploreFake(driver: FeedAppDriver, maxSteps = 260): Promise<AddressedRecord[]> {
  const trace: AddressedRecord[] = [];
  const tried = new Map<string, Set<string>>();
  let obs = await driver.observe();
  for (let step = 0; step < maxSteps; step++) {
    const done = tried.get(obs.stateId) ?? new Set<string>();
    tried.set(obs.stateId, done);
    let action: ExploreStepAction | undefined, secretRef: AddressedRecord['secretRef'];
    const route = patternOf(obs.route ?? '');
    if (route === '/sign-in') {
      const email = obs.actions.find(a => a.hint === 'Email')!, pw = obs.actions.find(a => a.hint === 'Password')!, submit = obs.actions.find(a => a.label === 'Sign In')!;
      if (!done.has('email')) { done.add('email'); action = {kind: 'type', actionId: email.id, label: 'Email', center: email.center, text: EMAIL}; }
      else if (!done.has('password')) { done.add('password'); action = {kind: 'type', actionId: pw.id, label: 'Password', center: pw.center, text: SYNTHETIC_PASSWORD, isSecret: true, redactedText: '[REDACTED]'}; secretRef = {role: 'userA', field: 'password'}; }
      else { done.add('submit'); action = {kind: 'tap', actionId: submit.id, label: submit.label, center: submit.center}; }
    } else if (route === '/search' && !done.has('q')) {
      const q = obs.actions.find(a => a.hint === 'Search')!;
      done.add('q');
      action = {kind: 'type', actionId: q.id, label: 'Search', center: q.center, text: 'momo'};
    } else if (route === '/search' && !done.has('submit')) {
      done.add('submit');
      action = {kind: 'ime-submit'};
    } else {
      const next = obs.actions.find(a => !done.has(a.id) && a.kind !== 'textField' && a.label !== 'Back');
      if (next) { done.add(next.id); action = {kind: 'tap', actionId: next.id, label: next.label, center: next.center}; }
      else if (obs.actions.some(a => a.label === 'Back')) {
        const back = obs.actions.find(a => a.label === 'Back')!;
        action = {kind: 'tap', actionId: back.id, label: back.label, center: back.center};
      } else action = {kind: 'relaunch'};
    }
    const before = obs;
    await driver.act(action, before.actions.find(a => 'actionId' in action! && a.id === (action as any).actionId));
    obs = await driver.observe();
    const rec: ExploreStepRecord = {step, at: new Date(0).toISOString(), source: 'rule', fromRoute: before.route ?? '', fromState: before.stateId, action,
      toRoute: obs.route ?? '', toState: obs.stateId, changed: obs.stateId !== before.stateId};
    trace.push(annotateStep(rec, before.actions, SCREEN, {route: obs.route, actions: obs.actions}, secretRef));
  }
  return trace;
}
