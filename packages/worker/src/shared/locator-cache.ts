import {
  blendWeights, decoysFor, DEFAULT_SIGNAL_WEIGHTS, deterministicIntentMatch, fingerprintFromCandidate, LOCATOR_RESOLVE_JSON_SCHEMA, locatorResolveOutputSchema,
  resolveFromCache, stepIntentHash, structuralRescue, type CacheResolution, type CausalSignalWeights, type CachedLocator, type LiveCandidate, type LocatorResolveOutput, type LocatorSurface,
} from '../../../contracts/src/index.ts';
import {api} from '../runtime.ts';
import {chat, jobModelSession, toolArgs, type ModelSession} from './model.ts';
import {UNTRUSTED_RULE, untrustedLabel, untrustedSnippet} from './untrusted.ts';

/**
 * M9 Phase 9B worker locator resolver (web + Flutter). Per intent step:
 *  1. look up `locator_cache` (branch, then `default`), score live candidates deterministically (0 model calls);
 *  2. on a miss/ambiguity run Smart Settle Wait and re-score once;
 *  3. else a 0-model deterministic intent match (quoted label/text) — heals a stale entry when one existed;
 *  4. else one single-step model resolution (free-only gateway, forced tool, post-reasoning schema) — heals/stores.
 * The resolver never executes anything itself; callers act on `index` and report telemetry.
 */
export type ObserveFn = () => Promise<{candidates: LiveCandidate[]; viewport: {width: number; height: number}; route: string | null}>;
export type ResolveSource = 'cache' | 'cache-after-settle' | 'deterministic' | 'model' | 'none';
export type IntentResolution = {
  index: number | null; candidate?: LiveCandidate; source: ResolveSource; cacheHit: boolean; healed: boolean; hadEntry: boolean;
  latencyMs: number; modelCalls: number; settledMs: number; resolution?: CacheResolution; reason: string; route: string | null;
};

export class LocatorCacheClient {
  constructor(private readonly job: any, readonly surface: LocatorSurface, readonly flowKey: string, readonly branch = 'default') {}
  private base(hash: string) {
    return {jobId: this.job.id, fence: this.job.fence, surface: this.surface, flowKey: this.flowKey.slice(0, 160), branch: this.branch, stepIntentHash: hash};
  }
  async lookup(hash: string): Promise<(CachedLocator & {intent: string; branch: string}) | null> {
    const r = await api('/api/v1/worker/locator/lookup', this.base(hash), undefined, undefined, {timeoutMs: 5000}).catch(() => ({entry: null}));
    const e = r.entry;
    return e ? {primary: e.primary, weights: e.weights, alternatives: e.alternatives ?? [], intent: e.intent, branch: e.branch} : null;
  }
  async record(hash: string, body: Record<string, unknown>) {
    await api('/api/v1/worker/locator/record', {...this.base(hash), ...body}, undefined, undefined, {timeoutMs: 5000}).catch(() => undefined);
  }
}

/** The single-step model locator: candidates are untrusted data; output must match the post-reasoning schema. */
export async function modelResolveLocator(session: ModelSession, intent: string, candidates: LiveCandidate[], opts: {signal?: AbortSignal; model?: string} = {}):
  Promise<LocatorResolveOutput | undefined> {
  const lines = candidates.slice(0, 80).map(c => `[${c.index}] role=${untrustedLabel(c.role, 30)} text="${untrustedLabel(c.text, 80)}" label="${untrustedLabel(c.label, 80)}"` +
    ` id="${untrustedLabel(c.identifier, 40)}" rect=${c.rect.join(',')}${c.enabled === false ? ' disabled' : ''}${c.editable ? ' editable' : ''}` +
    `${c.neighborText ? ` near="${untrustedLabel(c.neighborText, 40)}"` : ''}`).join('\n');
  const body = {
    model: opts.model ?? 'tier:light',
    temperature: 0,
    messages: [
      {role: 'system', content: 'You map one UI test step intent to exactly one on-screen candidate. ' + UNTRUSTED_RULE +
        ' Choose selectedIndex first and justify it in reasoning; only then classify which attributes made it the right target (causalWeights sum to 1) and list up to 3 lookalike decoys in alternativeIndices. If no candidate matches, use selectedIndex -1. Never guess.'},
      {role: 'user', content: `Step intent: ${untrustedSnippet(intent, 'step-intent', 300)}\nCandidates:\n${untrustedSnippet(lines, 'ui-candidates', 9000)}`},
    ],
    tools: [{type: 'function', function: {name: 'select_target', description: 'Select the UI element for the step', parameters: LOCATOR_RESOLVE_JSON_SCHEMA}}],
    tool_choice: {type: 'function', function: {name: 'select_target'}},
  };
  let r = await chat(session, body, {timeoutMs: 60_000, signal: opts.signal});
  // Free tiers rate-limit bursts (several heals in one drifted run): one bounded retry, failing over to the next tier.
  if (!r.ok && r.unavailable) {
    await new Promise(res => setTimeout(res, 2500));
    r = await chat(session, {...body, model: opts.model ? opts.model : 'tier:standard'}, {timeoutMs: 60_000, signal: opts.signal});
  }
  if (!r.ok) {
    lastModelFailure = `gateway: ${r.error}`.slice(0, 200);
    return undefined;
  }
  const raw = toolArgs(r.message, 'select_target');
  // Models ignore maxLength: free-text reasoning and the decoy list are informational, so they are clipped rather than
  // discarding an otherwise valid answer. selectedIndex, confidence and weights are still validated strictly.
  if (raw && typeof raw === 'object') {
    if (typeof raw.reasoning === 'string') raw.reasoning = raw.reasoning.slice(0, 600);
    if (Array.isArray(raw.alternativeIndices)) raw.alternativeIndices = raw.alternativeIndices.slice(0, 5);
  }
  const parsed = locatorResolveOutputSchema.safeParse(raw);
  if (!parsed.success) {
    lastModelFailure = `schema: ${parsed.error.issues.slice(0, 2).map(i => i.path.join('.') + ' ' + i.message).join('; ')}`.slice(0, 200);
    return undefined;
  }
  if (parsed.data.selectedIndex >= 0 && !candidates.some(c => c.index === parsed.data.selectedIndex)) {
    lastModelFailure = `index ${parsed.data.selectedIndex} is not a candidate`;
    return undefined;
  }
  lastModelFailure = undefined;
  return parsed.data;
}
/** Why the last model resolution produced nothing (diagnostics only; never shown to the model). */
export let lastModelFailure: string | undefined;

export async function resolveIntent(opts: {
  client: LocatorCacheClient; intent: string; observe: ObserveFn; settle: (timeoutMs: number) => Promise<unknown>;
  settleTimeoutMs: number; wantEditable?: boolean; allowModel?: boolean; job?: any; model?: string; signal?: AbortSignal;
  /** Benchmark arms: `model-only` skips cache + deterministic match (the M8 "LLM every step" baseline). */
  mode?: 'cache' | 'model-only';
  /** Harness² v2 `locator-weights` arm: prior weights and hit/margin thresholds (defaults are the locked constants). */
  weightsPrior?: CausalSignalWeights; thresholds?: {hit: number; margin: number};
  /** Harness² v2 cycle-4 mechanism (default off until proven live): deterministic structural re-location after a miss. */
  structuralRescue?: boolean;
  /** Test seam: replace the gateway call. */
  modelResolver?: (intent: string, candidates: LiveCandidate[]) => Promise<LocatorResolveOutput | undefined>;
}): Promise<IntentResolution> {
  const t0 = performance.now();
  let observed = await opts.observe();
  const routePattern = observed.route ?? '*';
  const hash = stepIntentHash(opts.intent, routePattern);
  const entry = opts.mode === 'model-only' ? null : await opts.client.lookup(hash);
  const done = (r: Omit<IntentResolution, 'latencyMs' | 'route' | 'hadEntry'>): IntentResolution =>
    ({...r, hadEntry: !!entry, latencyMs: Math.round(performance.now() - t0), route: observed.route, candidate: r.index === null ? undefined : observed.candidates.find(c => c.index === r.index)});
  let resolution: CacheResolution | undefined;
  let settledMs = 0;
  if (entry) {
    resolution = resolveFromCache(entry, observed.candidates, observed.viewport, opts.thresholds);
    if (resolution.status === 'hit') {
      const r = done({index: resolution.index, source: 'cache', cacheHit: true, healed: false, modelCalls: 0, settledMs, resolution, reason: `cache hit ${resolution.score}`});
      await opts.client.record(hash, {outcome: 'hit', latencyMs: r.latencyMs});
      return r;
    }
  }
  // Smart Settle Wait, then one re-score (a late-rendering list is the most common "miss").
  if (opts.mode === 'model-only') {
    const out = opts.modelResolver ? await opts.modelResolver(opts.intent, observed.candidates).catch(() => undefined)
      : opts.job ? await modelResolveLocator(await jobModelSession(opts.job), opts.intent, observed.candidates, {signal: opts.signal, model: opts.model}).catch(() => undefined) : undefined;
    const ok = !!out && out.selectedIndex >= 0 && out.confidence >= 0.5;
    return done({index: ok ? out!.selectedIndex : null, source: ok ? 'model' : 'none', cacheHit: false, healed: false, modelCalls: 1, settledMs: 0, reason: ok ? 'model-only arm' : 'model-only arm: unresolved'});
  }
  const s0 = performance.now();
  await opts.settle(opts.settleTimeoutMs).catch(() => undefined);
  settledMs = Math.round(performance.now() - s0);
  observed = await opts.observe();
  if (entry) {
    resolution = resolveFromCache(entry, observed.candidates, observed.viewport, opts.thresholds);
    if (resolution.status === 'hit') {
      const r = done({index: resolution.index, source: 'cache-after-settle', cacheHit: true, healed: false, modelCalls: 0, settledMs, resolution, reason: `cache hit after settle ${resolution.score}`});
      await opts.client.record(hash, {outcome: 'hit', latencyMs: r.latencyMs});
      return r;
    }
  }
  const surfaceWeights = opts.weightsPrior ?? DEFAULT_SIGNAL_WEIGHTS[opts.client.surface];
  const store = async (index: number, weights = entry?.weights ?? surfaceWeights, latencyMs?: number) => {
    const cand = observed.candidates.find(c => c.index === index)!;
    await opts.client.record(hash, {
      outcome: entry ? 'heal' : 'store', intent: opts.intent.slice(0, 300), routePattern,
      primary: fingerprintFromCandidate(cand, observed.viewport), weights,
      alternatives: decoysFor(index, observed.candidates, observed.viewport, weights), latencyMs,
    });
  };
  if (opts.structuralRescue && entry) {
    const idx = structuralRescue(entry, observed.candidates, observed.viewport);
    if (idx !== null) {
      const r = done({index: idx, source: 'deterministic', cacheHit: false, healed: true, modelCalls: 0, settledMs, resolution, reason: 'structural rescue (unique neighbourhood)'});
      await store(idx, undefined, r.latencyMs);
      return r;
    }
  }
  const det = deterministicIntentMatch(opts.intent, observed.candidates, opts.wantEditable);
  if (det.resolved && det.index !== null) {
    const r = done({index: det.index, source: 'deterministic', cacheHit: false, healed: !!entry, modelCalls: 0, settledMs, resolution, reason: `deterministic phrase match ${det.ranked[0]?.score} (+${det.margin})`});
    await store(det.index, undefined, r.latencyMs);
    return r;
  }
  if (opts.allowModel !== false && (opts.modelResolver || opts.job)) {
    const resolver = opts.modelResolver ?? (async (intent: string, c: LiveCandidate[]) => modelResolveLocator(await jobModelSession(opts.job), intent, c, {signal: opts.signal, model: opts.model}));
    const out = await resolver(opts.intent, observed.candidates).catch(() => undefined);
    if (out && out.selectedIndex >= 0 && out.confidence >= 0.5) {
      const r = done({index: out.selectedIndex, source: 'model', cacheHit: false, healed: !!entry, modelCalls: 1, settledMs, resolution, reason: `model: ${out.reasoning.slice(0, 160)}`});
      await store(out.selectedIndex, blendWeights(surfaceWeights, out.causalWeights), r.latencyMs);
      return r;
    }
    const r = done({index: null, source: 'none', cacheHit: false, healed: false, modelCalls: 1, settledMs, resolution,
      reason: out ? `model found no matching candidate (confidence ${out.confidence})` : `model unavailable (${lastModelFailure ?? 'no answer'})`});
    if (entry) await opts.client.record(hash, {outcome: 'miss', latencyMs: r.latencyMs});
    return r;
  }
  const r = done({index: null, source: 'none', cacheHit: false, healed: false, modelCalls: 0, settledMs, resolution, reason: 'no cache hit and no unambiguous deterministic match'});
  if (entry) await opts.client.record(hash, {outcome: 'miss', latencyMs: r.latencyMs});
  return r;
}
