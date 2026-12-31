import type {BenchRow} from '../../packages/contracts/src/index.ts';

export type BenchScore = {at: string; minutes: number; summary: ReturnType<typeof summarize>; rows: BenchRow[]};

export function summarize(rows: BenchRow[]) {
  const count = (result: BenchRow['result']) => rows.filter(r => r.result === result).length;
  const sum = (of: (r: BenchRow) => unknown[]) => rows.reduce((n, r) => n + of(r).length, 0);
  const found = sum(r => r.found), missed = sum(r => r.missed);
  return {pass: count('pass'), incomplete: count('incomplete'), cannotRun: count('cannot-run'), planted: found + missed, found, missed, falseAlarms: sum(r => r.falseAlarms)};
}

/** What got worse: a defect no longer found, more false alarms, or a type that no longer passes. Types that were not run are left out. */
export function compareWithBaseline(rows: BenchRow[], baseline: Pick<BenchRow, 'key' | 'result' | 'found' | 'falseAlarms'>[]): string[] {
  return rows.flatMap(r => {
    const old = baseline.find(b => b.key === r.key);
    if (!old) return [];
    const lost = old.found.filter(id => !r.found.includes(id));
    return [
      ...(lost.length ? [`${r.key}: no longer finds ${lost.join(', ')}`] : []),
      ...(r.falseAlarms.length > old.falseAlarms.length ? [`${r.key}: ${r.falseAlarms.length} false alarm(s), was ${old.falseAlarms.length}`] : []),
      ...(old.result === 'pass' && r.result !== 'pass' && !lost.length && r.falseAlarms.length <= old.falseAlarms.length ? [`${r.key}: no longer passes (${r.notes.join('; ')})`] : []),
    ];
  });
}
