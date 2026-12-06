/**
 * D-43 — the product feature catalogue inside a mobile exploration run (`input.featureBrief`).
 *
 * The tracker matches what the run sees (control labels that are app chrome, never feed content; route words) to the
 * brief's features and:
 *  - tells goal steering which controls lead to active, not yet exercised features (never-reached ones first, also
 *    across runs through the exploration memory) and which belong to inactive-by-design features (never steered to);
 *  - records feature coverage: in scope, reached (its control or route seen), exercised (an action on its control);
 *  - attaches the matched feature (name + expected behaviour) to each finding, and keeps findings on inactive-by-design
 *    features out of the bug list (recorded in `details.featureCoverage.inactiveByDesign`; an app crash, P0, is still filed);
 *  - compares limits the app states on screen with the catalogue's constraints and files only contradictions.
 * Labels are matched in memory only; nothing here stores a label.
 */
import {
  FeatureMatcher, compareLimits, coverageLine, featureBriefSchema, limitWords, observedLimits, routeWords,
  type Assertion, type FeatureBriefEntry, type FeatureCoverage, type FindingFeature, type LimitCheck,
} from '../../../../contracts/src/index.ts';
import type {ExploreMemory} from '../../../../contracts/src/exploration-memory.ts';
import {isDynamicContentLabel, normalizeRoute, type ExploreAction} from './explore-graph.ts';

const MAX_ROUTES_PER_FEATURE = 4;
const MAX_INACTIVE_RECORDS = 50;
export const FEATURE_EXPECTATION_DEFECT = 'feature-expectation';

/** Control texts that may name a feature: real labels of app chrome (no synthesized fallback, no feed content). */
export function chromeTexts(a: Pick<ExploreAction, 'label' | 'hint' | 'identifier' | 'unlabeled'>): string[] {
  if (a.unlabeled) return [];
  return [a.label, a.hint, a.identifier].filter((t): t is string => typeof t === 'string' && !!t.trim()
    && !/[\r\n]/.test(t.trim()) && t.trim().split(/\s+/).length <= 6 && !isDynamicContentLabel(t));
}

export type FeatureSteer = {score: number; blocked: boolean; featureId?: string};

export class FeatureTracker {
  readonly matcher: FeatureMatcher;
  private readonly inScope = new Map<string, FeatureBriefEntry>();
  private readonly reached = new Map<string, Set<string>>();
  private readonly exercised = new Set<string>();
  private readonly routeHits = new Map<string, Map<string, number>>();
  private reachedBefore = new Set<string>();
  private readonly checks: (LimitCheck & {route: string})[] = [];
  private readonly checkKeys = new Set<string>();
  readonly inactiveFindings: FeatureCoverage['inactiveByDesign'] = [];

  private constructor(readonly source: string, features: FeatureBriefEntry[], inactive: FeatureBriefEntry[]) {
    this.matcher = new FeatureMatcher({features, inactive});
    // Service rows (no entry point of their own) only serve the limit checks: not coverage targets, not steering goals.
    for (const f of features) if (f.surface !== 'service') this.inScope.set(f.id, f);
  }

  /** Undefined without a valid brief (the run then behaves as before). */
  static from(brief: unknown): FeatureTracker | undefined {
    const parsed = featureBriefSchema.safeParse(brief);
    if (!parsed.success || (!parsed.data.features.length && !parsed.data.inactive.length)) return undefined;
    return new FeatureTracker(parsed.data.source, parsed.data.features, parsed.data.inactive);
  }

  get hasTargets() { return this.inScope.size > 0; }

  /** Cross-run history from the exploration memory: features earlier runs reached rank below never-reached ones. */
  setHistory(memory: Pick<ExploreMemory, 'features'> | undefined) {
    this.reachedBefore = new Set(Object.entries(memory?.features ?? {}).filter(([, f]) => f.reachedRuns > 0).map(([id]) => id));
  }

  /** Labels on screen: a word a few features share still credits the first of them (at most 12 ties). Findings stay strict. */
  private active(texts: string[], maxTies = 12) {
    const m = this.matcher.best(texts, maxTies);
    return m && !m.inactive && this.inScope.has(m.entry.id) ? m : undefined;
  }

  private markReached(id: string, route: string) {
    if (!this.reached.has(id)) this.reached.set(id, new Set());
    const set = this.reached.get(id)!;
    if (set.size < MAX_ROUTES_PER_FEATURE && route !== '/unknown') set.add(route);
  }

  private hit(route: string, id: string) {
    if (!this.routeHits.has(route)) this.routeHits.set(route, new Map());
    const m = this.routeHits.get(route)!;
    m.set(id, (m.get(id) ?? 0) + 1);
  }

  /** One observation: features whose control or route is on screen, and stated limits. */
  observe(route: string, actions: readonly ExploreAction[], labels: readonly string[]) {
    const r = normalizeRoute(route);
    const byRoute = r !== '/unknown' ? this.active([routeWords(r)]) : undefined;
    if (byRoute) { this.markReached(byRoute.entry.id, r); this.hit(r, byRoute.entry.id); }
    const chrome: string[] = [];
    for (const a of actions) {
      const texts = chromeTexts(a);
      if (!texts.length) continue;
      chrome.push(...texts);
      const m = this.matcher.best(texts, 12);
      if (!m) continue;
      this.hit(r, m.entry.id);
      if (!m.inactive && this.inScope.has(m.entry.id)) this.markReached(m.entry.id, r);
    }
    const limits = observedLimits(labels.filter(l => typeof l === 'string' && l.length <= 300));
    if (!limits.length) return;
    const context = [...chrome, ...labels.filter(l => typeof l === 'string' && l.length <= 80 && !isDynamicContentLabel(l)), routeWords(r)];
    const candidates = this.matcher.match(context).filter(m => !m.inactive && m.entry.expectations?.length).map(m => m.entry);
    for (const c of compareLimits(limits, candidates)) {
      const key = `${r}|${c.feature.id}|${c.observed.kind}|${c.observed.value}`;
      if (this.checkKeys.has(key)) continue;
      this.checkKeys.add(key);
      this.checks.push({...c, route: r});
    }
  }

  /** An action was taken on `target` (a changed screen): its feature counts as exercised. */
  acted(route: string, target: Pick<ExploreAction, 'label' | 'hint' | 'identifier' | 'unlabeled'> | undefined) {
    if (!target) return;
    const m = this.active(chromeTexts(target));
    if (!m) return;
    this.exercised.add(m.entry.id);
    this.markReached(m.entry.id, normalizeRoute(route));
  }

  /**
   * Goal-steering weight of a control: 0 for no in-scope feature or one already exercised, 7 for a feature no run has
   * reached yet, 6 for one this run has not reached, 5 for one reached but not exercised. `blocked` = the control belongs
   * to an inactive-by-design feature (never steered to).
   */
  steer(a: Pick<ExploreAction, 'label' | 'hint' | 'identifier' | 'unlabeled'>): FeatureSteer {
    const texts = chromeTexts(a);
    if (!texts.length) return {score: 0, blocked: false};
    if (this.matcher.inactiveByDesign(texts)) return {score: 0, blocked: true};
    const m = this.active(texts);
    if (!m || this.exercised.has(m.entry.id)) return {score: 0, blocked: false};
    const id = m.entry.id;
    const score = !this.reached.has(id) && !this.reachedBefore.has(id) ? 7 : !this.reached.has(id) ? 6 : 5;
    return {score, blocked: false, featureId: id};
  }

  /** The feature of a finding: its own text first, then the feature seen most on its route (at least half the hits). */
  featureOf(a: Pick<Assertion, 'title' | 'signature' | 'probe'>): FindingFeature | undefined {
    const text = this.active([a.title ?? '', a.signature ?? ''], 3);
    const pick = (e: FeatureBriefEntry, matchedBy: FindingFeature['matchedBy']): FindingFeature =>
      ({id: e.id, name: e.name.slice(0, 240), status: e.status, ...(e.behaviour ? {expected: e.behaviour.slice(0, 300)} : {}), matchedBy});
    if (text) return pick(text.entry, 'text');
    const hits = [...(this.routeHits.get(normalizeRoute(a.probe.location)) ?? new Map<string, number>()).entries()].filter(([id]) => this.inScope.has(id));
    const total = hits.reduce((n, [, c]) => n + c, 0);
    const top = hits.sort((x, y) => y[1] - x[1])[0];
    if (top && top[1] * 2 >= total) return pick(this.inScope.get(top[0])!, 'route');
    return undefined;
  }

  /** True when the finding's text or route belongs to an inactive-by-design feature. */
  inactiveOf(a: Pick<Assertion, 'title' | 'signature' | 'probe'>) {
    return this.matcher.inactiveByDesign([a.title ?? '', a.signature ?? '', routeWords(normalizeRoute(a.probe.location))]);
  }

  /**
   * Findings ready to file: inactive-by-design ones are taken out (and recorded) unless they are an app crash (P0);
   * every other failed finding carries its feature when one matches.
   */
  applyToFindings(assertions: readonly Assertion[]): Assertion[] {
    const out: Assertion[] = [];
    for (const a of assertions) {
      if (a.status !== 'failed') { out.push(a); continue; }
      const inactive = a.severity === 'P0' ? undefined : this.inactiveOf(a);
      if (inactive) {
        if (this.inactiveFindings.length < MAX_INACTIVE_RECORDS)
          this.inactiveFindings.push({featureId: inactive.entry.id, feature: inactive.entry.name.slice(0, 160), status: inactive.entry.status,
            title: String(a.title ?? a.probe.defectClass).slice(0, 200), route: a.probe.location.slice(0, 160)});
        continue;
      }
      const feature = a.feature ?? this.featureOf(a);
      out.push(feature ? {...a, feature} : a);
    }
    return out;
  }

  /** Contradictions between a stated limit and the catalogue: one finding each, with the evidence in the title. */
  contradictionFindings(deviceProfile: string): Assertion[] {
    return this.checks.filter(c => !c.consistent).map(c => {
      const e = this.matcher.byId.get(c.feature.id);
      return {
        probe: {surface: 'android', location: c.route, deviceProfile, defectClass: FEATURE_EXPECTATION_DEFECT},
        status: 'failed', severity: 'P2',
        signature: `${FEATURE_EXPECTATION_DEFECT}|${c.feature.id}|${c.observed.kind}|${c.observed.value}`,
        title: `${c.route}: the app states a limit of ${limitWords(c.observed)}, the product inventory expects ${limitWords(c.expected)} (${c.feature.name})`.slice(0, 240),
        observedAt: new Date().toISOString(),
        feature: {id: c.feature.id, name: c.feature.name.slice(0, 240), status: e?.status ?? 'implemented', expected: (e?.behaviour ?? c.expected.text).slice(0, 300), matchedBy: 'text'},
      } satisfies Assertion;
    });
  }

  /** The run's contribution to the exploration memory (feature ids and routes only). */
  contribution(): {reached: Record<string, string[]>; exercised: string[]; pending: string[]} {
    return {
      reached: Object.fromEntries([...this.reached.entries()].map(([id, routes]) => [id, [...routes].filter(r => r !== '/unknown').slice(0, MAX_ROUTES_PER_FEATURE)])),
      exercised: [...this.exercised],
      pending: [...this.inScope.keys()].filter(id => !this.exercised.has(id)),
    };
  }

  coverage(): FeatureCoverage {
    const features = [...this.inScope.values()].map(f => ({id: f.id, name: f.name.slice(0, 160), area: f.area, activation: f.activation,
      gapEligible: f.activation === 'active' && f.surface === 'app',
      state: this.exercised.has(f.id) ? 'exercised' as const : this.reached.has(f.id) ? 'reached' as const : 'not-reached' as const}));
    const reached = features.filter(f => f.state !== 'not-reached').length;
    const consistent = this.checks.filter(c => c.consistent).length;
    const out = {
      source: this.source, inScope: features.length, reached, exercised: features.filter(f => f.state === 'exercised').length, notReached: features.length - reached,
      features, inactiveByDesign: this.inactiveFindings,
      expectationChecks: {checked: this.checks.length, consistent, contradictions: this.checks.length - consistent},
    };
    return {...out, line: coverageLine(out)};
  }
}
