// Scores the second look at leads against verdicts of a person.
//   npx tsx scripts/ta-bench/verifier.ts <folder>      folder/claims.json: [{group, id, text, where, before, picture, artifact?, label: real|not, word}]
// Claims of one group (one job) go together, as in a real job. Two calls run at a time. Result: folder/result-<time>.json.
import fs from 'node:fs';
import path from 'node:path';
import {adminApi, adminToken, server} from '../../packages/cli/src/api.ts';
import {TokenBudget} from '../../packages/contracts/src/index.ts';
import {SYNTHETIC_ACCESS} from '../../packages/worker/src/repair/codex-review.ts';
import {verifyClaims} from '../../packages/worker/src/verify-claims.ts';

const dir = path.resolve(process.argv[2]!), claims: any[] = JSON.parse(fs.readFileSync(path.join(dir, 'claims.json'), 'utf8'));
for (const c of claims) if (c.artifact && !fs.existsSync(path.join(dir, c.picture))) {
  const r = await fetch(`${server}/api/v1/artifacts/${c.artifact}`, {headers: {Authorization: 'Bearer ' + adminToken()}});
  if (!r.ok) throw Error(`Picture ${c.picture}: ${r.status}`);
  fs.writeFileSync(path.join(dir, c.picture), Buffer.from(await r.arrayBuffer()));
}
const model = (await adminApi('/settings/models')).explorer, budget = new TokenBudget(1_000_000), started = Date.now();
const groups = [...new Set(claims.map(c => c.group))].map(name => claims.filter(c => c.group === name)), rows: any[] = [];
await Promise.all([0, 1].map(async () => {
  for (let g = groups.shift(); g; g = groups.shift()) {
    const verdicts = await verifyClaims(g, {model, access: SYNTHETIC_ACCESS, budget, picture: n => path.join(dir, n)});
    g.forEach((c, i) => rows.push({group: c.group, id: c.id, label: c.label, word: c.word, verdict: verdicts[i]!.verdict, reason: verdicts[i]!.reason, sameAs: verdicts[i]!.sameAs, text: c.text, why: c.why}));
  }
}));
const count = (label: string, verdict: string) => rows.filter(r => r.label === label && r.verdict === verdict).length;
const table = Object.fromEntries(['real', 'not'].map(l => [l, Object.fromEntries(['real', 'wrong', 'unsure'].map(v => [v, count(l, v)]))]));
const summary = {claims: rows.length, model, 'person said (rows), second look said (columns)': table, rightBefore: rows.filter(r => r.label === 'real').length / rows.length,
  rightAmongKept: count('real', 'real') / Math.max(1, count('real', 'real') + count('not', 'real')), repeatsNamed: rows.filter(r => r.sameAs).length, tokens: budget.spent, calls: budget.calls, seconds: Math.round((Date.now() - started) / 1000)};
fs.writeFileSync(path.join(dir, `result-${new Date().toISOString().replace(/[:.]/g, '-')}.json`), JSON.stringify({summary, rows}, null, 2) + '\n');
console.log(JSON.stringify(summary, null, 1));
