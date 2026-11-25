import {type LiveCandidate} from '../../../../contracts/src/index.ts';
import type {DeviceBroker} from '../../android/broker.ts';
import type {FlutterBridge} from '../../android/flutter-bridge.ts';
import type {FlowStep} from '../../android/flow.ts';
import {bridgeCandidates} from '../../sessions/manager.ts';
import {runAiAction} from '../../shared/ai-action.ts';
import {candidateStateHash, smartWait} from '../../shared/anti-flake.ts';
import {resolveAccounts} from '../../shared/credentials.ts';
import {LocatorCacheClient, resolveIntent} from '../../shared/locator-cache.ts';

/**
 * M9 flow v2 steps for `mobile-flow` on the in-app bridge: intent selectors through the multi-signal locator cache,
 * soft assertions, `openRoute`, smart settle instead of fixed sleeps, broker-resolved secrets and bounded `aiAction`.
 * Every device input still goes through DeviceBroker (foreground + focused-window checks before each tap).
 */
type Ctx = {job: any; broker: DeviceBroker; bridge: FlutterBridge; flowKey: string; signal?: AbortSignal};
export type V2Outcome = {defect?: string; soft?: boolean; input?: {via: 'adb' | 'bridge'; chars: number; accepted?: boolean}; note: Record<string, unknown>};

async function observe(ctx: Ctx) {
  const snap = await ctx.bridge.stepSnapshot({uiHealth: true});
  const dpr = snap.devicePixelRatio || 1;
  return {candidates: bridgeCandidates(snap.nodes), viewport: {width: Math.round(snap.viewport.width * dpr) || 1080, height: Math.round(snap.viewport.height * dpr) || 1920},
    route: snap.route, spinners: snap.uiHealth?.activeSpinners.count ?? 0};
}
const settle = (ctx: Ctx, timeoutMs: number) => smartWait(async () => {
  const o = await observe(ctx);
  return {stateHash: candidateStateHash(o.candidates), activeSpinners: o.spinners, route: o.route};
}, ['noSpinners', 'semanticsStable'], {timeoutMs, intervalMs: 150, signal: ctx.signal});

async function tap(ctx: Ctx, c: LiveCandidate) {
  const res = await ctx.broker.adb(['shell', 'input', 'tap', String(Math.round(c.rect[0] + c.rect[2] / 2)), String(Math.round(c.rect[1] + c.rect[3] / 2))]);
  if (res.code) throw Error('Android tap command failed');
}

async function locate(ctx: Ctx, sel: any, wantEditable?: boolean) {
  const intent = typeof sel === 'string' ? `tap "${sel}"` : sel.intent ?? (sel.text ? `tap "${sel.text}"` : `tap ${sel.id}`);
  const client = new LocatorCacheClient(ctx.job, 'flutter', ctx.flowKey, String(ctx.job.input?.branch ?? 'default'));
  return resolveIntent({client, intent, observe: () => observe(ctx), settle: ms => settle(ctx, ms), settleTimeoutMs: 3500, wantEditable, job: ctx.job,
    allowModel: ctx.job.input?.allowModel !== false, signal: ctx.signal});
}

export async function runFlowV2Step(step: FlowStep, ctx: Ctx): Promise<V2Outcome> {
  if ('openRoute' in step) {
    const r = await ctx.bridge.navigate(step.openRoute);
    await settle(ctx, 3500);
    return r.navigated ? {note: {route: r.route}} : {defect: 'route-not-opened', note: {error: r.error ?? null}};
  }
  if ('waitForAnimationToEnd' in step) {
    const r = await settle(ctx, step.waitForAnimationToEnd.timeout);
    return {note: {settled: r.settled, waitedMs: r.waitedMs}};
  }
  if ('aiAction' in step) {
    const client = new LocatorCacheClient(ctx.job, 'flutter', ctx.flowKey, String(ctx.job.input?.branch ?? 'default'));
    const r = await runAiAction({goal: step.aiAction, maxSteps: 4, client, job: ctx.job, signal: ctx.signal, observe: () => observe(ctx), settle: () => settle(ctx, 3500),
      act: async a => {
        const o = await observe(ctx);
        const c = typeof a.index === 'number' ? o.candidates.find(x => x.index === a.index) : undefined;
        if (a.kind === 'tap' && c) await tap(ctx, c);
        else if (a.kind === 'type' && c && a.text) {
          await tap(ctx, c);
          const entered = await ctx.bridge.enterText(a.text);
          if (!entered.entered) throw Error('Text entry refused');
        } else if (a.kind === 'press') await ctx.broker.adb(['shell', 'input', 'keyevent', a.key === 'Back' ? 'KEYCODE_BACK' : a.key === 'Tab' ? 'KEYCODE_TAB' : 'KEYCODE_ENTER']);
        else if (a.kind === 'scroll') await ctx.broker.adb(['shell', 'input', 'swipe', '540', a.direction === 'up' ? '600' : '1400', '540', a.direction === 'up' ? '1400' : '600', '350']);
      }});
    // aiAction never passes or fails a flow by itself: a stalled goal is a soft finding for review, never a pass.
    return {...(r.actions === 0 && !r.replayed ? {defect: 'ai-action-unresolved', soft: true} : {}), note: {aiAction: r}};
  }
  if ('inputSecret' in step || ('inputText' in step && step.into)) {
    if (step.into) {
      const r = await locate(ctx, step.into, true);
      if (r.index === null || !r.candidate) return {defect: 'control-visibility', note: {locator: r.reason}};
      await tap(ctx, r.candidate);
    }
    let text: string;
    if ('inputSecret' in step) {
      const accounts = await resolveAccounts(ctx.job, [step.inputSecret.role]);
      const value = accounts.found[step.inputSecret.role]?.[step.inputSecret.field];
      if (typeof value !== 'string' || !value) throw Error(`Credential ${step.inputSecret.role}.${step.inputSecret.field} is unavailable`);
      text = value;
    } else text = step.inputText;
    const entered = await ctx.bridge.enterText(text);
    if (!entered.entered) return {defect: 'text-input-refused', note: {reason: entered.reason ?? null}};
    // Secret values never appear in notes or evidence: only the length.
    return {input: {via: 'bridge', chars: [...text].length, accepted: entered.accepted}, note: {secret: 'inputSecret' in step}};
  }
  const command = 'tapOn' in step ? 'tapOn' : 'assertVisible' in step ? 'assertVisible' : 'assertNotVisible';
  const sel = (step as any)[command];
  const soft = (step as any).soft === true;
  const r = await locate(ctx, sel);
  const note = {intent: sel.intent ?? null, source: r.source, cacheHit: r.cacheHit, healed: r.healed, resolveMs: r.latencyMs, modelCalls: r.modelCalls};
  if (command === 'assertNotVisible') return r.index === null ? {note} : {defect: 'control-visibility', soft, note};
  if (r.index === null || !r.candidate) return {defect: 'control-visibility', soft, note};
  if (command === 'tapOn') {
    await tap(ctx, r.candidate);
    await settle(ctx, 2500);
  }
  return {note};
}
