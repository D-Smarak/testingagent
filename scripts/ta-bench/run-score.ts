import {
  countsFor, findTestType, showsDefect, TEST_TYPES,
  type Assertion, type PlantedDefect, type TestRunItem,
} from '../../packages/contracts/src/index.ts';

export type ReportedFinding = {title: string; location: string};
export type ScoringJob = {status: string; assertions: Assertion[]; truncated?: boolean};
export type ScoringItem = Pick<TestRunItem, 'testType' | 'jobId' | 'side' | 'status'>;

function gaveAnswer(testType: string, job: ScoringJob) {
  const runner = findTestType(testType)?.runner;
  if (!runner || job.truncated || !['passed', 'failed'].includes(job.status)) return false;
  const counted = job.assertions.filter(a => countsFor(runner, a.probe.defectClass));
  return !counted.some(a => a.status === 'blocked') && counted.some(a => a.status === 'passed' || a.status === 'failed');
}

export function scoreRun(
  defects: PlantedDefect[], items: ScoringItem[], jobs: ReadonlyMap<string, ScoringJob>, reported?: ReportedFinding[],
) {
  const ran = new Set<string>();
  const noAnswer = new Set<string>();
  const shown = new Map<string, Set<string>>();
  const failed = [];
  for (const {testType, jobId, side, status} of items) {
    const job = jobId ? jobs.get(jobId) : undefined;
    if (side !== 'base') {
      if (job && job.status !== 'queued') {
        ran.add(testType);
        if (!gaveAnswer(testType, job)) noAnswer.add(testType);
      } else if (jobId || (status !== 'pending' && status !== 'skipped')) {
        noAnswer.add(testType);
      }
    }
    if (!jobId || !job) continue;
    for (const assertion of job.assertions) {
      if (assertion.status !== 'failed') continue;
      const defectIds = side === 'base' ? [] : defects
        .filter(d => d.testType === testType && showsDefect(assertion, d)).map(d => d.id);
      for (const id of defectIds) {
        if (!shown.has(id)) shown.set(id, new Set());
        shown.get(id)!.add(jobId);
      }
      const {title, signature, probe: {location, defectClass}} = assertion;
      failed.push({jobId, testType, location, defectClass, title, signature, defectIds});
    }
  }
  const planted = defects.filter(d => ran.has(d.testType));
  const score = {
    planted,
    shown: planted.filter(d => shown.has(d.id)).map(d => ({id: d.id, jobIds: [...shown.get(d.id)!]})),
    missed: planted.filter(d => !shown.has(d.id) && !noAnswer.has(d.testType)).map(d => d.id),
    undecidedDefects: planted.filter(d => !shown.has(d.id) && noAnswer.has(d.testType)).map(d => d.id),
    typesNotRun: [...new Set([...TEST_TYPES.map(t => t.key), ...defects.map(d => d.testType), ...items.map(i => i.testType)])].filter(t => !ran.has(t)),
    typesWithNoAnswer: [...noAnswer],
  };
  if (!reported) return score;

  const reportedShown = new Set<string>();
  const unmatched: ReportedFinding[] = [];
  const undecided = [];
  for (const entry of reported) {
    const candidates = failed.filter(a => a.location === entry.location && (a.title === entry.title || a.signature === entry.title));
    if (!candidates.length) {
      unmatched.push(entry);
      continue;
    }
    // Identical findings from repeat jobs are one candidate. Keep distinct findings for a human to resolve.
    const distinct = new Set(candidates.map(a => JSON.stringify([a.testType, a.defectClass, a.title, a.signature])));
    const defectIds = new Set(candidates.flatMap(a => a.defectIds));
    if (distinct.size > 1 || defectIds.size > 1) {
      undecided.push({entry, candidates});
    } else {
      for (const id of defectIds) reportedShown.add(id);
    }
  }
  return {...score, reported: {shown: [...reportedShown], unmatched, undecided}};
}
