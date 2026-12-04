import type {Finding} from './matching.ts';

export type RunResult = {
  started: string; finished: string; base: string; requests: number; errors: string[];
  findings: Finding[]; notes?: string[]; refused?: string[]; outcomes: Record<string, {pass: number; fail: number; inconclusive: number}>;
};

const SEV = {P0: 0, P1: 1, P2: 2, P3: 3} as const;

/** Markdown report. Everything in `findings` is already redacted by the HTTP client; no account data is added here. */
export function render(r: RunResult): string {
  const lines = [
    '# W11 Y2.2 oracle run', '',
    `Server: ${r.base} | started ${r.started} | finished ${r.finished} | ${r.requests} requests`, '',
    '## Probe outcomes', '', '| oracle / defect class | pass | fail | inconclusive |', '|---|---:|---:|---:|',
    ...Object.entries(r.outcomes).sort().map(([k, v]) => `| ${k} | ${v.pass} | ${v.fail} | ${v.inconclusive} |`), '',
    `## Findings (${r.findings.length})`, '',
  ];
  const sorted = [...r.findings].sort((a, b) => SEV[a.severity] - SEV[b.severity] || a.location.localeCompare(b.location));
  if (!sorted.length) lines.push('None.', '');
  for (const f of sorted) {
    lines.push(`### [${f.severity}] ${f.title}`, '', `- oracle: ${f.oracle}; defect class: ${f.defectClass}; confidence: ${f.confidence}`, `- where: ${f.location}; actor: ${f.actor}`, '- evidence:', ...f.evidence.map(e => `  - ${e}`), '');
  }
  if (r.notes?.length) lines.push('## Needs the owner', '', ...r.notes.map(e => `- ${e}`), '');
  if (r.refused?.length) lines.push('## Calls refused by the request guard', '', ...[...new Set(r.refused)].slice(0, 40).map(e => `- ${e}`), '');
  if (r.errors.length) lines.push('## Oracle errors', '', ...r.errors.map(e => `- ${e}`), '');
  return lines.join('\n');
}
