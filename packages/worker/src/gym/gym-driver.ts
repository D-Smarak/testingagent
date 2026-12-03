/**
 * W10 X1.1 — `ta-gym`: a pure TypeScript `ExploreDriver` over a seeded app shape.
 *
 * The app model runs on simulated time (`atMs`): every observe, action, screenshot and relaunch advances the clock
 * by the shape's timing table, so a 5-minute slot takes milliseconds of wall time. Flaky transitions draw from a
 * per-run seeded PRNG, so the same (shape, seed, policy) always produces the same run.
 *
 * Separation of ground truth: the driver's observations carry only what a real driver could see — route (as the route
 * log reports it), the visible controls with their labels and boxes, visible text, the keyboard, foreground and the
 * UI health signals a bridge reports. Control effects, plant definitions and the reachable-route list stay inside;
 * the `GymOracle` reads them for scoring and is never handed to the explorer.
 */
import crypto from 'node:crypto';
import {deriveSeed, mulberry32} from '../../../contracts/src/experiment-stats.ts';
import type {Bounds} from '../android/diagnostics.ts';
import {abstractStateHash, normalizeTextForHash, type ExploreAction, type ExploreActionKind, type ExploreStepAction} from '../engines/flutter/explore-graph.ts';
import type {DriverActResult, DriverObservation, DriverScreenshot, ExploreDriver} from '../engines/flutter/explore-driver.ts';
import {gateAllows, reachablePlants, reachableRoutes, type GymControl, type GymInterrupt, type GymPlant, type GymRoute, type GymShape, type GymSymptom, type GymTriggerStep, type GymValidation} from './shape-model.ts';

const VISIBLE_ROWS = 11;
const ROW_TOP = 420;
const ROW_PITCH = 150;
const ROW_HALF = 60;
const IME_TOP_FRACTION = 0.58;

type Frame = {
  pattern: string;
  arg?: number;
  offset: number;
  values: Map<string, string>;
  validity: Map<string, boolean>;
  toggles: Map<string, number>;
  history: GymTriggerStep[];
  formError?: string;
  toast?: string;
  errorScreen?: string;
  spinner?: boolean;
  overlay?: GymInterrupt;
};

type ApiOp = NonNullable<DriverActResult['apiOps']>[number];

/** One placed, visible control as the explorer sees it, plus the internal control it maps to. */
type Placed = {action: ExploreAction; control: GymControl; itemIndex?: number};

export type PlantFire = {plantId: string; symptom: GymSymptom; route: string; actOrdinal: number; atMs: number};

const VALIDATORS: Record<GymValidation, (s: string) => boolean> = {
  email: (s) => /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(s),
  password: (s) => s.length >= 8,
  phone: (s) => /^\+?\d{7,15}$/.test(s),
  otp: (s) => /^\d{4,8}$/.test(s),
  digits: (s) => /^\d+$/.test(s),
  nonempty: (s) => s.trim().length > 0,
  name: (s) => /^[\p{L} .'-]{2,40}$/u.test(s),
};

const sha6Memo = new Map<string, string>();
const sha6 = (raw: string) => {
  let v = sha6Memo.get(raw);
  if (v === undefined) {
    v = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 6);
    if (sha6Memo.size > 50_000) sha6Memo.clear();
    sha6Memo.set(raw, v);
  }
  return v;
};
const normMemo = new Map<string, string>();
const normText = (label: string) => {
  let v = normMemo.get(label);
  if (v === undefined) {
    v = normalizeTextForHash(label);
    if (normMemo.size > 50_000) normMemo.clear();
    normMemo.set(label, v);
  }
  return v;
};
const concrete = (pattern: string, arg?: number) => (arg === undefined ? pattern : pattern.replace(/:id/g, String(arg)));
const kindOf = (c: GymControl): ExploreActionKind => (c.kind === 'textField' ? 'textField' : c.kind === 'button' ? 'button' : 'tap');
const inBox = (b: Bounds, x: number, y: number) => x >= b.left && x <= b.right && y >= b.top && y <= b.bottom;

/** The simulated app: routes, stacks per tab branch, session, clock. Internal to the gym. */
class GymApp {
  readonly routes: Map<string, GymRoute>;
  atMs = 0;
  acts = 0;
  foreground = true;
  signedIn = false;
  branch = 'main';
  branches = new Map<string, Frame[]>();
  imeField?: string;
  readonly fires: PlantFire[] = [];
  readonly visited = new Map<string, number>(); // pattern -> first atMs
  readonly apiSeen = new Set<string>();
  crashes = 0;
  private readonly plantsByRoute = new Map<string, GymPlant[]>();
  private readonly rng: () => number;
  private readonly signInPattern: string;
  /** Per-run variation: feed lengths and the order of content on tab roots change between sessions. */
  private readonly listItems = new Map<string, number>();
  private readonly midOrder = new Map<string, GymControl[]>();
  private readonly itemTargets = new Map<string, {to: string; labelStem: string}[]>();
  private readonly interruptsShown = new Set<string>();
  /** Per-run network/backend speed: multiplies screen-load and slow-action times (0.6–1.6). */
  readonly slowFactor: number;

  constructor(readonly shape: GymShape, private readonly seed: number) {
    this.routes = new Map(shape.routes.map((r) => [r.pattern, r]));
    for (const p of shape.plants) this.plantsByRoute.set(p.route, [...(this.plantsByRoute.get(p.route) ?? []), p]);
    this.rng = mulberry32(deriveSeed(seed, `gym:${shape.name}`));
    this.signInPattern = shape.routes.find((x) => x.controls.some((c) => c.effect.type === 'sign-in'))?.pattern ?? shape.start;
    this.slowFactor = 0.6 + mulberry32(deriveSeed(seed, 'network'))();
    this.launch();
  }

  /** Simulated durations vary ±30% around the timing table. */
  private jitter(ms: number): number { return Math.round(ms * (0.75 + this.rng() * 0.55)); }

  itemCount(r: GymRoute): number {
    if (!r.list) return 0;
    let n = this.listItems.get(r.pattern);
    if (n === undefined) {
      const u = mulberry32(deriveSeed(this.seed, `list:${r.pattern}`))();
      n = Math.max(1, Math.round(r.list.items * (0.7 + 0.6 * u)));
      this.listItems.set(r.pattern, n);
    }
    return n;
  }

  /** Item k of a list: its target and label (mixed feeds draw them per run). */
  itemTarget(r: GymRoute, k: number): {to: string; labelStem: string} {
    const list = r.list!;
    if (!list.mix?.length) return list;
    let xs = this.itemTargets.get(r.pattern);
    if (!xs) {
      const rng = mulberry32(deriveSeed(this.seed, `mix:${r.pattern}`));
      xs = Array.from({length: list.items * 2}, () => {
        let u = rng();
        for (const m of list.mix!) { if ((u -= m.weight) < 0) return m; }
        return list.mix!.at(-1)!;
      });
      this.itemTargets.set(r.pattern, xs);
    }
    return xs[k] ?? list;
  }

  midControls(r: GymRoute): GymControl[] {
    let xs = this.midOrder.get(r.pattern);
    if (!xs) {
      xs = r.controls.filter((c) => c.band === 'mid');
      if (r.tabRoot) {
        const rng = mulberry32(deriveSeed(this.seed, `mid:${r.pattern}`));
        xs = [...xs];
        for (let i = xs.length - 1; i > 0; i--) { const j = (rng() * (i + 1)) | 0; [xs[i], xs[j]] = [xs[j], xs[i]]; }
      }
      this.midOrder.set(r.pattern, xs);
    }
    return xs;
  }

  get stack(): Frame[] { return this.branches.get(this.branch)!; }
  get top(): Frame { return this.stack[this.stack.length - 1]; }

  private frame(pattern: string, arg?: number): Frame {
    return {pattern, arg, offset: 0, values: new Map(), validity: new Map(), toggles: new Map(), history: []};
  }

  /** Resolve gates; returns the frame actually shown and the API calls of entering it. */
  private enter(pattern: string, arg: number | undefined, ops: ApiOp[]): {frame: Frame; ms: number} {
    const r = this.routes.get(pattern);
    if (!r) throw new Error(`gym: unknown route ${pattern}`);
    const g = gateAllows(r.gate, this.signedIn, this.shape.account.role);
    const target = g === 'ok' ? pattern : g === 'redirect-gate' ? (this.shape.gateRoute ?? this.shape.signedInStart) : g === 'redirect-home' ? this.shape.signedInStart : this.signInPattern;
    const tr = this.routes.get(target)!;
    const frame = this.frame(target, tr.needsArg ? arg : undefined);
    if (!this.visited.has(target)) this.visited.set(target, this.atMs);
    for (const op of tr.onEnterApi ?? []) ops.push(this.api(op, 200));
    for (const it of this.shape.interrupts ?? []) {
      if (it.route !== target || this.interruptsShown.has(it.id)) continue;
      this.interruptsShown.add(it.id);
      if (mulberry32(deriveSeed(this.seed, `interrupt:${it.id}`))() < it.p) frame.overlay = it;
    }
    return {frame, ms: Math.round((tr.enterMs ?? 0) * this.slowFactor) + (tr.onEnterApi?.length ?? 0) * this.shape.timing.apiMs};
  }

  private api(op: string, status: number): ApiOp {
    const [method, pathShape] = op.split(' ', 2);
    this.apiSeen.add(op);
    return {method, pathShape, status, ms: this.shape.timing.apiMs};
  }

  launch() {
    this.foreground = true;
    this.imeField = undefined;
    this.branches = new Map();
    this.branch = 'main';
    const start = this.signedIn ? this.shape.signedInStart : this.shape.start;
    this.resetTo(start, undefined, []);
  }

  /** Replace everything with one route (tab roots open their own branch). */
  private resetTo(pattern: string, arg: number | undefined, ops: ApiOp[]): number {
    const {frame, ms} = this.enter(pattern, arg, ops);
    this.branches = new Map();
    this.branch = this.routes.get(frame.pattern)!.tabRoot ? frame.pattern : 'main';
    this.branches.set(this.branch, [frame]);
    return ms;
  }

  private push(pattern: string, arg: number | undefined, ops: ApiOp[], replace?: 'top' | 'stack'): number {
    if (replace === 'stack') return this.resetTo(pattern, arg, ops);
    const {frame, ms} = this.enter(pattern, arg, ops);
    if (this.routes.get(frame.pattern)!.tabRoot && replace !== 'top') {
      this.branch = frame.pattern;
      this.branches.set(frame.pattern, [frame]);
      return ms;
    }
    if (replace === 'top') this.stack.pop();
    this.stack.push(frame);
    return ms;
  }

  // ----- layout -----

  layout(): Placed[] {
    if (!this.foreground) return [];
    const f = this.top;
    if (f.errorScreen) return [];
    const r = this.routes.get(f.pattern)!;
    const {width, height} = this.shape.screen;
    if (f.overlay) {
      return f.overlay.controls.map((c, i) => {
        const y = Math.round(height * 0.45) + i * ROW_PITCH;
        const box = {left: 160, top: y - ROW_HALF, right: width - 160, bottom: y + ROW_HALF};
        const center: [number, number] = [Math.round(width / 2), y];
        const control: GymControl = {key: `overlay:${i}`, kind: c.kind, label: c.label, band: 'mid', effect: c.to ? {type: 'nav', to: c.to} : {type: 'dead'}};
        const controlKey = `${c.kind}:${normText(c.label)}`;
        return {control, action: {id: `a${i}_${sha6(`${controlKey}:${center[0]}:${center[1]}`)}`, controlKey, kind: c.kind, label: c.label, hint: '', identifier: '', obscured: false, focused: false, enabled: true, box, center, selector: c.label}};
      });
    }
    const imeTop = this.imeField ? Math.round(height * IME_TOP_FRACTION) : Infinity;
    const placed: Placed[] = [];
    const seenKeys = new Map<string, number>();
    const add = (control: GymControl, box: Bounds, itemIndex?: number) => {
      if (box.bottom > imeTop) return;
      const toggled = control.effect.type === 'toggle' && (f.toggles.get(control.key) ?? 0) === 1;
      const label = itemIndex !== undefined ? control.label : toggled && control.effect.type === 'toggle' ? control.effect.labels[1] : control.label;
      const kind = kindOf(control);
      const cx = kind === 'textField' ? Math.round(box.left + (box.right - box.left) * 0.35) : Math.round((box.left + box.right) / 2);
      const cy = Math.round((box.top + box.bottom) / 2);
      const baseKey = `${kind}:${normText(label)}`;
      const dup = seenKeys.get(baseKey) ?? 0;
      seenKeys.set(baseKey, dup + 1);
      const controlKey = dup === 0 ? baseKey : `${baseKey}#${dup}`;
      const value = control.kind === 'textField' && !control.obscured ? f.values.get(control.key) : undefined;
      placed.push({
        control, itemIndex,
        action: {
          id: `a${placed.length}_${sha6(`${controlKey}:${cx}:${cy}`)}`, controlKey, kind, label, hint: control.hint ?? '', identifier: '',
          ...(value !== undefined ? {value} : {}), obscured: Boolean(control.obscured), focused: this.imeField === control.key, enabled: true,
          box, center: [cx, cy], selector: label, logicalSize: {width: Math.round((box.right - box.left) / 2.625), height: Math.round((box.bottom - box.top) / 2.625)},
        },
      });
    };
    // top band: up to 8 per row, two rows
    const top = r.controls.filter((c) => c.band === 'top');
    top.forEach((c, i) => {
      const row = i < 8 ? 0 : 1;
      const inRow = row === 0 ? Math.min(top.length, 8) : top.length - 8;
      const w = Math.floor(width / inRow);
      const col = row === 0 ? i : i - 8;
      const y = row === 0 ? 170 : 310;
      add(c, {left: col * w + 4, top: y - 55, right: (col + 1) * w - 4, bottom: y + 55});
    });
    // mid band: own controls, then list items; a window of rows from the scroll offset
    const own = this.midControls(r);
    const count = own.length + this.itemCount(r);
    const first = r.list?.first ? this.itemCount(r) : 0;
    const rowAt = (i: number): {control: GymControl; itemIndex?: number} | undefined => {
      if (i >= count) return undefined;
      const list = r.list;
      const k = list ? (first ? (i < first ? i : -1) : (i >= own.length ? i - own.length : -1)) : -1;
      if (list && k >= 0) {
        const t = this.itemTarget(r, k);
        return {control: {key: `item:${k}`, kind: 'tap', label: `${t.labelStem} ${k + 1}`, band: 'mid', effect: {type: 'nav-item', to: t.to}}, itemIndex: k};
      }
      return {control: own[first ? i - first : i]};
    };
    for (let row = 0; row < VISIBLE_ROWS; row++) {
      const m = rowAt(f.offset + row);
      if (!m) break;
      const y = ROW_TOP + row * ROW_PITCH;
      add(m.control, {left: 40, top: y - ROW_HALF, right: width - 40, bottom: y + ROW_HALF}, m.itemIndex);
    }
    // bottom band: tab bar
    if (!this.imeField) {
      const bottom = r.controls.filter((c) => c.band === 'bottom');
      const w = bottom.length ? Math.floor(width / bottom.length) : 0;
      bottom.forEach((c, i) => add(c, {left: i * w + 4, top: height - 160, right: (i + 1) * w - 4, bottom: height - 40}));
    }
    return placed;
  }

  midRowCount(): number {
    const r = this.routes.get(this.top.pattern)!;
    return this.midControls(r).length + this.itemCount(r);
  }

  // ----- plants -----

  /** Record an event on the current frame; return the plant it completes, if any. */
  private event(e: GymTriggerStep): GymPlant | undefined {
    const f = this.top;
    f.history.push(e);
    if (f.history.length > 64) f.history.shift();
    for (const p of this.plantsByRoute.get(f.pattern) ?? []) {
      if (!stepMatches(p.trigger[p.trigger.length - 1], e)) continue;
      let i = p.trigger.length - 2;
      for (let h = f.history.length - 2; h >= 0 && i >= 0; h--) if (stepMatches(p.trigger[i], f.history[h])) i--;
      if (i < 0) {
        f.history.length = 0;
        this.fires.push({plantId: p.id, symptom: p.symptom, route: f.pattern, actOrdinal: this.acts - 1, atMs: this.atMs});
        return p;
      }
    }
    return undefined;
  }

  /** Apply a fired plant's symptom. Returns true when the action's own effect must not run (the handler threw). */
  private symptom(p: GymPlant, ops: ApiOp[], res: {leftApp?: boolean; reason?: string}): boolean {
    switch (p.symptom) {
      case 'crash':
        this.crashes++;
        this.foreground = false;
        this.imeField = undefined;
        res.leftApp = true;
        res.reason = 'app-crashed';
        return true;
      case 'error-screen':
        this.top.errorScreen = 'Null check operator used on a null value';
        this.imeField = undefined;
        return true;
      case 'api-5xx':
        if (p.api) ops.push(this.api(p.api, 500));
        this.top.toast = 'Something went wrong. Please try again.';
        return true;
      case 'stuck-spinner':
        this.top.spinner = true;
        return false;
    }
  }

  // ----- actions -----

  act(step: ExploreStepAction): DriverActResult {
    this.acts++;
    const t = this.shape.timing;
    const ops: ApiOp[] = [];
    const res: {leftApp?: boolean; reason?: string} = {};
    let ms = 0;
    if (!this.foreground) {
      ms = 300;
      this.atMs += ms;
      return {performed: false, inputVia: 'sim', reason: 'app not in foreground', elapsedMs: ms};
    }
    this.top.toast = undefined;
    switch (step.kind) {
      case 'tap': case 'double-tap': case 'long-press': {
        const times = step.kind === 'double-tap' ? 2 : 1;
        for (let n = 0; n < times && this.foreground; n++) {
          ms += t.tapMs + t.settleMs;
          if (step.kind === 'long-press') { ms += 500; break; }
          const hit = this.hit(step.center);
          if (!hit) continue;
          if (hit.control.kind === 'textField') { this.imeField = hit.control.key; continue; }
          this.imeField = undefined;
          ms += this.applyControl(hit, ops, res);
        }
        break;
      }
      case 'type': {
        ms += t.typeBaseMs + t.typePerCharMs * step.text.length;
        const hit = this.hit(step.center);
        if (hit && hit.control.kind === 'textField') {
          const f = this.top;
          this.imeField = hit.control.key;
          f.values.set(hit.control.key, step.text);
          const valid = hit.control.validation ? VALIDATORS[hit.control.validation](step.text) : true;
          f.validity.set(hit.control.key, valid);
          const p = this.event({control: hit.control.key, input: valid ? 'valid' : 'invalid'});
          if (p) this.symptom(p, ops, res);
        }
        break;
      }
      case 'scroll': {
        ms += t.scrollMs;
        const f = this.top;
        if (f.errorScreen) break;
        const max = Math.max(0, this.midRowCount() - VISIBLE_ROWS);
        const next = step.direction === 'DOWN' ? Math.min(max, f.offset + VISIBLE_ROWS - 2) : Math.max(0, f.offset - (VISIBLE_ROWS - 2));
        const moved = next !== f.offset;
        f.offset = next;
        if (moved) {
          const p = this.event({scroll: step.direction});
          if (p) this.symptom(p, ops, res);
        }
        break;
      }
      case 'pull-to-refresh': {
        ms += t.scrollMs + t.settleMs;
        const f = this.top;
        if (f.errorScreen || f.offset > 0) break;
        const p = this.event({refresh: true});
        const failed = p?.symptom === 'api-5xx' ? p.api : undefined;
        for (const op of this.routes.get(f.pattern)!.onEnterApi ?? []) if (op !== failed) ops.push(this.api(op, 200));
        if (p) this.symptom(p, ops, res);
        break;
      }
      case 'back':
        for (let n = 0; n < (step.count ?? 1) && this.foreground; n++) ms += t.backMs + t.settleMs + this.back(ops, res);
        break;
      case 'hide-keyboard':
        ms += t.hideKeyboardMs;
        this.imeField = undefined;
        break;
      case 'ime-submit': {
        ms += t.tapMs + t.settleMs;
        if (!this.imeField) break;
        const submit = this.layoutAll().find((p) => p.control.effect.type === 'submit' || p.control.effect.type === 'sign-in');
        this.imeField = undefined;
        if (submit) ms += this.applyControl(submit, ops, res);
        break;
      }
      case 'open-link': {
        ms += t.settleMs;
        const r = this.navigate(step.url, ops);
        if (!r.navigated) res.reason = r.error;
        break;
      }
      case 'relaunch':
        ms += t.relaunchMs;
        this.launch();
        break;
      case 'swipe':
        ms += t.scrollMs;
        break;
    }
    ms = this.jitter(ms + ops.length * t.apiMs);
    this.atMs += ms;
    return {performed: true, inputVia: 'sim', ...(res.reason ? {reason: res.reason} : {}), ...(ops.length ? {apiOps: ops} : {}), ...(res.leftApp ? {leftApp: true} : {}), elapsedMs: ms};
  }

  /** All controls on the current screen regardless of the scroll window (for keyboard submit). */
  private layoutAll(): Placed[] {
    const r = this.routes.get(this.top.pattern)!;
    return r.controls.map((control) => ({control, action: undefined as unknown as ExploreAction}));
  }

  private hit(center: [number, number]): Placed | undefined {
    return this.layout().find((p) => inBox(p.action.box, center[0], center[1]));
  }

  private back(ops: ApiOp[], res: {leftApp?: boolean; reason?: string}): number {
    if (this.imeField) { this.imeField = undefined; return 0; }
    const f = this.top;
    if (f.overlay) { f.overlay = undefined; return 0; }
    const r = this.routes.get(f.pattern)!;
    if (r.backDisabled && !f.errorScreen) return 0;
    const backCtl = r.controls.find((c) => c.key === 'back');
    const p = this.event({control: 'back'});
    if (backCtl?.api) for (const op of backCtl.api) if (!(p?.symptom === 'api-5xx' && p.api === op)) ops.push(this.api(op, 200));
    if (p && this.symptom(p, ops, res) && p.symptom !== 'api-5xx') return 0;
    if (this.stack.length > 1) {
      this.stack.pop();
      return 0;
    }
    // Back on a root leaves the app (Android).
    this.foreground = false;
    res.leftApp = true;
    res.reason = 'app-backgrounded';
    return 0;
  }

  private applyControl(p: Placed, ops: ApiOp[], res: {leftApp?: boolean; reason?: string}): number {
    const c = p.control;
    const f = this.top;
    const t = this.shape.timing;
    let ms = Math.round((c.slowMs ?? 0) * this.slowFactor);
    if (c.key.startsWith('overlay:')) f.overlay = undefined;
    const plant = this.event({control: c.key});
    const failedOp = plant?.symptom === 'api-5xx' ? plant.api : undefined;
    for (const op of c.api ?? []) if (op !== failedOp) ops.push(this.api(op, 200));
    if (plant && this.symptom(plant, ops, res)) return ms;
    if (c.flakyP && this.rng() < c.flakyP) return ms + t.settleMs;
    const e = c.effect;
    switch (e.type) {
      case 'nav': ms += this.push(e.to, f.arg, ops, e.replace); break;
      case 'nav-item': ms += this.push(e.to, 100 + (p.itemIndex ?? 0), ops); break;
      case 'tab': {
        const sameBranch = this.branch === e.to;
        if (sameBranch) { this.stack.length = 1; break; }
        if (this.branches.has(e.to)) { this.branch = e.to; break; }
        const {frame, ms: enterMs} = this.enter(e.to, undefined, ops);
        this.branch = e.to;
        this.branches.set(e.to, [frame]);
        ms += enterMs;
        break;
      }
      case 'back': ms += this.back(ops, res); break;
      case 'dead': break;
      case 'toggle': f.toggles.set(c.key, 1 - (f.toggles.get(c.key) ?? 0)); break;
      case 'submit': {
        const r = this.routes.get(f.pattern)!;
        const fields = r.controls.filter((x) => x.kind === 'textField');
        const ok = fields.every((x) => f.validity.get(x.key) === true);
        if (!ok) { f.formError = 'Please check the highlighted fields'; break; }
        f.formError = undefined;
        if (e.to) ms += this.push(e.to, f.arg, ops, e.replace);
        else f.toast = 'Saved';
        break;
      }
      case 'sign-in': {
        const r = this.routes.get(f.pattern)!;
        const vals = r.controls.filter((x) => x.kind === 'textField').map((x) => f.values.get(x.key) ?? '');
        const ok = vals.includes(this.shape.account.email) && vals.includes(this.shape.account.password);
        if (!ok) { f.formError = 'Invalid email or password'; break; }
        this.signedIn = true;
        ms += this.resetTo(e.to, undefined, ops);
        break;
      }
      case 'sign-out':
        this.signedIn = false;
        ms += this.resetTo(e.to, undefined, ops);
        break;
      case 'external':
        this.foreground = false;
        res.leftApp = true;
        res.reason = 'app-backgrounded';
        break;
      case 'trap': {
        const {frame: start} = this.enter(this.shape.start, undefined, ops);
        const {frame, ms: enterMs} = this.enter(e.to, f.arg, ops);
        this.branch = 'main';
        this.branches = new Map([['main', [start, frame]]]);
        ms += enterMs;
        break;
      }
    }
    return ms;
  }

  navigate(route: string, ops: ApiOp[]): {navigated: boolean; route: string | null; error?: string} {
    const pattern = route.split('?', 1)[0];
    const r = this.routes.get(pattern);
    if (!r) {
      const asPattern = pattern.replace(/\/\d+(?=\/|$)/g, '/:id');
      if (this.routes.get(asPattern)?.needsArg) return {navigated: false, route: this.currentRoute(), error: 'route needs an argument object'};
      return {navigated: false, route: this.currentRoute(), error: 'unknown route'};
    }
    if (r.needsArg) return {navigated: false, route: this.currentRoute(), error: 'route needs an argument object'};
    this.imeField = undefined;
    this.atMs += this.resetTo(pattern, undefined, ops);
    return {navigated: true, route: this.currentRoute()};
  }

  currentRoute(): string | null {
    return this.foreground ? concrete(this.top.pattern, this.top.arg) : null;
  }

  observe(): DriverObservation {
    this.atMs += this.jitter(this.shape.timing.observeMs);
    const screen = this.shape.screen;
    if (!this.foreground) {
      return {route: null, stateId: 'launcher#000000000000', actions: [], labels: [], foreground: false, keyboardShown: false, screen, atMs: this.atMs};
    }
    const f = this.top;
    const r = this.routes.get(f.pattern)!;
    const route = concrete(f.pattern, f.arg);
    const placed = this.layout();
    const actions = placed.map((p) => p.action);
    const {stateId} = abstractStateHash(route, actions, Boolean(this.imeField), screen.height);
    const labels = f.errorScreen
      ? [f.errorScreen]
      : [r.title, ...(f.overlay ? [f.overlay.title] : []), ...(r.texts ?? []), ...(f.formError ? [f.formError] : []), ...(f.toast ? [f.toast] : []), ...actions.map((a) => a.label)];
    return {
      route, stateId: f.errorScreen ? `${stateId}!err` : stateId, actions, labels, foreground: true, keyboardShown: Boolean(this.imeField),
      uiHealth: {errorScreen: Boolean(f.errorScreen), spinners: f.spinner ? 1 : 0, ...(f.errorScreen ? {rawErrorText: [f.errorScreen]} : {})},
      screen, atMs: this.atMs,
    };
  }
}

function stepMatches(want: GymTriggerStep, got: GymTriggerStep): boolean {
  if ('control' in want) return 'control' in got && got.control === want.control && (!want.input || want.input === got.input);
  if ('scroll' in want) return 'scroll' in got && got.scroll === want.scroll;
  return 'refresh' in got;
}

export class GymDriver implements ExploreDriver {
  readonly kind = 'gym' as const;
  readonly deviceId: string;
  private closed = false;
  constructor(private readonly app: GymApp, seed: number) {
    this.deviceId = `gym:${app.shape.name}:${seed}`;
  }
  private alive() { if (this.closed) throw new Error('gym driver closed'); }
  async observe(signal?: AbortSignal): Promise<DriverObservation> { signal?.throwIfAborted(); this.alive(); return this.app.observe(); }
  async act(step: ExploreStepAction, _target: ExploreAction | undefined, signal?: AbortSignal): Promise<DriverActResult> {
    signal?.throwIfAborted(); this.alive();
    return this.app.act(step);
  }
  async screenshot(signal?: AbortSignal): Promise<DriverScreenshot> {
    signal?.throwIfAborted(); this.alive();
    this.app.atMs += this.app.shape.timing.screenshotMs;
    return {ok: true, route: this.app.currentRoute(), width: this.app.shape.screen.width, height: this.app.shape.screen.height};
  }
  async navigate(route: string, signal?: AbortSignal) {
    signal?.throwIfAborted(); this.alive();
    this.app.atMs += this.app.shape.timing.settleMs;
    return this.app.navigate(route, []);
  }
  async relaunch(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted(); this.alive();
    this.app.atMs += this.app.shape.timing.relaunchMs;
    this.app.launch();
  }
  async lifecycle(_event: 'pause' | 'resume' | 'inactive' | 'detach', signal?: AbortSignal): Promise<boolean> {
    signal?.throwIfAborted(); this.alive();
    this.app.atMs += 500;
    return true;
  }
  /** Simulated waiting (human think time, explicit waits). Not part of `ExploreDriver`. */
  async idle(ms: number): Promise<void> { this.alive(); this.app.atMs += Math.max(0, ms); }
  async close(): Promise<void> { this.closed = true; }
}

/** Scoring-only view of a gym run. Never pass it to an explorer. */
const truthCache = new WeakMap<GymShape, {routes: ReadonlySet<string>; plants: readonly GymPlant[]}>();

export class GymOracle {
  readonly reachable: ReadonlySet<string>;
  readonly reachablePlants: readonly GymPlant[];
  constructor(private readonly app: GymApp) {
    let truth = truthCache.get(app.shape);
    if (!truth) { truth = {routes: reachableRoutes(app.shape), plants: reachablePlants(app.shape)}; truthCache.set(app.shape, truth); }
    this.reachable = truth.routes;
    this.reachablePlants = truth.plants;
  }
  get shape(): GymShape { return this.app.shape; }
  get atMs(): number { return this.app.atMs; }
  get acts(): number { return this.app.acts; }
  get crashes(): number { return this.app.crashes; }
  /** Route patterns the app actually showed (as a route log would record them). */
  visitedRoutes(): string[] { return [...this.app.visited.keys()]; }
  visitedTimeline(): {route: string; atMs: number}[] { return [...this.app.visited.entries()].map(([route, atMs]) => ({route, atMs})); }
  apiOpsSeen(): string[] { return [...this.app.apiSeen]; }
  fires(): readonly PlantFire[] { return this.app.fires; }
  firedPlantIds(): string[] { return [...new Set(this.app.fires.map((f) => f.plantId))]; }
}

export type Gym = {driver: GymDriver; oracle: GymOracle; shape: GymShape};

/** Create one gym instance (driver + oracle) over a shape; `seed` drives flakiness for this run. */
export function createGym(shape: GymShape, seed: number): Gym {
  const app = new GymApp(shape, seed);
  return {driver: new GymDriver(app, seed), oracle: new GymOracle(app), shape};
}
