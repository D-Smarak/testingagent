import {normalizeSignature} from './incident.ts';

/**
 * W10 X4.1 — the evidence ladder, root-cause clusters and one rank score (pure, zero side effects).
 *
 * Ladder (plan §5 X4):
 *   E0 seen once.
 *   E1 two independent signals.
 *   E2 reproduced in a clean room with no model call.
 *   E3 seen on a second device or path, shrunk and clustered.
 *   E4 root cause cited and verified.
 *   E5 accepted or fixed by a developer.
 *
 * Rules that do not move:
 *  - A level is the highest rung whose requirement AND every lower rung's requirement are met by recorded evidence.
 *    Nothing skips a rung: a developer accepting an E1 finding records the acceptance, but the finding stays E1 until
 *    the clean-room replay (E2), the second device/path + shrink + cluster (E3) and the verified root cause (E4) exist.
 *  - Model output never raises a level. Evidence produced by a model (`byModel: true`, or kind `model-opinion`) is
 *    kept for the record and ignored by the ladder. A clean-room replay that made any model call does not count for
 *    E2. A root cause may be *proposed* by a model, but only a non-model verification lifts it to E4.
 *  - The ladder never reads the explorer's opinion of itself; every rung names an independent source.
 */

export const EVIDENCE_LEVELS = ['E0', 'E1', 'E2', 'E3', 'E4', 'E5'] as const;
export type EvidenceLevel = typeof EVIDENCE_LEVELS[number];

export const levelIndex = (level: EvidenceLevel): number => EVIDENCE_LEVELS.indexOf(level);
export const levelFromIndex = (n: number): EvidenceLevel => EVIDENCE_LEVELS[Math.max(0, Math.min(5, Math.trunc(n)))];
/** "Confirmed" in the W10 plan means E2 or above. */
export const isConfirmed = (level: EvidenceLevel): boolean => levelIndex(level) >= 2;

/** Independent sources that can carry an observation (same vocabulary as the reward ledger's `source`). */
export type EvidenceSource =
  | 'route-log' | 'semantics' | 'network-tap' | 'backend-log' | 'image-hash' | 'check' | 'reproducer' | 'driver'
  | 'app-log' | 'crash-log' | 'screenshot' | 'scenario' | 'developer' | 'test' | 'model';

export type LadderEvidence =
  /** One signal that the defect is present (a check fired, a crash log line, a 5xx in the backend log...). */
  | {kind: 'signal'; source: EvidenceSource; ref?: string; deviceId?: string; pathKey?: string; byModel?: boolean}
  /** Clean-room replay: fresh install/restore, recorded steps only. `modelCalls` must be 0 for E2. */
  | {kind: 'clean-room-replay'; runs: number; reproduced: number; modelCalls: number; ref?: string; deviceId?: string; byModel?: boolean}
  /** The defect seen again on a different device, or reached through a different path (different step sequence). */
  | {kind: 'second-device'; deviceId: string; ref?: string; byModel?: boolean}
  | {kind: 'second-path'; pathKey: string; ref?: string; byModel?: boolean}
  /** A minimised reproduction (delta-debugged steps) that still reproduces. */
  | {kind: 'shrunk'; fromSteps: number; toSteps: number; stillReproduces: boolean; ref?: string; byModel?: boolean}
  /** The finding has been assigned to a root-cause cluster (see `clusterKey`). */
  | {kind: 'clustered'; clusterKey: string; byModel?: boolean}
  /** A cited root cause (file:line or op) and how it was verified. A model may cite; verification must not be a model. */
  | {kind: 'root-cause'; citation: string; verified: boolean; verifiedBy?: 'test' | 'reproducer' | 'developer' | 'check' | 'model'; byModel?: boolean}
  /** A developer's verdict (board action). */
  | {kind: 'developer'; verdict: 'accepted' | 'fixed' | 'dismissed'; actor: string; at?: string; byModel?: boolean}
  /** A model's opinion. Recorded, never counted. */
  | {kind: 'model-opinion'; note?: string; byModel?: true};

export type RankedFinding = {
  /** Stable finding id (incident id or check signature). */
  id: string;
  family: string;
  route: string | null;
  message: string;
  topFrame?: string;
  /** The level last recorded. Recomputed from `evidence` on every promote; a stored value is never trusted upward. */
  level: EvidenceLevel;
  evidence: LadderEvidence[];
  /** First device and step-path the defect was seen on (so a "second" device/path can be told apart). */
  firstDeviceId?: string;
  firstPathKey?: string;
};

/** Evidence that the ladder may count: anything not produced by a model. */
export function countable(evidence: readonly LadderEvidence[]): LadderEvidence[] {
  return evidence.filter(e => e.kind !== 'model-opinion' && e.byModel !== true && !(e.kind === 'signal' && e.source === 'model'));
}

export type LevelRequirement = {level: EvidenceLevel; met: boolean; needs: string};

/** Each rung's requirement checked on its own (cumulative rule applied by `levelFor`). */
export function ladderRequirements(f: Pick<RankedFinding, 'evidence' | 'firstDeviceId' | 'firstPathKey'>): LevelRequirement[] {
  const ev = countable(f.evidence);
  const signals = ev.filter((e): e is Extract<LadderEvidence, {kind: 'signal'}> => e.kind === 'signal');
  const sources = new Set(signals.map(s => s.source));
  // "Second" device/path: the defect seen on at least two distinct devices (or step paths) that the record names.
  // An unnamed first device cannot be told apart from a "second" one, so it never counts.
  const devices = new Set<string>([f.firstDeviceId, ...signals.map(s => s.deviceId),
    ...ev.flatMap(e => (e.kind === 'second-device' ? [e.deviceId] : e.kind === 'clean-room-replay' && e.reproduced > 0 ? [e.deviceId] : []))]
    .filter((d): d is string => !!d));
  const paths = new Set<string>([f.firstPathKey, ...signals.map(s => s.pathKey), ...ev.flatMap(e => (e.kind === 'second-path' ? [e.pathKey] : []))]
    .filter((p): p is string => !!p));
  const cleanReplay = ev.some(e => e.kind === 'clean-room-replay' && e.modelCalls === 0 && e.runs >= 1 && e.reproduced === e.runs);
  const secondDevice = devices.size >= 2;
  const secondPath = paths.size >= 2;
  const shrunk = ev.some(e => e.kind === 'shrunk' && e.stillReproduces && e.toSteps >= 1 && e.toSteps <= e.fromSteps);
  const clustered = ev.some(e => e.kind === 'clustered' && e.clusterKey.length > 0);
  const rootCause = ev.some(e => e.kind === 'root-cause' && e.verified && e.citation.trim().length > 0 && e.verifiedBy !== undefined && e.verifiedBy !== 'model');
  const developer = ev.some(e => e.kind === 'developer' && (e.verdict === 'accepted' || e.verdict === 'fixed') && e.actor.trim().length > 0);
  return [
    {level: 'E0', met: signals.length >= 1, needs: 'one non-model signal'},
    {level: 'E1', met: sources.size >= 2, needs: 'two signals from different independent sources'},
    {level: 'E2', met: cleanReplay, needs: 'a clean-room replay that reproduced on every run with zero model calls'},
    {level: 'E3', met: (secondDevice || secondPath) && shrunk && clustered, needs: 'a second device or path, a shrunk reproduction and a cluster'},
    {level: 'E4', met: rootCause, needs: 'a cited root cause verified by a test, reproducer, check or developer'},
    {level: 'E5', met: developer, needs: 'a developer accepted or fixed it'},
  ];
}

/**
 * The level the evidence supports: the highest rung whose requirement and every lower rung's are met.
 * No signal at all is still E0 (the finding exists only as a candidate); the board ignores it below E2 anyway.
 */
export function levelFor(f: Pick<RankedFinding, 'evidence' | 'firstDeviceId' | 'firstPathKey'>): EvidenceLevel {
  let level = 0;
  const reqs = ladderRequirements(f);
  for (let i = 1; i < reqs.length; i++) {
    if (!reqs[i].met || !reqs[i - 1].met) break;
    level = i;
  }
  return levelFromIndex(level);
}

export type Promotion = {finding: RankedFinding; from: EvidenceLevel; to: EvidenceLevel; promoted: boolean; dismissed: boolean; next?: LevelRequirement};

/**
 * Add evidence and recompute the level. Pure: returns a new finding. The stored level is never trusted upward — a
 * finding whose recorded level is higher than its evidence supports is corrected down to what the evidence shows.
 * A developer `dismissed` verdict does not change the level; it is reported so the board can hide the card.
 */
export function promote(finding: RankedFinding, evidence: LadderEvidence | readonly LadderEvidence[]): Promotion {
  const added = Array.isArray(evidence) ? [...evidence] : [evidence as LadderEvidence];
  const next: RankedFinding = {...finding, evidence: [...finding.evidence, ...added]};
  const to = levelFor(next);
  next.level = to;
  const reqs = ladderRequirements(next);
  const dismissed = countable(next.evidence).some(e => e.kind === 'developer' && e.verdict === 'dismissed')
    && !countable(next.evidence).some(e => e.kind === 'developer' && e.verdict !== 'dismissed');
  return {finding: next, from: finding.level, to, promoted: levelIndex(to) > levelIndex(finding.level), dismissed, next: reqs[levelIndex(to) + 1]};
}

// ---------------------------------------------------------------------------------------------------------------
// Clusters: one key per root cause.
// ---------------------------------------------------------------------------------------------------------------

/** Route shape: query dropped, numeric / uuid / long hex segments replaced, case folded. `null` → `/unknown`. */
export function routeShape(route: string | null | undefined): string {
  if (!route || !route.trim()) return '/unknown';
  return route.trim().split(/[?#]/, 1)[0].toLowerCase()
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, ':id')
    .replace(/\/[0-9a-f]{16,}(?=\/|$)/g, '/:id')
    .replace(/\/\d+(?=\/|$)/g, '/:id')
    .replace(/\/{2,}/g, '/')
    .replace(/(.)\/$/, '$1')
    .slice(0, 160);
}

/**
 * Message normalised for clustering: the incident signature normaliser, then every remaining number (ASCII or
 * Devanagari) stripped. Quoted type names are kept (`'Null' ... 'String'` and `'Null' ... 'int'` differ). An HTTP
 * status written as `status 500`, `HTTP 502`, `code 404` or right after a path (`GET /orders/12 500`) keeps its
 * class (`5xx`), so a 500 and a 404 stay different root causes while `/orders/12 500` and `/orders/99 503` merge.
 */
export function normalizeClusterMessage(message: string): string {
  return normalizeSignature(message)
    .replace(/\b(status|http|code)[\s=:]*([1-5])\d\d\b/g, '$1 $2xx')
    .replace(/(\/[^\s]*)\s+([1-5])\d\d\b/g, '$1 $2xx')
    .replace(/[\d\u0966-\u096f]+(?:[.,][\d\u0966-\u096f]+)*(?!xx)/g, '<n>')
    .replace(/(?:<n>\s*)+/g, '<n> ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

/** Top stack frame without line/column and without hash-like noise (`at Foo.bar (package:app/x.dart:12:5)` → `foo.bar package:app/x.dart`). */
export function normalizeTopFrame(frame: string | undefined): string {
  if (!frame) return '';
  return frame.toLowerCase()
    .replace(/^\s*(?:#\d+\s+|at\s+)/, '')
    .replace(/:\d+(?::\d+)?\)?\s*$/, '')
    .replace(/[()]/g, ' ')
    .replace(/\b[0-9a-f]{8,}\b/g, '<hex>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
}

export type ClusterInput = {family: string; route: string | null; message: string; topFrame?: string};

/** Readable cluster signature: `family|route shape|normalised message|top frame`. */
export function clusterSignature(f: ClusterInput): string {
  return [f.family.toLowerCase().trim(), routeShape(f.route), normalizeClusterMessage(f.message), normalizeTopFrame(f.topFrame)].join('|');
}

/** 64-bit FNV-1a over the signature, as 16 hex chars (deterministic, dependency free). */
export function fnv1a64(text: string): string {
  let h = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n, mask = (1n << 64n) - 1n;
  for (const byte of new TextEncoder().encode(text)) h = ((h ^ BigInt(byte)) * prime) & mask;
  return h.toString(16).padStart(16, '0');
}

/** The cluster key stored in `finding_clusters.cluster_key`. */
export function clusterKey(f: ClusterInput): string {
  return `c1:${fnv1a64(clusterSignature(f))}`;
}

// ---------------------------------------------------------------------------------------------------------------
// One rank score.
// ---------------------------------------------------------------------------------------------------------------

export type RankSeverity = 'critical' | 'high' | 'medium' | 'low' | 'P0' | 'P1' | 'P2' | 'P3';
export const SEVERITY_WEIGHT: Record<RankSeverity, number> = {critical: 8, P0: 8, high: 4, P1: 4, medium: 2, P2: 2, low: 1, P3: 1};
/** Evidence weight per rung. Below E2 a finding is a candidate and is weighted down hard. */
export const EVIDENCE_WEIGHT: Record<EvidenceLevel, number> = {E0: 0.05, E1: 0.2, E2: 1, E3: 1.5, E4: 2, E5: 2.5};

/** Reach: each dimension adds diminishing weight, `1 + log2(n)`, n ≥ 1. One route, one device, one user = 1. */
export function reach(r: {routes?: number; devices?: number; users?: number}): number {
  const dim = (n: number | undefined) => 1 + Math.log2(Math.max(1, Math.floor(n ?? 1)));
  return dim(r.routes) * dim(r.devices) * dim(r.users);
}

/**
 * Novelty in [0.25, 1]: a cluster never seen before is 1; one already known decays with the number of earlier runs
 * that reported it, floored at 0.25 so a long-lived defect never vanishes. A regression (it was fixed and is back)
 * counts as new.
 */
export function novelty(n: {priorRuns?: number; regression?: boolean}): number {
  if (n.regression) return 1;
  return Math.max(0.25, 1 / (1 + Math.max(0, Math.floor(n.priorRuns ?? 0))));
}

export type RankInput = {severity: RankSeverity; level: EvidenceLevel; routes?: number; devices?: number; users?: number; priorRuns?: number; regression?: boolean};

/** `rankScore = severity × evidenceWeight × reach(routes, devices, users) × novelty`, rounded to 4 decimals. */
export function rankScore(i: RankInput): number {
  const s = SEVERITY_WEIGHT[i.severity] * EVIDENCE_WEIGHT[i.level] * reach(i) * novelty(i);
  return Math.round(s * 10_000) / 10_000;
}

// ---------------------------------------------------------------------------------------------------------------
// Board: one card per cluster at E2 and above. Lower levels stay searchable (returned separately, never dropped).
// ---------------------------------------------------------------------------------------------------------------

export type RankedIncident = {
  id: string;
  title: string;
  family: string;
  route: string | null;
  message?: string;
  topFrame?: string;
  severity: RankSeverity;
  status?: string;
  /** `incidents.cluster_id` when stored; otherwise derived from family/route/message via `clusterKey`. */
  clusterId?: string | null;
  evidenceLevel: EvidenceLevel | null;
  rankScore?: number | null;
  deviceId?: string;
  users?: number;
  priorRuns?: number;
  regression?: boolean;
  /** Human steps to reproduce. */
  steps?: string[];
  /** Ordered in-app frame refs (evidence object keys). */
  filmstrip?: string[];
  /** Ref of the recorded API exchange (redacted HAR / correlated requests). */
  apiExchangeRef?: string;
  /** Ref of the quarantined replay file (flow v2 / Maestro). */
  replayRef?: string;
  replay?: {runs: number; reproduced: number};
  lastSeenAt?: string;
};

export type BoardCard = {
  clusterId: string;
  title: string;
  family: string;
  level: EvidenceLevel;
  severity: RankSeverity;
  rankScore: number;
  representativeId: string;
  incidentIds: string[];
  routes: string[];
  devices: string[];
  steps: string[];
  filmstrip: string[];
  apiExchangeRef: string | null;
  replayRef: string | null;
  replay: {runs: number; reproduced: number} | null;
  /** B4: an E2+ card must replay 3 of 3. */
  replays3of3: boolean;
  /** Which card parts are missing (so a thin card is visible as thin, not hidden). */
  missing: ('steps' | 'filmstrip' | 'apiExchange' | 'replay')[];
};

const sevRank = (s: RankSeverity) => SEVERITY_WEIGHT[s];
const DEAD_STATUSES = new Set(['dismissed']);

export function clusterIdOf(i: Pick<RankedIncident, 'id' | 'clusterId' | 'family' | 'route' | 'message' | 'title' | 'topFrame'>): string {
  if (i.clusterId) return i.clusterId;
  return clusterKey({family: i.family, route: i.route, message: i.message ?? i.title, topFrame: i.topFrame});
}

/**
 * Split incidents into board cards (one per cluster whose best member is E2+) and the searchable rest. Dismissed
 * incidents never make a card. A cluster's card shows its best member (highest level, then score, then most
 * complete evidence, then id), aggregates routes and devices, and is scored with the cluster's reach.
 */
export function boardPartition(incidents: readonly RankedIncident[]): {cards: BoardCard[]; searchable: RankedIncident[]} {
  const groups = new Map<string, RankedIncident[]>();
  for (const i of incidents) {
    if (i.status && DEAD_STATUSES.has(i.status)) continue;
    const k = clusterIdOf(i);
    groups.set(k, [...(groups.get(k) ?? []), i]);
  }
  const cards: BoardCard[] = [];
  const onBoard = new Set<string>();
  for (const [clusterId, members] of groups) {
    const lvl = (i: RankedIncident) => (i.evidenceLevel ? levelIndex(i.evidenceLevel) : -1);
    const completeness = (i: RankedIncident) => Number(!!i.steps?.length) + Number(!!i.filmstrip?.length) + Number(!!i.apiExchangeRef) + Number(!!i.replayRef);
    const best = [...members].sort((a, b) => lvl(b) - lvl(a) || (b.rankScore ?? 0) - (a.rankScore ?? 0) || completeness(b) - completeness(a) || (a.id < b.id ? -1 : 1))[0];
    if (lvl(best) < 2) continue;
    const level = best.evidenceLevel as EvidenceLevel;
    const routes = [...new Set(members.map(m => routeShape(m.route)))].sort();
    const devices = [...new Set(members.map(m => m.deviceId).filter((d): d is string => !!d))].sort();
    const severity = members.reduce<RankSeverity>((s, m) => (sevRank(m.severity) > sevRank(s) ? m.severity : s), best.severity);
    const users = Math.max(1, ...members.map(m => m.users ?? 1));
    const priorRuns = Math.min(...members.map(m => m.priorRuns ?? 0));
    const regression = members.some(m => m.regression);
    // Card parts come from the best member, filled from siblings when the best lacks one.
    const pick = <T>(get: (m: RankedIncident) => T | undefined, ok: (v: T) => boolean): T | undefined => {
      for (const m of [best, ...members.filter(x => x !== best)]) { const v = get(m); if (v !== undefined && ok(v)) return v; }
      return undefined;
    };
    const steps = pick(m => m.steps, v => v.length > 0) ?? [];
    const filmstrip = pick(m => m.filmstrip, v => v.length > 0) ?? [];
    const apiExchangeRef = pick(m => m.apiExchangeRef, v => v.length > 0) ?? null;
    const replayRef = best.replayRef ?? pick(m => m.replayRef, v => v.length > 0) ?? null;
    const replay = best.replay ?? null;
    const missing: BoardCard['missing'] = [];
    if (!steps.length) missing.push('steps');
    if (!filmstrip.length) missing.push('filmstrip');
    if (!apiExchangeRef) missing.push('apiExchange');
    if (!replayRef) missing.push('replay');
    cards.push({
      clusterId, title: best.title, family: best.family, level, severity,
      rankScore: rankScore({severity, level, routes: routes.length, devices: Math.max(1, devices.length), users, priorRuns, regression}),
      representativeId: best.id, incidentIds: members.map(m => m.id).sort(), routes, devices,
      steps, filmstrip, apiExchangeRef, replayRef, replay,
      replays3of3: !!replay && replay.runs >= 3 && replay.reproduced >= 3 && replay.reproduced === replay.runs,
      missing,
    });
    for (const m of members) onBoard.add(m.id);
  }
  cards.sort((a, b) => b.rankScore - a.rankScore || levelIndex(b.level) - levelIndex(a.level) || (a.clusterId < b.clusterId ? -1 : 1));
  const searchable = incidents.filter(i => !onBoard.has(i.id));
  return {cards, searchable};
}

/** One card per cluster at E2+. */
export function boardCards(incidents: readonly RankedIncident[]): BoardCard[] {
  return boardPartition(incidents).cards;
}

/** Plain-text search over the incidents that are not on the board (lower levels stay findable). */
export function searchBelowBoard(incidents: readonly RankedIncident[], query: string): RankedIncident[] {
  const q = query.trim().toLowerCase();
  const rest = boardPartition(incidents).searchable;
  if (!q) return rest;
  return rest.filter(i => [i.title, i.family, i.route ?? '', i.message ?? ''].some(s => s.toLowerCase().includes(q)));
}

const LEVEL_FROM_DB = (v: unknown): EvidenceLevel | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d$/.test(v) ? Number(v) : NaN;
  return Number.isInteger(n) && n >= 0 && n <= 5 ? levelFromIndex(n) : null;
};

/**
 * Map an `incidents` row (with the W10 X4.1 nullable columns, migration `w10_finding_clusters`) to a `RankedIncident`. Rows written before W10 have
 * `evidence_level` NULL and therefore never make a card: their meaning is unchanged.
 * Card parts are read from `details.card` = {steps, filmstrip, apiExchangeRef, replayRef, replay} when a writer set it.
 */
export function rankedIncidentFromRow(row: {
  id: string; title: string; defect_class?: string | null; location?: string | null; signature?: string | null; severity?: string | null;
  status?: string | null; device_profile?: string | null; cluster_id?: string | null; evidence_level?: number | string | null;
  rank_score?: number | string | null; occurrence_count?: number | null; details?: any; last_seen_at?: string | Date | null;
}): RankedIncident {
  const card = row.details?.card ?? {};
  const strings = (v: unknown) => (Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string').slice(0, 200) : undefined);
  const sev = (['P0', 'P1', 'P2', 'P3', 'critical', 'high', 'medium', 'low'] as const).find(s => s === row.severity) ?? 'P2';
  const replay = card.replay && Number.isInteger(card.replay.runs) && Number.isInteger(card.replay.reproduced) ? {runs: card.replay.runs, reproduced: card.replay.reproduced} : undefined;
  const score = row.rank_score === null || row.rank_score === undefined ? null : Number(row.rank_score);
  return {
    id: row.id, title: row.title, family: row.defect_class ?? 'unknown', route: row.location ?? null,
    message: row.signature ?? row.title, severity: sev, status: row.status ?? undefined,
    clusterId: row.cluster_id ?? null, evidenceLevel: LEVEL_FROM_DB(row.evidence_level),
    rankScore: score !== null && Number.isFinite(score) ? score : null,
    deviceId: row.device_profile ?? undefined,
    steps: strings(card.steps), filmstrip: strings(card.filmstrip),
    apiExchangeRef: typeof card.apiExchangeRef === 'string' ? card.apiExchangeRef : undefined,
    replayRef: typeof card.replayRef === 'string' ? card.replayRef : undefined,
    replay,
    lastSeenAt: row.last_seen_at ? new Date(row.last_seen_at).toISOString() : undefined,
  };
}
