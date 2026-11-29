import test from 'node:test';
import assert from 'node:assert/strict';
import {RewardLedger, type LearnStat} from '../../packages/contracts/src/reward.ts';
import type {Ranker, WorldCell} from '../../packages/worker/src/engines/flutter/explore-driver.ts';
import type {ExploreAction} from '../../packages/worker/src/engines/flutter/explore-graph.ts';
import {
  actionKeyFor, armsFrom, backoffKeys, CampaignPlanner, DualBehaviour, FIXED_BEHAVIOUR, fieldTypeOf, frontierScores, HUMAN_BEHAVIOUR_TARGETS, INPUT_CLASSES, inputFor,
  LevelRanker, RANK_LEVELS, seededRandom, StatTable,
} from '../../packages/worker/src/engines/flutter/explore-rank.ts';
import {getLearnStats, mergeLearnStatsInto, prepareLearnStatsBatch} from '../../apps/coordinator/src/services/learn-stats.ts';

const act = (id: string, label: string, kind: ExploreAction['kind'] = 'button', extra: Partial<ExploreAction> = {}): ExploreAction => ({
  id, controlKey: id, kind, label, hint: '', identifier: '', obscured: false, focused: false, enabled: true,
  box: {left: 0, top: 0, right: 100, bottom: 40}, center: [50, 20], ...extra,
});
const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const SEEDS = Array.from({length: 10}, (_, i) => i + 1);

// ---------------------------------------------------------------------------------------------------------------
// Unit behaviour of each level.
// ---------------------------------------------------------------------------------------------------------------

test('LevelRanker implements the seam; every level switches off to its ablation arm', () => {
  const off: Ranker = new LevelRanker({levels: [], seed: 1});
  const cands = [act('a', 'Help'), act('b', 'Next')];
  const ctx = {route: '/x', stateId: 's', step: 1, seed: 1};
  assert.deepEqual(off.levels, []);
  assert.equal(off.rankActions(ctx, cands), cands, 'L2 off: rule order, same array');
  assert.equal(off.chooseInput!(ctx, act('f', 'Amount', 'textField')), undefined, 'L3 off: ruleTextForField');
  assert.equal(off.chooseFrontier!([{stateId: 's', route: '/x', untriedActions: 3, visits: 1} as WorldCell]), undefined, 'L1 off: nearest frontier');
  const r = new LevelRanker({levels: [], seed: 1, arms: ['a', 'b', 'c']});
  assert.deepEqual([r.campaign.choose(), r.campaign.choose(), r.campaign.choose(), r.campaign.choose()], ['a', 'b', 'c', 'a'], 'L0 off: uniform rotation');
  assert.deepEqual(r.behaviour.choose('fast'), FIXED_BEHAVIOUR, 'L4 off: fixed defaults');
  assert.deepEqual(new LevelRanker().levels, RANK_LEVELS);
});

test('seeded: the same seed gives the same choices', () => {
  const draw = (seed: number) => {
    const r = new LevelRanker({seed, arms: ['a', 'b', 'c', 'd']});
    const field = act('f', 'Phone number', 'textField');
    return [...Array.from({length: 12}, () => r.campaign.choose()), ...Array.from({length: 9}, (_, i) => r.chooseInput({route: '/f', stateId: 's', step: i, seed}, field)!.inputClass), JSON.stringify(r.behaviour.choose('fast'))];
  };
  assert.deepEqual(draw(7), draw(7));
  assert.notDeepEqual(draw(7), draw(8));
});

test('L2 back-off keys: route+label → label → control kind', () => {
  const k = actionKeyFor('/onboarding/3', act('n', 'Next'));
  assert.deepEqual(backoffKeys(k), [k, '*|tap|button|next', '*|tap|button']);
  assert.deepEqual(backoffKeys('/feed|scroll|DOWN'), ['/feed|scroll|DOWN', '*|scroll|DOWN', '*|scroll']);
  // "Skip" learned on one screen transfers to a never-seen screen.
  const r = new LevelRanker({levels: ['L2'], seed: 1});
  for (let i = 0; i < 5; i++) {
    r.credit('L2', actionKeyFor(`/intro/${i}`, act('s', 'Skip')), 3);
    r.credit('L2', actionKeyFor(`/intro/${i}`, act('h', 'Help')), -0.25);
  }
  const ranked = r.rankActions({route: '/brand-new', stateId: 'z', step: 1, seed: 1}, [act('h2', 'Help'), act('i', 'Info'), act('s2', 'Skip')]);
  assert.equal(ranked[0].label, 'Skip');
  assert.equal(ranked[ranked.length - 1].label, 'Help');
});

test('L3 inputs: field types, classes incl. Devanagari and Nepali numerals, never a secret', () => {
  assert.equal(fieldTypeOf(act('p', 'Password', 'textField', {obscured: true})), 'secret');
  assert.equal(fieldTypeOf(act('e', 'Email address', 'textField')), 'email');
  assert.equal(fieldTypeOf(act('m', 'Mobile', 'textField')), 'phone');
  assert.equal(fieldTypeOf(act('a', 'Amount', 'textField')), 'number');
  assert.equal(inputFor('phone', 'nepali-numerals'), '५५५०१००००१');
  assert.match(inputFor('number', 'nepali-numerals')!, /^[०-९]+$/);
  assert.match(inputFor('text', 'unicode')!, /[ऀ-ॿ]/);
  assert.equal(inputFor('text', 'empty'), '');
  assert.ok(inputFor('name', 'long')!.length >= 256);
  assert.match(inputFor('email', 'pasted')!, /^\s+.+\s+$/);
  assert.equal(inputFor('secret', 'valid'), undefined);
  const r = new LevelRanker({levels: ['L3'], seed: 3});
  assert.equal(r.chooseInput({route: '/l', stateId: 's', step: 1, seed: 3}, act('p', 'Password', 'textField', {obscured: true})), undefined);
  const seen = new Set(Array.from({length: INPUT_CLASSES.length}, (_, i) => {
    const c = r.chooseInput({route: '/f', stateId: 's', step: i, seed: 3}, act('f', 'Name', 'textField'))!;
    r.credit('L3', c.inputClass, 0);
    return c.inputClass;
  }));
  assert.equal(seen.size, INPUT_CLASSES.length, 'every class is tried before exploiting');
});

test('L1 frontier score = untried × route novelty × staleness ÷ √(visits+1)', () => {
  const t = (min: number) => new Date(Date.UTC(2026, 10, 29, 0, min)).toISOString();
  const cell = (stateId: string, route: string, untried: number, visits: number, lastMin: number, stale = false): WorldCell =>
    ({project: 'p', platform: 'android', buildFamily: 'b', stateId, route, firstSeenAt: t(0), lastSeenAt: t(lastMin), visits, untriedActions: untried, stale});
  const cells = [cell('a', '/x', 4, 3, 30), cell('b', '/y', 4, 0, 30), cell('c', '/y', 4, 0, 0), cell('d', '/z', 0, 0, 0), cell('e', '/w', 4, 0, 30, true)];
  const s = Object.fromEntries(frontierScores(cells).map(({cell: c, score}) => [c.stateId, score]));
  assert.equal(s.d, 0, 'no untried actions');
  assert.ok(Math.abs(s.b - 4) < 1e-9, 'fresh unvisited route, seen now: 4 × 1 × 1 ÷ 1');
  assert.ok(Math.abs(s.c - 4 * 4) < 1e-9, '30 minutes stale: ×4');
  assert.ok(Math.abs(s.a - (4 / (1 + Math.log(4))) / 2) < 1e-9, 'visited 3 times on a visited route');
  assert.ok(Math.abs(s.e - 8) < 1e-9, 'stale flag doubles');
  assert.equal(new LevelRanker({levels: ['L1']}).chooseFrontier(cells)?.stateId, 'c');
});

test('L0 Thompson sampling keeps a 5% floor on every arm, even when one arm dominates', () => {
  const arms = armsFrom({strategy: ['rule', 'ai'], persona: ['new'], accountRole: ['viewer', 'host'], deviceClass: ['phone'], featureArea: ['live']});
  assert.equal(arms.length, 4);
  assert.match(arms[0].key, /^strategy=rule;persona=new;role=viewer;device=phone;area=live$/);
  const p = new CampaignPlanner(arms, {seed: 9});
  p.observe(arms[3].key, 1000, 10);
  for (const a of arms.slice(0, 3)) p.observe(a.key, -10, 10);
  const counts = new Map<string, number>();
  const N = 4000;
  for (let i = 0; i < N; i++) { const k = p.choose(); counts.set(k, (counts.get(k) ?? 0) + 1); }
  for (const a of arms) assert.ok((counts.get(a.key) ?? 0) / N >= 0.05 - 1 / N, `${a.key} ${(counts.get(a.key) ?? 0) / N}`);
  assert.ok((counts.get(arms[3].key) ?? 0) / N > 0.7);
  assert.equal(p.floorBinding, false);
  assert.equal(new CampaignPlanner(Array.from({length: 20}, (_, i) => `a${i}`)).floorBinding, true);
  assert.throws(() => new CampaignPlanner([]));
});

test('learn_stats: deltas export once, import pools, and the plain shape round-trips', () => {
  const r = new LevelRanker({seed: 2, arms: ['x', 'y']});
  r.credit('L2', actionKeyFor('/a', act('n', 'Next')), 2);
  r.credit('L3', 'number|boundary', 1);
  r.credit('L1', 'cell-1', 0.5);
  r.credit('L0', 'x', 0.8);
  r.behaviour.observe('fast', {thinkMs: 250, tapHoldMs: 45, swipeMs: 180, settleMs: 350}, {newState: true, newRoute: false, changed: true, newFindings: 0, elapsedMs: 900});
  const delta = r.exportLearnStats(true);
  assert.deepEqual([...new Set(delta.map((s) => s.level))].sort(), ['L0', 'L1', 'L2', 'L3', 'L4']);
  assert.ok(delta.every((s) => Object.keys(s).sort().join() === 'key,level,mean,n'));
  assert.ok(delta.some((s) => s.level === 'L2' && s.key === '*|tap|button|next' && s.n === 1 && s.mean === 2), 'back-off keys are shared too');
  assert.deepEqual(r.exportLearnStats(), [], 'committed deltas are not exported twice');
  // A second worker imports the pooled stats and benefits from them.
  const other = new LevelRanker({levels: ['L2', 'L3'], seed: 5});
  other.importLearnStats(JSON.parse(JSON.stringify(delta)) as LearnStat[]);
  const ranked = other.rankActions({route: '/fresh', stateId: 'q', step: 0, seed: 5}, [act('h', 'Help'), act('n2', 'Next')]);
  assert.equal(ranked[0].label, 'Next');
  assert.equal(other.inputs.stats.get('number|boundary').n, 1);
  const t = new StatTable('L1');
  t.import([{level: 'L1', key: 'k', n: 2, mean: 1}, {level: 'L2', key: 'k', n: 5, mean: 9}]);
  t.observe('k', 4);
  assert.deepEqual(t.get('k'), {level: 'L1', key: 'k', n: 3, mean: 2});
  assert.deepEqual(t.export(), [{level: 'L1', key: 'k', n: 1, mean: 4}]);
});

test('coordinator learn-stats service: validated, pre-merged, pooled in one upsert', async () => {
  const queries: {sql: string; params?: unknown[]}[] = [];
  const db = {query: async (sql: string, params?: unknown[]) => (queries.push({sql, params}), {rows: [{level: 'L2', key: 'k', n: '3', mean: '0.5'}]})};
  const prep = prepareLearnStatsBatch([{level: 'L2', key: 'k', n: 1, mean: 1}, {level: 'L2', key: 'k', n: 1, mean: 0}, {level: 'L7', key: 'k', n: 1, mean: 1}, {level: 'L3', key: 'z', n: 0, mean: 1}]);
  assert.deepEqual(prep, {rows: [{level: 'L2', key: 'k', n: 2, mean: 0.5}], rejected: 1});
  assert.deepEqual(await mergeLearnStatsInto(db, 'nepolive/android', [{level: 'L2', key: 'k', n: 1, mean: 1}, {level: 'L2', key: 'k', n: 3, mean: 5}]), {merged: 1, rejected: 0});
  assert.match(queries[0].sql, /ON CONFLICT \(scope, level, key\) DO UPDATE/);
  assert.match(queries[0].sql, /learn_stats\.n \* learn_stats\.mean \+ excluded\.n \* excluded\.mean/);
  assert.deepEqual(queries[0].params, ['nepolive/android', ['L2'], ['k'], [4], [4]]);
  assert.deepEqual(await mergeLearnStatsInto(db, 'nepolive/android', []), {merged: 0, rejected: 0});
  assert.equal(queries.length, 1, 'empty batch: no query');
  await assert.rejects(mergeLearnStatsInto(db, 'bad scope;drop', []), /scope/);
  await assert.rejects(mergeLearnStatsInto(db, 'ok', Array.from({length: 5001}, () => ({level: 'L2', key: 'k', n: 1, mean: 1}))), /too large/);
  const got = await getLearnStats(db, 'nepolive/android', {level: 'L2', keys: ['k'], limit: 10});
  assert.deepEqual(got, [{level: 'L2', key: 'k', n: 3, mean: 0.5}]);
  assert.deepEqual(queries[1].params, ['nepolive/android', 'L2', ['k'], 10]);
  await assert.rejects(getLearnStats(db, 'ok', {level: 'L9' as any}), /level/);
});

// ---------------------------------------------------------------------------------------------------------------
// Quick ablations on a seeded toy app (not bar I2: I2 is measured on `ta-gym` and the fixture).
// ---------------------------------------------------------------------------------------------------------------

const DECOYS = ['Help', 'Info', 'Like', 'Share', 'Settings', 'About', 'Terms'];

/** L2 toy: a chain of onboarding-like screens; only "Next"/"Skip" advance, decoys do nothing. Returns screens reached. */
function l2Toy(seed: number, levels: LevelRanker['levels'], budget = 120): number {
  const ranker = new LevelRanker({levels, seed});
  const ledger = new RewardLedger({onCredit: (lv, k, r) => ranker.credit(lv, k, r)});
  let screen = 0;
  const tried = new Set<string>();
  const screenActions = (i: number) => {
    const r = seededRandom(seed * 104729 + i);
    const acts = [...DECOYS].sort(() => r() - 0.5).slice(0, 5).map((l, j) => act(`${i}-${j}`, l));
    acts.splice(Math.floor(r() * (acts.length + 1)), 0, act(`${i}-go`, r() < 0.5 ? 'Next' : 'Skip'));
    return acts;
  };
  for (let step = 1; step <= budget; step++) {
    const route = `/onboarding/${screen}`;
    const all = screenActions(screen);
    // Rule order: untried controls first, in screen order (today's `actionPriority`).
    const rule = [...all.filter((a) => !tried.has(a.id)), ...all.filter((a) => tried.has(a.id))];
    const chosen = ranker.rankActions({route, stateId: `s${screen}`, step, seed}, rule)[0];
    tried.add(chosen.id);
    const creditKeys = {L2: ranker.actionKey({route}, chosen)};
    if (chosen.label === 'Next' || chosen.label === 'Skip') {
      screen++;
      ledger.observe({kind: 'new-cell', step, source: 'semantics', key: `s${screen}`, creditKeys});
    } else ledger.observe({kind: 'no-change', step, source: 'driver', creditKeys});
  }
  return screen;
}

test('toy ablation L2: back-off UCB reaches more screens than rule order', (t) => {
  const on = SEEDS.map((s) => l2Toy(s, ['L2'])), off = SEEDS.map((s) => l2Toy(s, []));
  t.diagnostic(`L2 screens reached in 120 steps, 10 seeds: on median ${median(on)} [${on}], off median ${median(off)} [${off}]`);
  assert.ok(median(on) > median(off) * 1.5, `on ${median(on)} off ${median(off)}`);
  assert.ok(on.filter((v, i) => v > off[i]).length >= 8);
});

/** L3 toy: each form has an amount field whose planted defect fires only on Nepali numerals or boundary values. */
function l3Toy(seed: number, levels: LevelRanker['levels'], forms = 40): number {
  const ranker = new LevelRanker({levels, seed});
  const ledger = new RewardLedger({onCredit: (lv, k, r) => ranker.credit(lv, k, r)});
  let findings = 0;
  for (let f = 0; f < forms; f++) {
    const field = act(`amount-${f}`, 'Amount', 'textField');
    const ctx = {route: `/pay/${f}`, stateId: `form${f}`, step: f + 1, seed};
    const choice = ranker.chooseInput(ctx, field);
    const text = choice?.text ?? '25'; // ruleTextForField's default for this field
    const fires = /[०-९]/.test(text) || text === '-1' || text === '2147483648';
    const creditKeys = choice ? {L3: choice.inputClass} : {};
    if (fires) { findings++; ledger.observe({kind: 'candidate-finding-e1', step: f + 1, source: 'check', key: `parse-error:/pay/${f}`, creditKeys}); }
    else ledger.observe({kind: 'no-change', step: f + 1, source: 'driver', creditKeys});
  }
  return findings;
}

test('toy ablation L3: the input bandit finds input-dependent defects ruleTextForField never triggers', (t) => {
  const on = SEEDS.map((s) => l3Toy(s, ['L3'])), off = SEEDS.map((s) => l3Toy(s, []));
  t.diagnostic(`L3 planted input defects found in 40 forms, 10 seeds: on median ${median(on)} [${on}], off median ${median(off)} [${off}]`);
  assert.equal(median(off), 0);
  assert.ok(median(on) >= 20, `on ${median(on)}`);
});

/** L1 toy: rich screens (many controls that reveal more) and poor ones; returns new cells found in `returns` visits. */
function l1Toy(seed: number, levels: LevelRanker['levels'], returns = 80): number {
  const rand = seededRandom(seed * 31337);
  const ranker = new LevelRanker({levels, seed});
  type Cell = WorldCell & {rich: boolean; order: number};
  let clock = 0, next = 0;
  const at = () => new Date(Date.UTC(2026, 10, 29) + clock * 20_000).toISOString();
  const mk = (): Cell => {
    const rich = rand() < 0.3;
    const id = next++;
    return {project: 'toy', platform: 'gym', buildFamily: 'b', stateId: `c${id}`, route: `/r${id % 9}`, firstSeenAt: at(), lastSeenAt: at(), visits: 1, untriedActions: rich ? 6 : 1, stale: false, rich, order: id};
  };
  const cells: Cell[] = [mk(), mk(), mk()];
  let found = 0;
  for (let i = 0; i < returns; i++) {
    clock++;
    const frontier = cells.filter((c) => c.untriedActions > 0);
    if (!frontier.length) break;
    // Ablation ("nearest frontier"): the most recently discovered cell with untried actions.
    const chosen = (ranker.chooseFrontier(frontier) as Cell | undefined) ?? frontier.reduce((a, b) => (b.order > a.order ? b : a));
    chosen.visits++;
    chosen.lastSeenAt = at();
    chosen.untriedActions--;
    if (rand() < (chosen.rich ? 0.7 : 0.1)) { cells.push(mk()); found++; }
  }
  return found;
}

test('toy ablation L1: the frontier score finds more new cells per return than nearest frontier', (t) => {
  const on = SEEDS.map((s) => l1Toy(s, ['L1'])), off = SEEDS.map((s) => l1Toy(s, []));
  t.diagnostic(`L1 new cells in 80 returns, 10 seeds: on median ${median(on)} [${on}], off median ${median(off)} [${off}]`);
  assert.ok(median(on) > median(off), `on ${median(on)} off ${median(off)}`);
});

/** L0 toy: 5 arms with different reward per device-minute; 10-minute slots. Returns total reward. */
function l0Toy(seed: number, levels: LevelRanker['levels'], slots = 120): {total: number; pulls: Map<string, number>} {
  const truth: Record<string, number> = {a: 0.2, b: 0.5, c: 1.0, d: 0.3, e: 2.0};
  const ranker = new LevelRanker({levels, seed, arms: Object.keys(truth)});
  const rand = seededRandom(seed * 4099);
  let total = 0;
  const pulls = new Map<string, number>();
  for (let s = 0; s < slots; s++) {
    const arm = ranker.campaign.choose();
    pulls.set(arm, (pulls.get(arm) ?? 0) + 1);
    let r = 0;
    for (let m = 0; m < 10; m++) r += truth[arm] + (rand() - 0.5) * 2;
    total += r;
    ranker.campaign.observe(arm, r, 10);
  }
  return {total, pulls};
}

test('toy ablation L0: Thompson sampling earns more reward per device-minute than uniform rotation, floor kept', (t) => {
  const on = SEEDS.map((s) => l0Toy(s, ['L0'])), off = SEEDS.map((s) => l0Toy(s, []));
  const per = (x: {total: number}) => Math.round((x.total / 1200) * 1000) / 1000;
  t.diagnostic(`L0 reward per device-minute over 120 ten-minute slots, 10 seeds: on median ${median(on.map(per))}, off median ${median(off.map(per))}; min pulls of any arm (on) ${Math.min(...on.flatMap((r) => [...r.pulls.values()]))}/120`);
  assert.ok(median(on.map((x) => x.total)) > median(off.map((x) => x.total)) * 1.3, `on ${median(on.map((x) => x.total))} off ${median(off.map((x) => x.total))}`);
  for (const run of on) for (const arm of ['a', 'b', 'c', 'd', 'e']) assert.ok((run.pulls.get(arm) ?? 0) >= 0.05 * 120, `arm ${arm} starved: ${run.pulls.get(arm)}`);
});

/** L4 toy: the app reacts only when settle ≥ 700 ms and the hold ≥ 80 ms. Returns useful steps per minute and humanness. */
function l4Toy(seed: number, levels: LevelRanker['levels'], mode: 'fast' | 'human', steps = 400) {
  const ranker = new LevelRanker({levels, seed});
  let elapsed = 0, useful = 0, dev = 0;
  for (let i = 0; i < steps; i++) {
    const p = ranker.behaviour.choose(mode);
    const changed = p.settleMs >= 700 && p.tapHoldMs >= 80;
    const ms = p.thinkMs + p.tapHoldMs + p.settleMs;
    elapsed += ms;
    if (changed) useful++;
    dev += Math.abs(Math.log(p.thinkMs / HUMAN_BEHAVIOUR_TARGETS.thinkMs));
    ranker.behaviour.observe(mode, p, {newState: false, newRoute: false, changed, newFindings: 0, elapsedMs: ms});
  }
  return {perMinute: useful / (elapsed / 60_000), humanness: dev / steps, best: ranker.behaviour.best(mode)};
}

test('toy ablation L4: fast mode beats fixed timing on useful steps per minute; human mode stays nearer human timing', (t) => {
  const fastOn = SEEDS.map((s) => l4Toy(s, ['L4'], 'fast')), fixed = SEEDS.map((s) => l4Toy(s, [], 'fast')), human = SEEDS.map((s) => l4Toy(s, ['L4'], 'human'));
  const r2 = (x: number) => Math.round(x * 100) / 100;
  t.diagnostic(`L4 useful steps/min, 400 steps, 10 seeds: fast median ${r2(median(fastOn.map((x) => x.perMinute)))}, fixed median ${r2(median(fixed.map((x) => x.perMinute)))}, human median ${r2(median(human.map((x) => x.perMinute)))}; mean |ln(think/1100)|: human ${r2(median(human.map((x) => x.humanness)))}, fast ${r2(median(fastOn.map((x) => x.humanness)))}, fixed ${r2(median(fixed.map((x) => x.humanness)))}`);
  assert.ok(median(fastOn.map((x) => x.perMinute)) > median(fixed.map((x) => x.perMinute)), `fast ${median(fastOn.map((x) => x.perMinute))} fixed ${median(fixed.map((x) => x.perMinute))}`);
  assert.ok(median(human.map((x) => x.humanness)) < median(fastOn.map((x) => x.humanness)), 'human mode closer to human think time');
  assert.ok(fastOn.filter((x) => x.best.settleMs === 700).length >= 6, 'fast mode converges to the shortest settle that works');
  const dual = new DualBehaviour(seededRandom(1));
  assert.notEqual(dual.fast, dual.human);
});
