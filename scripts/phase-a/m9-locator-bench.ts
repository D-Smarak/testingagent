// M9 Phase 9B live A/B: intent locator cache + anti-flake vs M8 baselines, through real warm `session-web` /
// `session-mobile` jobs (coordinator policy, fencing and leases apply).
//
//   web:    npx tsx scripts/phase-a/m9-locator-bench.ts --surface web --project ta-bench-shop --target shop-web
//   mobile: npx tsx scripts/phase-a/m9-locator-bench.ts --surface mobile --project nepolive --device emulator-5554
//
// Web arms on the ta-bench-shop fixture (UI v1, then drift to v2 = renamed + moved controls):
//   static     — M8-style exact-text selector replay (v1 then v2)
//   model-only — model resolves every step (the M8 "LLM explorer" path), v1 only (free quota)
//   cache      — M9: cold run (store), 3 warm v1 runs, drift to v2, 1 heal run, 3 warm v2 runs
import fs from 'node:fs';
import path from 'node:path';
import {adminApi} from '../../packages/cli/src/api.ts';
import {summarizeLatencies} from '../../packages/contracts/src/index.ts';
import {state} from '../../apps/coordinator/src/config.ts';
import {recordExperiment} from './m9-experiments.ts';

const arg = (n: string, d?: string) => (process.argv.includes('--' + n) ? process.argv[process.argv.indexOf('--' + n) + 1] : d);
const surface = arg('surface', 'web') as 'web' | 'mobile';
const project = arg('project', surface === 'web' ? 'ta-bench-shop' : 'nepolive')!;
const out = path.join(state, 'reports/phase-a/M9', arg('out', `9b-locator-${surface}.json`)!);
const fixture = arg('fixture-url', 'http://127.0.0.1:18480');
const record = !process.argv.includes('--no-record');

type Step = any;
const WEB_FLOW: Step[] = [
  {action: 'goto', route: '/products'},
  {action: 'tap', target: {intent: 'tap "Add to cart" in "Himalayan Tea"'}},
  {action: 'tap', target: {intent: 'tap "Add to cart" in "Prayer Flags"'}},
  {action: 'tap', target: {intent: 'tap "Cart"'}},
  {action: 'tap', target: {intent: 'tap "Checkout"'}},
  {action: 'type', target: {intent: 'type into "Full name"'}, text: 'Bench Buyer'},
  {action: 'type', target: {intent: 'type into "Address"'}, text: 'Kathmandu 44600'},
  {action: 'tap', target: {intent: 'tap "Place order"'}},
  {action: 'tap', target: {intent: 'tap "Products"'}},
];
const variant = (v: 'v1' | 'v2') => fetch(fixture + '/__variant', {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({variant: v})}).then(r => r.json());

async function session(start: Record<string, unknown>) {
  const s = await adminApi('/sessions', {project, surface, ...start}, undefined, 70_000);
  if (!s.ready) throw Error('Session not ready: ' + JSON.stringify(s).slice(0, 300));
  const cmd = (command: unknown, timeoutMs = 120_000) => adminApi(`/sessions/${s.sessionId}/commands`, {command, timeoutMs}, undefined, timeoutMs + 10_000);
  return {id: s.sessionId as string, cmd, stop: () => adminApi(`/sessions/${s.sessionId}`, undefined, 'DELETE', 30_000).catch(() => undefined)};
}

type StepLog = {run: string; index: number; intent?: string; ok: boolean; cacheHit: boolean; healed: boolean; source?: string; resolveMs?: number; stepMs: number; modelCalls: number; error?: string};
async function runFlow(s: Awaited<ReturnType<typeof session>>, flow: Step[], run: string, flowKey: string): Promise<StepLog[]> {
  const logs: StepLog[] = [];
  for (const [index, step] of flow.entries()) {
    const r = await s.cmd({op: 'step', step, flowKey, screenshot: false}).catch((e: any) => ({status: 'failed', result: {ok: false, error: String(e.message)}}));
    const res = r.result ?? {};
    logs.push({run, index, intent: step.target?.intent, ok: !!res.ok, cacheHit: !!res.cacheHit, healed: !!res.healed, source: res.resolution?.source,
      resolveMs: res.resolution?.latencyMs, stepMs: res.latencyMs ?? 0, modelCalls: res.resolution?.modelCalls ?? 0, ...(res.ok ? {} : {error: String(res.error ?? '').slice(0, 200)})});
  }
  return logs;
}

const report: any = {surface, project, startedAt: new Date().toISOString(), arms: {}};
const intentSteps = (l: StepLog[]) => l.filter(x => x.intent);
const summary = (l: StepLog[]) => {
  const s = intentSteps(l);
  const hits = s.filter(x => x.cacheHit);
  return {steps: s.length, ok: s.filter(x => x.ok).length, successRate: s.length ? Number((s.filter(x => x.ok).length / s.length).toFixed(4)) : null,
    cacheHits: hits.length, hitRate: s.length ? Number((hits.length / s.length).toFixed(4)) : null, healed: s.filter(x => x.healed).length,
    modelCalls: s.reduce((t, x) => t + x.modelCalls, 0), cachedResolveMs: summarizeLatencies(hits.map(x => x.resolveMs ?? NaN)),
    resolveMs: summarizeLatencies(s.map(x => x.resolveMs ?? NaN)), stepMs: summarizeLatencies(s.map(x => x.stepMs))};
};

if (surface === 'web') {
  const flowKey = `bench-${Date.now()}`;
  const envWeights = process.argv.includes('--use-env-weights') && process.env.TA_LOCATOR_WEIGHTS
    ? {locatorWeights: JSON.parse(process.env.TA_LOCATOR_WEIGHTS), locatorThresholds: JSON.parse(process.env.TA_LOCATOR_THRESHOLDS ?? 'null') ?? undefined} : {};
  const start = {targetId: arg('target', 'shop-web'), baseUrl: '/', ...envWeights, ...(process.argv.includes('--structural-rescue') ? {structuralRescue: true} : {})};
  const onlyCache = process.argv.includes('--only-cache');
  let s: Awaited<ReturnType<typeof session>>;
  if (!onlyCache) {
  // Arm 1: M8-style static exact-text selectors.
  await variant('v1');
  s = await session({...start, locatorMode: 'static'});
  const staticV1 = await runFlow(s, WEB_FLOW, 'static-v1', flowKey + '-static');
  await variant('v2');
  const staticV2 = await runFlow(s, WEB_FLOW, 'static-v2', flowKey + '-static');
  await s.stop();
  report.arms.static = {v1: summary(staticV1), v2: summary(staticV2), log: [...staticV1, ...staticV2]};
  // Arm 2: model resolves every step (free tier; v1 only).
  await variant('v1');
  s = await session({...start, locatorMode: 'model-only'});
  const modelV1 = await runFlow(s, WEB_FLOW, 'model-v1', flowKey + '-model');
  await s.stop();
  report.arms.modelOnly = {v1: summary(modelV1), log: modelV1};
  }
  // Arm 3: M9 cache — cold, 3 warm (v1), drift, heal run, 3 warm (v2).
  await variant('v1');
  s = await session({...start, locatorMode: 'cache'});
  const cold = await runFlow(s, WEB_FLOW, 'cache-cold', flowKey);
  const warmV1: StepLog[] = [];
  for (let i = 0; i < 3; i++) warmV1.push(...await runFlow(s, WEB_FLOW, `cache-warm-v1-${i}`, flowKey));
  await variant('v2');
  const heal = await runFlow(s, WEB_FLOW, 'cache-heal-v2', flowKey);
  const warmV2: StepLog[] = [];
  for (let i = 0; i < 3; i++) warmV2.push(...await runFlow(s, WEB_FLOW, `cache-warm-v2-${i}`, flowKey));
  await s.stop();
  await variant('v1');
  report.arms.cache = {cold: summary(cold), warmV1: summary(warmV1), heal: summary(heal), warmV2: summary(warmV2), warmAll: summary([...warmV1, ...warmV2]),
    log: [...cold, ...warmV1, ...heal, ...warmV2]};
} else {
  // Mobile (Flutter): labels come from the live app; the flow taps the bottom-navigation controls. Drift = app-scoped
  // 1.3x text scale + dark mode (layout/position change, labels unchanged) applied through the bridge, never device settings.
  const flowKey = `bench-mobile-${Date.now()}`;
  const s = await session({deviceId: arg('device'), packageName: arg('package', 'com.nepolive.nepo_live.dev'), locatorMode: 'cache'});
  try {
  const snap = (await s.cmd({op: 'snapshot', screenshot: false})).result;
  const height = snap.viewport.height;
  // Read-only flow on whatever screen the app shows: assertVisible intents on distinct labelled controls (same resolve /
  // cache path as taps, no navigation or data change on the device).
  const seen = new Set<string>();
  const labelled = (snap.candidates as any[]).map(c => String(c.label || c.hint || '').split('\n')[0].trim().slice(0, 60))
    .filter(l => l.length >= 2 && !seen.has(l) && seen.add(l)).slice(0, 5);
  if (labelled.length < 2) throw Error(`Need >= 2 labelled controls on the current screen (route ${snap.route}); found ${labelled.length}`);
  void height;
  const flow: Step[] = labelled.map(l => ({action: 'assertVisible', target: {intent: `tap "${l}"`}}));
  report.flow = flow.map(f => f.target.intent);
  const cold = await runFlow(s, flow, 'cache-cold', flowKey);
  const warm: StepLog[] = [];
  for (let i = 0; i < 3; i++) warm.push(...await runFlow(s, flow, `cache-warm-${i}`, flowKey));
  report.arms.cache = {cold: summary(cold), warm: summary(warm), log: [...cold, ...warm]};
  } finally {
    await s.stop();
  }
}
report.finishedAt = new Date().toISOString();
fs.writeFileSync(out, JSON.stringify(report, null, 2));
const brief = Object.fromEntries(Object.entries(report.arms).map(([k, v]: any) => [k, Object.fromEntries(Object.entries(v).filter(([n]) => n !== 'log')
  .map(([n, x]: any) => [n, {success: x.successRate, hit: x.hitRate, healed: x.healed, model: x.modelCalls, cachedP50: x.cachedResolveMs.p50, resolveP50: x.resolveMs.p50}]))]));
console.log(JSON.stringify(brief, null, 2));
console.log('Wrote ' + out);

if (record && surface === 'web' && report.arms.static) {
  const a = report.arms;
  await recordExperiment({
    key: 'm9.9b.locator.web-cache' + (arg('version') ?? ''), component: 'locator-weights', projectName: project, ...(arg('parent') ? {parentExperimentId: arg('parent')} : {}),
    hypothesis: 'The intent-weighted multi-signal locator cache resolves warm steps deterministically (>= 95% hit, < 250 ms p50, 0 model calls) and heals the v2 drift in-run, where M8 exact-text selectors break and per-step model resolution is slow.',
    baseline: {staticV2SuccessRate: a.static.v2.successRate, modelOnlyResolveP50: a.modelOnly.v1.resolveMs.p50, modelOnlyCalls: a.modelOnly.v1.modelCalls, modelOnlySuccess: a.modelOnly.v1.successRate},
    candidate: {warmHitRate: a.cache.warmAll.hitRate, cachedResolveP50: a.cache.warmAll.cachedResolveMs.p50, warmModelCalls: a.cache.warmAll.modelCalls,
      healRunSuccess: a.cache.heal.successRate, healedSteps: a.cache.heal.healed, warmV2Success: a.cache.warmV2.successRate, coldSuccess: a.cache.cold.successRate},
    bars: [{metric: 'warmHitRate', better: 'higher', min: 0.95}, {metric: 'cachedResolveP50', better: 'lower', max: 250}, {metric: 'warmModelCalls', better: 'lower', max: 0},
      {metric: 'healRunSuccess', better: 'higher', min: 1}, {metric: 'healedSteps', better: 'higher', min: 1}, {metric: 'warmV2Success', better: 'higher', min: 1}],
  });
}
if (record && surface === 'mobile') {
  const c = report.arms.cache;
  await recordExperiment({
    key: 'm9.9b.locator.flutter-cache', component: 'locator-weights', projectName: project,
    hypothesis: 'On the live Flutter app the locator cache replays warm intent steps from stepSnapshot semantics at >= 95% hit rate, < 250 ms p50 resolution and 0 model calls.',
    baseline: {coldResolveP50: c.cold.resolveMs.p50, coldModelCalls: c.cold.modelCalls},
    candidate: {warmHitRate: c.warm.hitRate, cachedResolveP50: c.warm.cachedResolveMs.p50, warmModelCalls: c.warm.modelCalls, warmSuccess: c.warm.successRate},
    bars: [{metric: 'warmHitRate', better: 'higher', min: 0.95}, {metric: 'cachedResolveP50', better: 'lower', max: 250}, {metric: 'warmModelCalls', better: 'lower', max: 0}, {metric: 'warmSuccess', better: 'higher', min: 1}],
  });
}
