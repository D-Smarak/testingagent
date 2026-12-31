// Measures the learned order of tests (`test <project> --next`) against the fixed order, on the defects of the bench shop.
//   npx tsx scripts/ta-bench/learned-order.ts [--weights bugs-per-type.json] [--seed 1000]    simulated releases, seconds, no server
//   npx tsx scripts/ta-bench/learned-order.ts --live [--releases 6] [--seed 1]  real jobs; needs TestingAgent (`up`)
// Every release brings some of the planted defects; the order may learn only from the releases before it. A step is one
// test. The results are reported whichever order wins: .state/reports/ta-bench/learned-order/.
import fs from 'node:fs';
import path from 'node:path';
import {root, state} from '../../packages/cli/src/paths.ts';
import {TEST_TYPES, inDefaultOrder, inLearnedOrder, scoreBench, targetKindOf, type EstimatedTest, type PastJob, type PlantedDefect, type TestPlan} from '../../packages/contracts/src/index.ts';

const fixture = path.join(root, 'fixtures/ta-bench-shop');
const read = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));
const arg = (name: string) => { const i = process.argv.indexOf('--' + name); return i < 0 ? undefined : process.argv[i + 1]; };
const manifest = read(path.join(root, 'targets/ta-bench-shop/project.json')), SECONDS: Record<string, number> = read(path.join(fixture, 'seconds.json'));
const DEFECTS = manifest.bench.defects as PlantedDefect[];
const mean = (v: number[]) => v.reduce((a, b) => a + b, 0) / Math.max(1, v.length);
const round = (n: number) => Math.round(n * 100) / 100;

/** The same seed gives the same releases (mulberry32). */
function random(seed: number) {
  return () => { let t = seed += 0x6D2B79F5; t = Math.imul(t ^ t >>> 15, t | 1); t ^= t + Math.imul(t ^ t >>> 7, t | 61); return ((t ^ t >>> 14) >>> 0) / 4294967296; };
}
/** The chance that a release brings the defects of each type. On average 15% everywhere, so only the spread differs. */
const SHARE = 0.15;
type Spread = (types: string[], rnd: () => number) => Map<string, number>;
const even: Spread = types => new Map(types.map(t => [t, SHARE]));
/** One type in five breaks often, the others seldom. Which ones is drawn again for every series. */
const clustered: Spread = (types, rnd) => new Map(types.map(t => [t, rnd() < 0.2 ? 0.51 : 0.06]));
const weighted = (weights: Record<string, number>): Spread => types => {
  const total = types.reduce((n, t) => n + (weights[t] ?? 0), 0);
  return new Map(types.map(t => [t, Math.min(0.9, (weights[t] ?? 0) / total * SHARE * types.length)]));
};

const FIXED = inDefaultOrder(TEST_TYPES);
const item = (testType: string): EstimatedTest => {
  const t = TEST_TYPES.find(x => x.key === testType)!;
  return {testType, name: t.name, engine: t.runner!.engine, environment: 'local', targetId: null, input: {}, action: 'run', reason: '', seconds: SECONDS[testType] ?? 45, secondsFrom: 'project', costUsd: 0};
};
const ITEMS = FIXED.map(t => item(t.key));

type Order = (history: PastJob[], minutes: number | undefined, rnd: () => number) => EstimatedTest[];
const fits = (items: EstimatedTest[], minutes?: number) => { let left = (minutes ?? Infinity) * 60; return items.filter(i => i.seconds <= left && (left -= i.seconds, true)); };
const ORDERS: Record<string, Order> = {
  fixed: (_h, minutes) => fits(ITEMS, minutes),
  random: (_h, minutes, rnd) => fits(ITEMS.map(i => [rnd(), i] as const).sort((a, b) => a[0] - b[0]).map(x => x[1]), minutes),
  learned: (history, minutes) => inLearnedOrder(ITEMS, history, {minutes}).filter(i => i.action === 'run'),
  'cheapest first': (_h, minutes) => inLearnedOrder(ITEMS, [], {minutes}).filter(i => i.action === 'run'),
  'learned, blind to dismissals': (history, minutes) => inLearnedOrder(ITEMS, history.map(j => ({...j, findings: j.findings.map(f => ({...f, dismissed: false}))})), {minutes}).filter(i => i.action === 'run'),
};

type Score = {steps: number; minutes: number; found: number; falseAlarmsBefore: number};
/**
 * One series of releases with one order. Defects that were found are gone in the next release; the others stay and can
 * still be found. One type in ten also raises a false alarm every second time, which a person then dismisses.
 */
function series(order: Order, spread: Spread, seed: number, releases: number, minutes?: number): Score {
  const draw = random(seed), own = random(seed + 7_000_003), types = ITEMS.map(i => i.testType);
  const chance = spread(types, draw), noisy = new Set(types.filter(() => draw() < 0.1));
  const history: PastJob[] = [], open = new Map<string, string>(), steps: number[] = [], times: number[] = [], alarms: number[] = [];
  let brought = 0, found = 0;
  for (let r = 1; r <= releases; r++) {
    for (const d of DEFECTS) if (draw() < chance.get(d.testType)!) { open.set(`${d.id}#${r}`, d.testType); brought++; }
    const alarm = new Set(types.filter(t => draw() < 0.5 && noisy.has(t)));
    let step = 0, seconds = 0, raised = 0;
    for (const i of order([...history], minutes, own)) {
      step++; seconds += i.seconds;
      const mine = [...open].filter(([, t]) => t === i.testType).map(([id]) => id);
      for (const id of mine) {
        open.delete(id); found++;
        // The first release teaches; every order is measured from the second on.
        if (r > 1) (steps.push(step), times.push(seconds / 60), alarms.push(raised));
      }
      if (alarm.has(i.testType)) raised++;
      history.push({testType: i.testType, targetId: null, findings: [...mine.map(id => ({id, dismissed: false})), ...(alarm.has(i.testType) ? [{id: `alarm ${i.testType} ${r}`, dismissed: true}] : [])]});
    }
  }
  return {steps: mean(steps), minutes: mean(times), found: found / Math.max(1, brought), falseAlarmsBefore: mean(alarms)};
}

function simulate() {
  const weights = arg('weights'), count = Number(arg('series') ?? 40), releases = Number(arg('releases') ?? 12), seed = Number(arg('seed') ?? 1000);
  const spreads: Record<string, Spread> = {'defects spread evenly': even, 'defects in clusters': clustered, ...(weights ? {'defects as in a real app': weighted(read(weights))} : {})};
  const out: any[] = [];
  for (const [name, spread] of Object.entries(spreads)) for (const minutes of [undefined, 10]) {
    console.log(`\n${name}, ${minutes ? `${minutes} minutes per release` : 'every test in every release'} (${count} series of ${releases} releases)`);
    const all = Object.fromEntries(Object.entries(ORDERS).map(([o, order]) => [o, Array.from({length: count}, (_, s) => series(order, spread, seed + s, releases, minutes))]));
    for (const [o, scores] of Object.entries(all)) {
      const row = {spread: name, budgetMinutes: minutes ?? null, order: o, steps: round(mean(scores.map(s => s.steps))), minutes: round(mean(scores.map(s => s.minutes))), foundPercent: round(100 * mean(scores.map(s => s.found))),
        falseAlarmsBefore: round(mean(scores.map(s => s.falseAlarmsBefore))),
        /** Series in which this order needed fewer steps (with a budget: found more) than the fixed one. */
        betterThanFixed: scores.filter((s, i) => minutes ? s.found > all.fixed[i].found : s.steps < all.fixed[i].steps).length};
      out.push(row);
      console.log(`  ${o.padEnd(29)} steps to a defect ${String(row.steps).padStart(5)}, minutes ${String(row.minutes).padStart(5)}, found ${String(row.foundPercent).padStart(5)}%, false alarms before it ${String(row.falseAlarmsBefore).padStart(4)}, better than fixed in ${row.betterThanFixed} of ${count}`);
    }
  }
  return {kind: 'simulated', seed, series: count, releases, share: SHARE, rows: out};
}

/** Defects live in the running shop only, and one job takes a few seconds: the other types would add time, not proof. */
const servedBy = (d: PlantedDefect) => !/^(code:|repo:|CLIENT )/.test(d.location);
async function live() {
  const {adminApi} = await import('../../packages/cli/src/api.ts');
  const {start} = await import(path.join(fixture, 'server.mjs')), {ACCOUNTS} = await import(path.join(fixture, 'features.mjs'));
  const seed = Number(arg('seed') ?? 1), releases = Number(arg('releases') ?? 6), port = 18492, name = 'ta-learn-shop-' + Date.now().toString(36);
  const types = FIXED.filter(t => SECONDS[t.key] <= 4 && DEFECTS.some(d => d.testType === t.key) && DEFECTS.every(d => d.testType !== t.key || servedBy(d)));
  const except = TEST_TYPES.filter(t => !types.includes(t)).map(t => t.key), defects = DEFECTS.filter(d => types.some(t => t.key === d.testType));
  const project = structuredClone(manifest);
  Object.assign(project, {name, bench: {variant: 'experiment'}});
  delete project.repos;
  project.environments[0].origin = `http://127.0.0.1:${port}`;
  if (project.environments[0].fixtures?.mailbox?.mailpit) project.environments[0].fixtures.mailbox.mailpit = project.environments[0].origin;
  const {id: projectId} = await adminApi('/projects', project);
  const people: Record<string, string> = {userA: 'alice', userB: 'bob', admin: 'admin', bruteforce: 'lockme'};
  for (const [role, ref] of Object.entries(project.environments[0].accounts as Record<string, string>)) {
    const email = people[role] + '@shop.test';
    await adminApi('/secrets/' + ref.replace(/^bao:/, ''), {email, password: ACCOUNTS[email].password}, 'PUT');
  }
  const draw = random(seed), chance = clustered(types.map(t => t.key), draw), rows: any[] = [];
  console.log(`${types.length} types, ${defects.length} defects, project ${name}. Often broken: ${[...chance].filter(([, p]) => p > SHARE).map(([t]) => t).join(', ')}`);
  for (let r = 1; r <= releases; r++) {
    const planted = defects.filter(d => draw() < chance.get(d.testType)!), started = Date.now();
    const {server} = await start(port, '127.0.0.1', {defects: planted.map(d => d.id)});
    try {
      // Both orders come from the planner a person uses. The result of a test does not depend on its place, so one run answers for both.
      const order = async (select: object) => ((await adminApi('/test-runs/plan', {project: name, select, except})) as TestPlan).items.filter(i => i.action === 'run');
      const fixed = await order({mode: 'all'}), learned = await order({mode: 'next'}), found = new Map<string, string[]>(), missed: string[] = [], other: string[] = [];
      for (const i of learned) {
        const type = TEST_TYPES.find(t => t.key === i.testType)!;
        await fetch(`http://127.0.0.1:${port}/__reset`, {method: 'POST'});
        const {id} = await adminApi('/jobs', {projectId, testType: i.testType, environment: 'local', targetId: i.targetId ?? undefined, input: i.input});
        let job: any;
        for (const end = Date.now() + 5 * 60_000; Date.now() < end;) {
          job = await adminApi('/jobs/' + id);
          if (!['queued', 'running'].includes(job.status)) break;
          await new Promise(resolve => setTimeout(resolve, 200));
        }
        const row = scoreBench(type, planted, {planted: {id, status: job.status, summary: null, assertions: job.result?.assertions ?? []}});
        found.set(i.testType, row.found); missed.push(...row.missed);
        if (!['passed', 'failed'].includes(job.status) || (job.status === 'failed' && !row.found.length)) other.push(`${i.testType}: ${job.status}`);
      }
      const steps = (items: {testType: string}[]) => items.flatMap((i, n) => (found.get(i.testType) ?? []).map(() => n + 1));
      const minutes = (items: EstimatedTest[]) => { let s = 0; return items.flatMap(i => (s += i.seconds, (found.get(i.testType) ?? []).map(() => s / 60))); };
      const row = {release: r, planted: planted.map(d => d.id), found: [...found.values()].flat().length, missed, other, tests: learned.length, fixedSteps: round(mean(steps(fixed))), learnedSteps: round(mean(steps(learned))),
        fixedMinutes: round(mean(minutes(fixed))), learnedMinutes: round(mean(minutes(learned))), learnedOrder: learned.map(i => i.testType)};
      rows.push(row);
      console.log(`Release ${r}: ${row.found} of ${planted.length} planted defects found${missed.length ? ` (missed ${missed.join(', ')})` : ''}; steps to a defect: fixed ${row.fixedSteps}, learned ${row.learnedSteps}; ${Math.round((Date.now() - started) / 1000)} s${other.length ? `; other: ${other.join(', ')}` : ''}`);
    } finally { server.close(); server.closeAllConnections(); }
  }
  const later = rows.filter(r => r.release > 1 && r.found), all = (k: string) => round(later.reduce((n, r) => n + r[k] * r.found, 0) / later.reduce((n, r) => n + r.found, 0));
  const summary = {fixedSteps: all('fixedSteps'), learnedSteps: all('learnedSteps'), fixedMinutes: all('fixedMinutes'), learnedMinutes: all('learnedMinutes'), releasesLearnedBetter: later.filter(r => r.learnedSteps < r.fixedSteps).length, releases: later.length};
  console.log(`From release 2 on: steps to a defect fixed ${summary.fixedSteps}, learned ${summary.learnedSteps}; learned better in ${summary.releasesLearnedBetter} of ${summary.releases} releases`);
  return {kind: 'live', project: name, seed, summary, rows};
}

const result = process.argv.includes('--live') ? await live() : simulate();
const out = path.join(state, 'reports/ta-bench/learned-order');
fs.mkdirSync(out, {recursive: true});
const file = path.join(out, new Date().toISOString().replace(/[:.]/g, '-') + '.json');
fs.writeFileSync(file, JSON.stringify(result, null, 2) + '\n');
console.log(`\nReport: ${path.relative(root, file)}`);
