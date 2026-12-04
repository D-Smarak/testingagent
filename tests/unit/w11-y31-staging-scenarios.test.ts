import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {parseProject, validateScenario, scenarioLaneDecision, isTestAccountRef, testAccountsOnly, type Scenario} from '../../packages/contracts/src/index.ts';

/** W11 Y3.1: the five NepoLive staging scenarios are valid, role-named, secret-free and backed by a label registry. */

const root = path.resolve(import.meta.dirname, '../..');
const DIR = path.join(root, 'targets/nepolive/scenarios-staging');
const raws = fs.readdirSync(DIR).filter(f => f.endsWith('.json') && f !== 'labels.json').sort().map(f => ({f, raw: JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'))}));
const registry = JSON.parse(fs.readFileSync(path.join(DIR, 'labels.json'), 'utf8'));
const project = parseProject(JSON.parse(fs.readFileSync(path.join(root, 'targets/nepolive/project.json'), 'utf8'))).value as any;

const stepsOf = (s: Scenario) => Object.values(s.steps).flat();
const tapTypeTexts = (s: Scenario) => stepsOf(s).flatMap(st => {
  if (st.kind === 'waitFor') return [st.sees.text];
  if (st.kind === 'ui' && (st.step.action === 'tap' || st.step.action === 'type')) return [st.step.target?.text ?? ''];
  return [];
}).filter(Boolean);

test('Y3.1: the five scenarios exist and validate', () => {
  assert.deepEqual(raws.map(r => r.raw.id).sort(), ['w11-chat-delivery-read', 'w11-follow-unfollow-counts', 'w11-gift-live-wallet', 'w11-last-item-race', 'w11-live-join-leave-counts']);
  for (const {f, raw} of raws) {
    const v = validateScenario(raw);
    assert.equal(v.ok, true, `${f}: ${JSON.stringify((v as any).errors)}`);
    assert.deepEqual(raw.lanes, ['staging-live'], f);
    assert.equal(f, `${raw.id}.json`);
  }
});

test('Y3.1: accounts are role names only, no credentials, typed text is TA-prefixed or a secret placeholder', () => {
  for (const {f, raw} of raws) {
    const text = JSON.stringify(raw);
    assert.ok(!/password|passwd|token":|@[a-z0-9-]+\.(com|np)/i.test(text.replace(/"tokenPattern"/g, '')), `${f} has credential-looking text`);
    for (const r of raw.roles) assert.ok(['user1', 'user2', 'host1', 'host2', 'seller1', 'seller2'].includes(r.account), `${f}: ${r.account}`);
    for (const st of Object.values(raw.steps).flat() as any[]) {
      if (st.kind === 'ui' && st.step.action === 'type') assert.match(st.step.text, /^(TA[ -]|\{\{secret:(user|host|seller)[12]\.username\}\}$|\d+$)/, `${f}: ${st.step.text}`);
    }
  }
});

test('Y3.1: every tapped, typed or awaited label is in the registry with a source file, verified unless flagged', () => {
  const keys = Object.keys(registry.labels);
  const known = (t: string) => keys.some(k => t === k || t.includes(k) || k.includes(t));
  for (const {f, raw} of raws) for (const t of tapTypeTexts(raw)) {
    if (/^TA[ -]/.test(t) || /^\{\{secret/.test(t)) continue;
    assert.ok(known(t), `${f}: label "${t}" is not in labels.json`);
  }
  for (const [k, e] of Object.entries<any>(registry.labels)) {
    assert.ok(e.file === null || e.file, k);
    if (e.kind !== 'server-data') assert.equal(e.verified, true, `registry label "${k}" not verified against source`);
  }
});

test('Y3.1: staging-live is a scenario lane and the target project declares it with accounts by reference', () => {
  const env = project.environments.find((e: any) => e.name === 'staging-live');
  assert.equal(env.kind, 'staging');
  assert.equal(env.origin, 'https://dev.nepolive.com');
  assert.deepEqual(Object.keys(env.accounts).sort(), ['host1', 'host2', 'seller1', 'seller2', 'user1', 'user2']);
  for (const ref of Object.values<string>(env.accounts)) {
    assert.match(ref, /^bao:testingagent\/targets\//);
    assert.equal(isTestAccountRef(ref), true, `${ref} must be a canary/test ref (D-36)`);
  }
  assert.equal(testAccountsOnly(env.accounts), true);
  const tgt = project.targets.find((t: any) => t.id === 'nepolive-android-stg');
  assert.equal(tgt.flavors.stg.packageName, 'com.nepolive.nepo_live.stg');
  const s = validateScenario(raws[0].raw);
  assert.ok(s.ok);
  const dec: any = scenarioLaneDecision(s.scenario, env, {testAccountsOnly: testAccountsOnly(env.accounts), clearState: false});
  assert.equal(dec.lane, 'staging-live');
});

test('Y3.1: the race scenario marks the loser-only steps optional and the others are not', () => {
  const race = raws.find(r => r.raw.id === 'w11-last-item-race')!.raw;
  const optional = (race.steps.user1 as any[]).filter(s => s.optional);
  assert.ok(optional.length >= 2);
  assert.ok((race.steps.seller1 as any[]).every(s => !s.optional));
});
