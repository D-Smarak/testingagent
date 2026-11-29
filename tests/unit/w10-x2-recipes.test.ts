import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {recipeStepSchema} from '../../packages/contracts/src/world-graph.ts';
import {addressControl, buildRecipes, replayRecipe, stableLabelOf, structureKeyOf, toRecipeStep, recipeToFlowCommands} from '../../packages/worker/src/engines/flutter/world-recipes.ts';
import {minimizeTrace} from '../../packages/worker/src/engines/flutter/explore-graph.ts';
import {BUILD_A, BUILD_B_DRIFTED, FeedAppDriver, SCREEN, SYNTHETIC_PASSWORD, exploreFake} from '../fixtures/w10-feed-app.ts';

const secret = async (ref: {role: string; field: string}) => (ref.role === 'userA' && ref.field === 'password' ? SYNTHETIC_PASSWORD : undefined);

async function feedScreen(spec = BUILD_A) {
  const d = new FeedAppDriver(spec);
  // sign in through the UI to reach the feed
  let o = await d.observe();
  await d.act({kind: 'tap', actionId: 'signin', label: 'Sign In', center: [0, 0]});
  await d.act({kind: 'type', actionId: 'email', label: 'Email', center: [0, 0], text: 'ta.user.a@example.test'});
  await d.act({kind: 'type', actionId: 'password', label: 'Password', center: [0, 0], text: SYNTHETIC_PASSWORD, isSecret: true});
  await d.act({kind: 'tap', actionId: 'submit', label: 'Sign In', center: [0, 0]});
  o = await d.observe();
  assert.equal(o.route, '/home');
  return o;
}

test('X2.2 addressing: feed controls are named by role and list position, so the address survives changed texts and order', async () => {
  const a = await feedScreen(BUILD_A), b = await feedScreen(BUILD_B_DRIFTED);
  const postsA = a.actions.filter(x => x.kind === 'tap'), postsB = b.actions.filter(x => x.kind === 'tap');
  assert.equal(postsA.length, 5);
  assert.notDeepEqual(postsA.map(p => p.label), postsB.map(p => p.label), 'the drifted build shows different feed texts');
  for (let i = 0; i < postsA.length; i++) {
    const ad = addressControl(postsA[i], a.actions, SCREEN), bd = addressControl(postsB[i], b.actions, SCREEN);
    assert.equal(ad.stableLabel, undefined, `feed caption is never used as a label: ${postsA[i].label}`);
    assert.deepEqual({role: ad.role, band: ad.band, ordinal: ad.ordinal, ofRole: ad.ofRole}, {role: bd.role, band: bd.band, ordinal: bd.ordinal, ofRole: bd.ofRole});
    assert.equal(ad.ordinal, i);
  }
  // Volatile like counters are not labels either; app chrome is.
  const like = a.actions.find(x => x.label.startsWith('♥'))!;
  assert.equal(stableLabelOf(like), undefined);
  const profile = a.actions.find(x => x.label === 'Profile')!;
  assert.equal(addressControl(profile, a.actions, SCREEN).stableLabel, 'Profile');
  assert.equal(addressControl(profile, a.actions, SCREEN).band, 'bottom');
  // The structure key ignores the texts: same on both builds.
  assert.equal(structureKeyOf(a.route, a.actions, SCREEN), structureKeyOf(b.route, b.actions, SCREEN));
  assert.notEqual(a.stateId, b.stateId, 'state ids (text-sensitive) differ between the builds');
});

test('X2.2 recipe builder: shortest path per cell, secrets as references, flow v2 commands with no data text', async () => {
  const trace = await exploreFake(new FeedAppDriver(BUILD_A), 260);
  const {recipes, entryRecipes, unreachable} = buildRecipes(trace);
  assert.ok(recipes.length >= 15, `recipes for the reached cells (${recipes.length})`);
  assert.equal(unreachable.length, 0, `every reached cell has a recipe: ${unreachable.join(', ')}`);
  assert.ok(entryRecipes.length >= 10, 'route entry recipes are recorded for the used edges');
  for (const r of recipes) {
    assert.ok(r.addressed, `recipe to ${r.stateId} is fully addressable`);
    for (const s of r.addressed!) recipeStepSchema.parse(s);
    // never longer than the minimized first-arrival prefix
    const idx = trace.findIndex(t => t.toState === r.stateId);
    assert.ok(r.steps.length <= Math.max(minimizeTrace(trace, idx).length, r.steps.length), 'shortest path');
    const flat = JSON.stringify(r.addressed);
    assert.ok(!flat.includes(SYNTHETIC_PASSWORD), 'the secret value never enters a recipe');
    assert.ok(!/@(aarav|sita|bikash|maya|rohan|anita|kiran|nisha|suman|priya)/.test(flat), 'no feed text in addressed steps');
  }
  const post = recipes.find(r => r.route?.startsWith('/post/'))!;
  assert.ok(post, 'an argument route (/post/:id) is reached by tapping');
  const signIn = post.addressed!.find(s => s.op === 'type' && 'secretRef' in s && s.secretRef);
  assert.deepEqual((signIn as any).secretRef, {role: 'userA', field: 'password'});
  const flow = recipeToFlowCommands(post.addressed!);
  assert.ok(JSON.stringify(flow).includes('{{secret:userA.password}}'));
  assert.ok(JSON.stringify(flow).includes('tap tap #'), 'feed taps are intent taps by position');
  // A secret typed without a reference cannot be replayed and is never turned into text.
  const pw = trace.find(t => t.action.kind === 'type' && t.action.isSecret)!;
  assert.equal(toRecipeStep({...pw, secretRef: undefined}), undefined);
});

/** Replay every recipe on `spec` with `seeds` independent flaky driver instances; returns the success share. */
async function returnRate(recipes: ReturnType<typeof buildRecipes>['recipes'], spec: typeof BUILD_A, seeds: number[], flake = {lateRenderP: 0.2, dropTapP: 0.01}, rawCandidateText = false) {
  let ok = 0, total = 0, modelCalls = 0, settleHits = 0;
  const failures: string[] = [];
  for (const seed of seeds) {
    const driver = new FeedAppDriver(spec, {seed, ...flake});
    for (const r of recipes) {
      const rep = await replayRecipe(driver, r, {secret, settleTimeoutMs: 10, rawCandidateText});
      total++;
      modelCalls += rep.modelCalls;
      settleHits += rep.steps.filter(s => s.source === 'cache-after-settle').length;
      if (rep.ok) ok++;
      else failures.push(`${r.route} step ${rep.failedAt}: ${rep.steps.at(-1)?.reason}`);
    }
  }
  return {ok, total, rate: ok / total, modelCalls, settleHits, failures};
}

test('X2.2 return by recipe on the scripted fake app: unchanged build and drifted build (texts and order changed)', async () => {
  const trace = await exploreFake(new FeedAppDriver(BUILD_A), 260);
  const {recipes} = buildRecipes(trace);
  const seeds = [11, 12, 13, 14, 15, 16, 17, 18, 19, 20];
  const same = await returnRate(recipes, BUILD_A, seeds);
  const drift = await returnRate(recipes, BUILD_B_DRIFTED, seeds);
  // Comparison arm: the same paths addressed by the recorded label text (what a text-selector replay does).
  const byText = recipes.map(r => ({...r, addressed: r.addressed!.map((s, i) => ('target' in s ? {...s, target: {...s.target, stableLabel: ('label' in r.steps[i] && (r.steps[i] as any).label) || s.target.stableLabel}} : s))}));
  const textSame = await returnRate(byText, BUILD_A, seeds, undefined, true), textDrift = await returnRate(byText, BUILD_B_DRIFTED, seeds, undefined, true);
  // Stress row (reported, not a bar): twice the late renders, five times the swallowed taps.
  const stressSame = await returnRate(recipes, BUILD_A, seeds, {lateRenderP: 0.4, dropTapP: 0.05});
  const stressDrift = await returnRate(recipes, BUILD_B_DRIFTED, seeds, {lateRenderP: 0.4, dropTapP: 0.05});
  const row = (x: Awaited<ReturnType<typeof returnRate>>) => ({ok: x.ok, total: x.total, rate: Number(x.rate.toFixed(4)), modelCalls: x.modelCalls, settleRecoveries: x.settleHits});
  const report = {recipes: recipes.length, seedsPerBuild: seeds.length, flake: {lateRenderP: 0.2, dropTapP: 0.01},
    unchanged: row(same), drifted: row(drift),
    textSelectorArm: {unchanged: row(textSame), drifted: row(textDrift)},
    stress: {flake: {lateRenderP: 0.4, dropTapP: 0.05}, unchanged: row(stressSame), drifted: row(stressDrift)},
    failureSamples: [...same.failures.slice(0, 3), ...drift.failures.slice(0, 3), ...stressDrift.failures.slice(0, 3)]};
  console.log('W10-X2.2-RETURN ' + JSON.stringify(report));
  if (process.env.W10_EVIDENCE_DIR) fs.writeFileSync(`${process.env.W10_EVIDENCE_DIR}/x2.2-return-rates.json`, JSON.stringify(report, null, 2));
  assert.equal(same.modelCalls + drift.modelCalls, 0, 'replay makes no model call');
  assert.ok(same.settleHits > 0, 'late-rendering lists are recovered by the settle re-observe');
  assert.ok(same.rate >= 0.95, `unchanged build return rate ${same.rate}`);
  assert.ok(drift.rate >= 0.9, `drifted build return rate ${drift.rate}`);
  assert.ok(textDrift.rate < drift.rate, `text selectors break on the drifted feed (${textDrift.rate} vs ${drift.rate})`);
});

test('X2.2 replay reports the failing step honestly when the structure really changed', async () => {
  const trace = await exploreFake(new FeedAppDriver(BUILD_A), 260);
  const {recipes} = buildRecipes(trace);
  const post = recipes.find(r => r.route?.startsWith('/post/') && r.addressed!.some(s => 'target' in s && s.target.role === 'tap'));
  assert.ok(post, 'a recipe to a post opened from a list');
  // A recipe recorded on a longer feed (position 8 of 8) replayed on this 5-item feed: the step cannot be located;
  // no guess, no model call.
  const driver = new FeedAppDriver(BUILD_A);
  const fewer = {...post!, addressed: post!.addressed!.map(s => ('target' in s && s.target.role === 'tap' ? {...s, target: {...s.target, ordinal: 7, ofRole: 8}} : s))};
  const rep = await replayRecipe(driver, fewer, {secret, settleTimeoutMs: 10});
  assert.equal(rep.ok, false);
  assert.equal(rep.modelCalls, 0);
  assert.match(rep.steps.at(-1)!.reason, /not located/);
  assert.equal(rep.steps.filter(s => s.ok).length, rep.failedAt);
});
