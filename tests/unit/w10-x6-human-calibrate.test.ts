import test from 'node:test';
import assert from 'node:assert/strict';
import {HUMAN_PERSONAS, SeededHumanModel, type HumanParams} from '../../packages/worker/src/engines/flutter/explore-human.ts';
import {
  compareDistributions, extractFeatures, fitHumanModel, HUMAN_FEATURES, HUMAN_RECORDING_SCHEMA, HumanRecorder, ksCritical, ksStatistic,
  simulatedFeatures, simulateRecording, validateRecording, type HumanRecording,
} from '../../packages/worker/src/engines/flutter/explore-human-calibrate.ts';

const sessions = (params: Readonly<HumanParams>, base: number, n = 3, decisions = 600): HumanRecording[] =>
  Array.from({length: n}, (_, i) => simulateRecording(new SeededHumanModel(params, base + i), {seed: base + 100 + i, decisions, lane: 'local', id: `rec-${base + i}`}));

const rel = (a: number, b: number) => Math.abs(a - b) / Math.abs(b);

test('X6.4 recording format: synthetic lanes only, known shapes only, key kinds never characters', () => {
  const rec = sessions(HUMAN_PERSONAS.careful, 1, 1, 50)[0];
  assert.equal(rec.schema, HUMAN_RECORDING_SCHEMA);
  assert.deepEqual(validateRecording(rec), {ok: true});
  assert.ok(rec.events.some((e) => e.kind === 'key'));
  for (const e of rec.events) if (e.kind === 'key') assert.ok(['char', 'backspace', 'enter'].includes(e.key));
  // Nothing in the recording is a typed letter: every string value is an event kind, a key kind, or metadata.
  const strings = new Set<string>();
  JSON.stringify(rec, (_k, v) => { if (typeof v === 'string') strings.add(v); return v; });
  for (const s of strings) assert.ok(['ta.human-recording.v1', 'simulated', 'local', 'sim', 'rec-1', 'screen', 'tap', 'swipe', 'key', 'char', 'backspace', 'enter'].includes(s), `unexpected string ${s}`);

  const bad = (patch: (r: any) => void) => { const r = structuredClone(rec) as any; patch(r); return validateRecording(r); };
  assert.equal(bad((r) => { r.lane = 'staging-live'; }).ok, false);
  assert.equal(bad((r) => { r.events.push({kind: 'key', atMs: 1, key: 'char', text: 'a'}); }).ok, false, 'no extra fields (no text can ride along)');
  assert.equal(bad((r) => { r.events.push({kind: 'key', atMs: 1, key: 'a'}); }).ok, false, 'key kind only');
  assert.equal(bad((r) => { r.events.push({kind: 'clipboard', atMs: 1}); }).ok, false);
  assert.equal(validateRecording(null).ok, false);
});

test('X6.4 recorder is opt-in, synthetic-lane only and takes key kinds, not characters', () => {
  const meta = {id: 'r1', lane: 'qa-clone', platform: 'android', screen: {width: 1080, height: 2340}, optIn: true};
  assert.throws(() => new HumanRecorder({...meta, optIn: false}), /opt-in/);
  assert.throws(() => new HumanRecorder({...meta, lane: 'staging-live'}), /not synthetic/);
  assert.throws(() => new HumanRecorder({...meta, lane: 'production'}), /not synthetic/);
  let t = 1000;
  const r = new HumanRecorder(meta, () => t);
  r.screen(12, 140); t += 1800;
  r.tap({left: 10, top: 10, right: 210, bottom: 110}, [100, 60], 80); t += 300;
  r.key('char'); t += 240; r.key('char'); t += 600; r.key('backspace'); t += 200; r.key('char');
  t += 900; r.swipe([[500, 1600, 0], [500, 1200, 120], [500, 800, 120]]);
  assert.throws(() => r.key('x' as never), /key kind only/);
  const rec = r.finish();
  assert.deepEqual(validateRecording(rec), {ok: true});
  assert.equal(rec.source, 'recorder');
  assert.equal(rec.events[1].atMs, 1800);
  const f = extractFeatures([rec]);
  assert.deepEqual(f.interKeyInterval, [240]);
  assert.deepEqual(f.thinkTime, [1800], "a swipe with no new screen before it is not a decision");
  assert.equal(f.missTapRate[0], 0);
});

test('X6.4 KS statistic and critical value', () => {
  assert.equal(ksStatistic([1, 2, 3], [1, 2, 3]), 0);
  assert.equal(ksStatistic([1, 2, 3], [10, 11]), 1);
  assert.ok(Math.abs(ksStatistic([1, 2, 3, 4], [3, 4, 5, 6]) - 0.5) < 1e-12);
  assert.equal(ksStatistic([], [1]), 1);
  assert.ok(Math.abs(ksCritical(100, 100, 0.05) - 1.3581 * Math.sqrt(2 / 100)) < 1e-3);
  assert.ok(ksCritical(100, 100, 0.01) > ksCritical(100, 100, 0.05));
});

test('X6.4 fitHumanModel recovers a known parameter set from synthetic recordings', () => {
  // Identifiable parameters and their tolerances (relative unless noted). Fitts' a is kept from the prior by design.
  const tol: Partial<Record<keyof HumanParams, number>> = {
    readPerLabelMs: 0.15, readPerCharMs: 0.1, thinkSigma: 0.1, fittsB: 0.3, hesitationMs: 0.25,
    tapSigmaFrac: 0.08, holdMs: 0.05, ikiMedianMs: 0.03, ikiSigma: 0.05, typoRate: 0.15, correctionPauseMs: 0.25, swipeMsPer1000Px: 0.05,
  };
  for (const [name, prior] of [['careful', 'hurried'], ['hurried', 'careful'], ['one-thumb', 'power-user']] as const) {
    const truth = HUMAN_PERSONAS[name];
    const fit = fitHumanModel(sessions(truth, 10, 3, 1000), HUMAN_PERSONAS[prior]);
    assert.ok(fit.samples.decisions >= 3000 && fit.samples.keys > 2000 && fit.samples.swipes > 200, 'enough samples');
    assert.ok(fit.keptFromPrior.includes('fittsA'));
    for (const [k, t] of Object.entries(tol) as [keyof HumanParams, number][]) {
      assert.ok(rel(fit.params[k] as number, truth[k] as number) <= t, `${name}.${k}: fitted ${fit.params[k]} vs true ${truth[k]} (tol ${t})`);
    }
    assert.ok(Math.abs(fit.params.hesitationProb - truth.hesitationProb) <= 0.03, `${name}.hesitationProb ${fit.params.hesitationProb}`);
    // Miss-taps are rare events on tiny targets only: allow 3 binomial standard errors.
    const se = Math.sqrt(truth.missTapProb * (1 - truth.missTapProb) / fit.samples.tinyTaps);
    assert.ok(Math.abs(fit.params.missTapProb - truth.missTapProb) <= 3 * se, `${name}.missTapProb ${fit.params.missTapProb} (n=${fit.samples.tinyTaps})`);
    assert.ok(Math.abs(fit.params.tapBiasFrac[0] - truth.tapBiasFrac[0]) <= 0.01 && Math.abs(fit.params.tapBiasFrac[1] - truth.tapBiasFrac[1]) <= 0.01, `${name}.tapBias`);
    assert.ok(Math.abs(fit.params.readBaseMs + fit.params.fittsA - (truth.readBaseMs + truth.fittsA)) <= 0.35 * (truth.readBaseMs + truth.fittsA), `${name}: intercept`);
  }
});

test('X6.4 compareDistributions: the fitted model agrees with the recordings on ≥ 5 of 6 features; another persona does not', () => {
  for (const [name, other] of [['careful', 'elderly'], ['hurried', 'careful'], ['one-thumb', 'careful']] as const) {
    const recorded = sessions(HUMAN_PERSONAS[name], 50);
    const fit = fitHumanModel(recorded, HUMAN_PERSONAS[other]);
    const sim = Array.from({length: 3}, (_, i) => simulateRecording(new SeededHumanModel(fit.params, 900 + i), {seed: 1900 + i, decisions: 600}));
    const same = compareDistributions(sim, recorded);
    assert.equal(same.features.length, 6);
    assert.deepEqual(same.features.map((f) => f.feature), [...HUMAN_FEATURES]);
    assert.ok(same.pass && same.agreeing >= 5, `${name}: ${same.agreeing}/6 ${JSON.stringify(same.features.map((f) => [f.feature, f.d, f.threshold]))}`);
    const diff = compareDistributions(simulatedFeatures(HUMAN_PERSONAS[other], 77, 600, 3), extractFeatures(recorded));
    assert.ok(!diff.pass && diff.agreeing <= 3, `${name} vs ${other}: ${diff.agreeing}/6`);
  }
});

test('X6.4 compareDistributions marks thin features as not compared instead of agreeing', () => {
  const a = sessions(HUMAN_PERSONAS.careful, 5, 1, 15);
  const r = compareDistributions(a, a, {minSamples: 20});
  assert.ok(r.features.some((f) => f.agree === null));
  assert.ok(r.compared < 6);
});
