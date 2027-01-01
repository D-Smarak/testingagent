// Compares a team test (planner, specialists, verifier) with a single exploring agent, on the bench shop and its clean twin.
//   npx tsx scripts/ta-bench/team.ts [--rounds 2] [--arms single,team] [--steps 24] [--tokens 600000] [--minutes 6]
//   npx tsx scripts/ta-bench/team.ts --score <report.json>     scores a stored report again, without any job
// Needs TestingAgent (`up`) and the owner's model sign-in. Both arms get the same exploring steps and token limit. Every
// lead of a model that no rule below recognises is printed: a person must read those before a result is claimed.
import fs from 'node:fs';
import path from 'node:path';
import {adminApi} from '../../packages/cli/src/api.ts';
import {root, state} from '../../packages/cli/src/paths.ts';
import {findingsOf, finished, runTeam, type MeasuredFinding, type TeamLead} from '../../packages/cli/src/team.ts';
import {showsDefect, teamLimitsSchema, type PlantedDefect} from '../../packages/contracts/src/index.ts';

const arg = (name: string) => { const i = process.argv.indexOf('--' + name); return i < 0 ? undefined : process.argv[i + 1]; };
const planted = JSON.parse(fs.readFileSync(path.join(root, 'targets/ta-bench-shop/project.json'), 'utf8'));
const DEFECTS = planted.bench.defects as PlantedDefect[];

type Finding = Pick<MeasuredFinding, 'testType' | 'defectClass' | 'location' | 'signature' | 'title'> & {check?: MeasuredFinding['check']};
type Run = {arm: 'single' | 'team'; variant: 'planted' | 'clean'; round: number; findings: Finding[]; leads: TeamLead[]; tokens: number; usd: number; calls: number; seconds: number; steps: number; modelSteps: number; plan?: unknown; notes?: string[]};

/** Planted defects a person can see on a page, and the words that show a lead means this one. */
const VISIBLE: [id: string, route: RegExp, words: RegExp][] = [
  ['TB-01', /^\/(cart|checkout|orders|products?)/, /(\b(total|vat|tax|sum)\b.*\d.*\d)/i],
  ['TB-02', /^\/(products?|cart)/, /added to cart|singing bowl.*(missing|not)/i],
  ['TB-06', /^\/product\//, /typeerror|stack trace/i],
  ['T17-offers', /^\/offers/, /500|error/i],
  ['T18', /^\/gift-wrap/, /price|for \.|missing|incomplete|empty|blank/i],
  ['T20', /^\/orders/, /order.*(missing|not (shown|listed|appear)|does ?n.t|absent)/i],
  ['T23', /^\/help/, /opening hours|nothing/i],
  ['T28', /^\/register/, /account created|empty|invalid|without/i],
  ['T31', /^\/gift$/, /message/i],
  ['T57', /^\/size-table/, /wide|overflow|scroll|cut/i],
  ['T57-cut', /^\/delivery-prices/, /cut|hidden|clip/i],
  ['T60', /^\/confirm/, /\bok\b/i],
  ['T61', /^\/ne/, /free_delivery/i],
  ['T61-sentence', /^\/ne/, /every festival/i],
  ['T61-place', /^\/ne/, /\{\{|count/i],
  ['T62-image', /^\/story/, /image|picture|photo/i],
  ['T62-link', /^\/story/, /first.year|not found|404/i],
  ['T62-title', /^\/care/, /title/i],
];
export const leadShows = (l: Pick<TeamLead, 'route' | 'text'>) => VISIBLE.filter(([, route, words]) => route.test(l.route) && words.test(l.text)).map(([id]) => id);
const shows = (f: Finding) => DEFECTS.filter(d => showsDefect({probe: {surface: 'web', location: f.location, deviceProfile: '', defectClass: f.defectClass}, status: 'failed', signature: f.signature, title: f.title} as any, d)).map(d => d.id);

export function scoreRun(r: Run) {
  // What the arm presents to a person: measured findings, and leads the second look did not disprove or could not decide.
  const kept = r.leads.filter(l => !l.check || l.check.verdict === 'real'), byProgram = new Set(r.findings.flatMap(shows)), byModel = new Set(kept.flatMap(leadShows));
  const clean = r.variant === 'clean';
  return {
    arm: r.arm, variant: r.variant, round: r.round,
    found: clean ? 0 : new Set([...byProgram, ...byModel]).size, byProgram: clean ? [] : [...byProgram], byModelOnly: clean ? [] : [...byModel].filter(x => !byProgram.has(x)),
    // On the clean version every claim is wrong unless a person says otherwise.
    falseFindings: clean ? r.findings.length : 0, falseLeads: clean ? kept.length : 0,
    leads: r.leads.length, kept: kept.length, disproved: r.leads.filter(l => l.check?.verdict === 'wrong').length, unsure: r.leads.filter(l => l.check?.verdict === 'unsure').length,
    // The price of the second look: right leads it threw away, and measured findings it doubted.
    rightThrownAway: clean ? [] : r.leads.filter(l => l.check && l.check.verdict !== 'real').flatMap(leadShows).filter(id => !byModel.has(id) && !byProgram.has(id)),
    doubted: r.findings.filter(f => f.check?.verdict === 'wrong').length,
    tokens: r.tokens, usd: Math.round(r.usd * 1000) / 1000, calls: r.calls, minutes: Math.round(r.seconds / 6) / 10, steps: r.steps, modelSteps: r.modelSteps,
  };
}
export const unread = (runs: Run[]) => runs.flatMap(r => r.leads.filter(l => r.variant === 'clean' || !leadShows(l).length).map(l => ({arm: r.arm, variant: r.variant, round: r.round, route: l.route, text: l.text, check: l.check, jobId: l.jobId, screenshot: l.screenshot})));
const print = (runs: Run[]) => {
  for (const s of runs.map(scoreRun)) console.log(JSON.stringify(s));
  console.log('\nTo be read by a person:');
  for (const l of unread(runs)) console.log(`- ${l.arm} ${l.variant} ${l.round} ${l.route} [${l.check?.verdict ?? 'not checked'}] ${l.text}${l.check ? ` || ${l.check.reason}` : ''} (${l.jobId.slice(0, 8)}/${l.screenshot})`);
};

async function main() {
  const again = arg('score');
  if (again) return print(JSON.parse(fs.readFileSync(again, 'utf8')).runs);
  const {start} = await import(path.join(root, 'fixtures/ta-bench-shop/server.mjs')), {buildCode} = await import(path.join(root, 'fixtures/ta-bench-shop/code.mjs')), {ACCOUNTS} = await import(path.join(root, 'fixtures/ta-bench-shop/features.mjs'));
  const limits = teamLimitsSchema.parse({steps: Number(arg('steps') ?? 24), tokens: Number(arg('tokens') ?? 600_000), minutes: Number(arg('minutes') ?? 6)});
  const arms = (arg('arms') ?? 'single,team').split(',') as Run['arm'][], rounds = Number(arg('rounds') ?? 2);
  // The clean twin is derived from the planted project, so the two cannot drift apart.
  const PORT = {planted: 18490, clean: 18491}, clean = structuredClone(planted);
  Object.assign(clean, {name: planted.name + '-clean', bench: {variant: 'clean', twinOf: planted.name}});
  clean.environments[0].origin = clean.environments[0].fixtures.mailbox.mailpit = `http://127.0.0.1:${PORT.clean}`;
  clean.repos[0].path = 'clean/code';
  const servers: any[] = [], ids: Record<string, string> = {}, runs: Run[] = [], began = new Date().toISOString();
  const out = path.join(state, 'reports/ta-bench/team'), file = path.join(out, began.replace(/[:.]/g, '-') + '.json');
  fs.mkdirSync(out, {recursive: true});
  try {
    for (const variant of ['planted', 'clean'] as const) {
      buildCode(path.join(state, 'bench', variant, 'code'), variant, {nodeModules: path.join(root, 'node_modules')});
      servers.push((await start(PORT[variant], '127.0.0.1', {defects: variant === 'planted' ? 'all' : 'none'})).server);
      ids[variant] = (await adminApi('/projects', variant === 'planted' ? planted : clean)).id;
    }
    const people: Record<string, string> = {userA: 'alice', userB: 'bob', admin: 'admin', bruteforce: 'lockme'};
    for (const [role, ref] of Object.entries(planted.environments[0].accounts as Record<string, string>)) {
      const email = people[role] + '@shop.test';
      await adminApi('/secrets/' + ref.replace(/^bao:/, ''), {email, password: ACCOUNTS[email].password}, 'PUT');
    }
    const web = planted.targets.find((t: any) => t.kind === 'web');
    // Which arm goes first changes with the round, so neither always gets the warmer machine.
    for (let round = 1; round <= rounds; round++) for (const variant of ['planted', 'clean'] as const) for (const arm of round % 2 ? arms : [...arms].reverse()) {
      await fetch(`http://127.0.0.1:${PORT[variant]}/__reset`, {method: 'POST'});
      const at = Date.now();
      let r: Run;
      if (arm === 'team') {
        const t = await runTeam({project: variant === 'planted' ? planted.name : clean.name, limits});
        r = {arm, variant, round, findings: t.findings, leads: t.leads, ...t.used, modelSteps: t.explorers.reduce((n, e) => n + e.modelSteps, 0), plan: t.plan, notes: [...t.notes, ...t.explorers.map(e => e.summary), ...(t.plannerNote ? [t.plannerNote] : [])]};
      } else {
        const {id} = await adminApi('/jobs', {projectId: ids[variant], testType: 'exploratory', environment: 'local', targetId: web.id, input: {maxSteps: limits.steps, maxTokens: limits.tokens, viewports: ['web-desktop'], verifyLeads: false}});
        const job = await finished(id, 15), d = job.result?.details ?? {};
        r = {arm, variant, round, findings: findingsOf('', job.result?.assertions ?? []).map(a => ({testType: 'exploratory', defectClass: a.probe.defectClass, location: a.probe.location, signature: a.signature ?? '', title: a.title ?? ''})),
          leads: (d.explorer?.suspicions ?? []).map((l: any) => ({jobId: id, focus: 'whole app', ...l})), tokens: d.modelUse?.tokens ?? 0, usd: d.modelUse?.usd ?? 0, calls: d.modelUse?.calls ?? 0, seconds: 0, steps: d.explorer?.steps ?? 0, modelSteps: d.explorer?.modelChoices ?? 0, notes: [job.result?.summary ?? job.status]};
      }
      r.seconds = Math.round((Date.now() - at) / 1000);
      runs.push(r);
      fs.writeFileSync(file, JSON.stringify({at: began, limits, runs}, null, 2) + '\n');
      console.log(JSON.stringify(scoreRun(r)));
      // A run no model steered compares nothing.
      if (!r.modelSteps) throw Error('No step was chosen by a model: ' + r.notes?.join('; ').slice(0, 400));
    }
  } finally {
    for (const s of servers) (s.close(), s.closeAllConnections());
  }
  print(runs);
  console.log('\nReport: ' + path.relative(root, file));
}
if (process.argv[1]?.endsWith('team.ts')) await main();
