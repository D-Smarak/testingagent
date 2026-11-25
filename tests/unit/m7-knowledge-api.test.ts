import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {getPersonaMatrix, getTargetKnowledge, knowledgeRefs, pruneTargetLearned} from '../../apps/coordinator/src/services/target-knowledge.ts';
import {mergeLearnedMemory} from '../../packages/worker/src/engines/flutter/memory-reflect.ts';

const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const config = {knowledge: {memoryFile: 'targets/app/MEMORY.md', skillsDir: 'targets/app/skills'}};

function sandbox() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-kapi-'));
  fs.mkdirSync(path.join(base, 'targets/app/skills'), {recursive: true});
  const human = '# App\n\n## Global\n- Human fact.\n';
  const {updated} = mergeLearnedMemory(human, ['Route /cart: control "Pay" produced no UI change across 3 taps.', 'API GET /x: high-frequency 2xx polling storm (12x) observed during navigation.']);
  fs.writeFileSync(path.join(base, 'targets/app/MEMORY.md'), updated);
  fs.writeFileSync(path.join(base, 'targets/app/skills/cart.md'), '---\nname: cart\nsummary: Cart screen playbook.\nroutes: [/cart]\nsurfaces: [mobile-explore, diagnose]\n---\n- Tap Checkout.\n');
  return {base, human, file: path.join(base, 'targets/app/MEMORY.md')};
}

test('knowledge view lists human headings, learned bullets with ids and the skill tree', () => {
  const {base} = sandbox();
  try {
    const k = getTargetKnowledge(config, base);
    assert.deepEqual(k.memory.humanSections.map((s: any) => s.heading), ['Global']);
    assert.equal(k.memory.learned.length, 2);
    assert.deepEqual(k.memory.audit, []);
    assert.equal(k.skills[0].name, 'cart');
    assert.deepEqual(knowledgeRefs({targets: [{kind: 'flutter', explorer: {memoryFile: 'targets/x/MEMORY.md'}}]}), {memoryFile: 'targets/x/MEMORY.md', skillsDir: 'targets/x/skills'});
  } finally {
    fs.rmSync(base, {recursive: true, force: true});
  }
});

test('prune removes only learned bullets, needs the current sha256, and leaves human bytes identical', () => {
  const {base, human, file} = sandbox();
  try {
    const before = fs.readFileSync(file, 'utf8');
    const k = getTargetKnowledge(config, base);
    assert.throws(() => pruneTargetLearned(config, {ids: [k.memory.learned[0].id], sha256: '0'.repeat(64)}, base), (e: any) => e.statusCode === 409);
    assert.throws(() => pruneTargetLearned(config, {ids: [], sha256: k.memory.sha256}, base), (e: any) => e.statusCode === 400);
    const r = pruneTargetLearned(config, {ids: [k.memory.learned[0].id], sha256: k.memory.sha256}, base);
    assert.equal(r.removed, 1);
    assert.equal(r.remaining, 1);
    const after = fs.readFileSync(file, 'utf8');
    assert.ok(after.startsWith(human.trimEnd()));
    assert.equal(sha(after), r.sha256);
    assert.notEqual(sha(before), r.sha256);
    assert.deepEqual(fs.readdirSync(path.dirname(file)).filter(f => f.endsWith('.tmp')), [], 'no temp files left behind');
  } finally {
    fs.rmSync(base, {recursive: true, force: true});
  }
});

test('symlinked memory files are refused', () => {
  const {base, file} = sandbox();
  try {
    fs.renameSync(file, path.join(base, 'real.md'));
    fs.symlinkSync(path.join(base, 'real.md'), file);
    assert.deepEqual(getTargetKnowledge(config, base).issues, ['memory-path-refused']);
    assert.throws(() => pruneTargetLearned(config, {ids: ['deadbeef'], sha256: '0'.repeat(64)}, base), (e: any) => e.statusCode === 404);
  } finally {
    fs.rmSync(base, {recursive: true, force: true});
  }
});

test('persona matrix aggregates mobile-explore job details by persona and display variant', async () => {
  const rows = [
    {id: 'j1', created_at: '2026-11-24', details: {persona: 'unicode-a11y', strategy: 'ai', uniqueRoutes: 10, uniqueApiOpsCount: 30, confirmedDefectsCount: 2, modelStats: {tokens: 1000}, displayOverrides: {variant: '@2x-dark'}}},
    {id: 'j2', created_at: '2026-11-23', details: {persona: 'unicode-a11y', strategy: 'ai', uniqueRoutes: 6, uniqueApiOpsCount: 20, confirmedDefectsCount: 1, modelStats: {tokens: 3000}, displayOverrides: {variant: '@2x-dark'}}},
    {id: 'j3', created_at: '2026-11-22', details: {persona: 'default', strategy: 'rule', uniqueRoutes: 8}},
  ];
  const m = await getPersonaMatrix({query: async () => ({rows})}, 'p');
  const a11y = m.find(r => r.persona === 'unicode-a11y')!;
  assert.equal(a11y.runs, 2);
  assert.equal(a11y.meanRoutes, 8);
  assert.equal(a11y.defects, 3);
  assert.equal(a11y.meanTokens, 2000);
  assert.equal(a11y.display, '@2x-dark');
  assert.equal(m.find(r => r.persona === 'default')!.display, 'default');
});
