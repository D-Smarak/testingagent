/**
 * W11 Y2.1: the morning digest of last night's staging runs, for a developer (pure; no I/O).
 *
 * Findings are grouped by root-cause cluster (or by incident when unclustered), split into new (first seen in the
 * window) and repeat, and ranked by evidence, then severity, then the server-side label of Y4.1, then how often they were
 * seen. Each group carries a one-line reproduction recipe and links. TestingAgent's own failures (`testingagent-issue`)
 * get their own section, and touch-target/accessibility findings only a short appendix, never the top.
 * The coordinator (`apps/coordinator/src/services/nightly-digest.ts`) reads the rows and redacts every text field.
 */

import type {DigestFeatures} from './feature-knowledge.ts';

export type DigestSeverity = 'P0' | 'P1' | 'P2' | 'P3';
export type DigestIncident = {
  id: string;
  title: string;
  severity: DigestSeverity | null;
  defectClass: string | null;
  location: string | null;
  classification: string | null;
  /** E0..E5 as 0..5 when ranked by the evidence ladder; null = not ranked. */
  evidenceLevel: number | null;
  rankScore: number | null;
  clusterId: string | null;
  clusterTitle: string | null;
  firstSeenAt: string;
  lastSeenAt: string;
  /** Sightings in the window and distinct runs (jobs) in the window. */
  windowSightings: number;
  windowRuns: number;
  totalSightings: number;
  steps: string[];
  serverSide: {side: string; excerpt: string | null; reason: string | null} | null;
  lastJobId: string | null;
  evidenceArtifactIds: string[];
};

export type DigestRuns = {total: number; passed: number; failed: number; blocked: number; devices: number};
export type DigestModelUse = {model: string; calls: number; inputTokens: number; outputTokens: number};

export type DigestGroup = {
  key: string;
  title: string;
  isNew: boolean;
  severity: DigestSeverity | null;
  evidenceLevel: number | null;
  serverSide: DigestIncident['serverSide'];
  windowSightings: number;
  windowRuns: number;
  locations: string[];
  representative: DigestIncident;
  members: number;
  recipe: string;
};

export type NightlyDigest = {
  schema: 'testingagent.digest.v1';
  generatedAt: string;
  sinceIso: string;
  untilIso: string;
  environments: string[];
  runs: DigestRuns;
  counts: {groups: number; newGroups: number; repeatGroups: number; backend: number; selfIssues: number; noise: number};
  newFindings: DigestGroup[];
  repeatFindings: DigestGroup[];
  selfIssues: DigestGroup[];
  noise: DigestGroup[];
  modelUse: DigestModelUse[];
  /** D-43: 'daily' (the morning digest or one made by hand) or 'run' (one dashboard prompt run, made when it finishes). */
  kind?: 'daily' | 'run';
  promptRun?: {id: string; text: string | null; jobs: number; firstJobId: string | null} | null;
  /** D-43: product feature coverage of the window's runs and the coverage gaps ("not found in the app"); null without a catalogue. */
  features?: DigestFeatures | null;
};

/** Touch-target size, contrast and screen-reader label findings: real, but not what a developer reads first. */
const NOISE = /accessib|a11y|touch[-_ ]?target|tap[-_ ]?target|hit[-_ ]?area|contrast|semantic[s]?[-_ ]?label|unlabell?ed|content[-_ ]?description|small[-_ ]?target/i;
export function isNoiseFinding(i: Pick<DigestIncident, 'defectClass' | 'title'>): boolean {
  return NOISE.test(i.defectClass ?? '') || NOISE.test(i.title ?? '');
}

export const isSelfIssue = (i: Pick<DigestIncident, 'classification'>) => i.classification === 'testingagent-issue';

const SEVERITY_ORDER: Record<string, number> = {P0: 0, P1: 1, P2: 2, P3: 3};
const sideOrder = (s: DigestIncident['serverSide']) => (s?.side === 'backend' ? 0 : s?.side === 'frontend' ? 1 : 2);

/** Rank order: evidence level, severity, server-side backend first, runs seen in, sightings, rank score, most recent. */
export function compareFindings(a: DigestIncident, b: DigestIncident): number {
  return (b.evidenceLevel ?? -1) - (a.evidenceLevel ?? -1) ||
    (SEVERITY_ORDER[a.severity ?? ''] ?? 4) - (SEVERITY_ORDER[b.severity ?? ''] ?? 4) ||
    sideOrder(a.serverSide) - sideOrder(b.serverSide) ||
    b.windowRuns - a.windowRuns || b.windowSightings - a.windowSightings ||
    (b.rankScore ?? 0) - (a.rankScore ?? 0) || Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt) || a.id.localeCompare(b.id);
}

/** One line: the steps joined with arrows, or where to look when no recipe was recorded. */
export function recipeLine(i: Pick<DigestIncident, 'steps' | 'location'>, max = 220): string {
  const steps = i.steps.map(s => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const line = steps.length ? steps.join(' → ') : `Open ${i.location ?? 'the app'} and look for the problem (no recorded steps)`;
  return line.length > max ? line.slice(0, max - 1) + '…' : line;
}

function group(members: DigestIncident[], sinceMs: number): DigestGroup {
  const sorted = [...members].sort(compareFindings);
  const rep = sorted[0];
  const firstSeen = Math.min(...members.map(m => Date.parse(m.firstSeenAt)));
  return {
    key: rep.clusterId ?? rep.id,
    title: rep.clusterTitle ?? rep.title,
    isNew: firstSeen >= sinceMs,
    severity: rep.severity,
    evidenceLevel: members.reduce<number | null>((max, m) => m.evidenceLevel === null ? max : Math.max(max ?? 0, m.evidenceLevel), null),
    serverSide: sorted.find(m => m.serverSide?.side === 'backend')?.serverSide ?? sorted.find(m => m.serverSide?.excerpt)?.serverSide ?? rep.serverSide,
    windowSightings: members.reduce((n, m) => n + m.windowSightings, 0),
    windowRuns: Math.max(...members.map(m => m.windowRuns)),
    locations: [...new Set(members.map(m => m.location).filter((l): l is string => !!l))].slice(0, 5),
    representative: rep,
    members: members.length,
    recipe: recipeLine(sorted.find(m => m.steps.length) ?? rep),
  };
}

function groups(incidents: DigestIncident[], sinceMs: number): DigestGroup[] {
  const byKey = new Map<string, DigestIncident[]>();
  for (const i of incidents) {
    const key = i.clusterId ?? i.id;
    byKey.set(key, [...(byKey.get(key) ?? []), i]);
  }
  // A group ranks by its best evidence, its server-side label and its sightings, not only its representative's.
  const asIncident = (g: DigestGroup): DigestIncident => ({...g.representative, evidenceLevel: g.evidenceLevel, serverSide: g.serverSide,
    windowRuns: g.windowRuns, windowSightings: g.windowSightings});
  return [...byKey.values()].map(m => group(m, sinceMs)).sort((a, b) => compareFindings(asIncident(a), asIncident(b)));
}

export function buildNightlyDigest(input: {generatedAt: string; sinceIso: string; untilIso: string; environments: string[]; runs: DigestRuns;
  incidents: DigestIncident[]; modelUse?: DigestModelUse[]; promptRun?: NightlyDigest['promptRun']; features?: DigestFeatures | null}): NightlyDigest {
  const since = Date.parse(input.sinceIso);
  const self = input.incidents.filter(isSelfIssue);
  const noise = input.incidents.filter(i => !isSelfIssue(i) && isNoiseFinding(i));
  const bugs = input.incidents.filter(i => !isSelfIssue(i) && !isNoiseFinding(i));
  const all = groups(bugs, since);
  const newFindings = all.filter(g => g.isNew), repeatFindings = all.filter(g => !g.isNew);
  const selfIssues = groups(self, since), noiseGroups = groups(noise, since);
  return {
    schema: 'testingagent.digest.v1', generatedAt: input.generatedAt, sinceIso: input.sinceIso, untilIso: input.untilIso,
    environments: input.environments, runs: input.runs,
    counts: {groups: all.length, newGroups: newFindings.length, repeatGroups: repeatFindings.length,
      backend: all.filter(g => g.serverSide?.side === 'backend').length, selfIssues: selfIssues.length, noise: noiseGroups.length},
    newFindings, repeatFindings, selfIssues, noise: noiseGroups, modelUse: input.modelUse ?? [],
    kind: input.promptRun ? 'run' : 'daily', promptRun: input.promptRun ?? null,
    ...(input.features ? {features: input.features} : {}),
  };
}

const SIDE_WORDS: Record<string, string> = {backend: 'server (backend)', frontend: 'app (frontend)', unknown: 'not sure'};
const md = (s: string) => s.replace(/\r?\n/g, ' ').replace(/([\\`*_[\]|<>])/g, '\\$1');

/** Markdown for the developer. `link(kind, id)` builds absolute dashboard/artifact URLs. */
export function renderNightlyDigestMarkdown(d: NightlyDigest, link: (kind: 'bug' | 'run' | 'artifact', id: string) => string, opts: {maxPerSection?: number; maxNoise?: number} = {}): string {
  const max = opts.maxPerSection ?? 25, maxNoise = opts.maxNoise ?? 15;
  const out: string[] = [];
  const day = d.untilIso.slice(0, 10);
  const run = d.kind === 'run' && d.promptRun ? d.promptRun : null;
  const when = run ? 'in this run' : 'last night';
  out.push(run ? `# TestingAgent run digest — ${day}` : `# TestingAgent nightly digest — ${day}`, '');
  if (run) out.push(`Prompt run ${run.firstJobId ? `[${run.id.slice(0, 8)}](${link('run', run.firstJobId)})` : run.id.slice(0, 8)} · ${run.jobs} linked job(s)${run.text ? ` · asked: “${md(run.text)}”` : ''}.`);
  out.push(
    `Window ${d.sinceIso.slice(0, 16).replace('T', ' ')} – ${d.untilIso.slice(0, 16).replace('T', ' ')} UTC · ${d.environments.length ? d.environments.join(', ') : 'all environments'}.`,
    `Runs: ${d.runs.total} (${d.runs.passed} passed, ${d.runs.failed} with findings, ${d.runs.blocked} blocked/interrupted) on ${d.runs.devices} device(s).`,
    `Findings: ${d.counts.newGroups} new and ${d.counts.repeatGroups} repeat group(s); ${d.counts.backend} labelled server-side; ${d.counts.selfIssues} TestingAgent issue(s); ${d.counts.noise} accessibility/touch-target group(s) in the appendix.`, '');
  const entry = (g: DigestGroup, n: number) => {
    const r = g.representative;
    const level = g.evidenceLevel === null ? `seen ${g.windowSightings}× in ${g.windowRuns} run(s)` : `E${g.evidenceLevel}, seen ${g.windowSightings}× in ${g.windowRuns} run(s)`;
    const lines = [`${n}. **${md(g.title)}** — ${g.severity ?? 'P?'} · ${level}${g.members > 1 ? ` · ${g.members} related findings` : ''}`,
      `   - Where: ${g.locations.length ? g.locations.map(l => '`' + l.replace(/`/g, '') + '`').join(', ') : 'unknown screen'}`,
      `   - Reproduce: ${md(g.recipe)}`];
    if (g.serverSide) lines.push(`   - Server side: ${SIDE_WORDS[g.serverSide.side] ?? md(g.serverSide.side)}${g.serverSide.reason ? ` — ${md(g.serverSide.reason)}` : ''}${g.serverSide.excerpt ? `\n     \`${g.serverSide.excerpt.replace(/`/g, "'")}\`` : ''}`);
    else lines.push('   - Server side: not joined yet');
    const evidence = [`[bug](${link('bug', r.id)})`, ...(r.lastJobId ? [`[run](${link('run', r.lastJobId)})`] : []),
      ...r.evidenceArtifactIds.slice(0, 3).map((id, k) => `[evidence ${k + 1}](${link('artifact', id)})`)];
    lines.push(`   - Evidence: ${evidence.join(' · ')}`);
    return lines.join('\n');
  };
  const section = (title: string, items: DigestGroup[], empty: string) => {
    out.push(`## ${title}`, '');
    if (!items.length) out.push(empty, '');
    else {
      items.slice(0, max).forEach((g, i) => out.push(entry(g, i + 1)));
      if (items.length > max) out.push(`…and ${items.length - max} more in the dashboard.`);
      out.push('');
    }
  };
  section('New findings', d.newFindings, `No new findings ${when}.`);
  section('Repeat findings', d.repeatFindings, `No repeat findings ${when}.`);
  section("TestingAgent's own issues", d.selfIssues, 'None: no run failed because of TestingAgent itself.');
  if (d.features) {
    const f = d.features;
    out.push('## Feature coverage', '',
      `Runs with the product feature catalogue: ${f.runs}. Active features in scope: ${f.inScope}; reached ${f.reached}, exercised ${f.exercised}, not reached ${f.notReached.length}.`);
    if (f.notReached.length) out.push(`Not reached ${when} (most missed first): ${f.notReached.slice(0, 12).map(x => md(x.name)).join('; ')}${f.notReached.length > 12 ? `; …and ${f.notReached.length - 12} more` : ''}.`);
    if (f.inactiveByDesign) out.push(`${f.inactiveByDesign} finding(s) on features that are inactive by design (hidden, on hold or halted) were recorded in the runs, not filed as bugs.`);
    if (f.contradictions) out.push(`${f.contradictions} stated limit(s) contradicted the product inventory (filed as findings with the expected value).`);
    out.push('');
    if (f.gaps.length) {
      out.push('### Coverage gaps: not found in the app', '', 'Implemented features the explorer could not find in several runs that had them in scope. Listed once; not a bug until someone confirms the entry point is missing.', '');
      for (const g of f.gaps.slice(0, 20)) out.push(`- ${md(g.name)}${g.area ? ` (${md(g.area)})` : ''}: not found in ${g.runs} run(s)`);
      if (f.gaps.length > 20) out.push(`- …and ${f.gaps.length - 20} more.`);
      out.push('');
    }
  }
  if (d.modelUse.length) {
    out.push('## Model use', '', '| Model | Calls | Input tokens | Output tokens |', '|---|---|---|---|',
      ...d.modelUse.map(m => `| ${md(m.model)} | ${m.calls} | ${m.inputTokens} | ${m.outputTokens} |`), '');
  }
  out.push('## Appendix: accessibility and touch-target findings', '');
  if (!d.noise.length) out.push('None.');
  else {
    for (const g of d.noise.slice(0, maxNoise)) out.push(`- ${md(g.title)} (${g.locations.slice(0, 2).map(l => '`' + l.replace(/`/g, '') + '`').join(', ') || 'unknown screen'}, ${g.windowSightings}×) — [bug](${link('bug', g.representative.id)})`);
    if (d.noise.length > maxNoise) out.push(`- …and ${d.noise.length - maxNoise} more.`);
  }
  out.push('');
  return out.join('\n');
}
