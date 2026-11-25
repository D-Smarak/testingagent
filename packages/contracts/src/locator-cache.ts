import {z} from 'zod';

/**
 * M9 Phase 9B: intent-weighted multi-signal locator cache (web + Flutter). Pure and browser-safe (no node: imports).
 *
 * A cached step stores the target's multi-signal fingerprint plus per-signal causal weights (which attributes made the
 * target the right one), and the runner-up "decoy" fingerprints seen when it was resolved. Replay scores live candidates
 * deterministically (0 model calls). A hit needs score >= threshold AND a margin over the next candidate; a decoy that
 * scores within the margin of the chosen element makes the step ambiguous, so it is re-resolved instead of risking a
 * wrong tap.
 */
export const LOCATOR_SURFACES = ['web', 'flutter', 'android-native'] as const;
export type LocatorSurface = (typeof LOCATOR_SURFACES)[number];

export const locatorTargetFingerprintSchema = z.object({
  text: z.string().max(200).default(''),
  role: z.string().max(60).default(''),
  label: z.string().max(200).default(''),
  hint: z.string().max(200).default(''),
  identifier: z.string().max(120).default(''),
  rectNorm: z.tuple([z.number(), z.number(), z.number(), z.number()]),
  neighborhoodHash: z.string().max(80).default(''),
  ancestorRoles: z.array(z.string().max(40)).max(8).default([]),
});
export type LocatorTargetFingerprint = z.infer<typeof locatorTargetFingerprintSchema>;

export const SIGNALS = ['text', 'role', 'label', 'identifier', 'position', 'neighborhood'] as const;
export type Signal = (typeof SIGNALS)[number];
export const causalSignalWeightsSchema = z.object({
  text: z.number().min(0).max(1), role: z.number().min(0).max(1), label: z.number().min(0).max(1),
  identifier: z.number().min(0).max(1), position: z.number().min(0).max(1), neighborhood: z.number().min(0).max(1),
});
export type CausalSignalWeights = z.infer<typeof causalSignalWeightsSchema>;

/**
 * Per-surface prior weights (Harness² v2 tunable component `locator-weights`; never a safety gate). Flutter semantics
 * rarely carry identifiers, so text/label dominate; web ids and test ids are strong when present.
 */
export const DEFAULT_SIGNAL_WEIGHTS: Record<LocatorSurface, CausalSignalWeights> = {
  web: {text: 0.3, role: 0.15, label: 0.2, identifier: 0.15, position: 0.1, neighborhood: 0.1},
  flutter: {text: 0.35, role: 0.1, label: 0.25, identifier: 0.05, position: 0.15, neighborhood: 0.1},
  'android-native': {text: 0.3, role: 0.1, label: 0.25, identifier: 0.15, position: 0.1, neighborhood: 0.1},
};
/** Hit threshold and ambiguity margin (also `locator-weights` tunables). */
export const LOCATOR_THRESHOLDS = {hit: 0.78, margin: 0.08, deterministicIntent: 0.85, deterministicMargin: 0.15};

export const branchConditionEntrySchema = z.object({
  conditionFingerprint: z.string().max(120),
  description: z.string().max(200).default(''),
  actionSequence: z.array(z.object({action: z.enum(['tap', 'type', 'press', 'scroll', 'wait']), target: locatorTargetFingerprintSchema.optional(),
    text: z.string().max(500).optional(), key: z.string().max(20).optional(), direction: z.enum(['up', 'down']).optional(), ms: z.number().int().max(10_000).optional()})).max(8),
});
export type BranchConditionEntry = z.infer<typeof branchConditionEntrySchema>;

/**
 * Model output for a cache-miss resolution. Field order matters (post-reasoning): the model commits to `selectedIndex`
 * and `reasoning` first; `causalWeights` and `alternativeIndices` come last so attribute classification cannot bias the
 * choice of target. `selectedIndex: -1` = no candidate matches (never guess).
 */
export const locatorResolveOutputSchema = z.object({
  selectedIndex: z.number().int().min(-1).max(5000),
  reasoning: z.string().max(600),
  confidence: z.number().min(0).max(1),
  causalWeights: causalSignalWeightsSchema,
  alternativeIndices: z.array(z.number().int().min(0).max(5000)).max(5),
});
export type LocatorResolveOutput = z.infer<typeof locatorResolveOutputSchema>;
/** JSON schema handed to forced-tool / output-schema model calls (property order preserved). */
export const LOCATOR_RESOLVE_JSON_SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['selectedIndex', 'reasoning', 'confidence', 'causalWeights', 'alternativeIndices'],
  properties: {
    selectedIndex: {type: 'integer', minimum: -1},
    reasoning: {type: 'string', maxLength: 600},
    confidence: {type: 'number', minimum: 0, maximum: 1},
    causalWeights: {type: 'object', additionalProperties: false, required: [...SIGNALS],
      properties: Object.fromEntries(SIGNALS.map(s => [s, {type: 'number', minimum: 0, maximum: 1}]))},
    alternativeIndices: {type: 'array', items: {type: 'integer', minimum: 0}, maxItems: 5},
  },
} as const;

/** A live UI element offered to the scorer (web DOM candidate or Flutter semantics node). */
export type LiveCandidate = {index: number; text: string; role: string; label: string; hint?: string; identifier: string;
  rect: [number, number, number, number]; ancestorRoles?: string[]; neighborText?: string; enabled?: boolean; editable?: boolean};

// ---------- helpers ----------
export const normalizeText = (s: string | undefined) => (s ?? '').toLowerCase().normalize('NFKC').replace(/[​-‍]/g, '').replace(/\s+/g, ' ').trim();

/** Sørensen–Dice coefficient on character bigrams (robust to small label edits such as "Checkout" → "Check out"). */
export function textSimilarity(a: string, b: string): number {
  const x = normalizeText(a).replace(/ /g, ''), y = normalizeText(b).replace(/ /g, '');
  if (!x && !y) return 1;
  if (!x || !y) return 0;
  if (x === y) return 1;
  if (x.length < 2 || y.length < 2) return 0;
  const grams = (s: string) => {
    const m = new Map<string, number>();
    for (let i = 0; i < s.length - 1; i++) m.set(s.slice(i, i + 2), (m.get(s.slice(i, i + 2)) ?? 0) + 1);
    return m;
  };
  const gx = grams(x), gy = grams(y);
  let overlap = 0;
  for (const [g, n] of gx) overlap += Math.min(n, gy.get(g) ?? 0);
  return (2 * overlap) / (x.length - 1 + y.length - 1);
}

const ROLE_FAMILY: Record<string, string> = {button: 'action', link: 'action', menuitem: 'action', tab: 'action', option: 'action', summary: 'action',
  textbox: 'input', searchbox: 'input', combobox: 'input', checkbox: 'toggle', switch: 'toggle', radio: 'toggle'};
export function roleSimilarity(a: string, b: string) {
  const x = normalizeText(a), y = normalizeText(b);
  if (!x && !y) return 1;
  if (x === y) return 1;
  return ROLE_FAMILY[x] && ROLE_FAMILY[x] === ROLE_FAMILY[y] ? 0.5 : 0;
}

/** FNV-1a 32-bit hex (neighbourhood hashing; not a security primitive). */
export function fnv1a(s: string) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/** Pure SHA-256 (hex) so the step-intent hash is identical in the worker, coordinator and dashboard. */
export function sha256Hex(message: string): string {
  const K = [0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
    0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
    0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
    0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2];
  const bytes = new TextEncoder().encode(message);
  const len = bytes.length;
  const total = ((len + 9 + 63) >> 6) << 6;
  const buf = new Uint8Array(total);
  buf.set(bytes);
  buf[len] = 0x80;
  const bits = len * 8;
  const view = new DataView(buf.buffer);
  view.setUint32(total - 4, bits >>> 0);
  view.setUint32(total - 8, Math.floor(bits / 2 ** 32));
  const H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const W = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));
  for (let off = 0; off < total; off += 64) {
    for (let i = 0; i < 16; i++) W[i] = view.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(W[i - 15], 7) ^ rotr(W[i - 15], 18) ^ (W[i - 15] >>> 3);
      const s1 = rotr(W[i - 2], 17) ^ rotr(W[i - 2], 19) ^ (W[i - 2] >>> 10);
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i++) {
      const t1 = (h + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + W[i]) >>> 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      [h, g, f, e, d, c, b, a] = [g, f, e, (d + t1) >>> 0, c, b, a, (t1 + t2) >>> 0];
    }
    H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0; H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
    H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0; H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
  }
  return H.map(x => x.toString(16).padStart(8, '0')).join('');
}

export const normalizeIntent = (intent: string) => normalizeText(intent).replace(/["'“”‘’]/g, '"');
/** Cache key: sha256 of normalized intent + route pattern. */
export const stepIntentHash = (intent: string, routePattern = '*') => sha256Hex(normalizeIntent(intent) + '\u0000' + (routePattern || '*'));

export function normalizeWeights(w: Partial<CausalSignalWeights>): CausalSignalWeights {
  const raw = Object.fromEntries(SIGNALS.map(s => [s, Math.max(0, Number(w[s]) || 0)])) as CausalSignalWeights;
  const sum = SIGNALS.reduce((t, s) => t + raw[s], 0);
  if (sum <= 0) return {...DEFAULT_SIGNAL_WEIGHTS.web};
  return Object.fromEntries(SIGNALS.map(s => [s, Number((raw[s] / sum).toFixed(4))])) as CausalSignalWeights;
}

/** Blend model-emitted causal weights with the surface prior (the prior keeps a floor so one signal never dominates). */
export function blendWeights(prior: CausalSignalWeights, emitted: Partial<CausalSignalWeights> | undefined, alpha = 0.5) {
  if (!emitted) return prior;
  const e = normalizeWeights(emitted);
  return normalizeWeights(Object.fromEntries(SIGNALS.map(s => [s, (1 - alpha) * prior[s] + alpha * e[s]])) as CausalSignalWeights);
}

export function fingerprintFromCandidate(c: LiveCandidate, viewport: {width: number; height: number}): LocatorTargetFingerprint {
  const w = Math.max(1, viewport.width), h = Math.max(1, viewport.height);
  const [x, y, cw, ch] = c.rect;
  return {
    text: (c.text ?? '').slice(0, 200), role: (c.role ?? '').slice(0, 60), label: (c.label ?? '').slice(0, 200), hint: (c.hint ?? '').slice(0, 200),
    identifier: (c.identifier ?? '').slice(0, 120),
    rectNorm: [x / w, y / h, cw / w, ch / h].map(v => Number(Math.max(-1, Math.min(2, v)).toFixed(4))) as [number, number, number, number],
    neighborhoodHash: fnv1a(normalizeText(c.neighborText ?? '') + '|' + (c.ancestorRoles ?? []).join('>')),
    ancestorRoles: (c.ancestorRoles ?? []).slice(0, 8),
  };
}

/** Signals actually comparable for this pair (both-empty identifiers carry no evidence and are dropped, not scored 1). */
function signalScores(fp: LocatorTargetFingerprint, live: LocatorTargetFingerprint): Partial<Record<Signal, number>> {
  const s: Partial<Record<Signal, number>> = {};
  if (fp.text || live.text) s.text = textSimilarity(fp.text, live.text);
  if (fp.role || live.role) s.role = roleSimilarity(fp.role, live.role);
  if (fp.label || fp.hint || live.label || live.hint) s.label = Math.max(textSimilarity(fp.label, live.label), fp.hint || live.hint ? textSimilarity(fp.hint, live.hint) : 0);
  if (fp.identifier || live.identifier) s.identifier = fp.identifier && fp.identifier === live.identifier ? 1 : 0;
  const cx = (r: number[]) => r[0] + r[2] / 2, cy = (r: number[]) => r[1] + r[3] / 2;
  const dist = Math.hypot(cx(fp.rectNorm) - cx(live.rectNorm), cy(fp.rectNorm) - cy(live.rectNorm));
  s.position = Math.max(0, 1 - dist / 0.5);
  s.neighborhood = fp.neighborhoodHash && fp.neighborhoodHash === live.neighborhoodHash ? 1
    : fp.ancestorRoles.length || live.ancestorRoles.length
      ? fp.ancestorRoles.filter(r => live.ancestorRoles.includes(r)).length / Math.max(fp.ancestorRoles.length, live.ancestorRoles.length) * 0.7 : 0;
  return s;
}

/** Deterministic weighted similarity in 0..1 between a cached fingerprint and one live candidate. */
export function scoreCandidate(fp: LocatorTargetFingerprint, weights: CausalSignalWeights, live: LocatorTargetFingerprint): number {
  const scores = signalScores(fp, live);
  let num = 0, den = 0;
  for (const sig of SIGNALS) {
    const v = scores[sig];
    if (v === undefined) continue;
    num += weights[sig] * v;
    den += weights[sig];
  }
  return den > 0 ? Number((num / den).toFixed(4)) : 0;
}

export type CachedLocator = {primary: LocatorTargetFingerprint; weights: CausalSignalWeights; alternatives: LocatorTargetFingerprint[]};
export type CacheResolution = {
  status: 'hit' | 'ambiguous' | 'miss';
  index: number | null; score: number; runnerUpScore: number; margin: number;
  collision?: {alternative: number; score: number};
  scored: {index: number; score: number}[];
};

/**
 * Score every live candidate against the cached target. `hit`: best >= threshold, margin to the next candidate >= margin,
 * and no stored decoy matches the chosen element within the margin. Disabled elements never resolve as hits.
 */
export function resolveFromCache(entry: CachedLocator, live: LiveCandidate[], viewport: {width: number; height: number},
  thresholds: {hit: number; margin: number} = LOCATOR_THRESHOLDS): CacheResolution {
  const fps = live.map(c => ({c, fp: fingerprintFromCandidate(c, viewport)}));
  const scored = fps.map(({c, fp}) => ({index: c.index, score: c.enabled === false ? 0 : scoreCandidate(entry.primary, entry.weights, fp)}))
    .sort((a, b) => b.score - a.score);
  const best = scored[0], second = scored[1];
  if (!best) return {status: 'miss', index: null, score: 0, runnerUpScore: 0, margin: 0, scored: []};
  const runnerUpScore = second?.score ?? 0;
  const margin = Number((best.score - runnerUpScore).toFixed(4));
  const bestFp = fps.find(f => f.c.index === best.index)!.fp;
  let collision: CacheResolution['collision'];
  entry.alternatives.forEach((alt, i) => {
    const s = scoreCandidate(alt, entry.weights, bestFp);
    if (s >= best.score - thresholds.margin && (!collision || s > collision.score)) collision = {alternative: i, score: s};
  });
  const status = best.score < thresholds.hit ? 'miss' : margin < thresholds.margin || collision ? 'ambiguous' : 'hit';
  return {status, index: status === 'hit' ? best.index : null, score: best.score, runnerUpScore, margin, ...(collision ? {collision} : {}), scored: scored.slice(0, 10)};
}

/** Quoted phrases in an intent (`tap "Proceed to checkout"`) are the strongest deterministic evidence. */
export function intentPhrases(intent: string): string[] {
  const quoted = [...intent.matchAll(/["“']([^"”']{1,120})["”']/g)].map(m => m[1].trim()).filter(Boolean);
  if (quoted.length) return quoted;
  const stripped = normalizeText(intent).replace(/^(tap|click|press|open|select|choose|go to|type into|fill|enter|toggle|check)\s+(on\s+|the\s+)?/, '')
    .replace(/\s+(button|link|tab|field|input|icon|menu item|checkbox)$/, '');
  return stripped ? [stripped] : [];
}

/**
 * 0-model intent resolution for steps with no cache entry: rank candidates by phrase similarity to text/label/identifier.
 * Only a clear winner (score >= 0.85 and >= 0.15 ahead) resolves; otherwise the caller escalates to a model.
 */
export function deterministicIntentMatch(intent: string, live: LiveCandidate[], wantEditable?: boolean) {
  const all = intentPhrases(intent);
  // `tap "Add to cart" in "Himalayan Tea"`: the first quoted phrase is the target, a second one is its context
  // (matched against the candidate's neighbourhood text, e.g. the card heading), so repeated controls disambiguate.
  const quoted = [...intent.matchAll(/["“']([^"”']{1,120})["”']/g)].length >= 2;
  const phrases = quoted ? all.slice(0, 1) : all;
  const context = quoted ? all[1] : undefined;
  const ranked = live.filter(c => c.enabled !== false && (wantEditable === undefined || !!c.editable === wantEditable)).map(c => {
    const fields = [c.text, c.label, c.hint ?? '', c.identifier.replace(/[_-]+/g, ' ')];
    const target = phrases.length ? Math.max(...phrases.flatMap(p => fields.map(f => textSimilarity(p, f)))) : 0;
    const score = context ? 0.7 * target + 0.3 * textSimilarity(context, c.neighborText ?? '') : target;
    return {index: c.index, score: Number((context && target < 0.85 ? Math.min(score, target) : score).toFixed(4))};
  }).sort((a, b) => b.score - a.score);
  const top = ranked[0], next = ranked[1];
  const margin = top ? top.score - (next?.score ?? 0) : 0;
  const resolved = !!top && top.score >= LOCATOR_THRESHOLDS.deterministicIntent && margin >= LOCATOR_THRESHOLDS.deterministicMargin;
  return {resolved, index: resolved ? top!.index : null, ranked: ranked.slice(0, 10), margin: Number(margin.toFixed(4)), phrases};
}

/** Pick up to `n` decoys (closest non-selected candidates) to store as alternative targets. */
export function decoysFor(selected: number, live: LiveCandidate[], viewport: {width: number; height: number}, weights: CausalSignalWeights, n = 3) {
  const target = live.find(c => c.index === selected);
  if (!target) return [];
  const fp = fingerprintFromCandidate(target, viewport);
  return live.filter(c => c.index !== selected).map(c => ({fp: fingerprintFromCandidate(c, viewport), s: 0}))
    .map(x => ({...x, s: scoreCandidate(fp, weights, x.fp)})).sort((a, b) => b.s - a.s).slice(0, n).filter(x => x.s > 0.3).map(x => x.fp);
}

/**
 * M9 Harness² v2 orthogonal mechanism "structural rescue" (cycle 4): after a cache miss, re-locate a renamed target by
 * structure instead of asking a model — exactly one enabled candidate of the same role family whose neighbourhood
 * (card heading + landmark ancestry) equals the cached one, the neighbourhood being non-empty and unique among that
 * role, and no stored decoy sharing it. Anything else returns null (escalate as before). Never used for a first resolution.
 */
export function structuralRescue(entry: CachedLocator, live: LiveCandidate[], viewport: {width: number; height: number}): number | null {
  const want = entry.primary.neighborhoodHash;
  if (!want || want === fnv1a('|') || !entry.primary.role) return null;
  if (entry.alternatives.some(a => a.neighborhoodHash === want)) return null;
  const sameRole = live.filter(c => c.enabled !== false && roleSimilarity(entry.primary.role, c.role) >= 0.5);
  const matches = sameRole.filter(c => fingerprintFromCandidate(c, viewport).neighborhoodHash === want);
  return matches.length === 1 ? matches[0].index : null;
}
