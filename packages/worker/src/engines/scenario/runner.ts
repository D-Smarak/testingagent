import type {SessionCommand, SessionStep, SessionTarget} from '../../../../contracts/src/index.ts';
import type {ExploreAction, ExploreStepAction} from '../flutter/explore-graph.ts';
import type {ExploreDriver} from '../flutter/explore-driver.ts';
import type {ScenarioClock} from './clock.ts';

/**
 * W10 X5.2 role runners: how the scenario orchestrator observes and acts for one role.
 *  - `DriverRoleRunner` wraps an `ExploreDriver` (the X0.3 seam) on this worker: Android bridge+adb, the companion,
 *    the gym or a fake. Flow v2 / session steps are resolved against the driver's actions deterministically: no
 *    model call, no locator cache (an `intent` target works only when it quotes the label, e.g. `tap "Send"`).
 *  - `SessionRoleRunner` drives a role on another worker through its child `session-mobile` / `session-web` job,
 *    over `session_commands` relayed by the coordinator (cross-worker mode).
 * All calls for one role are serialized, so expectation watchers never observe in the middle of an action.
 */

export type RoleObservation = {route: string | null; labels: string[]};
/** `unsupported`: the runner cannot perform this kind of step here (a blocked run, not a product failure). */
export type RoleStepResult = {ok: boolean; error?: string; unsupported?: boolean; softFailed?: boolean; typed?: string; observation?: RoleObservation};
export type LifecycleEvent = 'pause' | 'resume' | 'inactive' | 'detach' | 'relaunch';

export interface RoleRunner {
  readonly role: string;
  readonly deviceId: string;
  readonly kind: string;
  observe(signal?: AbortSignal): Promise<RoleObservation>;
  runStep(step: SessionStep, signal?: AbortSignal): Promise<RoleStepResult>;
  lifecycle(event: LifecycleEvent, signal?: AbortSignal): Promise<boolean>;
  close(): Promise<void>;
}

/** Serialize async calls (one device does one thing at a time). */
export class Mutex {
  private tail: Promise<unknown> = Promise.resolve();
  run<T>(fn: () => Promise<T>): Promise<T> {
    const out = this.tail.then(fn, fn);
    this.tail = out.catch(() => undefined);
    return out;
  }
}

const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ');
const quoted = (intent: string) => /"([^"]{1,200})"/.exec(intent)?.[1] ?? /'([^']{1,200})'/.exec(intent)?.[1];

/** Deterministic target resolution against a driver's action list. */
export function resolveTarget(actions: ExploreAction[], target: SessionTarget | undefined, want?: 'textField'): {action?: ExploreAction; point?: [number, number]; error?: string} {
  const pool = actions.filter(a => a.enabled && (!want || a.kind === want));
  if (!target) {
    const a = pool.find(x => x.focused) ?? pool[0];
    return a ? {action: a} : {error: want ? 'No text field on screen' : 'No target'};
  }
  if (target.index !== undefined) return actions[target.index] ? {action: actions[target.index]} : {error: `No control at index ${target.index}`};
  const byRole = (a: ExploreAction) => !target.role || norm(target.role) === a.kind.toLowerCase() || (target.role === 'button' && a.kind === 'tap') || (target.role === 'textbox' && a.kind === 'textField');
  if (target.selector) {
    const id = target.selector.replace(/^#/, '');
    const a = pool.find(x => x.identifier === id || (typeof x.selector === 'object' && x.selector?.id === id));
    return a ? {action: a} : {error: `No control with id ${id}`};
  }
  const text = target.text ?? (target.intent ? quoted(target.intent) : undefined);
  if (text) {
    const t = norm(text);
    const candidates = pool.filter(byRole);
    const a = candidates.find(x => norm(x.label) === t) ?? candidates.find(x => norm(x.label).includes(t)) ?? candidates.find(x => norm(x.hint) === t || norm(x.hint).includes(t) || x.identifier === text);
    return a ? {action: a} : {error: `No control labelled "${text}"`};
  }
  if (target.point) {
    const [x, y] = target.point;
    const a = pool.find(c => x >= c.box.left && x <= c.box.right && y >= c.box.top && y <= c.box.bottom);
    return a ? {action: a} : {point: target.point};
  }
  if (target.intent) return {error: 'An unquoted intent needs the locator cache (device-side session); quote the label, e.g. tap "Send"'};
  if (target.role) {
    const a = pool.find(byRole);
    return a ? {action: a} : {error: `No ${target.role} on screen`};
  }
  return {error: 'Unresolvable target'};
}

const SECRET = /\{\{secret:/;
/** A whole-field credential reference, `{{secret:<account>.<field>}}` (the form `validateScenario` accepts). */
const SECRET_REF = /^\{\{secret:([a-zA-Z][\w-]{0,40})\.(email|password|phone|username|identifier)\}\}$/;

/**
 * Resolves `{{secret:<account>.<field>}}` for a same-worker role from the job's synthetic accounts (in memory only).
 * Returns undefined when this worker has no value: the step is then reported unsupported, never typed half-resolved.
 */
export type ScenarioSecrets = (account: string, field: string) => string | undefined;
export type DriverRoleRunnerOptions = {secrets?: ScenarioSecrets};

/** A role on this worker, through an `ExploreDriver`. */
export class DriverRoleRunner implements RoleRunner {
  readonly kind: string;
  readonly deviceId: string;
  private readonly lock = new Mutex();
  constructor(readonly role: string, private readonly driver: ExploreDriver, private readonly clock: ScenarioClock, private readonly opts: DriverRoleRunnerOptions = {}) {
    this.kind = driver.kind;
    this.deviceId = driver.deviceId;
  }

  observe(signal?: AbortSignal): Promise<RoleObservation> {
    return this.lock.run(async () => {
      const o = await this.driver.observe(signal);
      return {route: o.route, labels: o.labels};
    });
  }

  lifecycle(event: LifecycleEvent, signal?: AbortSignal): Promise<boolean> {
    return this.lock.run(async () => {
      if (event === 'relaunch') { await this.driver.relaunch(signal); return true; }
      return this.driver.lifecycle ? this.driver.lifecycle(event, signal) : false;
    });
  }

  runStep(step: SessionStep, signal?: AbortSignal): Promise<RoleStepResult> {
    return this.lock.run(() => this.exec(step, signal));
  }

  private async act(a: ExploreStepAction, target: ExploreAction | undefined, signal?: AbortSignal, extra: Partial<RoleStepResult> = {}): Promise<RoleStepResult> {
    const r = await this.driver.act(a, target, signal);
    if (!r.performed) return {ok: false, error: r.reason ?? 'Driver did not perform the action', ...extra};
    if (r.leftApp) return {ok: false, error: 'The app left the foreground during the action', ...extra};
    const o = await this.driver.observe(signal);
    return {ok: true, observation: {route: o.route, labels: o.labels}, ...extra};
  }

  private async exec(step: SessionStep, signal?: AbortSignal): Promise<RoleStepResult> {
    switch (step.action) {
      case 'goto': {
        if (!this.driver.navigate) return {ok: false, unsupported: true, error: `Driver ${this.kind} cannot jump to a route`};
        const r = await this.driver.navigate(step.route, signal);
        if (!r.navigated) return {ok: false, error: r.error ?? `Could not open ${step.route}`};
        const o = await this.driver.observe(signal);
        return {ok: true, observation: {route: o.route, labels: o.labels}};
      }
      case 'tap': {
        const o = await this.driver.observe(signal);
        const t = resolveTarget(o.actions, step.target);
        if (t.error) return {ok: false, error: t.error, unsupported: /locator cache/.test(t.error), observation: {route: o.route, labels: o.labels}};
        if (t.point) return this.act({kind: 'tap', actionId: 'point', label: '', center: t.point}, undefined, signal);
        const a = t.action!;
        return this.act({kind: 'tap', actionId: a.id, label: a.label, center: a.center, selector: a.selector}, a, signal);
      }
      case 'type': {
        let text = step.text, secret = false;
        if (step.secretRef || SECRET.test(step.text)) {
          const ref = step.secretRef ? null : SECRET_REF.exec(step.text);
          const value = ref && this.opts.secrets ? this.opts.secrets(ref[1], ref[2]) : undefined;
          if (!value) {
            return {ok: false, unsupported: true, error: ref && this.opts.secrets
              ? `No synthetic ${ref[2]} for account ${ref[1]} on this worker`
              : 'Secret references are resolved by the credential broker on device-side sessions, not by the scenario runner'};
          }
          text = value;
          secret = true;
        }
        const o = await this.driver.observe(signal);
        const t = resolveTarget(o.actions, step.target, 'textField');
        if (t.error || !t.action) return {ok: false, error: t.error ?? 'No text field'};
        const a = t.action;
        // A resolved credential is typed as a secret and never recorded in the timeline (`typed` is omitted).
        if (secret) return this.act({kind: 'type', actionId: a.id, label: a.label, center: a.center, text, isSecret: true, redactedText: '***', selector: a.selector}, a, signal);
        return this.act({kind: 'type', actionId: a.id, label: a.label, center: a.center, text: step.text, selector: a.selector}, a, signal, {typed: step.text});
      }
      case 'press': {
        const map: Record<string, ExploreStepAction | undefined> = {Enter: {kind: 'ime-submit', key: 'ENTER'}, Back: {kind: 'back'}, Escape: {kind: 'hide-keyboard'}};
        const a = map[step.key];
        return a ? this.act(a, undefined, signal) : {ok: false, unsupported: true, error: `Key ${step.key} is not supported by the ${this.kind} driver`};
      }
      case 'scroll': return this.act({kind: 'scroll', direction: step.direction === 'up' ? 'UP' : 'DOWN'}, undefined, signal);
      case 'wait': {
        await this.clock.sleep(step.ms, signal);
        const o = await this.driver.observe(signal);
        return {ok: true, observation: {route: o.route, labels: o.labels}};
      }
      case 'assertVisible': {
        const o = await this.driver.observe(signal);
        const text = step.target.text ?? (step.target.intent ? quoted(step.target.intent) : undefined);
        const seen = text ? o.labels.some(l => norm(l).includes(norm(text))) : !resolveTarget(o.actions, step.target).error;
        const observation = {route: o.route, labels: o.labels};
        if (seen) return {ok: true, observation};
        return step.soft ? {ok: true, softFailed: true, observation, error: `Not visible: ${text ?? 'target'}`} : {ok: false, observation, error: `Not visible: ${text ?? 'target'}`};
      }
      case 'aiAction': return {ok: false, unsupported: true, error: 'aiAction is not allowed in scenarios'};
    }
  }

  close() { return this.driver.close(); }
}

/** Coordinator relay for cross-worker mode (implemented over the worker API; faked in unit tests). */
export interface ScenarioRelay {
  /** Queue a session command on the child job and wait for its result. */
  command(childJobId: string, command: SessionCommand, timeoutMs: number, signal?: AbortSignal): Promise<{status: 'done' | 'failed' | 'expired'; result: any}>;
}

/** A role on another worker, through its child session job. */
export class SessionRoleRunner implements RoleRunner {
  readonly kind = 'session';
  private readonly lock = new Mutex();
  constructor(readonly role: string, readonly deviceId: string, private readonly childJobId: string, private readonly relay: ScenarioRelay, private readonly commandTimeoutMs = 60_000) {}

  private static observation(r: any): RoleObservation {
    const tree: any[] = Array.isArray(r?.candidates) ? r.candidates : Array.isArray(r?.compactedTree) ? r.compactedTree : [];
    const labels = [...new Set(tree.flatMap(c => [c?.text, c?.label]).filter((s): s is string => typeof s === 'string' && s.trim().length > 0))];
    return {route: typeof r?.route === 'string' ? r.route : typeof r?.routeAfter === 'string' ? r.routeAfter : null, labels};
  }

  observe(signal?: AbortSignal): Promise<RoleObservation> {
    return this.lock.run(async () => {
      const r = await this.relay.command(this.childJobId, {op: 'snapshot', screenshot: false}, this.commandTimeoutMs, signal);
      if (r.status !== 'done') throw Error(`Remote snapshot ${r.status} for role ${this.role}`);
      return SessionRoleRunner.observation(r.result);
    });
  }

  runStep(step: SessionStep, signal?: AbortSignal): Promise<RoleStepResult> {
    return this.lock.run(async () => {
      const r = await this.relay.command(this.childJobId, {op: 'step', step, screenshot: false}, this.commandTimeoutMs, signal);
      const ok = r.status === 'done' && r.result?.ok !== false;
      return {ok, ...(ok ? {} : {error: String(r.result?.error ?? `Remote step ${r.status}`).slice(0, 300)}), ...(r.result?.softFailed ? {softFailed: true} : {}),
        ...(step.action === 'type' ? {typed: step.text} : {}), observation: SessionRoleRunner.observation(r.result)};
    });
  }

  /** Session commands carry no lifecycle op yet: device-side lifecycle for remote roles is a later contract addition. */
  async lifecycle(): Promise<boolean> { return false; }

  async close() {
    await this.relay.command(this.childJobId, {op: 'stop'}, 15_000).catch(() => undefined);
  }
}
