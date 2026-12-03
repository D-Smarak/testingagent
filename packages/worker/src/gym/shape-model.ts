/**
 * W10 X1.1 — `ta-gym` shape model (app-agnostic).
 *
 * A shape is a JSON-serialisable model of an app: routes, controls on each route, what each control does, gates,
 * timing, API operations and planted defects. The five frozen shapes are generated from seeds in
 * `scripts/ta-bench/gym/shapes.ts` (fixture data stays out of core), and their sha256 are recorded in
 * `scripts/ta-bench/gym-shapes.json`; a unit test regenerates and compares them. Changing a generator changes a hash:
 * bump `GYM_SHAPE_VERSION` and refreeze the manifest on purpose.
 *
 * Ground truth (which routes are reachable, which plants exist) is in the shape and is read by the oracle for scoring
 * only. The driver never puts a control's effect, a plant or a reachable-route list into an observation.
 */
import crypto from 'node:crypto';

export const GYM_SHAPE_VERSION = 1;


export type GymControlKind = 'button' | 'tap' | 'textField' | 'checkbox';
export type GymBand = 'top' | 'mid' | 'bottom';
export type GymValidation = 'email' | 'password' | 'phone' | 'otp' | 'digits' | 'nonempty' | 'name';

export type GymEffect =
  /** Push a route (or replace the stack top/whole stack). A `:id` in `to` inherits the current argument. */
  | {type: 'nav'; to: string; replace?: 'top' | 'stack'}
  /** List item: push an argument route with this item's argument. */
  | {type: 'nav-item'; to: string}
  /** Bottom/top tab: reset the stack to this tab root. */
  | {type: 'tab'; to: string}
  | {type: 'back'}
  | {type: 'dead'}
  /** Flip a label between two values (Follow ↔ Following); the screen changes, the route does not. */
  | {type: 'toggle'; labels: [string, string]}
  /** Validate the text fields on this screen; valid ⇒ go to `to` (if set), invalid ⇒ show an error line. */
  | {type: 'submit'; to?: string; replace?: 'top' | 'stack'}
  | {type: 'sign-in'; to: string}
  | {type: 'sign-out'; to: string}
  /** Leaves the app (share sheet, browser): the app goes to the background. */
  | {type: 'external'}
  /** Back-trap door: replaces the whole stack, so back no longer returns where you came from. */
  | {type: 'trap'; to: string};

export type GymControl = {
  /** Unique within the route; plant triggers name it. Never shown to the explorer. */
  key: string;
  kind: GymControlKind;
  label: string;
  hint?: string;
  band: GymBand;
  effect: GymEffect;
  /** Probability that the action does nothing this time (flaky transition). */
  flakyP?: number;
  /** Extra simulated settle time for this action. */
  slowMs?: number;
  /** API operations this action performs (`METHOD /path/shape`). */
  api?: string[];
  validation?: GymValidation;
  obscured?: boolean;
};

export type GymGate = 'guest' | 'auth' | {role: string};

export type GymRoute = {
  pattern: string;
  title: string;
  /** Tab roots show the tab bar. */
  tabRoot?: boolean;
  needsArg?: boolean;
  gate?: GymGate;
  controls: GymControl[];
  /** A list of items, each a `nav-item` control to `to`, laid out after the route's own mid controls. */
  list?: {
    to: string; items: number; labelStem: string;
    /** Items come before the route's own mid controls (feeds). */
    first?: boolean;
    /** Mixed feed: each item's target and label are drawn per run from these (weights sum to 1). */
    mix?: {to: string; labelStem: string; weight: number}[];
  };
  /** Static text lines (visible labels that are not controls). */
  texts?: string[];
  onEnterApi?: string[];
  enterMs?: number;
  /** Back does nothing on this route (maze back-trap). */
  backDisabled?: boolean;
};

export type GymTriggerStep =
  | {control: string; input?: 'valid' | 'invalid'}
  | {scroll: 'DOWN' | 'UP'}
  | {refresh: true};

export type GymSymptom = 'crash' | 'error-screen' | 'api-5xx' | 'stuck-spinner';

export type GymPlant = {
  id: string;
  route: string;
  /** Steps on one visit of the route, matched in order (other actions may come between them). */
  trigger: GymTriggerStep[];
  symptom: GymSymptom;
  /** For api-5xx: the operation that fails. */
  api?: string;
  note: string;
};

export type GymTiming = {
  observeMs: number; tapMs: number; settleMs: number; typeBaseMs: number; typePerCharMs: number;
  backMs: number; scrollMs: number; hideKeyboardMs: number; relaunchMs: number; screenshotMs: number; apiMs: number;
};

export type GymInterrupt = {
  id: string;
  route: string;
  p: number;
  title: string;
  controls: {label: string; kind: 'button' | 'tap'; to?: string}[];
};

/** One sign-in recipe step, like a project's `authSteps`. */
export type GymBootstrapStep =
  | {kind: 'tap'; text: string; optional?: boolean}
  | {kind: 'type'; field: string; text: string}
  | {kind: 'hideKeyboard'};

export type GymShape = {
  name: string;
  version: number;
  seed: number;
  description: string;
  screen: {width: number; height: number};
  start: string;
  /** Where a relaunch lands once signed in. */
  signedInStart: string;
  /** Route a role gate redirects to. */
  gateRoute?: string;
  /** The synthetic account (Class 0, invented). */
  account: {email: string; password: string; role: string};
  /** How a slot on this app is run: the sign-in recipe and the project's deny pattern (both explorer-side config). */
  slot?: {bootstrap?: GymBootstrapStep[]; denyPattern?: string};
  /** In-app interruptions (promo or reward pop-ups) shown on first entry to a route with probability `p` per run. */
  interrupts?: GymInterrupt[];
  routes: GymRoute[];
  plants: GymPlant[];
  timing: GymTiming;
};

export const DEFAULT_TIMING: GymTiming = {
  observeMs: 2000, tapMs: 350, settleMs: 2500, typeBaseMs: 600, typePerCharMs: 90,
  backMs: 400, scrollMs: 900, hideKeyboardMs: 600, relaunchMs: 7000, screenshotMs: 900, apiMs: 180,
};

// ---------------------------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------------------------

export type Rng = () => number;
export const pick = <T>(rng: Rng, xs: readonly T[]): T => xs[(rng() * xs.length) | 0];
export const int = (rng: Rng, lo: number, hi: number) => lo + ((rng() * (hi - lo + 1)) | 0);
export function shuffle<T>(rng: Rng, xs: T[]): T[] {
  for (let i = xs.length - 1; i > 0; i--) { const j = (rng() * (i + 1)) | 0; [xs[i], xs[j]] = [xs[j], xs[i]]; }
  return xs;
}
export const titleOf = (pattern: string) => {
  const seg = pattern.split('/').filter((s) => s && !s.startsWith(':')).at(-1) ?? 'Home';
  const words = seg.replace(/-/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
};
export const apiPath = (pattern: string) => `/api/v1${pattern === '/' ? '' : pattern}`;
export const depthOf = (pattern: string) => pattern.split('/').filter((s) => s && !s.startsWith(':')).length;

/** Mutable builder shared by the shape generators (`scripts/ta-bench/gym/shapes.ts`). */
export class GymShapeBuilder {
  readonly routes = new Map<string, GymRoute>();
  readonly plants: GymPlant[] = [];
  private keyCounter = 0;
  constructor(readonly rng: Rng) {}

  route(pattern: string, opts: Partial<Omit<GymRoute, 'pattern' | 'controls'>> = {}): GymRoute {
    if (this.routes.has(pattern)) throw new Error(`duplicate route ${pattern}`);
    const r: GymRoute = {pattern, title: opts.title ?? titleOf(pattern), controls: [], ...opts, needsArg: pattern.includes(':id') || undefined};
    if (!r.needsArg) delete r.needsArg;
    if (!r.onEnterApi) r.onEnterApi = [`GET ${apiPath(pattern)}`];
    this.routes.set(pattern, r);
    return r;
  }
  get(pattern: string): GymRoute {
    const r = this.routes.get(pattern);
    if (!r) throw new Error(`unknown route ${pattern}`);
    return r;
  }
  control(pattern: string, c: Omit<GymControl, 'key'> & {key?: string}): GymControl {
    const r = this.get(pattern);
    const key = c.key ?? `c${this.keyCounter++}`;
    if (r.controls.some((x) => x.key === key)) throw new Error(`duplicate control ${key} on ${pattern}`);
    const ctl = {...c, key} as GymControl;
    r.controls.push(ctl);
    return ctl;
  }
  back(pattern: string, label = 'Back') { return this.control(pattern, {key: 'back', kind: 'button', label, band: 'top', effect: {type: 'back'}}); }
  nav(from: string, to: string, opts: Partial<GymControl> = {}) {
    return this.control(from, {key: `nav:${to}`, kind: 'button', label: this.routes.get(to)?.title ?? titleOf(to), band: 'mid', effect: {type: 'nav', to}, ...opts});
  }
  field(pattern: string, key: string, label: string, validation: GymValidation, opts: Partial<GymControl> = {}) {
    return this.control(pattern, {key: `field:${key}`, kind: 'textField', label, hint: opts.hint ?? label, band: 'mid', effect: {type: 'dead'}, validation, ...opts});
  }
  submit(pattern: string, label: string, to?: string, opts: Partial<GymControl> = {}) {
    return this.control(pattern, {key: 'submit', kind: 'button', label, band: 'mid', effect: {type: 'submit', ...(to ? {to} : {})}, api: [`POST ${apiPath(pattern)}`], ...opts});
  }
  noise(pattern: string, counts: {dead?: number; toggle?: number; external?: number}) {
    const deadLabels = ['Learn more', 'Banner', 'Info', 'See details', 'Tip', 'Badge', 'Avatar', 'Status', 'Help', 'Promo', 'Card', 'Image'];
    const toggleLabels: [string, string][] = [['Like', 'Liked'], ['Follow', 'Following'], ['Save', 'Saved'], ['Notify me', 'Notifications on'], ['Subscribe', 'Subscribed'], ['Mute', 'Unmute'], ['Show more', 'Show less']];
    const externalLabels = ['Share', 'Open in browser', 'Rate us', 'Send feedback by email'];
    const have = (t: string) => this.get(pattern).controls.filter((c) => c.key.startsWith(t + ':')).length;
    const d0 = have('dead'), t0 = have('toggle'), e0 = have('external');
    for (let j = 0; j < (counts.dead ?? 0); j++) { const i = d0 + j; this.control(pattern, {key: `dead:${i}`, kind: this.rng() < 0.5 ? 'tap' : 'button', label: `${pick(this.rng, deadLabels)}${i ? ' ' + (i + 1) : ''}`, band: 'mid', effect: {type: 'dead'}}); }
    for (let j = 0; j < (counts.toggle ?? 0); j++) {
      const i = t0 + j;
      const [a, b] = pick(this.rng, toggleLabels);
      this.control(pattern, {key: `toggle:${i}`, kind: 'button', label: a, band: 'mid', effect: {type: 'toggle', labels: [a, b]}, api: [`POST ${apiPath(pattern)}/${a.toLowerCase().replace(/\s+/g, '-')}`]});
    }
    for (let j = 0; j < (counts.external ?? 0); j++) { const i = e0 + j; this.control(pattern, {key: `external:${i}`, kind: 'button', label: pick(this.rng, externalLabels), band: i % 2 ? 'mid' : 'top', effect: {type: 'external'}}); }
  }
  plant(p: GymPlant) { this.plants.push(p); }

  build(meta: Omit<GymShape, 'routes' | 'plants' | 'version' | 'timing'> & {timing?: Partial<GymTiming>}): GymShape {
    for (const p of this.plants) {
      const r = this.get(p.route);
      for (const t of p.trigger) if ('control' in t && !r.controls.some((c) => c.key === t.control) && !/^item:\d+$/.test(t.control)) throw new Error(`plant ${p.id}: no control ${t.control} on ${p.route}`);
      if (p.symptom === 'api-5xx') {
        const ops = new Set([...(r.onEnterApi ?? []), ...r.controls.flatMap((c) => c.api ?? [])]);
        if (!p.api || !ops.has(p.api)) throw new Error(`plant ${p.id}: api ${p.api} is not an operation of ${p.route}`);
      }
    }
    for (const r of this.routes.values()) {
      for (const c of r.controls) {
        const to = 'to' in c.effect ? c.effect.to : undefined;
        if (to && !this.routes.has(to)) throw new Error(`control ${c.key} on ${r.pattern} points to unknown route ${to}`);
      }
      if (r.list && !this.routes.has(r.list.to)) throw new Error(`list on ${r.pattern} points to unknown route ${r.list.to}`);
      for (const m of r.list?.mix ?? []) if (!this.routes.has(m.to)) throw new Error(`list mix on ${r.pattern} points to unknown route ${m.to}`);
    }
    for (const it of meta.interrupts ?? []) {
      if (!this.routes.has(it.route)) throw new Error(`interrupt ${it.id} on unknown route ${it.route}`);
      for (const c of it.controls) if (c.to && !this.routes.has(c.to)) throw new Error(`interrupt ${it.id} points to unknown route ${c.to}`);
    }
    return {...meta, version: GYM_SHAPE_VERSION, timing: {...DEFAULT_TIMING, ...meta.timing}, routes: [...this.routes.values()], plants: this.plants};
  }
}

export function tabBar(b: GymShapeBuilder, roots: {pattern: string; label: string}[]) {
  for (const root of roots) {
    for (const t of roots) b.control(root.pattern, {key: `tab:${t.pattern}`, kind: 'tap', label: t.label, band: 'bottom', effect: {type: 'tab', to: t.pattern}});
  }
}


/** Canonical JSON (sorted keys) so the hash does not depend on key insertion order. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export const shapeSha256 = (shape: GymShape) => crypto.createHash('sha256').update(canonicalJson(shape)).digest('hex');

// ---------------------------------------------------------------------------------------------------------------
// Ground truth (scoring only): reachable routes for the shape's account.
// ---------------------------------------------------------------------------------------------------------------

export function gateAllows(gate: GymGate | undefined, signedIn: boolean, role: string): 'ok' | 'redirect-sign-in' | 'redirect-gate' | 'redirect-home' {
  if (!gate) return 'ok';
  if (gate === 'guest') return signedIn ? 'redirect-home' : 'ok';
  if (!signedIn) return 'redirect-sign-in';
  if (gate === 'auth') return 'ok';
  return gate.role === role ? 'ok' : 'redirect-gate';
}

/** Routes reachable by the UI for the shape's account (BFS over signed-out and signed-in phases). */
export function reachableRoutes(shape: GymShape, role = shape.account.role): Set<string> {
  const byPattern = new Map(shape.routes.map((r) => [r.pattern, r]));
  const seen = new Set<string>(); // `${signedIn}|${pattern}`
  const reached = new Set<string>();
  const queue: [boolean, string][] = [];
  const signInRoute = shape.routes.find((r) => r.controls.some((c) => c.effect.type === 'sign-in'))?.pattern;
  const visit = (signedIn: boolean, pattern: string) => {
    const r = byPattern.get(pattern);
    if (!r) return;
    const g = gateAllows(r.gate, signedIn, role);
    const target = g === 'ok' ? pattern : g === 'redirect-gate' ? shape.gateRoute : g === 'redirect-home' ? shape.signedInStart : signInRoute;
    if (!target) return;
    const k = `${signedIn}|${target}`;
    if (seen.has(k)) return;
    seen.add(k);
    reached.add(target);
    queue.push([signedIn, target]);
  };
  visit(false, shape.start);
  while (queue.length) {
    const [signedIn, pattern] = queue.shift()!;
    const r = byPattern.get(pattern)!;
    for (const c of r.controls) {
      const e = c.effect;
      if (e.type === 'nav' || e.type === 'tab' || e.type === 'trap' || e.type === 'nav-item') visit(signedIn, e.to);
      else if (e.type === 'submit' && e.to) visit(signedIn, e.to);
      else if (e.type === 'sign-in') visit(true, e.to);
      else if (e.type === 'sign-out') visit(false, e.to);
    }
    if (r.list) { visit(signedIn, r.list.to); for (const m of r.list.mix ?? []) visit(signedIn, m.to); }
    for (const it of shape.interrupts ?? []) if (it.route === pattern) for (const c of it.controls) if (c.to) visit(signedIn, c.to);
  }
  return reached;
}

/** Plants whose route is reachable for the account. */
export function reachablePlants(shape: GymShape, role = shape.account.role): GymPlant[] {
  const routes = reachableRoutes(shape, role);
  return shape.plants.filter((p) => routes.has(p.route));
}

export type ShapeStats = {seed: number; version: number; sha256: string; routes: number; argumentRoutes: number; reachableRoutes: number; plants: number; reachablePlants: number; controls: number; apiOps: number};

export function shapeStats(shape: GymShape): ShapeStats {
  const ops = new Set<string>();
  for (const r of shape.routes) { for (const o of r.onEnterApi ?? []) ops.add(o); for (const c of r.controls) for (const o of c.api ?? []) ops.add(o); }
  return {
    seed: shape.seed, version: shape.version, sha256: shapeSha256(shape), routes: shape.routes.length,
    argumentRoutes: shape.routes.filter((r) => r.needsArg).length, reachableRoutes: reachableRoutes(shape).size,
    plants: shape.plants.length, reachablePlants: reachablePlants(shape).length,
    controls: shape.routes.reduce((n, r) => n + r.controls.length + (r.list?.items ?? 0), 0), apiOps: ops.size,
  };
}
