// ta-bench Suites C and D — the FROZEN finding matcher (W10 X8). Its sha256 is pinned in scripts/ta-bench/manifest.json
// (suites.C.matcher, suites.D.matcher); the CLI refuses to score when this file no longer matches the pin. Never edit
// it in place to change a score: add a new matcher version and a new pin, and say why.
//
//   node_modules/.bin/tsx scripts/ta-bench/suite-cd.ts --findings <file> [--findings <file> …] [--suite C|D|CD]
//        [--min-level E2] [--out <dir>] [--heldout <path> [--lock <file>]]
//
// Input: findings from explore and scenario run reports (any of: an array of findings, `{findings: [...]}`, an explore
// report `{assertions: [...]}`, a scenario run `{scenarioId, findings: [...]}`, or a packet outcome with `findings`).
// A finding is reduced to (family, route, signature, evidence level). Matching is deterministic:
//  1. Below the minimum level (default E2, "confirmed"): listed, not scored.
//  2. The finding's family is mapped through the frozen alias table below (a check family, an explorer defect class,
//     a scenario check kind or a realism case); no mapping: a false alarm (`unmapped`).
//  3. A plant matches when the families are equal and the finding's route matches the plant's route pattern segment
//     by segment (`:param` matches one segment). A finding with no route (scenario checks) matches only when exactly
//     one plant of that family remains after the signal-kind tie-break.
//  4. No plant: a decoy whose route matches labels it `decoy` (`any`-route decoys are not matched by route);
//     otherwise `unmatched`. Both are false alarms.
// Scores: recall per family over the selected plants (Suite C: crossDevice false, D: true, CD: both); precision =
// findings that match any known plant (open, plus held-out when scored) over all scored findings, decoys counted as
// false alarms. Findings with the same signature count once (highest level kept).
//
// The held-out set is scored once, by this script, at G10-code (plan Appendix G): `--heldout <path>` reads that file
// only when given, checks its sha256 against the manifest pin, refuses a second scoring (lock file) and never prints
// a plant's text. Without the flag nothing but the open ground truth is read.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

export const MATCHER_VERSION = 1;
export const EVIDENCE_LEVELS = ['E0', 'E1', 'E2', 'E3', 'E4', 'E5'] as const;
export type Level = typeof EVIDENCE_LEVELS[number];
export type SuiteSelect = 'C' | 'D' | 'CD';

export type BenchPlant = {id: string; class?: number; family: string; route: string; crossDevice?: boolean; signal?: {kind?: string}; realismCase?: {number: number} | null};
export type BenchDecoy = {id: string; route: string; requirement?: string};
export type GroundTruthSet = {plants: BenchPlant[]; decoys?: BenchDecoy[]};

/** The twelve ground-truth families (Appendix D order). */
export const FAMILIES = [
  'ui-vs-backend', 'same-result-after-navigation', 'lifecycle', 'visual-change', 'accessibility', 'performance-memory',
  'error-screens-technical-text', 'client-security', 'input-locale', 'cross-device', 'release-parity', 'network-faults',
] as const;

/** Frozen: producer vocabularies (check families, explorer defect classes, signal kinds) → ground-truth family. */
const FAMILY_ALIASES: Record<string, (typeof FAMILIES)[number]> = {
  'ui-vs-backend': 'ui-vs-backend', 'ui-backend': 'ui-vs-backend', 'ui-backend-mismatch': 'ui-vs-backend', 'ux-silent-api-failure': 'ui-vs-backend',
  'ui-vs-api': 'ui-vs-backend', 'count-mismatch': 'ui-vs-backend',
  'same-result-after-navigation': 'same-result-after-navigation', 'nav-consistency': 'same-result-after-navigation',
  'ui-persistence-lost': 'same-result-after-navigation', 'state-after-navigation': 'same-result-after-navigation',
  'lifecycle': 'lifecycle',
  'visual-change': 'visual-change', 'visual-diff': 'visual-change', 'visual-overlap': 'visual-change', 'overflow': 'visual-change', 'keyboard-occlusion': 'visual-change',
  'accessibility': 'accessibility', 'a11y': 'accessibility', 'a11y-violation': 'accessibility',
  'performance-memory': 'performance-memory', 'performance': 'performance-memory', 'frame-time': 'performance-memory', 'memory-growth': 'performance-memory',
  'error-screens-technical-text': 'error-screens-technical-text', 'technical-text': 'error-screens-technical-text', 'raw-error': 'error-screens-technical-text',
  'raw-error-text': 'error-screens-technical-text', 'error-screen': 'error-screens-technical-text',
  'client-security': 'client-security', 'deep-link-auth': 'client-security', 'data-after-sign-out': 'client-security',
  'input-locale': 'input-locale', 'nepali-numeral-rejected': 'input-locale', 'locale-input': 'input-locale', 'cross-device-text': 'input-locale',
  'cross-device': 'cross-device',
  'release-parity': 'release-parity',
  'network-faults': 'network-faults', 'network-fault': 'network-faults', 'ux-infinite-spinner-under-fault': 'network-faults', 'ux-retry-button-broken': 'network-faults',
  'duplicate-change': 'network-faults',
};

/** Frozen: scenario check kinds (X5.3) → (family, signal kind). Every cross-device check is a cross-device finding. */
const SCENARIO_CHECKS: Record<string, string> = {
  delivery: 'delivery', order: 'delivery', exactlyOnce: 'delivery', offlineCatchUp: 'delivery', monotonic: 'monotonic-status',
  conservation: 'conservation', nonNegative: 'conservation', singleWinner: 'race',
};

/** Frozen: realism case number (Appendix C) → the family its "must stay true" invariant tests. Unlisted: unmapped. */
const REALISM_CASE_FAMILY: Record<number, (typeof FAMILIES)[number]> = {
  1: 'lifecycle', 2: 'lifecycle', 3: 'lifecycle', 6: 'lifecycle', 28: 'lifecycle',
  4: 'visual-change', 5: 'visual-change',
  11: 'performance-memory',
  13: 'input-locale', 14: 'input-locale', 15: 'input-locale', 16: 'input-locale', 17: 'input-locale',
  18: 'network-faults', 19: 'network-faults', 20: 'network-faults',
  21: 'accessibility', 22: 'accessibility',
  23: 'client-security',
  24: 'same-result-after-navigation',
};

export type Finding = {
  key: string;
  source: string;
  rawFamily: string | null;
  family: (typeof FAMILIES)[number] | null;
  route: string | null;
  signature: string;
  level: Level;
  signalKind?: string;
};

export type Outcome = 'plant' | 'other-plant' | 'decoy' | 'unmatched' | 'unmapped' | 'below-level';
export type Matched = Finding & {outcome: Outcome; plantId?: string; decoyId?: string};

const levelIx = (l: string | undefined) => {
  const i = EVIDENCE_LEVELS.indexOf(String(l ?? '').toUpperCase() as Level);
  return i < 0 ? 0 : i;
};

/** Concrete or shaped route; `null` for none, `/unknown`, `any` or a non-path. Query and trailing slash removed. */
export function normRoute(r: unknown): string | null {
  if (typeof r !== 'string') return null;
  const t = r.trim().split(/[?#]/, 1)[0];
  if (!t.startsWith('/')) return null;
  const s = t.length > 1 ? t.replace(/\/+$/, '') || '/' : t;
  return s === '/unknown' ? null : s;
}

/** Plant / decoy route pattern: parenthetical notes dropped; `any` matches every route. */
const patternOf = (r: string) => r.replace(/\s*\(.*\)\s*$/, '').trim();

export function routeMatches(pattern: string, route: string | null): boolean {
  const p = patternOf(pattern);
  if (p === 'any') return true;
  if (!route) return false;
  const a = route.split('/'), b = p.replace(/\/+$/, '').split('/');
  return a.length === b.length && b.every((seg, i) => (seg.startsWith(':') ? a[i].length > 0 : seg.toLowerCase() === a[i].toLowerCase()));
}

/** Reduce one producer record to a finding (pure). */
export function normalizeFinding(raw: any, source = 'unknown'): Finding {
  const sig = String(raw?.signature ?? raw?.id ?? '');
  // Check finding signature `family/kind@route…`; scenario finding `kind:checkId:key`.
  const checkSig = /^([a-z0-9-]+)\/([a-z0-9-]+)@/.exec(sig);
  let rawFamily: string | null = typeof raw?.family === 'string' ? raw.family : typeof raw?.probe?.defectClass === 'string' ? raw.probe.defectClass
    : typeof raw?.defectClass === 'string' ? raw.defectClass : checkSig?.[1] ?? null;
  let signalKind: string | undefined = typeof raw?.signalKind === 'string' ? raw.signalKind : undefined;
  let family = rawFamily ? FAMILY_ALIASES[rawFamily] ?? null : null;
  if (typeof raw?.check === 'string' && SCENARIO_CHECKS[raw.check]) {
    family = 'cross-device';
    rawFamily ??= 'cross-device';
    signalKind ??= SCENARIO_CHECKS[raw.check];
  }
  if (typeof raw?.realismCase === 'number') {
    rawFamily ??= `realism-case-${raw.realismCase}`;
    family = REALISM_CASE_FAMILY[raw.realismCase] ?? family;
  }
  if (!signalKind && checkSig) signalKind = checkSig[2];
  const route = normRoute(raw?.route ?? (raw?.probe?.surface && raw.probe.surface !== 'api' ? raw.probe.location : undefined));
  const level = EVIDENCE_LEVELS[levelIx(raw?.level ?? raw?.evidenceLevel)];
  const key = sig || `${rawFamily ?? '?'}@${route ?? '-'}`;
  return {key, source: String(raw?.source ?? source), rawFamily, family, route, signature: sig, level, ...(signalKind ? {signalKind} : {})};
}

/** Findings out of any supported run document. */
export function extractFindings(doc: any, source = 'file'): Finding[] {
  if (Array.isArray(doc)) return doc.flatMap(x => (x && typeof x === 'object' && !('findings' in x) && !('assertions' in x) ? [normalizeFinding(x, source)] : extractFindings(x, source)));
  if (!doc || typeof doc !== 'object') return [];
  const out: Finding[] = [];
  if (Array.isArray(doc.findings)) out.push(...doc.findings.map((f: any) => normalizeFinding(f, doc.scenarioId ? `scenario:${doc.scenarioId}` : source)));
  if (Array.isArray(doc.assertions)) out.push(...doc.assertions.filter((a: any) => a?.status === 'failed').map((a: any) => normalizeFinding(a, source)));
  return out;
}

/** Same signature counts once; the highest level wins (ties: the first seen). */
export function dedupe(findings: readonly Finding[]): Finding[] {
  const by = new Map<string, Finding>();
  for (const f of findings) {
    const prev = by.get(f.key);
    if (!prev || levelIx(f.level) > levelIx(prev.level)) by.set(f.key, f);
  }
  return [...by.values()];
}

function plantCandidates(f: Finding, plants: readonly BenchPlant[]): BenchPlant[] {
  const same = plants.filter(p => FAMILY_ALIASES[p.family] === f.family);
  if (f.route) return same.filter(p => routeMatches(p.route, f.route)).sort((a, b) => a.id.localeCompare(b.id));
  // No route: only a unique plant after the signal-kind tie-break.
  const bySignal = f.signalKind ? same.filter(p => p.signal?.kind === f.signalKind) : same;
  return bySignal.length === 1 ? bySignal : [];
}

/** Match one (already level-filtered) finding. `scored`: plants that count for recall; `known`: every known plant. */
export function matchFinding(f: Finding, scored: readonly BenchPlant[], known: readonly BenchPlant[], decoys: readonly BenchDecoy[]): Matched {
  if (!f.family) return {...f, outcome: 'unmapped'};
  const hit = plantCandidates(f, scored)[0];
  if (hit) return {...f, outcome: 'plant', plantId: hit.id};
  const other = plantCandidates(f, known)[0];
  if (other) return {...f, outcome: 'other-plant', plantId: other.id};
  // An `any`-route decoy cannot be told apart by route: such a finding stays `unmatched` (a false alarm either way).
  const decoy = [...decoys].sort((a, b) => a.id.localeCompare(b.id)).find(d => patternOf(d.route) !== 'any' && routeMatches(d.route, f.route));
  return decoy ? {...f, outcome: 'decoy', decoyId: decoy.id} : {...f, outcome: 'unmatched'};
}

export type ScoreInput = {open: GroundTruthSet; heldOut?: GroundTruthSet; findings: readonly Finding[]; suite?: SuiteSelect; minLevel?: Level};
export type FamilyScore = {family: string; plants: number; found: number; recall: number | null; foundIds: string[]};
export type ScoreResult = {
  matcherVersion: number; suite: SuiteSelect; set: 'open' | 'held-out'; minLevel: Level;
  plants: number; found: number; recall: number | null; perFamily: FamilyScore[];
  scoredFindings: number; truePositives: number; falseAlarms: number; decoyHits: number; unmatched: number; unmapped: number; belowLevel: number;
  precision: number | null; foundIds: string[]; missedIds: string[]; decoyIds: string[];
  findings: Matched[];
};

const r4 = (x: number) => Number(x.toFixed(4));
const inSuite = (suite: SuiteSelect) => (p: BenchPlant) => suite === 'CD' || (suite === 'D' ? p.crossDevice === true : p.crossDevice !== true);

/** Score findings against one plant set (open by default; the held-out set when given). Pure. */
export function scoreSuiteCD(input: ScoreInput): ScoreResult {
  const suite = input.suite ?? 'CD';
  const minLevel = input.minLevel ?? 'E2';
  const scoredSet = (input.heldOut ?? input.open).plants.filter(inSuite(suite));
  const known = [...input.open.plants, ...(input.heldOut?.plants ?? [])];
  const decoys = [...(input.open.decoys ?? []), ...(input.heldOut?.decoys ?? [])];
  const all = dedupe(input.findings);
  const matched: Matched[] = all.map(f => (levelIx(f.level) < levelIx(minLevel) ? {...f, outcome: 'below-level' as const} : matchFinding(f, scoredSet, known, decoys)));
  const scored = matched.filter(m => m.outcome !== 'below-level');
  const tp = scored.filter(m => m.outcome === 'plant' || m.outcome === 'other-plant');
  const found = new Set(scored.filter(m => m.outcome === 'plant').map(m => m.plantId!));
  const perFamily: FamilyScore[] = FAMILIES.map(family => {
    const ps = scoredSet.filter(p => FAMILY_ALIASES[p.family] === family);
    const ids = ps.filter(p => found.has(p.id)).map(p => p.id).sort();
    return {family, plants: ps.length, found: ids.length, recall: ps.length ? r4(ids.length / ps.length) : null, foundIds: ids};
  }).filter(f => f.plants > 0);
  const count = (o: Outcome) => matched.filter(m => m.outcome === o).length;
  return {
    matcherVersion: MATCHER_VERSION, suite, set: input.heldOut ? 'held-out' : 'open', minLevel,
    plants: scoredSet.length, found: found.size, recall: scoredSet.length ? r4(found.size / scoredSet.length) : null, perFamily,
    scoredFindings: scored.length, truePositives: tp.length, falseAlarms: scored.length - tp.length,
    decoyHits: count('decoy'), unmatched: count('unmatched'), unmapped: count('unmapped'), belowLevel: count('below-level'),
    precision: scored.length ? r4(tp.length / scored.length) : null,
    foundIds: [...found].sort(), missedIds: scoredSet.map(p => p.id).filter(id => !found.has(id)).sort(),
    decoyIds: [...new Set(matched.filter(m => m.outcome === 'decoy').map(m => m.decoyId!))].sort(),
    findings: matched,
  };
}

/** Markdown summary; held-out results list ids and families only, never a plant's text. */
export function renderMarkdown(r: ScoreResult, meta: {groundTruthSha256?: string; heldOutSha256?: string; inputs?: string[]} = {}): string {
  const pct = (x: number | null) => (x === null ? '—' : `${(x * 100).toFixed(1)}%`);
  return [
    `# ta-bench Suite ${r.suite === 'CD' ? 'C + D' : r.suite} score (${r.set} set, frozen matcher v${r.matcherVersion})`,
    '',
    `Minimum level ${r.minLevel}. ${meta.groundTruthSha256 ? `Open ground truth sha256 \`${meta.groundTruthSha256.slice(0, 12)}…\`. ` : ''}${meta.heldOutSha256 ? `Held-out sha256 \`${meta.heldOutSha256.slice(0, 12)}…\`. ` : ''}`,
    '',
    '| Metric | Value |', '|---|---|',
    `| Recall | ${pct(r.recall)} (${r.found}/${r.plants}) |`,
    `| Precision (decoys = false alarms) | ${pct(r.precision)} (${r.truePositives}/${r.scoredFindings}) |`,
    `| False alarms | ${r.falseAlarms} (decoys ${r.decoyHits}, unmatched ${r.unmatched}, unmapped family ${r.unmapped}) |`,
    `| Below ${r.minLevel} (not scored) | ${r.belowLevel} |`,
    '',
    '| Family | Found / plants | Recall | Found |', '|---|---|---|---|',
    ...r.perFamily.map(f => `| ${f.family} | ${f.found}/${f.plants} | ${pct(f.recall)} | ${f.foundIds.join(', ') || '—'} |`),
    '',
    `Missed: ${r.missedIds.join(', ') || 'none'}. Decoys hit: ${r.decoyIds.join(', ') || 'none'}.`,
    ...(meta.inputs?.length ? ['', `Inputs: ${meta.inputs.map(i => `\`${i}\``).join(', ')}`] : []),
    '',
  ].join('\n');
}

// ---- CLI ------------------------------------------------------------------------------------------------------------

const here = fileURLToPath(import.meta.url);
const repo = path.resolve(path.dirname(here), '../..');
const sha256 = (file: string) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** The pins the CLI enforces: this file, the open ground truth, and (only when asked) the held-out file. */
export function verifyPins(opts: {heldOutPath?: string; root?: string} = {}): {ok: true; open: string; matcher: string; heldOut?: string} | {ok: false; reason: string} {
  const root = opts.root ?? repo;
  const m = JSON.parse(fs.readFileSync(path.join(root, 'scripts/ta-bench/manifest.json'), 'utf8')).suites;
  const self = sha256(path.join(root, 'scripts/ta-bench/suite-cd.ts'));
  for (const s of ['C', 'D']) if (m[s]?.matcher?.sha256 !== self) return {ok: false, reason: `matcher sha256 ${self.slice(0, 12)} is not the Suite ${s} pin: the frozen matcher was edited (record a new version and pin)`};
  const open = sha256(path.join(root, m.C.groundTruth));
  if (open !== m.C.groundTruthSha256 || open !== m.D.groundTruthSha256) return {ok: false, reason: 'open ground truth does not match its manifest pin'};
  if (!opts.heldOutPath) return {ok: true, open, matcher: self};
  const held = sha256(opts.heldOutPath);
  if (held !== m.C.heldOut.groundTruthSha256 || held !== m.D.heldOut.groundTruthSha256) return {ok: false, reason: `held-out file sha256 ${held.slice(0, 12)} is not the pin recorded before scoring`};
  return {ok: true, open, matcher: self, heldOut: held};
}

export async function main(argv: string[]): Promise<number> {
  const args = (name: string) => argv.flatMap((a, i) => (a === `--${name}` && argv[i + 1] ? [argv[i + 1]] : []));
  const one = (name: string, d?: string) => args(name).at(-1) ?? d;
  const suite = (one('suite', 'CD')!.toUpperCase()) as SuiteSelect;
  const minLevel = (one('min-level', 'E2')!.toUpperCase()) as Level;
  if (!['C', 'D', 'CD'].includes(suite) || !EVIDENCE_LEVELS.includes(minLevel)) { console.error('usage: --suite C|D|CD --min-level E0..E5'); return 2; }
  const heldOutPath = one('heldout');
  const lock = one('lock', path.join(repo, '.state/ta-bench/heldout-scored.json'))!;
  if (heldOutPath && fs.existsSync(lock)) { console.error(`REFUSED: the held-out set was already scored (${lock}); it is scored once (plan Appendix G)`); return 3; }
  const pins = verifyPins({heldOutPath});
  if (!pins.ok) { console.error(`REFUSED: ${pins.reason}`); return 3; }
  const manifest = JSON.parse(fs.readFileSync(path.join(repo, 'scripts/ta-bench/manifest.json'), 'utf8')).suites;
  const open = JSON.parse(fs.readFileSync(path.join(repo, manifest.C.groundTruth), 'utf8')) as GroundTruthSet;
  const heldOut = heldOutPath ? JSON.parse(fs.readFileSync(heldOutPath, 'utf8')) as GroundTruthSet : undefined;
  const inputs = args('findings');
  const findings = inputs.flatMap(f => extractFindings(JSON.parse(fs.readFileSync(f, 'utf8')), path.basename(f)));
  const r = scoreSuiteCD({open, heldOut, findings, suite, minLevel});
  const out = one('out', path.join(repo, '.state/reports/fleet/W10/suite-cd', new Date().toISOString().replace(/[:.]/g, '-')))!;
  fs.mkdirSync(out, {recursive: true});
  const meta = {groundTruthSha256: pins.open, heldOutSha256: pins.heldOut, inputs: inputs.map(i => path.relative(repo, path.resolve(i)))};
  fs.writeFileSync(path.join(out, 'suite-cd-score.json'), JSON.stringify({...r, matcherSha256: pins.matcher, ...meta}, null, 2) + '\n');
  fs.writeFileSync(path.join(out, 'suite-cd-score.md'), renderMarkdown(r, meta));
  if (heldOutPath) {
    fs.mkdirSync(path.dirname(lock), {recursive: true});
    fs.writeFileSync(lock, JSON.stringify({scoredAt: new Date().toISOString(), heldOutSha256: pins.heldOut, matcherSha256: pins.matcher, out}, null, 2) + '\n', {flag: 'wx'});
  }
  console.log(renderMarkdown(r, meta));
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === here) process.exitCode = await main(process.argv.slice(2));
