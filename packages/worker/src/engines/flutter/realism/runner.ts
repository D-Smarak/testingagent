/**
 * W10 X6.3 — runs one realism case against an `ExploreDriver` (and the optional controls in `RealismEnv`).
 *
 * The runner re-checks the gate (defence in depth: a case refused for the device never starts, and an `os` step on a
 * physical device throws before any call), checks capabilities, executes the compiled steps, always restores the
 * environment (network reset, display reset, resume if paused), then hands the evidence to the case's pure checker.
 * Results carry counts and invariant details only, never typed values.
 */
import {setTimeout as delay} from 'node:timers/promises';
import {fixedHumanModel, type DriverActResult, type HumanModel} from '../explore-driver.ts';
import type {ExploreAction, ExploreStepAction} from '../explore-graph.ts';
import {capabilitiesOf, compileSteps, realismRefusal} from './gate.ts';
import {findAction} from './invariants.ts';
import type {ApiOp, RealismActRecord, RealismCapability, RealismCase, RealismEnv, RealismEvidence, RealismObservation, RealismStep} from './types.ts';

export type RealismRunStatus = 'passed' | 'failed' | 'inconclusive' | 'not-applicable' | 'refused' | 'skipped' | 'error';

export type RealismRunResult = {
  id: string;
  status: RealismRunStatus;
  details: string[];
  /** Compiled steps executed. */
  steps: number;
  /** Driver calls by kind, for the report (e.g. `lifecycle: 4`). */
  calls: Record<string, number>;
  missing?: RealismCapability[];
  /** Evidence for the check registry / reward ledger; omitted when the case did not run. */
  evidence?: RealismEvidence;
};

const has = (env: RealismEnv, cap: RealismCapability): boolean => {
  switch (cap) {
    case 'lifecycle': return typeof env.driver.lifecycle === 'function';
    case 'relaunch': return typeof env.driver.relaunch === 'function';
    case 'navigate': return typeof env.driver.navigate === 'function';
    case 'network': return !!env.network;
    case 'display': return !!env.display;
    case 'os': return !!env.os && !env.device.physical;
    case 'session': return !!env.session;
    case 'permissions': return !!env.permissions;
    case 'peer': return !!env.peer;
    case 'keyboard': return !!env.keyboard;
  }
};

function stepFor(kind: 'tap' | 'type', a: ExploreAction, point: [number, number], text?: string, secret?: boolean): ExploreStepAction {
  return kind === 'tap'
    ? {kind: 'tap', actionId: a.id, label: a.label, center: point, selector: a.selector}
    : {kind: 'type', actionId: a.id, label: a.label, center: point, text: text ?? '', ...(secret ? {isSecret: true} : {}), selector: a.selector};
}

export async function runRealismCase(c: RealismCase, env: RealismEnv): Promise<RealismRunResult> {
  const calls: Record<string, number> = {};
  const count = (k: string) => { calls[k] = (calls[k] ?? 0) + 1; };
  const refusal = realismRefusal(c, env.device);
  if (refusal) return {id: c.id, status: 'refused', details: [refusal], steps: 0, calls};

  const signal = env.signal;
  const sleep = env.sleep ?? ((ms: number, s?: AbortSignal) => delay(ms, undefined, {signal: s}).then(() => undefined));
  const human: HumanModel = env.human ?? fixedHumanModel;
  const observe = async (): Promise<RealismObservation> => { count('observe'); return env.driver.observe(signal); };

  const before = await observe();
  if (!c.applies(before, env)) return {id: c.id, status: 'not-applicable', details: ['precondition not met on this screen'], steps: 0, calls};
  let steps: RealismStep[];
  try {
    steps = compileSteps(c.script(before, env), env.device, {osControl: !!env.os});
  } catch (e) {
    return {id: c.id, status: 'refused', details: [(e as Error).message], steps: 0, calls};
  }
  const missing = [...new Set([...c.requires, ...capabilitiesOf(steps)])].filter((k) => !has(env, k));
  if (missing.length) return {id: c.id, status: 'skipped', details: [`missing capabilities: ${missing.join(', ')}`], steps: 0, calls, missing};

  const tagged: Record<string, RealismObservation> = {};
  const acts: RealismActRecord[] = [];
  const apiOps: ApiOp[] = [];
  const apiOpsAfter: Record<string, ApiOp[]> = {};
  const intended: Record<string, string> = {};
  if (env.inputs?.deepLink) intended['@deepLinkRoute'] = env.inputs.deepLink.route;
  let phase: string | undefined;
  let last = before;
  let lifecycleState: 'resumed' | 'inactive' | 'paused' = 'resumed';
  let displayChanged = false, networkChanged = false;

  const addOps = (ops: ApiOp[] | undefined) => {
    if (!ops?.length) return;
    apiOps.push(...ops);
    if (phase) (apiOpsAfter[phase] ??= []).push(...ops);
  };
  const drain = () => addOps(env.drainApiOps?.());
  const record = (op: RealismStep['op'], result: DriverActResult, key?: string, tag?: string) => {
    acts.push({op, ...(key ? {key} : {}), ...(tag ? {tag} : {}), result});
    addOps(result.apiOps);
  };
  const resolve = async (key: string, immediate?: boolean): Promise<ExploreAction | undefined> => {
    if (!immediate) last = await observe();
    return findAction(last, key) ?? findAction(before, key);
  };
  const ok = (performed: boolean, reason?: string): DriverActResult => ({performed, elapsedMs: 0, ...(reason ? {reason} : {})});

  try {
    for (const s of steps) {
      signal?.throwIfAborted();
      switch (s.op) {
        case 'tap': {
          const a = await resolve(s.key, s.immediate);
          if (!a) { record('tap', ok(false, 'control not found'), s.key, s.tag); break; }
          const n = Math.max(1, s.repeat ?? 1);
          for (let i = 0; i < n; i++) {
            if (i > 0 && s.intervalMs) await sleep(s.intervalMs, signal);
            if (!s.immediate && i === 0) await sleep(human.thinkMs({labels: last.labels.length}), signal);
            count('act');
            record('tap', await env.driver.act(stepFor('tap', a, human.tapPoint(a.box, a.center)), a, signal), s.key, s.tag);
          }
          break;
        }
        case 'type': {
          const a = await resolve(s.key, s.immediate);
          if (!a) { record('type', ok(false, 'field not found'), s.key, s.tag); break; }
          if (!s.secret) {
            intended[s.key] = (a.value ?? '') + s.text;
            // Per-tag: what the field held before this entry (so a checker can isolate what this entry did).
            if (s.tag) intended[`@before:${s.tag}`] = a.value ?? '';
          }
          count('act');
          record('type', await env.driver.act(stepFor('type', a, a.center, s.text, s.secret), a, signal), s.key, s.tag);
          break;
        }
        case 'type-plan': {
          const a = await resolve(s.key);
          if (!a) { record('type-plan', ok(false, 'field not found'), s.key, s.tag); break; }
          intended[s.key] = (a.value ?? '') + s.text;
          // One act per key, with the plan's inter-key delays; backspaces go through the keyboard control.
          const plan = human.typingPlan(s.text);
          for (let i = 0; i < plan.chars.length; i++) {
            await sleep(plan.delaysMs[i], signal);
            if (plan.chars[i] === '\b') {
              count('keyboard');
              await env.keyboard!.backspace(1, signal);
            } else {
              count('act');
              record('type-plan', await env.driver.act(stepFor('type', a, a.center, plan.chars[i]), a, signal), s.key, s.tag);
            }
          }
          break;
        }
        case 'backspace':
          count('keyboard');
          await env.keyboard!.backspace(s.count, signal);
          // A field cleared on purpose restarts what the case intends it to hold.
          for (const k of Object.keys(intended)) if (!k.startsWith('@')) intended[k] = [...intended[k]].slice(0, Math.max(0, [...intended[k]].length - s.count)).join('');
          break;
        case 'act': {
          if (!s.immediate) last = await observe();
          count('act');
          record('act', await env.driver.act(s.step, undefined, signal), undefined, s.tag);
          break;
        }
        case 'lifecycle': {
          count('lifecycle');
          const done = await env.driver.lifecycle!(s.event, signal);
          if (done) lifecycleState = s.event === 'resume' ? 'resumed' : s.event === 'pause' ? 'paused' : lifecycleState === 'paused' ? 'paused' : 'inactive';
          record('lifecycle', ok(done));
          break;
        }
        case 'os': {
          if (env.device.physical) throw new Error('realism runner: OS-level step refused on a physical device');
          count('os');
          const os = env.os!;
          const done = s.call === 'home' ? await os.pressHome(signal) : s.call === 'app-switch' ? await os.appSwitch(signal)
            : s.call === 'front' ? await os.bringToFront(signal) : await os.rotate(s.orientation ?? 'portrait', signal);
          record('os', ok(done));
          break;
        }
        case 'relaunch':
          count('relaunch');
          await env.driver.relaunch(signal);
          record('relaunch', ok(true));
          break;
        case 'navigate': {
          count('navigate');
          const r = await env.driver.navigate!(s.route, signal);
          record('navigate', ok(r.navigated, r.error));
          break;
        }
        case 'wait':
          await sleep(s.ms, signal);
          drain();
          break;
        case 'observe':
          drain();
          last = await observe();
          tagged[s.tag] = last;
          break;
        case 'phase':
          drain();
          phase = s.name;
          apiOpsAfter[phase] ??= [];
          break;
        case 'network':
          count('network');
          networkChanged = true;
          record('network', ok(await env.network!.setProfile(s.profile, signal)));
          break;
        case 'fail-next':
          count('network');
          networkChanged = true;
          record('fail-next', ok(await env.network!.failNext({method: s.method, ...(s.pathShape ? {pathShape: s.pathShape} : {})}, s.status, s.count ?? 1, signal)));
          break;
        case 'expire-session':
          count('network');
          networkChanged = true;
          record('expire-session', ok(await env.network!.expireSession(signal)));
          break;
        case 'display':
          count('display');
          displayChanged = true;
          record('display', ok(await env.display!.setDisplay({...('textScale' in s ? {textScale: s.textScale} : {}), ...('brightness' in s ? {brightness: s.brightness} : {})}, signal)));
          break;
        case 'session':
          count('session');
          record('session', ok(s.call === 'sign-out' ? await env.session!.signOut(signal) : await env.session!.signIn(signal)));
          break;
        case 'permission':
          count('permissions');
          record('permission', ok(s.call === 'revoke' ? await env.permissions!.revoke(s.permission, signal) : await env.permissions!.grant(s.permission, signal)));
          break;
        case 'peer':
          count('peer');
          if (s.call === 'relaunch') { await env.peer!.relaunch(signal); record('peer', ok(true)); } else tagged[s.tag ?? 'peer'] = await env.peer!.observe(signal);
          break;
      }
    }
  } catch (e) {
    await restore();
    if (signal?.aborted) throw e;
    return {id: c.id, status: 'error', details: [`step failed: ${(e as Error).message}`.slice(0, 200)], steps: steps.length, calls};
  }
  await restore();
  drain();
  const after = await observe();
  const evidence: RealismEvidence = {before, after, tagged, acts, apiOps, apiOpsAfter, intended};
  const verdict = c.check(evidence);
  return {id: c.id, status: verdict.ok === true ? 'passed' : verdict.ok === false ? 'failed' : 'inconclusive', details: verdict.details, steps: steps.length, calls, evidence};

  async function restore() {
    if (lifecycleState !== 'resumed' && env.driver.lifecycle) { count('lifecycle'); await env.driver.lifecycle('resume').catch(() => false); lifecycleState = 'resumed'; }
    if (displayChanged && env.display) { count('display'); await env.display.setDisplay({textScale: null, brightness: null}).catch(() => false); displayChanged = false; }
    if (networkChanged && env.network) { count('network'); await env.network.reset().catch(() => undefined); networkChanged = false; }
  }
}

/** Run several cases in order (each starts from whatever screen the previous one left). */
export async function runRealismCases(cases: readonly RealismCase[], env: RealismEnv): Promise<RealismRunResult[]> {
  const out: RealismRunResult[] = [];
  for (const c of cases) out.push(await runRealismCase(c, env));
  return out;
}

/** Evidence without typed values, for reports and artifacts. */
export function redactEvidence(e: RealismEvidence): Omit<RealismEvidence, 'intended'> & {intended: Record<string, number>} {
  const strip = (o: RealismObservation): RealismObservation => ({...o, actions: o.actions.map((a) => ({...a, ...(a.value !== undefined ? {value: `[${[...a.value].length} chars]`} : {})}))});
  return {
    ...e,
    before: strip(e.before),
    after: strip(e.after),
    tagged: Object.fromEntries(Object.entries(e.tagged).map(([k, v]) => [k, strip(v)])),
    intended: Object.fromEntries(Object.entries(e.intended).map(([k, v]) => [k, [...v].length])),
  };
}
