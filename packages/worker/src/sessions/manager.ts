import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {
  causalSignalWeightsSchema, normalizeText, normalizeWeights, SESSION_IDLE_DEFAULT_MS, type CausalSignalWeights, sessionCommandSchema, textSimilarity, type EngineResult, type LiveCandidate, type SessionCandidate, type SessionCommand,
  type SessionStep, type SessionStepResult,
} from '../../../contracts/src/index.ts';
import {api, evidence, evidenceDir, upload} from '../runtime.ts';
import {DeviceBroker} from '../android/broker.ts';
import {FlutterBridge, type BridgeNode, type BridgeStepSnapshot} from '../android/flutter-bridge.ts';
import {startNodeSession, type NodeSession} from '../runners/process-runner.ts';
import {redactJson} from '../shared/redact.ts';
import {LocatorCacheClient, resolveIntent, type IntentResolution} from '../shared/locator-cache.ts';
import {candidateStateHash, classifyFailure, failureRecovery, smartWait} from '../shared/anti-flake.ts';
import {runAiAction} from '../shared/ai-action.ts';
import {runOracle} from './oracles.ts';
import type {EngineContext} from '../engines/types.ts';
import {allowedOrigins} from '../engines/web/egress.ts';

/**
 * M9 warm interactive session runtime (`session-web`, `session-mobile`). At most one warm Playwright context or one
 * DeviceBroker + FlutterBridge per session job; the job's lease (coordinator `resource_leases` device row for mobile),
 * fence and policy snapshot protect it. Ends on `stop`, idle timeout (default 10 min), lease loss or worker shutdown, and
 * always tears down (browser child process group / adb forward) in `finally`.
 */
type Observation = {candidates: LiveCandidate[]; viewport: {width: number; height: number}; route: string | null; uiHealth?: unknown; activeSpinners?: number; screenshotFile?: string};
type LowAction = {action: 'goto' | 'tap' | 'type' | 'press' | 'scroll' | 'wait' | 'visible'; index?: number; selector?: string; point?: [number, number]; text?: string; key?: string; route?: string; direction?: 'up' | 'down'; ms?: number};
type ActResult = {routeBefore: string | null; routeAfter: string | null; http: {method: string; path: string; status: number; ms?: number}[]; errors: string[]; latencyMs: number; visible?: boolean;
  httpMark?: number; errMark?: number};

export interface SessionDriver {
  readonly surface: 'web' | 'mobile';
  observe(opts?: {screenshot?: boolean; uiHealth?: boolean}): Promise<Observation>;
  act(a: LowAction): Promise<ActResult>;
  settle(timeoutMs: number): Promise<{settled: boolean; waitedMs: number}>;
  /** All visible text (web innerText lines / Flutter semantics labels) for UI↔API persistence oracles. */
  texts(): Promise<string[]>;
  /** Web only: HTTP/console activity since an act() mark (after settle), so async fetches are attributed to the step. */
  since?(mark: {httpMark?: number; errMark?: number}): Promise<{http: ActResult['http']; errors: string[]}>;
  close(): Promise<void>;
}

const here = path.dirname(fileURLToPath(import.meta.url));

export class WebDriver implements SessionDriver {
  readonly surface = 'web' as const;
  private constructor(private readonly child: NodeSession) {}
  static async start(job: any, dir: string, signal?: AbortSignal) {
    const env = job.environment;
    const target = (job.project?.targets ?? []).find((t: any) => t.id === job.target_id);
    if (!target || target.kind !== 'web') throw Object.assign(Error('session-web needs a web target'), {policyBlocked: true});
    const origin = new URL(env.config.origin);
    const spec = {origin: origin.origin, basePath: target.basePath ?? '/', jobId: job.id, ignoreHTTPSErrors: !!env.config.tls?.allowSelfSigned,
      allowedThirdParty: allowedOrigins(target, env.config.forbiddenExternalHosts ?? []), firstPartyOrigins: (target.firstPartyOrigins ?? []).map((o: string) => new URL(o).origin), outDir: dir, startRoute: job.input?.baseUrl || target.startRoute || '/', viewport: {width: 1280, height: 800}};
    const child = startNodeSession(path.join(here, 'web-child.ts'), [], {jobDir: dir, signal, nodeArgs: ['--import', 'tsx'], stdinInit: JSON.stringify(spec)});
    const driver = new WebDriver(child);
    await driver.observe();
    return driver;
  }
  async observe(opts: {screenshot?: boolean} = {}): Promise<Observation> {
    const r = await this.child.request('snapshot', {screenshot: !!opts.screenshot}, 30_000);
    return {candidates: r.candidates, viewport: r.viewport, route: r.route, screenshotFile: r.screenshotFile};
  }
  act(a: LowAction) {
    return this.child.request('act', a, 40_000);
  }
  settle(timeoutMs: number) {
    return this.child.request('settle', {timeoutMs}, timeoutMs + 5000);
  }
  async texts() {
    return (await this.child.request('texts', {}, 15_000)).texts as string[];
  }
  since(mark: {httpMark?: number; errMark?: number}) {
    return this.child.request('since', mark, 15_000);
  }
  async close() {
    await this.child.close();
  }
}

/** Flutter semantics nodes → scorer candidates (rects become [x, y, w, h] in device pixels; obscured values never leave). */
export function bridgeCandidates(nodes: BridgeNode[]): LiveCandidate[] {
  return nodes.filter(n => n.enabled !== undefined && (n.button || n.tap || n.textField) && n.rect?.[2] > n.rect?.[0] && n.rect?.[3] > n.rect?.[1])
    .slice(0, 250).map((n, index) => ({
      index, text: '', role: n.textField ? 'textbox' : n.button ? 'button' : 'tap', label: String(n.label ?? '').slice(0, 120), hint: String(n.hint ?? '').slice(0, 120),
      identifier: String(n.identifier ?? '').slice(0, 80), rect: [n.rect[0], n.rect[1], n.rect[2] - n.rect[0], n.rect[3] - n.rect[1]] as [number, number, number, number],
      enabled: !!n.enabled, editable: !!n.textField,
    }));
}

export class MobileDriver implements SessionDriver {
  readonly surface = 'mobile' as const;
  private last: LiveCandidate[] = [];
  private lastRoute: string | null = null;
  private constructor(private readonly broker: DeviceBroker, private bridge: FlutterBridge, private readonly dir: string) {}
  static async start(job: any, dir: string, signal?: AbortSignal, guard?: any) {
    const broker = new DeviceBroker(job.device_id, job.packageName, guard, signal);
    let pid = (await broker.adb(['shell', 'pidof', job.packageName])).stdout.trim().split(/\s+/).filter(Boolean).at(-1);
    if (!pid) {
      await broker.launch();
      for (let i = 0; i < 40 && !pid; i++) {
        await new Promise(r => setTimeout(r, 500));
        pid = (await broker.adb(['shell', 'pidof', job.packageName])).stdout.trim().split(/\s+/).filter(Boolean).at(-1);
      }
    }
    if (!pid) throw Object.assign(Error('The granted app did not start'), {deviceUnavailable: true});
    // A cold Flutter start (ARM translation on AVDs) resumes our activity seconds after the pid appears: wait up to 30 s,
    // then fail closed exactly as before.
    for (let deadline = Date.now() + 30_000; ;) {
      try {
        await broker.assertForeground();
        break;
      } catch (e: any) {
        if (!e?.policyBlocked || Date.now() > deadline) throw e;
        await new Promise(r => setTimeout(r, 750));
      }
    }
    const log = await broker.adb(['logcat', '--pid=' + pid, '-d', '-s', 'flutter:V'], {timeout: 8000});
    const bridge = await new FlutterBridge(broker, signal).connect(log.stdout, 15_000);
    const d = new MobileDriver(broker, bridge, dir);
    await d.observe();
    return d;
  }
  async observe(opts: {screenshot?: boolean; uiHealth?: boolean} = {}): Promise<Observation> {
    const snap: BridgeStepSnapshot = await this.bridge.stepSnapshot({uiHealth: opts.uiHealth ?? true});
    this.last = bridgeCandidates(snap.nodes);
    this.lastRoute = snap.route;
    const dpr = snap.devicePixelRatio || 1;
    let screenshotFile: string | undefined;
    if (opts.screenshot) {
      const {androidCapture} = await import('../android/adb.ts');
      screenshotFile = (await androidCapture(this.broker, this.dir, `session-${Date.now()}.png`)).path;
    }
    return {candidates: this.last, viewport: {width: Math.round(snap.viewport.width * dpr) || 1080, height: Math.round(snap.viewport.height * dpr) || 1920},
      route: snap.route, uiHealth: snap.uiHealth, activeSpinners: snap.uiHealth?.activeSpinners.count, screenshotFile};
  }
  async act(a: LowAction): Promise<ActResult> {
    const t0 = performance.now();
    const routeBefore = this.lastRoute;
    const center = (i: number) => {
      const c = this.last.find(x => x.index === i);
      if (!c) throw Error('Candidate index is stale; take a new snapshot');
      return [Math.round(c.rect[0] + c.rect[2] / 2), Math.round(c.rect[1] + c.rect[3] / 2)];
    };
    switch (a.action) {
      case 'tap': {
        const [x, y] = typeof a.index === 'number' ? center(a.index) : a.point ?? (() => { throw Error('tap needs index or point'); })();
        await this.broker.adb(['shell', 'input', 'tap', String(x), String(y)]);
        break;
      }
      case 'type': {
        if (typeof a.index === 'number') {
          const [x, y] = center(a.index);
          await this.broker.adb(['shell', 'input', 'tap', String(x), String(y)]);
        }
        const r = await this.bridge.enterText(a.text ?? '');
        if (!r.entered) throw Error('Text entry refused: ' + (r.reason ?? 'no focused field'));
        break;
      }
      case 'press':
        await this.broker.adb(['shell', 'input', 'keyevent', a.key === 'Back' || a.key === 'Escape' ? 'KEYCODE_BACK' : a.key === 'Tab' ? 'KEYCODE_TAB' : 'KEYCODE_ENTER']);
        break;
      case 'scroll': {
        const x = 540, [y1, y2] = a.direction === 'down' ? [1400, 600] : [600, 1400];
        await this.broker.adb(['shell', 'input', 'swipe', String(x), String(y1), String(x), String(y2), '350']);
        break;
      }
      case 'goto': {
        const r = await this.bridge.navigate(a.route ?? '/');
        if (!r.navigated) throw Error('Navigation refused: ' + (r.error ?? 'unknown'));
        break;
      }
      case 'wait': await new Promise(r => setTimeout(r, Math.min(10_000, a.ms ?? 500))); break;
      case 'visible': return {routeBefore, routeAfter: this.lastRoute, http: [], errors: [], latencyMs: Math.round(performance.now() - t0), visible: typeof a.index === 'number' && this.last.some(c => c.index === a.index)};
    }
    return {routeBefore, routeAfter: (await this.bridge.stepSnapshot({uiHealth: false}).catch(() => undefined))?.route ?? null, http: [], errors: [], latencyMs: Math.round(performance.now() - t0)};
  }
  async settle(timeoutMs: number) {
    const r = await smartWait(async () => {
      const o = await this.observe({uiHealth: true});
      return {stateHash: candidateStateHash(o.candidates), activeSpinners: o.activeSpinners ?? 0, route: o.route};
    }, ['noSpinners', 'semanticsStable'], {timeoutMs, intervalMs: 150});
    return {settled: r.settled, waitedMs: r.waitedMs};
  }
  async texts() {
    const snap = await this.bridge.stepSnapshot({uiHealth: false});
    return snap.nodes.flatMap(n => [n.label, n.obscured ? '' : n.value ?? '']).map(t => String(t ?? '').trim()).filter(Boolean).slice(0, 400);
  }
  async close() {
    await this.bridge.close();
  }
}

/** Harness² v2 live arm: validated weight/threshold overrides from the session job input (never touches locked code). */
function locatorOverrides(job: any): {weightsPrior?: CausalSignalWeights; thresholds?: {hit: number; margin: number}; structuralRescue?: boolean} {
  const w = causalSignalWeightsSchema.safeParse(job.input?.locatorWeights);
  const t = job.input?.locatorThresholds;
  const thresholds = t && Number.isFinite(t.hit) && Number.isFinite(t.margin) && t.hit >= 0.5 && t.hit <= 0.99 && t.margin >= 0.02 && t.margin <= 0.5 ? {hit: t.hit, margin: t.margin} : undefined;
  return {...(w.success ? {weightsPrior: normalizeWeights(w.data)} : {}), ...(thresholds ? {thresholds} : {}), ...(job.input?.structuralRescue === true ? {structuralRescue: true} : {})};
}

/** Developer error text that must never reach users (stack frames, exception class prefixes, Python tracebacks). */
export const RAW_ERROR = /\b(?:TypeError|ReferenceError|SyntaxError|RangeError|NullPointerException|Traceback \(most recent call last\))\b|^\s*at [\w.<>$]+ \(\/?[\w./-]+:\d+:\d+\)/;

// Neighbourhood fields are kept: the locator scorer uses them, so offline corpora and MCP previews must see them too.
const compact = (c: LiveCandidate[]): SessionCandidate[] => c.slice(0, 60).map(x => ({index: x.index, text: x.text, role: x.role, label: x.label, identifier: x.identifier,
  rect: x.rect, enabled: x.enabled !== false, editable: !!x.editable, ...(x.neighborText ? {neighborText: x.neighborText} : {}),
  ...(x.ancestorRoles?.length ? {ancestorRoles: x.ancestorRoles} : {}), ...(x.hint ? {hint: x.hint} : {})}));

/** Resolve a session target to a candidate index: explicit index/selector/point, exact text/role, or intent via the cache. */
async function resolveTarget(driver: SessionDriver, job: any, flowKey: string, target: any, wantEditable?: boolean): Promise<{low: Partial<LowAction>; resolution?: IntentResolution; resolvedBy: SessionStepResult['resolvedBy']}> {
  if (typeof target.index === 'number') return {low: {index: target.index}, resolvedBy: 'explicit'};
  if (target.selector && driver.surface === 'web') return {low: {selector: target.selector}, resolvedBy: 'explicit'};
  if (target.point) return {low: {point: target.point}, resolvedBy: 'explicit'};
  const intent = target.intent ?? (target.text ? `tap "${target.text}"` : `tap ${target.role}`);
  if (job.input?.locatorMode === 'static') {
    // Benchmark arm "M8 static selector": the first candidate whose text or label equals the quoted phrase exactly.
    const phrase = normalizeText([...intent.matchAll(/["“']([^"”']{1,120})["”']/g)][0]?.[1] ?? '');
    const o = await driver.observe({uiHealth: false});
    const hit = o.candidates.find(c => c.enabled !== false && (normalizeText(c.text) === phrase || normalizeText(c.label) === phrase) && (wantEditable === undefined || !!c.editable === wantEditable));
    if (!hit) throw Error(`Static selector "${phrase}" matched nothing`);
    return {low: {index: hit.index}, resolvedBy: 'explicit'};
  }
  const client = new LocatorCacheClient(job, driver.surface === 'web' ? 'web' : 'flutter', flowKey, String(job.input?.branch ?? 'default'));
  const resolution = await resolveIntent({client, intent, observe: () => driver.observe({uiHealth: false}), settle: ms => driver.settle(ms),
    settleTimeoutMs: driver.surface === 'web' ? 5000 : 3500, wantEditable, job, allowModel: job.input?.allowModel !== false,
    mode: job.input?.locatorMode === 'model-only' ? 'model-only' : 'cache', ...(typeof job.input?.model === 'string' ? {model: job.input.model} : {}),
    ...locatorOverrides(job)});
  if (resolution.index === null) throw Object.assign(Error('Target not found: ' + resolution.reason), {resolution});
  return {low: {index: resolution.index}, resolution, resolvedBy: resolution.source === 'model' ? 'model' : resolution.cacheHit ? 'cache' : 'deterministic'};
}

export async function runStep(driver: SessionDriver, job: any, step: SessionStep, flowKey: string, opts: {screenshot?: boolean; dir: string}): Promise<SessionStepResult> {
  const t0 = performance.now();
  const before = await driver.observe({uiHealth: false});
  const result: SessionStepResult = {ok: false, latencyMs: 0, cacheHit: false, routeBefore: before.route, routeAfter: before.route, compactedTree: [], correlatedHttp: [],
    consoleOrFlutterErrors: [], temporalViolations: []};
  let resolution: IntentResolution | undefined;
  try {
    let act: ActResult | undefined;
    if (step.action === 'goto') act = await driver.act({action: 'goto', route: step.route});
    else if (step.action === 'press') act = await driver.act({action: 'press', key: step.key});
    else if (step.action === 'scroll') act = await driver.act({action: 'scroll', direction: step.direction});
    else if (step.action === 'wait') act = await driver.act({action: 'wait', ms: step.ms});
    else if (step.action === 'aiAction') {
      const client = new LocatorCacheClient(job, driver.surface === 'web' ? 'web' : 'flutter', flowKey, String(job.input?.branch ?? 'default'));
      const r = await runAiAction({goal: step.goal, maxSteps: step.maxSteps, client, job, observe: () => driver.observe({uiHealth: false}),
        settle: () => driver.settle(driver.surface === 'web' ? 3000 : 2500), ...(typeof job.input?.model === 'string' ? {model: job.input.model} : {}),
        act: async a => {
          if (a.kind === 'tap') await driver.act({action: 'tap', index: a.index});
          else if (a.kind === 'type') await driver.act({action: 'type', index: a.index, text: a.text});
          else if (a.kind === 'press') await driver.act({action: 'press', key: a.key});
          else await driver.act({action: 'scroll', direction: a.direction});
        }});
      (result as any).aiAction = r;
      if (r.actions === 0 && !r.replayed) throw Error('aiAction could not make progress: ' + r.reason);
      act = {routeBefore: before.route, routeAfter: null, http: [], errors: [], latencyMs: 0};
    }
    else {
      const target = step.action === 'type' ? step.target : step.target;
      const r = target ? await resolveTarget(driver, job, flowKey, target, step.action === 'type' ? true : undefined) : {low: {}, resolvedBy: 'explicit' as const};
      resolution = r.resolution;
      result.resolvedBy = r.resolvedBy;
      if (step.action === 'assertVisible') {
        act = await driver.act({action: 'visible', ...r.low});
        if (!act.visible) {
          if (step.soft) result.softFailed = true;
          else throw Error('Expected element is not visible');
        }
      } else if (step.action === 'tap') {
        act = await driver.act({action: 'tap', ...r.low}).catch(async e => {
          // Layer 2: bounded transient-blocker recovery, then one retry of the same intended tap.
          const rec = await failureRecovery({job, surface: driver.surface, route: before.route, intendedLabel: (step.target as any).text,
            observe: async () => (await driver.observe({uiHealth: false})).candidates, tapIndex: async i => { await driver.act({action: 'tap', index: i}); },
            retry: async () => !!(await driver.act({action: 'tap', ...r.low}).catch(() => undefined))});
          if (!rec.recovered) throw e;
          return {routeBefore: before.route, routeAfter: null, http: [], errors: [], latencyMs: 0} as ActResult;
        });
      } else act = await driver.act({action: 'type', ...r.low, text: step.text});
    }
    if (step.action !== 'wait') await driver.settle(driver.surface === 'web' ? 3000 : 2500);
    result.ok = true;
    const late = act?.httpMark !== undefined && driver.since ? await driver.since({httpMark: act.httpMark, errMark: act.errMark}).catch(() => undefined) : undefined;
    result.correlatedHttp = late?.http ?? act?.http ?? [];
    result.consoleOrFlutterErrors = late?.errors ?? act?.errors ?? [];
  } catch (e: any) {
    result.error = String(e?.message ?? e).slice(0, 300);
    resolution = resolution ?? e?.resolution;
    const nearest = resolution?.resolution?.scored?.[0];
    const cls = await classifyFailure({summary: result.error, http5xx: result.correlatedHttp.filter(h => h.status >= 500).length,
      http4xx: result.correlatedHttp.filter(h => h.status >= 400 && h.status < 500).length,
      ...(resolution && nearest ? {locatorMiss: {intent: (step as any).target?.intent ?? '', bestScore: nearest.score}} : {})}, {mode: 'off'});
    (result as any).failureClass = cls;
  }
  const after = await driver.observe({screenshot: opts.screenshot, uiHealth: true}).catch(() => undefined);
  result.routeAfter = after?.route ?? result.routeAfter;
  result.compactedTree = compact(after?.candidates ?? []);
  result.uiHealth = after?.uiHealth;
  if ((result.uiHealth as any)?.rawErrorTexts?.count) result.temporalViolations.push('no-raw-error-leak');
  // Web: a developer stack trace in visible page text is the same invariant (M8 no-raw-error-leak) for browsers.
  if (driver.surface === 'web') {
    const texts = await driver.texts().catch(() => [] as string[]);
    const leak = texts.find(t => RAW_ERROR.test(t));
    if (leak) {
      result.temporalViolations.push('no-raw-error-leak');
      (result as any).rawErrorSample = leak.slice(0, 160);
    }
  }
  if (after?.screenshotFile) {
    result.screenshotFile = path.basename(after.screenshotFile);
    try {
      const rec = await upload(job, await evidence(after.screenshotFile));
      result.screenshotArtifactId = rec.id;
    } catch {}
  }
  result.cacheHit = !!resolution?.cacheHit;
  result.healed = resolution?.healed;
  result.latencyMs = Math.round(performance.now() - t0);
  (result as any).resolution = resolution ? {source: resolution.source, latencyMs: resolution.latencyMs, modelCalls: resolution.modelCalls, settledMs: resolution.settledMs, reason: resolution.reason} : undefined;
  return result;
}

async function execute(driver: SessionDriver, job: any, cmd: SessionCommand, dir: string): Promise<unknown> {
  switch (cmd.op) {
    case 'ping': return {ok: true, surface: driver.surface};
    case 'snapshot': {
      const o = await driver.observe({screenshot: cmd.screenshot, uiHealth: true});
      let screenshotArtifactId: string | undefined;
      if (o.screenshotFile) screenshotArtifactId = (await upload(job, await evidence(o.screenshotFile)).catch(() => undefined))?.id;
      return {route: o.route, viewport: o.viewport, candidates: compact(o.candidates), uiHealth: o.uiHealth, screenshotArtifactId};
    }
    case 'locate': {
      const o = await driver.observe({uiHealth: false});
      const client = new LocatorCacheClient(job, driver.surface === 'web' ? 'web' : 'flutter', cmd.flowKey ?? 'mcp-preview', String(job.input?.branch ?? 'default'));
      const {stepIntentHash, resolveFromCache, deterministicIntentMatch} = await import('../../../contracts/src/index.ts');
      const hash = stepIntentHash(cmd.intent, o.route ?? '*');
      const entry = await client.lookup(hash);
      const cache = entry ? resolveFromCache(entry, o.candidates, o.viewport) : undefined;
      const det = deterministicIntentMatch(cmd.intent, o.candidates);
      const order = [...new Set([...(cache?.scored ?? []).map(s => s.index), ...det.ranked.map(r => r.index)])].slice(0, cmd.maxCandidates);
      return {route: o.route, cache: entry ? {status: cache!.status, score: cache!.score, margin: cache!.margin, collision: cache!.collision ?? null} : {status: 'none'},
        deterministic: {resolved: det.resolved, index: det.index, margin: det.margin},
        candidates: order.map(i => {
          const c = o.candidates.find(x => x.index === i)!;
          return {...compact([c])[0], cacheScore: cache?.scored.find(s => s.index === i)?.score ?? null, intentScore: det.ranked.find(r => r.index === i)?.score ?? null,
            similarityToIntent: Number(textSimilarity(normalizeText(cmd.intent), c.text || c.label).toFixed(3))};
        })};
    }
    case 'step': return runStep(driver, job, cmd.step, cmd.flowKey ?? 'mcp-preview', {screenshot: cmd.screenshot, dir});
    case 'oracle': return runOracle(cmd.kind, cmd.spec, {job, screenTexts: () => driver.texts()});
    case 'stop': return {stopping: true};
  }
}

export async function sessionEngine(job: any, signal?: AbortSignal, ctx?: EngineContext): Promise<EngineResult> {
  const dir = evidenceDir(job.id);
  const idleMs = Math.max(30_000, Math.min(30 * 60_000, Number(job.input?.idleTimeoutMs) || SESSION_IDLE_DEFAULT_MS));
  const startedAt = Date.now();
  let driver: SessionDriver | undefined;
  let handled = 0, failed = 0, lastActivity = Date.now(), reason = 'stopped';
  const log: {seq: number; op: string; ok: boolean; ms: number}[] = [];
  try {
    driver = job.engine === 'session-mobile' ? await MobileDriver.start(job, dir, signal, ctx?.guard) : await WebDriver.start(job, dir, signal);
    await api('/api/v1/worker/session/ready', {jobId: job.id, fence: job.fence, info: {surface: driver.surface, warmMs: Date.now() - startedAt}}, job);
    while (!signal?.aborted) {
      if (Date.now() - lastActivity > idleMs) {
        reason = 'idle-timeout';
        break;
      }
      const next = await api('/api/v1/worker/session/next', {jobId: job.id, fence: job.fence, waitMs: Math.min(20_000, idleMs)}, job, undefined, {timeoutMs: 35_000, signal}).catch(e => {
        if (signal?.aborted) throw e;
        return {command: null, active: true};
      });
      if (next.active === false) {
        reason = 'lease-lost';
        break;
      }
      if (!next.command) continue;
      lastActivity = Date.now();
      const t0 = performance.now();
      let ok = true, result: unknown;
      try {
        const cmd = sessionCommandSchema.parse(next.command.command);
        result = await execute(driver, job, cmd, dir);
        if (cmd.op === 'stop') reason = 'stop-command';
        if (cmd.op === 'step' && (result as SessionStepResult).ok === false) ok = false;
      } catch (e: any) {
        ok = false;
        result = {error: String(e?.message ?? e).slice(0, 400)};
      }
      handled++;
      if (!ok) failed++;
      log.push({seq: next.command.seq, op: String(next.command.command?.op), ok, ms: Math.round(performance.now() - t0)});
      await api('/api/v1/worker/session/result', {jobId: job.id, fence: job.fence, commandId: next.command.id, ok, result: redactJson(result)}, job).catch(() => undefined);
      if (reason === 'stop-command') break;
    }
    if (signal?.aborted) reason = 'aborted';
  } finally {
    await driver?.close().catch(() => undefined);
  }
  const file = path.join(dir, 'session-log.json');
  fs.writeFileSync(file, JSON.stringify({engine: job.engine, reason, handled, failed, durationMs: Date.now() - startedAt, commands: log}, null, 2));
  return {status: 'passed', summary: `Interactive ${job.engine} ended (${reason}): ${handled} command(s), ${failed} failed`, evidence: [await evidence(file)],
    details: {session: true, reason, handled, failed, durationMs: Date.now() - startedAt}};
}
