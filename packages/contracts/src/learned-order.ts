import {ENGINE_POLICY} from './engines.ts';
import {fileAreas, type AreaTarget} from './change.ts';
import {affectedTestTypes, targetKindOf, type EstimatedTest} from './test-plan.ts';
import {findTestType} from './test-types.ts';

/**
 * Which test to run next, learned from the jobs of the project: what brought news before, what never ran, what a change
 * touches, what it costs, and how often its findings were dismissed. Pure and without chance: the same history gives the
 * same order, and every place in it has a reason. `scripts/ta-bench/learned-order.ts` measures it against the fixed order.
 */
export type PastJob = {testType: string; targetId: string | null; findings: {id: string; dismissed: boolean}[]};
export type LearnOptions = {
  /** Time for the whole run. What does not fit is listed as skipped. */
  minutes?: number;
  /** Changed files; `targets` tells which part of the app they belong to. */
  files?: string[]; targets?: ({kind: string} & AreaTarget)[];
};

/** An older run counts this much less than the one after it. */
const FADE = 0.8;
/** How many runs of its own a type needs to weigh as much as what is known about its group, and a target as its type. */
const TRUST = 2;
/** News per run that is assumed when nothing is known at all. */
const FIRST_GUESS = 0.3;
const CURIOSITY = 0.1;
const CHANGED = 3;
/** New defects gather in what nobody looks at: a test that was left out for five rounds is worth five times as much, up to this many. */
const LONGEST_WAIT = 10;
/** Starting a job and reading its result costs time too, and so does each false alarm. */
const SECONDS_PER_TEST = 60, SECONDS_PER_FALSE_ALARM = 120;

type Tally = {n: number; news: number; dismissed: number; runs: number; useful: number; falseAlarms: number; round: number};
const empty = (): Tally => ({n: 0, news: 0, dismissed: 0, runs: 0, useful: 0, falseAlarms: 0, round: 0});
const sum = (tallies: Iterable<Tally>) => { const s = empty(); for (const t of tallies) for (const k of Object.keys(s) as (keyof Tally)[]) s[k] += t[k]; return s; };
const armOf = (testType: string, targetId: string | null) => {
  const runner = findTestType(testType)?.runner;
  return JSON.stringify([testType, runner && targetKindOf(runner.engine) === 'project' ? null : targetId]);
};

/**
 * What each type on each target brought, from its jobs, oldest first. A finding is news when no test saw it since the
 * run before of the same test: a known open bug is no news again, one that came back is. Many findings in one job
 * often have one cause, so they count less and less. A round ends when a test comes that already ran in it.
 */
export function learn(jobs: PastJob[]): {arms: Map<string, Tally>; rounds: number} {
  const arms = new Map<string, Tally>(), lastRun = new Map<string, number>(), lastSeen = new Map<string, number>();
  let rounds = jobs.length ? 1 : 0;
  jobs.forEach((job, at) => {
    const key = armOf(job.testType, job.targetId), t = arms.get(key) ?? empty(), before = lastRun.get(key) ?? -1;
    arms.set(key, t);
    if (t.round === rounds) rounds++;
    t.round = rounds;
    const news = job.findings.filter(f => !f.dismissed && (lastSeen.get(f.id) === undefined || lastSeen.get(f.id)! < before)).length;
    const dismissed = job.findings.filter(f => f.dismissed).length;
    t.n = t.n * FADE + 1;
    t.news = t.news * FADE + Math.log2(1 + news);
    t.dismissed = t.dismissed * FADE + Math.log2(1 + dismissed);
    t.runs++;
    t.useful += news;
    t.falseAlarms += dismissed;
    lastRun.set(key, at);
    for (const f of job.findings) lastSeen.set(f.id, at);
  });
  return {arms, rounds};
}

/** What can disturb the app stays last. */
const disturbs = (i: EstimatedTest) => findTestType(i.testType)?.group === 'performance' || (!!i.engine && ENGINE_POLICY[i.engine] === 'destructive');

export function inLearnedOrder(items: EstimatedTest[], jobs: PastJob[], {minutes, files = [], targets = []}: LearnOptions = {}): EstimatedTest[] {
  const {arms, rounds} = learn(jobs), byType = new Map<string, Tally[]>(), byGroup = new Map<string, Tally[]>();
  for (const [key, t] of arms) {
    const [testType] = JSON.parse(key) as [string], group = findTestType(testType)?.group ?? '';
    byType.set(testType, [...byType.get(testType) ?? [], t]);
    byGroup.set(group, [...byGroup.get(group) ?? [], t]);
  }
  /** The mean of what was seen, pulled towards what is known about its bigger family. */
  const mean = (t: Tally, what: 'news' | 'dismissed', family: number) => (t[what] + TRUST * family) / (t.n + TRUST);
  const affected = affectedTestTypes(files), web = targets.filter(t => t.kind === 'web');

  const scored = items.filter(i => i.action === 'run').map((item, position) => {
    const own = arms.get(armOf(item.testType, item.targetId)) ?? empty();
    const expect = (what: 'news' | 'dismissed', guess: number) =>
      [sum(arms.values()), sum(byGroup.get(findTestType(item.testType)?.group ?? '') ?? []), sum(byType.get(item.testType) ?? []), own].reduce((family, t) => mean(t, what, family), guess);
    const hit = affected.get(item.testType), near = hit ? fileAreas(hit.files, web) : [];
    // One shared file can touch every page.
    const changed = !!hit && (!web.some(t => t.id === item.targetId) || near.some(a => !a.targets.length || a.targets.includes(item.targetId!)));
    const waited = Math.min(LONGEST_WAIT, Math.max(1, rounds + 1 - own.round));
    const value = (expect('news', FIRST_GUESS) * waited + CURIOSITY * Math.sqrt(Math.log(1 + rounds) / (1 + own.runs))) * (changed ? CHANGED : 1);
    const reason = [
      own.runs ? `${own.useful} new finding(s) in ${own.runs} run(s)` : 'Never ran here',
      ...(own.falseAlarms ? [`${own.falseAlarms} finding(s) were dismissed`] : []), ...(waited > 1 && own.runs ? ['not run lately'] : []), ...(changed ? [hit!.reason] : []),
    ].join('; ');
    return {item: {...item, reason}, position, worth: value / (SECONDS_PER_TEST + item.seconds + SECONDS_PER_FALSE_ALARM * expect('dismissed', 0))};
  });
  const byWorth = scored.sort((a, b) => b.worth - a.worth || a.position - b.position);
  // One smoke test comes first, because the rest means little when the app does not answer.
  const gate = byWorth.find(s => s.item.testType === 'smoke');

  let left = minutes === undefined ? Infinity : minutes * 60;
  const chosen: typeof byWorth = [], late: EstimatedTest[] = [];
  // The same type on another target often meets the same cause again: the second counts half, the third a third. Without
  // this an app with many roles would spend a short run on one or two types.
  const times = new Map<string, number>(), now = (s: typeof byWorth[number]) => s.worth / (1 + (times.get(s.item.testType) ?? 0));
  for (const waiting = [...byWorth]; waiting.length;) {
    const s = gate && waiting.includes(gate) ? gate : waiting.reduce((a, b) => now(b) > now(a) ? b : a);
    waiting.splice(waiting.indexOf(s), 1);
    if (s.item.seconds <= left) (chosen.push(s), left -= s.item.seconds, times.set(s.item.testType, (times.get(s.item.testType) ?? 0) + 1));
    else late.push({...s.item, action: 'skip', reason: `Does not fit in ${minutes} minutes any more (needs about ${Math.ceil(s.item.seconds / 60)}). ${s.item.reason}`});
  }
  return [...[...chosen.filter(s => !disturbs(s.item)), ...chosen.filter(s => disturbs(s.item))].map(s => s.item), ...late, ...items.filter(i => i.action === 'skip')];
}
