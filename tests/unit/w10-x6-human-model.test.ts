import test from 'node:test';
import assert from 'node:assert/strict';
import {fixedHumanModel} from '../../packages/worker/src/engines/flutter/explore-driver.ts';
import {
  adjacentKeys, applyTypingPlan, BACKSPACE, fittsId, HUMAN_DRIVER_CAPS, HUMAN_PERSONA_NAMES, HUMAN_PERSONAS, humanInputFor, meanOneJitter, minimumJerk,
  paramsWithBehaviour, personaParams, pointInBox, seededRandom, SeededHumanModel, typingSummary, type HumanParams,
} from '../../packages/worker/src/engines/flutter/explore-human.ts';

const box = {left: 100, top: 400, right: 500, bottom: 600};
const center: [number, number] = [300, 500];
const tiny = {left: 100, top: 100, right: 160, bottom: 160};
const tinyCenter: [number, number] = [130, 130];
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const sd = (xs: number[]) => { const m = mean(xs); return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1)); };
const pct = (xs: number[], q: number) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(q * (s.length - 1))]; };
const noHesitation = (p: Readonly<HumanParams>): HumanParams => ({...p, tapBiasFrac: [...p.tapBiasFrac] as [number, number], hesitationProb: 0});

test('X6.2 seeded determinism: same seed, same taps, delays, swipes and typing plans; another seed differs', () => {
  const run = (seed: number) => {
    const m = new SeededHumanModel(HUMAN_PERSONAS.hurried, seed);
    return JSON.stringify([
      Array.from({length: 50}, () => m.tapPoint(box, center)),
      Array.from({length: 50}, () => m.thinkMs({labels: 12, distancePx: 600, targetPx: 120, textChars: 80})),
      m.swipePath([540, 1600], [540, 700]),
      m.typingPlan('hello testing agent world'),
      m.holdMs(),
    ]);
  };
  assert.equal(run(42), run(42));
  assert.notEqual(run(42), run(43));
  assert.equal(seededRandom(7)(), seededRandom(7)());
});

test('X6.2 fast mode is the RL1 fixed model: exact centres, zero think time, no typos, on every driver', () => {
  for (const kind of Object.keys(HUMAN_DRIVER_CAPS) as (keyof typeof HUMAN_DRIVER_CAPS)[]) {
    const m = humanInputFor(kind, 'fast', 'elderly', 9);
    assert.equal(m, fixedHumanModel, `${kind}: fast mode returns the seam's fixed model`);
    assert.equal(m.mode, 'fast');
    for (let i = 0; i < 20; i++) assert.deepEqual(m.tapPoint(box, center), center);
    assert.equal(m.thinkMs({labels: 30, distancePx: 2000, targetPx: 10}), 0);
    const plan = m.typingPlan('abc def');
    assert.deepEqual(plan.chars, [...'abc def']);
    assert.ok(plan.delaysMs.every((d) => d === 0));
  }
});

test('X6.2 tap offsets: 2-D Gaussian around the centre scaled to the box; normal targets never miss outside', () => {
  const p = noHesitation(HUMAN_PERSONAS.careful);
  const m = new SeededHumanModel({...p, missTapProb: 0}, 11);
  const dx: number[] = [], dy: number[] = [];
  for (let i = 0; i < 20000; i++) {
    const [x, y] = m.tapPoint(box, center);
    assert.ok(pointInBox(box, [x, y]));
    dx.push((x - center[0]) / 400); dy.push((y - center[1]) / 200);
  }
  assert.ok(Math.abs(mean(dx)) < 0.005 && Math.abs(mean(dy)) < 0.005, 'unbiased');
  assert.ok(Math.abs(sd(dx) - p.tapSigmaFrac) / p.tapSigmaFrac < 0.08, `σx ${sd(dx)} vs ${p.tapSigmaFrac}`);
  assert.ok(Math.abs(sd(dy) - p.tapSigmaFrac) / p.tapSigmaFrac < 0.08, `σy ${sd(dy)} vs ${p.tapSigmaFrac}`);
  // With misses on, normal targets still never get a point outside the box (misses land on the edge ring).
  const withMiss = new SeededHumanModel({...p, missTapProb: 0.3}, 12);
  for (let i = 0; i < 5000; i++) assert.ok(pointInBox(box, withMiss.tapPoint(box, center)));
});

test('X6.2 miss-taps: tiny targets are missed outside the box at the persona rate; one-thumb drifts to the thumb', () => {
  for (const name of ['careful', 'hurried', 'elderly'] as const) {
    const m = new SeededHumanModel(HUMAN_PERSONAS[name], 21);
    let out = 0;
    const n = 40000;
    for (let i = 0; i < n; i++) {
      const pt = m.tapPoint(tiny, tinyCenter);
      if (!pointInBox(tiny, pt)) {
        out++;
        const gap = Math.max(tiny.left - pt[0], pt[0] - tiny.right, tiny.top - pt[1], pt[1] - tiny.bottom);
        assert.ok(gap <= HUMAN_PERSONAS[name].missReachPx + 1, 'a miss stays within reach');
      }
    }
    const rate = out / n, want = HUMAN_PERSONAS[name].missTapProb;
    assert.ok(Math.abs(rate - want) < 0.004, `${name}: miss rate ${rate} vs ${want}`);
  }
  const thumb = new SeededHumanModel({...HUMAN_PERSONAS['one-thumb'], missTapProb: 0}, 3);
  const xs = Array.from({length: 5000}, () => thumb.tapPoint(box, center));
  assert.ok(mean(xs.map((p) => p[0])) > center[0] + 0.05 * 400 && mean(xs.map((p) => p[1])) > center[1] + 0.05 * 200);
});

test('X6.2 Fitts pointing time: a + b·log2(D/W + 1), longer for far and small targets', () => {
  const m = new SeededHumanModel(HUMAN_PERSONAS.careful, 1);
  const p = HUMAN_PERSONAS.careful;
  assert.equal(fittsId(0, 100), 0);
  assert.equal(fittsId(300, 100), 2);
  assert.equal(m.pointingMs(300, 100), p.fittsA + 2 * p.fittsB);
  assert.ok(m.pointingMs(1200, 100) > m.pointingMs(300, 100));
  assert.ok(m.pointingMs(600, 40) > m.pointingMs(600, 200));
  assert.ok(m.expectedThinkMs({labels: 20}) > m.expectedThinkMs({labels: 2}), 'reading grows with labels');
  assert.equal(m.readingMs(100), m.readingMs(24), 'label count is capped');
});

test('X6.2 think-time distribution: mean, median and p90 match the model within tolerance over 20k decisions', () => {
  const p = noHesitation(HUMAN_PERSONAS.careful);
  const m = new SeededHumanModel(p, 5);
  const ctx = {labels: 10, distancePx: 700, targetPx: 140, textChars: 120};
  const expected = m.expectedThinkMs(ctx);
  const xs = Array.from({length: 20000}, () => m.thinkMs(ctx));
  assert.ok(Math.abs(mean(xs) - expected) / expected < 0.02, `mean ${mean(xs)} vs ${expected}`);
  const median = expected * Math.exp(-(p.thinkSigma ** 2) / 2);
  assert.ok(Math.abs(pct(xs, 0.5) - median) / median < 0.03, 'median of a mean-one log-normal');
  const p90 = median * Math.exp(1.2816 * p.thinkSigma);
  assert.ok(Math.abs(pct(xs, 0.9) - p90) / p90 < 0.04, 'p90');
  // Hesitation adds pauses at the persona rate.
  const h = new SeededHumanModel(HUMAN_PERSONAS.elderly, 6);
  for (let i = 0; i < 20000; i++) h.thinkMs(ctx);
  assert.ok(Math.abs(h.hesitations / h.decisions - HUMAN_PERSONAS.elderly.hesitationProb) < 0.01);
  // Jitter has mean one.
  const r = seededRandom(1);
  assert.ok(Math.abs(mean(Array.from({length: 40000}, () => meanOneJitter(r, 0.4))) - 1) < 0.01);
});

test('X6.2 typing: log-normal inter-key intervals, adjacent-key typos, always corrected, never logged as characters', () => {
  const p = HUMAN_PERSONAS.hurried;
  const m = new SeededHumanModel(p, 8);
  const r = seededRandom(99);
  const iki: number[] = [];
  let corrections = 0, chars = 0;
  for (let w = 0; w < 1500; w++) {
    const word = Array.from({length: 4 + Math.floor(r() * 10)}, () => 'abcdefghijklmnopqrstuvwxyz'[Math.floor(r() * 26)]).join('');
    const plan = m.typingPlan(word);
    assert.equal(applyTypingPlan(plan.chars), word, 'a plan resolves to the intended text');
    assert.equal(plan.chars.length, plan.delaysMs.length);
    const s = typingSummary(plan);
    corrections += s.corrections; chars += word.length;
    plan.chars.forEach((c, i) => { if (c !== BACKSPACE && (i === 0 || plan.chars[i - 1] !== BACKSPACE) && plan.chars[i + 1] !== BACKSPACE) iki.push(plan.delaysMs[i]); });
    for (const v of Object.values(s)) assert.equal(typeof v, 'number', 'the summary is counts and timings only');
  }
  const logs = iki.map(Math.log);
  assert.ok(Math.abs(Math.exp(mean(logs)) - p.ikiMedianMs) / p.ikiMedianMs < 0.03, 'IKI median');
  assert.ok(Math.abs(sd(logs) - p.ikiSigma) / p.ikiSigma < 0.06, 'IKI σ');
  assert.ok(Math.abs(corrections / chars - p.typoRate) / p.typoRate < 0.15, `typo rate ${corrections / chars}`);
  // Typos are adjacent keys.
  assert.deepEqual(adjacentKeys('g').sort(), ['b', 'f', 'h', 't', 'v', 'y'].sort());
  assert.ok(adjacentKeys('Q').every((k) => k === k.toUpperCase()));
  assert.deepEqual(adjacentKeys('न'), []);
  // Non-ASCII text never gets a typo; a driver without backspace never gets one either.
  const dev = new SeededHumanModel({...p, typoRate: 1}, 3).typingPlan('नमस्ते १२३');
  assert.ok(!dev.chars.includes(BACKSPACE));
  const comp = humanInputFor('companion', 'human', 'hurried', 3);
  for (let i = 0; i < 200; i++) assert.ok(!comp.typingPlan('the quick brown fox').chars.includes(BACKSPACE));
  const gym = new SeededHumanModel({...p, typoRate: 0.5}, 4).typingPlan('the quick brown fox');
  assert.ok(gym.chars.includes(BACKSPACE), 'with backspace the plan carries corrections');
});

test('X6.2 swipes: minimum-jerk profile with jitter; OS-input drivers get one straight stroke at an allowed duration', () => {
  assert.equal(minimumJerk(0), 0);
  assert.equal(minimumJerk(1), 1);
  assert.equal(minimumJerk(0.5), 0.5);
  const m = new SeededHumanModel({...HUMAN_PERSONAS.careful, swipeJitterPx: 0}, 2);
  const path = m.swipePath([540, 1700], [540, 700]);
  assert.deepEqual(path[0].slice(0, 2), [540, 1700]);
  assert.ok(Math.abs(path.at(-1)![1] - 700) < 1e-6);
  assert.ok(path.slice(1).every((pt) => pt[2] > 0), 'dt per point');
  const v = path.slice(1).map((pt, i) => Math.hypot(pt[0] - path[i][0], pt[1] - path[i][1]) / pt[2]);
  const total = path.reduce((a, pt) => a + pt[2], 0);
  const meanV = Math.hypot(0, 1000) / total;
  const peakAt = v.indexOf(Math.max(...v)) / v.length;
  assert.ok(peakAt > 0.35 && peakAt < 0.65, 'peak velocity mid-stroke');
  assert.ok(Math.abs(Math.max(...v) / meanV - 1.875) < 0.15, `peak/mean ${Math.max(...v) / meanV}`);
  assert.ok(v[0] < 0.2 * Math.max(...v) && v.at(-1)! < 0.2 * Math.max(...v), 'starts and ends slow');
  // Durations scale with the persona's fling speed.
  const durs = (name: keyof typeof HUMAN_PERSONAS) => mean(Array.from({length: 400}, () => new SeededHumanModel(HUMAN_PERSONAS[name], 1).swipeDurationMs(1000)));
  assert.ok(durs('power-user') < durs('careful') && durs('careful') < durs('elderly'));
  const android = humanInputFor('android', 'human', 'careful', 5);
  for (let i = 0; i < 50; i++) {
    const s = android.swipePath([500, 1500], [500, 800]);
    assert.equal(s.length, 2);
    assert.ok([350, 650, 750].includes(s[1][2]), 'adb broker durations only');
  }
});

test('X6.2 impatience: no extra taps before the timeout, rage taps after it', () => {
  const m = new SeededHumanModel(HUMAN_PERSONAS.hurried, 1);
  assert.deepEqual(m.impatience(HUMAN_PERSONAS.hurried.impatienceTimeoutMs - 1), {extraTaps: 0, intervalsMs: []});
  const r = m.impatience(HUMAN_PERSONAS.hurried.impatienceTimeoutMs + 500);
  assert.equal(r.extraTaps, HUMAN_PERSONAS.hurried.rageTaps);
  assert.equal(r.intervalsMs.length, r.extraTaps);
  assert.ok(r.intervalsMs.every((ms) => ms >= 60));
});

test('X6.2 personas are frozen parameter sets; unknown personas fail closed', () => {
  assert.deepEqual([...HUMAN_PERSONA_NAMES], ['careful', 'hurried', 'elderly', 'power-user', 'one-thumb']);
  assert.ok(Object.isFrozen(HUMAN_PERSONAS));
  for (const name of HUMAN_PERSONA_NAMES) {
    assert.ok(Object.isFrozen(HUMAN_PERSONAS[name]));
    assert.throws(() => { (HUMAN_PERSONAS[name] as HumanParams).fittsB = 1; });
  }
  assert.throws(() => personaParams('robot'), /unknown human persona/);
  assert.throws(() => humanInputFor('android', 'human', 'robot'), /unknown human persona/);
  assert.ok(HUMAN_PERSONAS.elderly.fittsB > HUMAN_PERSONAS['power-user'].fittsB);
  assert.ok(HUMAN_PERSONAS.hurried.impatienceTimeoutMs < HUMAN_PERSONAS.careful.impatienceTimeoutMs);
});

test('X6.1 humanInputFor: one human model per driver, shaped to what its input path can deliver', () => {
  const expect = {android: [false, false], companion: [true, false], 'black-box': [false, false], gym: [true, true], fake: [true, true]} as const;
  for (const [kind, [paths, backspace]] of Object.entries(expect)) {
    const m = humanInputFor(kind as keyof typeof expect, 'human', 'careful', 1) as SeededHumanModel;
    assert.equal(m.mode, 'human');
    assert.equal(m.options.pointerPaths, paths, kind);
    assert.equal(m.options.backspace, backspace, kind);
    assert.ok(m.swipePath([0, 1000], [0, 0]).length > 2 === paths, `${kind} swipe shape`);
  }
  assert.throws(() => humanInputFor('tv' as never, 'human'), /unknown driver kind/);
});

test('X6.1 BehaviourOptimizer choices apply behind the seam (L4), unknown arm values are ignored', () => {
  const p = paramsWithBehaviour(HUMAN_PERSONAS.careful, {thinkMs: 250, tapHoldMs: 45, swipeMs: 180});
  assert.equal(p.readBaseMs, 250);
  assert.equal(p.holdMs, 45);
  const m = new SeededHumanModel({...p, tapBiasFrac: [...p.tapBiasFrac] as [number, number]}, 1);
  const d = mean(Array.from({length: 2000}, () => m.swipeDurationMs(600)));
  assert.ok(Math.abs(d - 180) / 180 < 0.05, `600 px stroke takes the optimizer's duration (${d})`);
  assert.equal(paramsWithBehaviour(HUMAN_PERSONAS.careful, {thinkMs: 7}).readBaseMs, HUMAN_PERSONAS.careful.readBaseMs);
});
