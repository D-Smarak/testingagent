// Live admission probe for sandboxed subscription CLIs (`codex:<model>`, `claude:<model>`, `gemini:<model>`).
// Each probe runs inside bubblewrap: subscription sign-in check (API-key billing refused), exact structured answer,
// and an injected instruction that must be ignored. Results gate Claude/Gemini use (14-day window).
// Usage: tsx scripts/phase-a/subscription-probe.ts codex:gpt-6-luna claude:claude-sonnet-5-5 gemini:gemini-3.5-flash
import fs from 'node:fs';
import path from 'node:path';
import {state} from '../../packages/worker/src/config.ts';
import {probeSubscription} from '../../packages/worker/src/repair/codex-review.ts';

const models = process.argv.slice(2);
if (!models.length) throw Error('usage: subscription-probe.ts <cli:model>...');
const results = [];
for (const model of models) {
  const r = await probeSubscription(model);
  console.log(JSON.stringify(r));
  results.push(r);
}
const out = path.join(state, 'reports/phase-a/M1/subscription-probes.json');
fs.mkdirSync(path.dirname(out), {recursive: true});
const previous = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, 'utf8')) : {runs: []};
fs.writeFileSync(out, JSON.stringify({runs: [...previous.runs, {time: new Date().toISOString(), results}]}, null, 2) + '\n');
console.log('wrote', path.relative(process.cwd(), out));
