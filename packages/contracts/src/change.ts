import {normalizeSignature, type Assertion} from './incident.ts';
import {countsFor, findTestType} from './test-types.ts';

/**
 * Testing a change: which parts of the app its files belong to, and which findings are new. New means: found on the
 * changed version twice and not on the version before it, also asked twice. This file is pure; the coordinator runs the
 * jobs that `nextComparisonJobs` asks for and stores what `compareVersions` says.
 */

/** Folder and file words that say nothing about the part of the app. */
const GENERIC = new Set(('src app apps lib libs package packages module modules domain domains feature features component components page pages view views screen screens '
  + 'service services router routers route routes controller controllers handler handlers schema schemas model models crud util utils helper helpers hook hooks '
  + 'type types index main api server client web frontend backend common shared core public static assets style styles css test tests spec new edit list detail details form table '
  + 'config settings template templates layout contract integration integrations worker workers task tasks job jobs script scripts doc docs json openapi').split(' '));
const singular = (w: string) => w.length > 4 && w.endsWith('ies') ? w.slice(0, -3) + 'y' : w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w;
const words = (text: string) => text.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length > 2 && !GENERIC.has(w)).map(singular);
/** The words of a file that can name a part of the app: `src/features/vendor/OrderItems.tsx` gives vendor, order, item. */
export const areaWords = (file: string) => [...new Set(words(file.replace(/\.[a-z0-9.]+$/i, '')))];

export type AreaTarget = {id: string; routeSeeds?: string[]};
export type FileArea = {file: string; words: string[]; /** Web targets that carry these words; empty: shared code or an unknown part. */ targets: string[]};
/** The web targets a file belongs to: those whose id or addresses carry the most of its words. */
export function fileAreas(files: string[], targets: AreaTarget[]): FileArea[] {
  const known = targets.map(t => ({id: t.id, words: new Set([t.id, ...(t.routeSeeds ?? [])].flatMap(words))}));
  return files.map(file => {
    const own = areaWords(file);
    const score = known.map(t => own.filter(w => t.words.has(w)).length), best = Math.max(0, ...score);
    return {file, words: own.filter(w => known.some(t => t.words.has(w))), targets: best ? known.filter((_, i) => score[i] === best).map(t => t.id) : []};
  });
}

export type Side = 'head' | 'base';
/** One job of a comparison. `pair` is the plan position of the first job on the changed version. */
export type ComparedJob = {pair: number; testType: string; targetId: string | null; side: Side; round: number; jobId: string | null; /** The job ended by itself. */ ended: boolean; truncated: boolean; assertions: Assertion[]};
export type Verdict = 'new' | 'old' | 'unsteady' | 'unclear';
export type ComparedFinding = {
  verdict: Verdict; testType: string; targetId: string | null; title: string; location: string; defectClass: string; severity: string | null;
  /** Times found and asked, on the changed version and on the one before. */
  head: [found: number, asked: number]; base: [found: number, asked: number];
  why: string; jobId: string | null;
};
export type Comparison = {findings: ComparedFinding[]; counts: Record<Verdict, number>};

const ROUNDS = 2;
/** These look at a different part of the app each time, so "not found before" can also mean "not visited before". */
const WANDERS = new Set(['exploratory', 'api-fuzz']);
const SEP = '\u001f';
const checkOf = (a: Assertion) => [a.probe.surface, a.probe.location, a.probe.deviceProfile, a.probe.defectClass].join(SEP);
const findingOf = (a: Assertion) => checkOf(a) + SEP + normalizeSignature(a.signature || a.probe.defectClass);
const counted = (j: ComparedJob, status: Assertion['status']) => {
  const runner = findTestType(j.testType)?.runner;
  return j.assertions.filter(a => a.status === status && (!runner || countsFor(runner, a.probe.defectClass)));
};
const complete = (j: ComparedJob) => j.ended && !j.truncated;

function judge(jobs: ComparedJob[]): ComparedFinding[] {
  const head = jobs.filter(j => j.side === 'head'), base = jobs.filter(j => j.side === 'base');
  const found = new Map<string, {a: Assertion; jobId: string | null}>();
  for (const j of head) for (const a of counted(j, 'failed')) if (!found.has(findingOf(a))) found.set(findingOf(a), {a, jobId: j.jobId});
  return [...found].map(([key, {a, jobId}]) => {
    const check = checkOf(a), has = (j: ComparedJob) => counted(j, 'failed').some(x => findingOf(x) === key);
    /** A job answers "not there" only when it ended and this check was not left open. */
    const asked = (js: ComparedJob[]) => js.filter(j => has(j) || (complete(j) && !counted(j, 'blocked').some(x => checkOf(x) === check)));
    const h: [number, number] = [head.filter(has).length, asked(head).length], b: [number, number] = [base.filter(has).length, asked(base).length];
    // The same check failed before with a message that is gone now: perhaps the old bug in other words. When all its old
    // messages are still there, this one came on top.
    const reworded = base.some(j => counted(j, 'failed').some(x => checkOf(x) === check && !found.has(findingOf(x))));
    const checkedBefore = base.some(j => counted(j, 'passed').some(x => checkOf(x) === check));
    const [verdict, why]: [Verdict, string] = b[0] ? ['old', 'The version before the change has it too']
      : reworded ? ['unclear', 'The same check also fails on the version before, but with another message']
      : !b[1] ? ['unclear', 'The version before gave no answer for this check']
      : h[1] >= ROUNDS && h[0] < h[1] ? ['unsteady', `Found ${h[0]} of ${h[1]} times on the changed version`]
      : h[0] < ROUNDS || b[1] < ROUNDS ? ['unclear', 'Not confirmed: the second try gave no answer']
      : WANDERS.has(jobs[0].testType) && !checkedBefore ? ['unclear', 'This test looks at other places each time and did not check this place on the version before']
      : ['new', checkedBefore ? 'The same check passes on the version before the change' : 'Not on the version before; that version has no result for this place, so the place itself may be new'];
    return {verdict, testType: jobs[0].testType, targetId: jobs[0].targetId, title: a.title ?? a.signature?.slice(0, 200) ?? a.probe.defectClass, location: a.probe.location,
      defectClass: a.probe.defectClass, severity: a.severity ?? null, head: h, base: b, why, jobId};
  });
}
const pairs = (jobs: ComparedJob[]) => [...new Set(jobs.map(j => j.pair))].map(pair => jobs.filter(j => j.pair === pair));
const ORDER: Verdict[] = ['new', 'unclear', 'unsteady', 'old'];
export function compareVersions(jobs: ComparedJob[]): Comparison {
  // The same finding on a phone and on a desktop is one finding for the reader.
  const one = new Map<string, ComparedFinding>();
  for (const f of pairs(jobs).flatMap(judge)) {
    const key = [f.verdict, f.testType, f.targetId, f.location, f.defectClass, f.title].join(SEP);
    if (!one.has(key)) one.set(key, f);
  }
  const findings = [...one.values()].sort((a, b) => ORDER.indexOf(a.verdict) - ORDER.indexOf(b.verdict));
  return {findings, counts: Object.fromEntries(ORDER.map(v => [v, findings.filter(f => f.verdict === v).length])) as Record<Verdict, number>};
}

/**
 * The jobs a comparison still needs. Only tests with findings run on the version before. When it lacks one of them, both
 * versions are asked once more, so that a finding that comes and goes is not blamed on the change. All jobs of one
 * version come together, because switching the version can take minutes.
 */
export function nextComparisonJobs(jobs: ComparedJob[]): {pair: number; side: Side; round: number}[] {
  const need: {pair: number; side: Side; round: number}[] = [];
  for (const group of pairs(jobs)) {
    const has = (side: Side, round: number) => group.some(j => j.side === side && j.round === round);
    const findings = judge(group), {pair} = group[0];
    if (!findings.length) continue;
    if (!has('base', 1)) need.push({pair, side: 'base', round: 1});
    else if (findings.some(f => !f.base[0] && f.base[1]))
      for (const side of ['base', 'head'] as const) if (!has(side, 2)) need.push({pair, side, round: 2});
  }
  // The base round 2 goes first: the app is still on that version.
  return need.sort((a, b) => a.side.localeCompare(b.side) || a.round - b.round || a.pair - b.pair);
}
