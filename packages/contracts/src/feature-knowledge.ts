import {featureBriefSchema, keywordTokens, singular, type FeatureBrief, type FeatureBriefEntry, type FeatureCatalogue, type FeatureExpectation, type FeatureRecord} from './feature-inventory.ts';
import {contentWords, type PromptArea, type PromptPlan} from './prompt-plan.ts';

/**
 * D-43 — the product feature catalogue at run time (pure; no I/O, no model).
 *
 *  - `buildFeatureBrief`: the compact part of the catalogue a job carries (`input.featureBrief`): the active features
 *    in scope (prompt-matched first, then the ones earlier runs reached least), with behaviour and keywords, and the
 *    features that are inactive by design (hidden, on hold, halted) so the explorer never steers into them and their
 *    findings are not filed as bugs.
 *  - `applyFeatureKnowledge`: the prompt planner's step (prompt words -> features -> areas, plus the brief).
 *  - `FeatureMatcher`: control labels, routes and finding text -> features (keyword match, rarer keywords weigh more).
 *  - `observedLimits` / `compareLimits`: a limit the app states on screen (`0/300`, `Max 10 MB`) against the
 *    catalogue's constraints; only a contradiction becomes a finding.
 *  - `featureCoverageDigest`: coverage across runs and the one-time "not found in the app" coverage gaps.
 */

export const FEATURE_BRIEF_MAX_FEATURES = 80;
export const FEATURE_BRIEF_MAX_INACTIVE = 150;
const PER_WORD_MATCHES = 25;
const MAX_MATCHED = 60;

const ACTIVATION_ORDER: Record<string, number> = {active: 0, 'may-be-active': 1, incomplete: 2, inactive: 3};
const entryOf = (f: FeatureRecord, full: boolean, target = false): FeatureBriefEntry => ({
  id: f.id, name: f.name.slice(0, 240), area: f.area, status: f.status, activation: f.activation, surface: f.surface, keywords: f.keywords.slice(0, 12),
  ...(full && f.behaviour ? {behaviour: f.behaviour.slice(0, 300)} : {}),
  ...(full && f.expectations.some(e => e.checkable) ? {expectations: f.expectations.filter(e => e.checkable).slice(0, 4)} : {}),
  ...(target ? {target: true} : {}),
});

/** The prompt planner's stemmer without its synonyms ("text" is not "message" here): "calling"/"calls" -> "call". */
export function plainStem(word: string): string {
  let w = word.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (w.length > 4) w = w.replace(/(?:ings|ing|es|ed|s)$/, '');
  if (w.length > 3) w = w.replace(/e$/, '');
  return w;
}
/** Prompt stems of a feature: its keywords and the content words of its name. */
const featureStems = (f: Pick<FeatureRecord, 'keywords' | 'name'>) => new Set([...f.keywords.flatMap(k => k.split(' ')), ...contentWords(f.name)].map(plainStem));

/**
 * Features a prompt names: for every content word of the prompt, the features whose keywords carry it (active and
 * app-facing first, at most 25 per word), at most 60 in all. "calling" meets the call features, "messaging" the message ones.
 */
export function matchFeaturesToPrompt(text: string, features: readonly FeatureRecord[]): FeatureRecord[] {
  const asked = [...new Set(contentWords(text).map(plainStem).filter(w => w.length >= 2))];
  if (!asked.length) return [];
  const order = [...features].sort((a, b) => (ACTIVATION_ORDER[a.activation]! - ACTIVATION_ORDER[b.activation]!)
    || Number(a.surface === 'service') - Number(b.surface === 'service'));
  const stems = new Map(order.map(f => [f.id, featureStems(f)]));
  const out: FeatureRecord[] = [];
  for (const s of asked) {
    // Very common words ("live" in half of the catalogue) do not narrow anything: skip words most features carry.
    const hits = order.filter(f => stems.get(f.id)!.has(s));
    if (!hits.length || hits.length > features.length * 0.3) continue;
    for (const f of hits.slice(0, PER_WORD_MATCHES)) if (!out.includes(f)) out.push(f);
  }
  return out.slice(0, MAX_MATCHED);
}

export type BriefOptions = {
  text?: string;
  /** Feature Map areas in scope (empty = every area the catalogue maps). */
  areas?: readonly string[];
  /** Areas that are not app-facing on this platform (web-only admin areas on mobile). */
  excludeAreas?: readonly string[];
  /** feature id -> runs that reached it before (earlier runs' `featureCoverage`); fewer = explored first. */
  reachCounts?: Record<string, number>;
  maxFeatures?: number;
  maxInactive?: number;
};

/** The job's feature brief (see the module comment). */
export function buildFeatureBrief(catalogue: FeatureCatalogue, opts: BriefOptions = {}): FeatureBrief {
  const exclude = new Set(opts.excludeAreas ?? []);
  // App-facing features, plus service rows with a checkable constraint (a stated limit is compared with them; they are
  // never coverage targets or steering goals: the tracker leaves `service` rows out of both).
  const appFacing = catalogue.features.filter(f => f.area !== null && !exclude.has(f.area) && (f.surface !== 'service' || f.expectations.some(e => e.checkable)));
  const matched = opts.text ? matchFeaturesToPrompt(opts.text, appFacing) : [];
  const areas = [...new Set([...(opts.areas ?? []), ...matched.map(f => f.area!).filter(Boolean)])].filter(a => !exclude.has(a));
  const inAreas = (f: FeatureRecord) => !areas.length || (f.area !== null && areas.includes(f.area));
  const reach = opts.reachCounts ?? {};
  const matchedIds = new Set(matched.map(f => f.id));
  const scope = (matched.length ? matched : appFacing.filter(inAreas)).filter(f => f.active);
  const index = new Map(catalogue.features.map((f, i) => [f.id, i]));
  scope.sort((a, b) => Number(matchedIds.has(b.id)) - Number(matchedIds.has(a.id)) || (reach[a.id] ?? 0) - (reach[b.id] ?? 0)
    || ACTIVATION_ORDER[a.activation]! - ACTIVATION_ORDER[b.activation]! || index.get(a.id)! - index.get(b.id)!);
  if (!matched.length) {
    // No prompt words: take the areas in turn (within the same reach count), so a capped brief spans every area.
    const turn = new Map<string, number>(), seen = new Map<string, number>();
    for (const f of scope) { const k = `${reach[f.id] ?? 0}|${f.area}`; seen.set(k, (seen.get(k) ?? 0) + 1); turn.set(f.id, seen.get(k)!); }
    const pos = new Map(scope.map((f, i) => [f.id, i]));
    scope.sort((a, b) => (reach[a.id] ?? 0) - (reach[b.id] ?? 0) || turn.get(a.id)! - turn.get(b.id)! || pos.get(a.id)! - pos.get(b.id)!);
  }
  const inactive = catalogue.features.filter(f => !f.active)
    .sort((a, b) => Number(!inAreas(a)) - Number(!inAreas(b)) || index.get(a.id)! - index.get(b.id)!);
  return featureBriefSchema.parse({
    source: catalogue.sourceSha256.slice(0, 16), areas: areas.slice(0, 16), matched: matched.filter(f => f.active).map(f => f.id).slice(0, MAX_MATCHED),
    features: scope.slice(0, opts.maxFeatures ?? FEATURE_BRIEF_MAX_FEATURES).map(f => entryOf(f, true, matchedIds.has(f.id))),
    inactive: inactive.slice(0, opts.maxInactive ?? FEATURE_BRIEF_MAX_INACTIVE).map(f => entryOf(f, false)),
  });
}

/** Web-only Feature Map areas (every route under /admin or /superadmin), left out of a mobile brief. */
export function webOnlyAreas(featureMap: unknown): string[] {
  return (Array.isArray(featureMap) ? featureMap : []).filter((f: any) => Array.isArray(f?.routes) && f.routes.length
    && f.routes.every((r: string) => /^\/(?:superadmin|admin)\b/.test(r))).map((f: any) => String(f.id));
}

/**
 * The prompt planner's feature step: prompt words -> features; the areas of the matched features join the plan's areas
 * (at most 4), a reason line says what was matched and what is inactive by design. Returns the plan and the brief.
 */
export function applyFeatureKnowledge(plan: PromptPlan, catalogue: FeatureCatalogue, featureMap: unknown, opts: Pick<BriefOptions, 'reachCounts'> = {}): {plan: PromptPlan; brief: FeatureBrief} {
  const exclude = plan.platform === 'web' ? [] : webOnlyAreas(featureMap);
  const brief = buildFeatureBrief(catalogue, {text: plan.text, areas: plan.areas.map(a => a.id), excludeAreas: exclude, reachCounts: opts.reachCounts});
  const fm: any[] = Array.isArray(featureMap) ? featureMap : [];
  const areas: PromptArea[] = [...plan.areas];
  for (const id of brief.areas) {
    if (areas.length >= 4 || areas.some(a => a.id === id)) continue;
    const f = fm.find(x => x?.id === id);
    if (f) areas.push({id, name: String(f.name ?? id), goal: `Explore the ${f.name ?? id}: ${f.summary ?? ''}`.trim().slice(0, 240), score: 0});
  }
  const reasons = [...plan.reasons];
  const targets = brief.features.filter(f => f.target);
  const inactiveHere = brief.inactive.filter(f => f.area !== null && areas.some(a => a.id === f.area));
  reasons.push(targets.length
    ? `Features: ${targets.length} matched from the product inventory (${targets.slice(0, 3).map(f => f.name).join('; ')}${targets.length > 3 ? '; …' : ''})`
    : `Features: ${brief.features.length} active feature(s) ${plan.areas.length ? "in the chosen areas" : "across the app"}, the ones earlier runs reached least first`);
  if (inactiveHere.length) reasons.push(`${inactiveHere.length} feature(s) in these areas are inactive by design (hidden, on hold or halted): never steered to, not filed as bugs`);
  return {plan: {...plan, areas, reasons, features: {matched: targets.length, inScope: brief.features.length, inactive: inactiveHere.length}}, brief};
}

export type FeatureMatch = {
  entry: FeatureBriefEntry;
  inactive: boolean;
  score: number;
  /** The best matching keyword. */
  keyword: string;
  /** Inactive entry: a matched keyword that no active feature of the brief carries. Active: a keyword at most 3 features carry. */
  distinctive: boolean;
};

/** Keyword matcher over a brief. Text is singularised and matched on whole words; rarer keywords and longer phrases weigh more. */
export class FeatureMatcher {
  private readonly all: {entry: FeatureBriefEntry; inactive: boolean}[];
  private readonly df = new Map<string, number>();
  private readonly activeKeywords = new Set<string>();
  readonly byId = new Map<string, FeatureBriefEntry>();

  constructor(brief: Pick<FeatureBrief, 'features' | 'inactive'>) {
    this.all = [...brief.features.map(entry => ({entry, inactive: false})), ...brief.inactive.map(entry => ({entry, inactive: true}))];
    for (const {entry, inactive} of this.all) {
      this.byId.set(entry.id, entry);
      for (const k of new Set(entry.keywords)) {
        this.df.set(k, (this.df.get(k) ?? 0) + 1);
        if (!inactive) this.activeKeywords.add(k);
      }
    }
  }

  get size() { return this.all.length; }

  private weight(k: string) {
    return k.split(' ').length * Math.log(1 + this.all.length / (this.df.get(k) ?? 1));
  }

  /** Every matching feature, best first. */
  match(texts: readonly (string | undefined)[]): FeatureMatch[] {
    const norm = ` ${texts.filter((t): t is string => typeof t === 'string' && !!t.trim()).map(t => keywordTokens(t).join(' ')).join(' | ')} `;
    if (!norm.trim()) return [];
    const out: FeatureMatch[] = [];
    for (const {entry, inactive} of this.all) {
      let score = 0, best = '', bestW = 0, distinctive = false;
      for (const k of entry.keywords) {
        if (!norm.includes(` ${k} `)) continue;
        const w = this.weight(k);
        score += w;
        if (w > bestW) { bestW = w; best = k; }
        if (inactive ? !this.activeKeywords.has(k) : (this.df.get(k) ?? 0) <= 3) distinctive = true;
      }
      if (score > 0) out.push({entry, inactive, score, keyword: best, distinctive});
    }
    return out.sort((a, b) => b.score - a.score || Number(a.inactive) - Number(b.inactive));
  }

  /**
   * The single best feature, or undefined when nothing matches or more than `maxTies` features tie for the top (a
   * generic word). Among ties the first in brief order wins (targets first, then catalogue order: "Open …" rows lead).
   */
  best(texts: readonly (string | undefined)[], maxTies = 3): FeatureMatch | undefined {
    const m = this.match(texts);
    if (!m.length) return undefined;
    const ties = m.filter(x => Math.abs(x.score - m[0]!.score) < 1e-9).length;
    return ties > maxTies ? undefined : m[0];
  }

  /** True when the best match is an inactive-by-design feature on a keyword only inactive features carry. */
  inactiveByDesign(texts: readonly (string | undefined)[]): FeatureMatch | undefined {
    const m = this.match(texts);
    const top = m[0];
    if (!top?.inactive || !top.distinctive) return undefined;
    const bestActive = m.find(x => !x.inactive);
    return bestActive && bestActive.score >= top.score ? undefined : top;
  }
}

/** Words of a route (`/games-list/:id` -> `games list`), for matching routes against keywords. */
export const routeWords = (route: string) => String(route ?? '').replace(/:[A-Za-z_]+/g, ' ').replace(/[^A-Za-z0-9]+/g, ' ').trim();

export type ObservedLimit = {kind: 'max-size' | 'max-length' | 'max-dimension' | 'max-count'; value: number; unit: string; text: string};
const SIZE: Record<string, number> = {kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3};
const LIMIT = String.raw`(?:max(?:imum)?\.?|up to|at most|limit(?:ed)?(?: to| of)?|no (?:more|larger|bigger|longer) than|(?:less|smaller|shorter) than|under|exceeds?|(?:larger|bigger|longer|more) than|cannot exceed|must not exceed|must be (?:under|below|less than))`;
const COUNT_NOUNS = /^(?:photos?|images?|pictures?|videos?|files?|items?|tags?|hashtags?|products?|members?|guests?|participants?|attachments?|stickers?|segments?|clips?|mentions?)$/;

/**
 * Limits the app states on screen: a counter (`12/300` -> at most 300 characters), or a limit word with a number and a
 * unit (`Max 10 MB`, `up to 9 photos`, `no larger than 4096 px`, `500 characters maximum`).
 */
export function observedLimits(labels: readonly (string | undefined)[]): ObservedLimit[] {
  const out: ObservedLimit[] = [];
  const add = (l: ObservedLimit) => { if (!out.some(o => o.kind === l.kind && o.value === l.value && o.unit === l.unit)) out.push(l); };
  for (const raw of labels) {
    if (typeof raw !== 'string') continue;
    const t = raw.replace(/\s+/g, ' ').trim();
    if (!t || t.length > 300) continue;
    const counter = /^(\d{1,5}) ?\/ ?(\d{1,5})$/.exec(t);
    if (counter && Number(counter[1]) <= Number(counter[2]) && Number(counter[2]) >= 10) add({kind: 'max-length', value: Number(counter[2]), unit: 'characters', text: t.slice(0, 80)});
    const lim = new RegExp(`${LIMIT}\\D{0,24}?(\\d+(?:\\.\\d+)?) ?([a-z]+)`, 'gi');
    for (const m of t.matchAll(lim)) addUnit(add, Number(m[1]), m[2]!, t);
    for (const m of t.matchAll(/(\d+(?:\.\d+)?) ?([a-z]+) (?:max(?:imum)?|limit|or (?:less|fewer|smaller))\b/gi)) addUnit(add, Number(m[1]), m[2]!, t);
  }
  return out;
}
function addUnit(add: (l: ObservedLimit) => void, value: number, unitRaw: string, text: string) {
  const u = unitRaw.toLowerCase();
  if (SIZE[u]) add({kind: 'max-size', value: value * SIZE[u]!, unit: 'bytes', text: text.slice(0, 120)});
  else if (/^(?:characters?|chars?|letters?)$/.test(u)) add({kind: 'max-length', value, unit: 'characters', text: text.slice(0, 120)});
  else if (/^(?:px|pixels?)$/.test(u)) add({kind: 'max-dimension', value, unit: 'pixels', text: text.slice(0, 120)});
  else if (COUNT_NOUNS.test(u)) add({kind: 'max-count', value, unit: singular(u), text: text.slice(0, 120)});
}

export type LimitCheck = {observed: ObservedLimit; feature: {id: string; name: string}; expected: FeatureExpectation; consistent: boolean};

/**
 * Compare stated limits with the constraints of the features in context (the features the screen matches). A limit is
 * consistent when any candidate feature expects the same value; it is a contradiction only when every candidate of the
 * same kind (and count noun) expects another value. Limits no feature covers are not checked.
 */
export function compareLimits(observed: readonly ObservedLimit[], candidates: readonly FeatureBriefEntry[]): LimitCheck[] {
  const out: LimitCheck[] = [];
  for (const o of observed) {
    const same = candidates.flatMap(f => (f.expectations ?? []).filter(e => e.checkable && e.kind === o.kind && (o.kind !== 'max-count' || singular(e.unit) === o.unit))
      .map(e => ({f, e})));
    if (!same.length) continue;
    const hit = same.find(x => Math.abs(x.e.value - o.value) < 1e-6);
    const pick = hit ?? same[0]!;
    out.push({observed: o, feature: {id: pick.f.id, name: pick.f.name}, expected: pick.e, consistent: !!hit});
  }
  return out;
}

/** Plain words for a limit (`5 MB`, `500 characters`, `9 photos`). */
export function limitWords(l: {kind: string; value: number; unit: string}): string {
  if (l.unit === 'bytes') {
    const mb = l.value / 1024 ** 2;
    return mb >= 1 ? `${Number(mb.toFixed(2))} MB` : `${Number((l.value / 1024).toFixed(1))} KB`;
  }
  return `${l.value} ${l.unit}`;
}

/** `details.featureCoverage` of a run. */
export type FeatureCoverage = {
  source: string;
  inScope: number;
  reached: number;
  exercised: number;
  notReached: number;
  /** Every in-scope feature and how far the run got (`exercised` = an action was taken on its control). */
  features: {id: string; name: string; area: string | null; activation: string; gapEligible: boolean; state: 'exercised' | 'reached' | 'not-reached'}[];
  /** Findings on controls or routes of inactive-by-design features: recorded here, not filed as bugs. */
  inactiveByDesign: {featureId: string; feature: string; status: string; title: string; route: string}[];
  /** Stated limits compared with the catalogue's constraints. */
  expectationChecks: {checked: number; consistent: number; contradictions: number};
  line: string;
};

export function coverageLine(c: Pick<FeatureCoverage, 'inScope' | 'reached' | 'exercised' | 'notReached' | 'inactiveByDesign' | 'expectationChecks'>): string {
  return `feature coverage: ${c.reached} of ${c.inScope} active feature(s) in scope reached, ${c.exercised} exercised, ${c.notReached} not reached`
    + `${c.inactiveByDesign.length ? `; ${c.inactiveByDesign.length} finding(s) on inactive-by-design features not filed` : ''}`
    + `${c.expectationChecks.checked ? `; ${c.expectationChecks.checked} stated limit(s) checked, ${c.expectationChecks.contradictions} contradiction(s)` : ''}`;
}

export type DigestFeatureRun = {jobId: string; at: string; coverage: Pick<FeatureCoverage, 'features' | 'inactiveByDesign' | 'expectationChecks'>};
export type DigestFeatures = {
  runs: number;
  inScope: number;
  reached: number;
  exercised: number;
  notReached: {id: string; name: string; runs: number}[];
  inactiveByDesign: number;
  contradictions: number;
  /** Active, app-facing features never reached in `gapRuns` or more runs that had them in scope; listed once (the window they crossed it). */
  gaps: {id: string; name: string; area: string | null; runs: number}[];
};

/**
 * Feature coverage for a digest. `window` = runs in the digest window; `history` = every run in the lookback (window
 * included), for the coverage gaps. A gap is listed only in the window in which its count of in-scope runs without a
 * reach first reaches `gapRuns`, so it is reported once and never as a bug.
 */
export function featureCoverageDigest(window: readonly DigestFeatureRun[], history: readonly DigestFeatureRun[], sinceMs: number, gapRuns = 3): DigestFeatures | null {
  if (!window.length) return null;
  const inScope = new Map<string, string>(), reached = new Set<string>(), exercised = new Set<string>(), missedRuns = new Map<string, number>();
  for (const r of window) for (const f of r.coverage.features) {
    inScope.set(f.id, f.name);
    if (f.state !== 'not-reached') reached.add(f.id);
    if (f.state === 'exercised') exercised.add(f.id);
    else if (f.state === 'not-reached') missedRuns.set(f.id, (missedRuns.get(f.id) ?? 0) + 1);
  }
  const everReached = new Set<string>(), scopeRuns = new Map<string, {before: number; total: number; name: string; area: string | null}>();
  for (const r of history) {
    const before = Date.parse(r.at) < sinceMs;
    for (const f of r.coverage.features) {
      if (f.state !== 'not-reached') { everReached.add(f.id); continue; }
      if (!f.gapEligible) continue;
      const s = scopeRuns.get(f.id) ?? {before: 0, total: 0, name: f.name, area: f.area};
      s.total++;
      if (before) s.before++;
      scopeRuns.set(f.id, s);
    }
  }
  const gaps = [...scopeRuns.entries()].filter(([id, s]) => !everReached.has(id) && s.total >= gapRuns && s.before < gapRuns)
    .map(([id, s]) => ({id, name: s.name, area: s.area, runs: s.total})).sort((a, b) => b.runs - a.runs || a.name.localeCompare(b.name));
  return {
    runs: window.length, inScope: inScope.size, reached: reached.size, exercised: exercised.size,
    notReached: [...inScope.entries()].filter(([id]) => !reached.has(id)).map(([id, name]) => ({id, name, runs: missedRuns.get(id) ?? 0}))
      .sort((a, b) => b.runs - a.runs || a.name.localeCompare(b.name)),
    inactiveByDesign: window.reduce((n, r) => n + r.coverage.inactiveByDesign.length, 0),
    contradictions: window.reduce((n, r) => n + (r.coverage.expectationChecks?.contradictions ?? 0), 0),
    gaps,
  };
}
