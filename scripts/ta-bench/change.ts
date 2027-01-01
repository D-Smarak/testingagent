// Proves change-based testing on a small pull request: a shop that already has bugs, and a branch that adds two more.
//   npx tsx scripts/ta-bench/change.ts [head|harmless]     needs a running TestingAgent
// `head` must report exactly the two planted bugs as new; `harmless` changes a sentence and must report nothing as new.
import {execFileSync, spawn, spawnSync, type ChildProcess} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {adminApi} from '../../packages/cli/src/api.ts';
import {root, state} from '../../packages/cli/src/paths.ts';
import type {TestRunView} from '../../packages/contracts/src/index.ts';

const variant = process.argv[2] ?? 'head';
if (!['head', 'harmless'].includes(variant)) throw Error('Use head or harmless');
const fixture = path.join(root, 'fixtures/ta-bench-shop'), work = path.join(state, 'bench/change'), repo = path.join(work, 'repo');
const PORT = {head: 18492, base: 18493};
/** Bugs of the shop before the change: a page that answers 500, a button without a name, a table wider than a phone. */
const OLD = ['T17-offers', 'TB-05', 'T57'];
/** What the change breaks, as the check class and the page it must be reported on. */
const PLANTED = variant === 'head' ? [['a11y-violation', '/stores'], ['horizontal-overflow', '/stores']] : [];

fs.rmSync(work, {recursive: true, force: true});
fs.mkdirSync(path.join(repo, 'src/shop'), {recursive: true});
const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=Bench', '-c', 'user.email=bench@shop.test', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], {encoding: 'utf8', stdio: 'pipe'});
for (const file of ['server.mjs', 'features.mjs']) fs.copyFileSync(path.join(fixture, file), path.join(repo, 'src/shop', file));
fs.cpSync(path.join(fixture, 'change/base'), repo, {recursive: true});
git('init', '-q', '-b', 'main'); git('add', '-A'); git('commit', '-qm', 'Shop');
git('checkout', '-qb', 'stores-page');
fs.cpSync(path.join(fixture, 'change', variant), repo, {recursive: true});
git('commit', '-qam', 'Stores page');

const servers: ChildProcess[] = [];
async function serve(side: 'head' | 'base', ref: string) {
  const dir = path.join(work, side);
  git('worktree', 'add', '-q', '--detach', dir, ref);
  const child = spawn(process.execPath, ['src/app.mjs', String(PORT[side]), ...OLD], {cwd: dir, stdio: ['ignore', 'pipe', 'inherit']});
  servers.push(child);
  await new Promise<void>((resolve, reject) => { child.stdout!.once('data', () => resolve()); child.once('exit', code => reject(Error(`The ${side} shop stopped (${code})`))); });
}
const environment = (name: string, port: number) => ({name, kind: 'local', origin: `http://127.0.0.1:${port}`, healthPath: '/healthz', fixtures: {resetHttp: {method: 'POST', path: '/__reset'}}, safety: {maxRequestsPerMinute: 600}});
const web = (id: string, ...routeSeeds: string[]) => ({kind: 'web', id, environment: 'local', basePath: '/', viewports: ['web-desktop', 'web-mobile'], routeSeeds});
let run: TestRunView;
const started = Date.now();
try {
  await serve('base', 'main');
  await serve('head', 'stores-page');
  await adminApi('/projects', {schemaVersion: 2, name: 'ta-change-shop', requirements: 'Bench for change-based testing', environments: [environment('local', PORT.head), environment('before', PORT.base)],
    targets: [web('shop-stores', '/stores', '/offers', '/size-table'), web('shop-account', '/orders', '/login')]});
  const cli = (...args: string[]) => {
    const r = spawnSync(path.join(root, 'bin/testingagent'), ['test', 'ta-change-shop', '--repo', repo, '--base', 'main', '--head', 'stores-page', '--compare', 'before',
      // No approved pictures and no declared requirements here; the other browsers repeat the same pages.
      '--except', 'visual-regression,cross-browser,sanity,regression,ui-functional', ...args], {encoding: 'utf8', timeout: 20 * 60_000});
    if (r.stderr.trim()) console.error(r.stderr.trim());
    return r;
  };
  console.log(cli('--dry-run').stdout);
  const r = cli('--json', '--wait');
  run = JSON.parse(r.stdout.slice(r.stdout.lastIndexOf('\n{') + 1));
  console.log(`Exit code ${r.status}, ${run.result}, ${Math.round((Date.now() - started) / 1000)} s`);
} finally { for (const s of servers) s.kill(); }

const {findings, counts} = run.comparison!;
for (const i of run.items.filter(i => i.status !== 'skipped')) console.log(`  ${i.side}${i.round} ${i.testType} ${i.targetId}: ${i.status}, ${i.findings}${i.status === 'blocked' ? ' ' + i.note : ''}`);
for (const f of findings) console.log(`  ${f.verdict.padEnd(8)} ${f.testType} ${f.defectClass} ${f.location} head ${f.head.join('/')} base ${f.base.join('/')}: ${f.title}`);
const fresh = findings.filter(f => f.verdict === 'new');
const problems = [
  ...PLANTED.filter(([c, at]) => !fresh.some(f => f.defectClass === c && f.location === at)).map(p => `planted bug not reported as new: ${p.join(' ')}`),
  ...fresh.filter(f => !PLANTED.some(([c, at]) => f.defectClass === c && f.location === at)).map(f => `blamed on the change by mistake: ${f.defectClass} ${f.location}`),
  ...(counts.old >= OLD.length ? [] : [`only ${counts.old} of the old bugs seen`]),
  ...(run.items.some(i => i.targetId === 'shop-account') ? ['the change does not touch the account pages, but they were tested'] : []),
];
const out = path.join(state, 'reports/ta-bench/change');
fs.mkdirSync(out, {recursive: true});
const file = path.join(out, `${new Date().toISOString().replace(/[:.]/g, '-')}-${variant}.json`);
fs.writeFileSync(file, JSON.stringify({variant, problems, run}, null, 2) + '\n');
console.log(problems.length ? 'NOT AS EXPECTED:\n  ' + problems.join('\n  ') : `As expected: ${fresh.length} new, ${counts.old} old.`, '\n' + path.relative(root, file));
if (problems.length) process.exitCode = 1;
