/**
 * M7 pre-LLM context compaction. Deterministic, no model calls. Two rules guard correctness:
 *  1. Log compaction only ever *drops* lines: every kept line is a verbatim original, so a quote that grounds against the
 *     compact view also grounds against the full lines (grounding always checks the full, uncompacted lines).
 *  2. Candidate compaction only changes what the model *sees*; chosen action ids are still validated against the full set.
 */

/** Normalize volatile parts of a log line (timestamps, ids, numbers) so repeated frames share one key. */
export function logFrameKey(line: string): string {
  return String(line)
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g, '<ts>')
    .replace(/\[\d{2}\/\w{3}\/\d{4}:\d{2}:\d{2}:\d{2}[^\]]*\]/g, '<ts>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>')
    .replace(/\b0x[0-9a-f]+\b|\b[0-9a-f]{12,}\b/gi, '<hex>')
    .replace(/\d+(?:\.\d+)?/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim();
}

export type LogCompaction = {lines: string[]; originalLines: number; keptLines: number; collapsedRuns: number; droppedRepeats: number};

/**
 * Collapse consecutive runs of the same frame into the first verbatim line plus a marker, and cap non-consecutive
 * repeats of one frame at `maxRepeats` verbatim occurrences. Marker lines start with `[testingagent:` and are never
 * valid log quotes.
 */
export function compactLogLines(lines: string[], opts: {maxRepeats?: number} = {}): LogCompaction {
  const maxRepeats = opts.maxRepeats ?? 3;
  const out: string[] = [];
  const seen = new Map<string, number>();
  let collapsedRuns = 0, droppedRepeats = 0;
  for (let i = 0; i < lines.length;) {
    const key = logFrameKey(lines[i]);
    let j = i + 1;
    while (j < lines.length && logFrameKey(lines[j]) === key) j++;
    const run = j - i;
    const count = (seen.get(key) ?? 0) + 1;
    seen.set(key, count);
    if (count <= maxRepeats) {
      out.push(lines[i]);
      if (run > 1) {
        out.push(`[testingagent: previous line repeated ${run - 1} more time(s) with only timestamps/ids/numbers changing]`);
        collapsedRuns++;
      }
    } else droppedRepeats += run;
    i = j;
  }
  if (droppedRepeats) out.push(`[testingagent: ${droppedRepeats} further repeat(s) of already-shown frames omitted]`);
  return {lines: out, originalLines: lines.length, keptLines: out.filter(l => !l.startsWith('[testingagent:')).length, collapsedRuns, droppedRepeats};
}

type CandidateLike = {id: string; kind: string; label: string; hint?: string; controlKey: string; center: [number, number]};
type TraceLike = {fromState: string; changed: boolean; action: {kind: string; label?: string; actionId?: string}};

export type CandidateCompaction<T> = {kept: T[]; offscreen: number; knownInert: number; duplicates: number; original: number};

/**
 * Drop off-viewport controls, controls already tried on this state with no UI change, and duplicate labels
 * (one representative per kind+label+hint, with a count). Text fields are never dropped as duplicates or inert,
 * because filling a field is often the prerequisite that changes a later tap's outcome.
 */
export function compactCandidates<T extends CandidateLike>(actions: T[], opts: {stateId: string; trace: TraceLike[]; screenHeight?: number; screenWidth?: number}): CandidateCompaction<T> & {repeatCounts: Map<string, number>} {
  const h = opts.screenHeight ?? 0;
  const w = opts.screenWidth ?? 0;
  const inertLabels = new Set(opts.trace.filter(t => t.fromState === opts.stateId && !t.changed && (t.action.kind === 'tap' || t.action.kind === 'double-tap' || t.action.kind === 'long-press'))
    .map(t => t.action.actionId ?? `label:${t.action.label}`));
  const kept: T[] = [];
  const firstByKey = new Map<string, T>();
  const repeatCounts = new Map<string, number>();
  let offscreen = 0, knownInert = 0, duplicates = 0;
  for (const a of actions) {
    const isText = a.kind === 'textField';
    if ((h > 0 && (a.center[1] < 0 || a.center[1] > h)) || (w > 0 && (a.center[0] < 0 || a.center[0] > w))) {
      offscreen++;
      continue;
    }
    if (!isText && (inertLabels.has(a.id) || inertLabels.has(`label:${a.label}`))) {
      knownInert++;
      continue;
    }
    const key = `${a.kind}|${a.label.trim().toLowerCase()}|${(a.hint ?? '').trim().toLowerCase()}`;
    const first = firstByKey.get(key);
    if (!isText && a.label.trim() && first) {
      duplicates++;
      repeatCounts.set(first.id, (repeatCounts.get(first.id) ?? 1) + 1);
      continue;
    }
    firstByKey.set(key, a);
    kept.push(a);
  }
  return {kept, offscreen, knownInert, duplicates, original: actions.length, repeatCounts};
}
