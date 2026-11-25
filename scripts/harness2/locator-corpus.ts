// Harness² v2: capture a REAL, frozen locator corpus from live UI through a warm session (no synthetic candidates).
//
//   npx tsx scripts/harness2/locator-corpus.ts --project ta-bench-shop --target shop-web --fixture-url http://127.0.0.1:18480
//
// For every page, candidates are captured in UI variant v1 and v2 (renamed + moved controls). The DOM structure is the
// same across variants (only text and CSS differ), so candidate index i in v1 IS index i in v2: exact ground truth.
// Output: tests/golden/locator-corpus-v1.json + .sha256 (never edited in place; add a new version instead).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {adminApi} from '../../packages/cli/src/api.ts';
import {root} from '../../apps/coordinator/src/config.ts';

const arg = (n: string, d?: string) => (process.argv.includes('--' + n) ? process.argv[process.argv.indexOf('--' + n) + 1] : d);
const project = arg('project', 'ta-bench-shop')!, fixture = arg('fixture-url', 'http://127.0.0.1:18480')!;
const out = path.join(root, 'tests/golden', arg('name', 'locator-corpus-v1.json')!);
if (fs.existsSync(out) && !process.argv.includes('--overwrite')) throw Error('Frozen corpus exists; write a new version instead: ' + out);
const pages = ['/', '/products', '/product/1', '/cart', '/checkout', '/login'];
const variant = (v: string) => fetch(fixture + '/__variant', {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({variant: v})});

const s = await adminApi('/sessions', {project, surface: 'web', targetId: arg('target', 'shop-web'), baseUrl: '/'}, undefined, 70_000);
if (!s.ready) throw Error('session not ready');
const cmd = (command: unknown) => adminApi(`/sessions/${s.sessionId}/commands`, {command, timeoutMs: 60_000}, undefined, 70_000);
const capture = async (route: string) => {
  await cmd({op: 'step', step: {action: 'goto', route}, screenshot: false});
  return (await cmd({op: 'snapshot', screenshot: false})).result;
};
const entries: any[] = [];
try {
  for (const route of pages) {
    await variant('v1');
    const a = await capture(route);
    await variant('v2');
    const b = await capture(route);
    if (a.candidates.length !== b.candidates.length) {
      console.warn(`skip ${route}: candidate count differs (${a.candidates.length} vs ${b.candidates.length})`);
      continue;
    }
    entries.push({route, viewport: a.viewport, v1: a.candidates, v2: b.candidates});
  }
} finally {
  await variant('v1');
  await adminApi(`/sessions/${s.sessionId}`, undefined, 'DELETE', 30_000).catch(() => undefined);
}
const body = JSON.stringify({version: 1, source: `live session ${s.sessionId} on ${project}`, capturedAt: new Date().toISOString(), pages: entries}, null, 1);
fs.writeFileSync(out, body + '\n');
fs.writeFileSync(out.replace(/\.json$/, '.sha256'), crypto.createHash('sha256').update(body + '\n').digest('hex') + '\n');
console.log(`Wrote ${entries.length} pages, ${entries.reduce((t, e) => t + e.v1.length, 0)} targets → ${path.relative(root, out)}`);
