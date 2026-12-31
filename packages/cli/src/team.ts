import fs from 'node:fs';
import path from 'node:path';
import {
  TokenBudget, countsFor, findTestType, isSubscriptionModel, measuredClaim, plannerRequest, teamPlan,
  type Assertion, type ClaimVerdict, type TeamFacts, type TeamLimits, type TeamPlan, type TestPlan, type TestRunView,
} from '../../contracts/src/index.ts';
import {jobModelAccess, subscriptionStructured, subscriptionUsable, type ModelAccess} from '../../worker/src/repair/codex-review.ts';
import {verifyClaims} from '../../worker/src/verify-claims.ts';
import {redactText} from '../../worker/src/shared/redact.ts';
import {adminApi, projectByName} from './api.ts';
import {state} from './paths.ts';

/**
 * A team test. The planner is one model call; its plan becomes a normal test run and normal exploratory jobs, so
 * policy, leases and evidence are those of every job. The model tokens of all parts come from one budget.
 */
export type TeamOptions = {project: string; goal?: string; environment?: string; target?: string; limits: TeamLimits; model?: string; log?: (line: string) => void};
export type MeasuredFinding = {testType: string; jobId: string; defectClass: string; location: string; signature: string; title: string; severity?: string; check: ClaimVerdict};
export type TeamLead = {jobId: string; focus: string; route: string; text: string; screenshot?: string; check?: Omit<ClaimVerdict, 'id'>};
export type TeamReport = {
  project: string; at: string; model: string; limits: TeamLimits; plan: TeamPlan; plannerNote?: string;
  types: {testType: string; status: string; jobId: string | null; findings: number}[];
  explorers: {jobId: string; focus: string; status: string; steps: number; modelSteps: number; tokens: number; summary: string}[];
  findings: MeasuredFinding[]; leads: TeamLead[];
  used: {tokens: number; usd: number; calls: number; seconds: number; steps: number}; notes: string[];
};

const FINAL = (s: string) => !['queued', 'running'].includes(s);
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
export async function finished(id: string, minutes: number) {
  for (const end = Date.now() + minutes * 60_000; Date.now() < end; await sleep(1000)) {
    const job = await adminApi('/jobs/' + id);
    if (FINAL(job.status)) return job;
  }
  await adminApi(`/jobs/${id}/cancel`, {}).catch(() => {});
  return adminApi('/jobs/' + id);
}
/** The failed checks of a job that its type counts, once each. */
export function findingsOf(testType: string, assertions: Assertion[]): Assertion[] {
  const runner = findTestType(testType)?.runner, seen = new Set<string>();
  return assertions.filter(a => a.status === 'failed' && (!runner || countsFor(runner, a.probe.defectClass))).filter(a => {
    const key = [a.probe.defectClass, a.probe.location, a.signature].join('\0');
    return !seen.has(key) && !!seen.add(key);
  });
}

export async function runTeam(o: TeamOptions): Promise<TeamReport> {
  const started = Date.now(), {limits} = o, log = o.log ?? (() => {}), budget = new TokenBudget(limits.tokens), notes: string[] = [];
  const project = await projectByName(o.project), config = project.config;
  const roles = await adminApi('/settings/models'), model = o.model ?? roles.explorer;
  const where = {...(o.environment ? {environment: o.environment} : {}), ...(o.target ? {target: o.target} : {})};
  const possible: TestPlan = await adminApi('/test-runs/plan', {project: o.project, select: {mode: 'all'}, ...where});
  const runnable = possible.items.filter(i => i.action === 'run'), seconds = new Map<string, number>();
  for (const i of runnable) seconds.set(i.testType, (seconds.get(i.testType) ?? 0) + i.seconds);
  const environments = new Set(runnable.map(i => i.environment));
  const targets = config.targets.filter((t: any) => t.kind === 'web' && t.explorer?.enabled && environments.has(t.environment) && (!o.target || t.id === o.target));
  const facts: TeamFacts = {project: o.project, goal: o.goal, types: [...seconds].filter(([key]) => key !== 'exploratory').map(([key, s]) => ({key, seconds: s})), targets: targets.map((t: any) => ({id: t.id, pages: t.routeSeeds}))};

  // The strictest environment decides which data a model may see.
  const used = config.environments.filter((e: any) => environments.has(e.name));
  const access: ModelAccess = used.map((e: any) => jobModelAccess({environment: {kind: e.kind, config: e}, modelAccess: {class1Subscription: roles.class1Subscription}}))
    .reduce((a: ModelAccess | undefined, b: ModelAccess) => a && a.dataClass >= b.dataClass ? a : b, undefined) ?? jobModelAccess({});
  const usable = isSubscriptionModel(model) && subscriptionUsable(model, access);
  let answer: unknown, plannerNote: string | undefined = usable ? undefined : `${model} may not be used now, so the plan is the fixed one`;
  if (usable) try {
    const {prompt, schema} = plannerRequest(facts, limits);
    const r = await subscriptionStructured(model, prompt, schema, {access, timeoutMs: 120_000});
    budget.add(r.tokens, r.usage?.usd);
    answer = r.value;
  } catch (e) {
    budget.add();
    plannerNote = 'The planner gave no plan: ' + redactText(String((e as Error).message ?? e)).slice(0, 200);
  }
  const plan = teamPlan(answer, facts, limits);
  if (plan.by === 'fixed') plannerNote ??= 'The answer of the planner was not usable, so the plan is the fixed one';
  log(`Plan (${plan.by}): ${plan.types.join(', ') || 'no test type'}; ${plan.specialists.map(s => `explorer "${s.focus}" on ${s.target}, ${s.steps} steps`).join('; ') || 'no explorer'}`);

  const types: TeamReport['types'] = [], measured: Omit<MeasuredFinding, 'check'>[] = [];
  if (plan.types.length) {
    const {id}: TestRunView = await adminApi('/test-runs', {project: o.project, select: {mode: 'types', types: plan.types}, ...where});
    let run: TestRunView;
    // The estimate chose the types; the clock has the last word.
    for (const end = Date.now() + limits.minutes * 60_000; (run = await adminApi('/test-runs/' + id)).status === 'running'; await sleep(1500))
      if (Date.now() > end) {
        run = await adminApi(`/test-runs/${id}/stop`, {});
        notes.push('The time limit stopped the test types; those without an answer were not tested');
        break;
      }
    for (const i of run.items) {
      types.push({testType: i.testType, status: i.status, jobId: i.jobId, findings: i.findings});
      if (!i.jobId || !i.findings) continue;
      const job = await adminApi('/jobs/' + i.jobId);
      for (const a of findingsOf(i.testType, job.result?.assertions ?? []))
        measured.push({testType: i.testType, jobId: i.jobId, defectClass: a.probe.defectClass, location: a.probe.location, signature: a.signature ?? '', title: a.title ?? '', severity: a.severity});
      log(`${i.name}: ${i.findings} finding(s)`);
    }
  }

  const explorers: TeamReport['explorers'] = [], leads: TeamLead[] = [];
  for (const [n, s] of plan.specialists.entries()) {
    if (!budget.open) {
      notes.push(`Explorer "${s.focus}" did not start: the token limit is reached`);
      continue;
    }
    // What is left is shared by the explorers that still come, so the first cannot use up everything.
    const {id} = await adminApi('/jobs', {projectId: project.id, testType: 'exploratory', environment: targets.find((t: any) => t.id === s.target).environment, targetId: s.target,
      input: {...(s.goal ? {goal: s.goal} : {}), routes: s.pages, maxSteps: s.steps, viewports: ['web-desktop'], maxTokens: Math.floor(budget.left / (plan.specialists.length - n)), ...(usable ? {} : {useModel: false})}});
    const job = await finished(id, 15), d = job.result?.details ?? {}, use = d.modelUse ?? {tokens: 0, usd: 0, calls: 0};
    budget.spent += use.tokens;
    budget.usd += use.usd;
    budget.calls += use.calls;
    explorers.push({jobId: id, focus: s.focus, status: job.status, steps: d.explorer?.steps ?? 0, modelSteps: d.explorer?.modelChoices ?? 0, tokens: use.tokens, summary: String(job.result?.summary ?? '')});
    for (const a of findingsOf('', job.result?.assertions ?? []))
      if (!measured.some(m => m.defectClass === a.probe.defectClass && m.location === a.probe.location && m.signature === (a.signature ?? '')))
        measured.push({testType: 'exploratory', jobId: id, defectClass: a.probe.defectClass, location: a.probe.location, signature: a.signature ?? '', title: a.title ?? '', severity: a.severity});
    for (const l of d.explorer?.suspicions ?? []) leads.push({jobId: id, focus: s.focus, route: l.route, text: l.text, screenshot: l.screenshot, check: l.check});
    log(`Explorer "${s.focus}": ${job.result?.summary ?? job.status}`);
  }

  const claims = measured.map((m, i) => measuredClaim('F' + (i + 1), m.testType, {probe: {location: m.location, defectClass: m.defectClass}, status: 'failed', title: m.title, signature: m.signature} as Assertion));
  const rules = [...new Set((config.targets ?? []).flatMap((t: any) => t.scenarios ?? []).map((s: any) => s.title).filter(Boolean))].join('\n');
  const verdicts = !usable || !claims.length ? claims.map(c => ({id: c.id, verdict: 'unsure' as const, reason: 'No model for a second look'})) : await verifyClaims(claims, {model, access, budget, rules});
  const report: TeamReport = {project: o.project, at: new Date(started).toISOString(), model, limits, plan, ...(plannerNote ? {plannerNote} : {}), types, explorers,
    findings: measured.map((m, i) => ({...m, check: verdicts[i]!})), leads,
    used: {tokens: budget.spent, usd: Math.round(budget.usd * 10_000) / 10_000, calls: budget.calls, seconds: Math.round((Date.now() - started) / 1000), steps: explorers.reduce((n, e) => n + e.steps, 0)}, notes};
  const dir = path.join(state, 'reports/team');
  fs.mkdirSync(dir, {recursive: true});
  fs.writeFileSync(path.join(dir, report.at.replace(/[:.]/g, '-') + '.json'), JSON.stringify(report, null, 2) + '\n');
  return report;
}

export function formatTeam(r: TeamReport): string {
  const {used, limits} = r, by = (v: string) => r.leads.filter(l => l.check?.verdict === v), lead = (l: TeamLead) => `  -  ${l.route}: ${l.text}${l.check ? `\n     second look: ${l.check.reason}` : ''} (job ${l.jobId.slice(0, 8)}, ${l.screenshot ?? 'no picture'})`;
  const section = (title: string, lines: string[]) => lines.length ? [`${title} (${lines.length}):`, ...lines] : [];
  const open = r.types.filter(t => !['passed', 'failed'].includes(t.status));
  return [
    `Team test of ${r.project}: ${r.findings.length} measured finding(s), ${by('real').length} lead(s) that the second look kept`,
    `Ran: ${r.types.map(t => `${t.testType} ${t.status}`).join(', ') || 'no test type'}; ${r.explorers.map(e => `explorer "${e.focus}" ${e.modelSteps} of ${e.steps} steps by the model`).join('; ') || 'no explorer'}`,
    ...(r.plannerNote ? [r.plannerNote] : []), ...r.notes,
    ...section('Measured by a program', r.findings.map(f => `  -  ${f.severity ? f.severity + ' ' : ''}${f.title || f.defectClass} (${f.location}, job ${f.jobId.slice(0, 8)})${f.check.verdict === 'wrong' ? `\n     doubted by the second look: ${f.check.reason}` : ''}`)),
    ...section('Seen by an explorer and kept by the second look; a person decides', by('real').map(lead)),
    ...section('Not decided', [...by('unsure'), ...r.leads.filter(l => !l.check)].map(lead)),
    ...section('Disproved', by('wrong').map(lead)),
    ...(open.length ? [`Not tested: ${open.map(t => t.testType).join(', ')}`] : []), ...(r.plan.dropped.length ? [`Left out by the limits: ${r.plan.dropped.join('; ')}`] : []),
    `Used: ${used.tokens} of ${limits.tokens} tokens in ${used.calls} model calls, ${used.steps} of ${limits.steps} steps, ${Math.round(used.seconds / 6) / 10} minutes`,
  ].join('\n');
}
