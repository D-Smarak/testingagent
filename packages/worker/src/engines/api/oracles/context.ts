import type {Http, Session} from './client.ts';
import type {Finding, Outcome, Severity, Verdict} from './matching.ts';

/** Shared state for one oracle run. */
export type Ctx = {
  http: Http;
  s: Record<'user1' | 'user2' | 'host1' | 'host2' | 'seller1' | 'seller2', Session>;
  findings: Finding[];
  outcomes: Outcome[];
  /** Objects created by the run; `cleanup()` deletes them in reverse order. */
  cleanups: Array<{label: string; run: () => Promise<unknown>}>;
  log: (line: string) => void;
  /** Per-oracle run switches. */
  opts: {overspend: boolean; /** Optional: give `deficit` Rupins back to an account (no API path exists on staging). */ restoreRupins?: (username: string, deficit: number) => Promise<void>};
  /** Facts the owner must act on (e.g. a wallet that could not be restored); surfaced in the report and job summary. */
  notes: string[];
};

export type Check = {
  oracle: Finding['oracle'];
  location: string;
  actor: string;
  defectClass: string;
  verdict: Verdict;
  severity?: Severity;
  title?: string;
  evidence?: string[];
  confidence?: Finding['confidence'];
  note?: string;
};

/** Record one probe outcome; a failing verdict also becomes a finding. */
export function record(ctx: Ctx, c: Check) {
  ctx.outcomes.push({oracle: c.oracle, location: c.location, actor: c.actor, defectClass: c.defectClass, verdict: c.verdict, note: c.note});
  if (c.verdict !== 'fail') return;
  // The same defect found twice (e.g. one handler reached through two roles) is kept once per location + actor.
  if (ctx.findings.some(f => f.location === c.location && f.actor === c.actor && f.defectClass === c.defectClass)) return;
  ctx.findings.push({
    oracle: c.oracle, location: c.location, actor: c.actor, defectClass: c.defectClass,
    severity: c.severity ?? 'P2', title: c.title ?? `${c.defectClass} at ${c.location} (${c.actor})`,
    evidence: c.evidence ?? [], confidence: c.confidence ?? 'medium',
  });
}

export async function cleanup(ctx: Ctx) {
  for (const c of ctx.cleanups.reverse()) {
    try { await c.run(); } catch (e: any) { ctx.log(`cleanup ${c.label} failed: ${String(e?.message ?? e).slice(0, 120)}`); }
  }
  ctx.cleanups.length = 0;
}
