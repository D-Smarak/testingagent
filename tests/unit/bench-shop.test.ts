import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {TEST_TYPES, benchSchema} from '../../packages/contracts/src/index.ts';

const root = path.resolve(import.meta.dirname, '../..');
const fixture = path.join(root, 'fixtures/ta-bench-shop');
const [{start}, {DEFECTS, probe, manifestDefects}, {buildCode}] = await Promise.all(['server.mjs', 'defects.mjs', 'code.mjs'].map(f => import(path.join(fixture, f)))) as any[];

test('every test type has its own planted defect, and the manifest lists them', () => {
  assert.deepEqual(TEST_TYPES.filter(t => !DEFECTS.some((d: any) => d.testType === t.key)).map(t => t.key), []);
  const {bench} = JSON.parse(fs.readFileSync(path.join(root, 'targets/ta-bench-shop/project.json'), 'utf8'));
  assert.deepEqual(benchSchema.parse(bench), {variant: 'planted', defects: manifestDefects()});
});

for (const variant of ['planted', 'clean'] as const) {
  test(`the ${variant} bench ${variant === 'planted' ? 'really has every planted defect' : 'has none of them'}`, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-shop-'));
    const {server, port} = await start(0, '127.0.0.1', {defects: variant === 'planted' ? 'all' : 'none'});
    t.after(() => (server.close(), server.closeAllConnections(), fs.rmSync(dir, {recursive: true, force: true})));
    const c = probe(`http://127.0.0.1:${port}`, buildCode(path.join(dir, 'code'), variant, {nodeModules: path.join(root, 'node_modules')}));
    const wrong: string[] = [];
    for (const d of DEFECTS) {
      await c.post('/__reset');
      if (Boolean(await d.check(c)) !== (variant === 'planted')) wrong.push(d.id);
    }
    assert.deepEqual(wrong, []);
  });
}

test('a defect can be planted alone, so no defect hides behind another', async t => {
  // The code base has no single-defect version; these are the defects of the running shop.
  const served = DEFECTS.filter((d: any) => !/^(code:|repo:|CLIENT )/.test(d.location));
  const wrong: string[] = [];
  for (const d of served) {
    const {server, port} = await start(0, '127.0.0.1', {defects: [d.id]});
    try {
      if (!(await d.check(probe(`http://127.0.0.1:${port}`, '')))) wrong.push(d.id);
    } finally {
      server.close();
      server.closeAllConnections();
    }
  }
  assert.deepEqual(wrong, []);
});
