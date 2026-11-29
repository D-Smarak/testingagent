import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {orderLeaseRequests} from '../../apps/coordinator/src/services/leases.ts';
import {root} from '../../packages/worker/src/config.ts';

/**
 * W10 X5.2 bar M4 (code part): exhaustive BFS model check of specs/formal/MultiDeviceLease.tla, the same way
 * tests/unit/formal-model-check.test.ts checks CoordinatorLifecycle.tla. Every reachable interleaving of three jobs
 * acquiring overlapping device sets (with conflicts, transaction aborts, worker crashes, lease expiry, late stale
 * releases and requeues) is explored; the acquisition order comes from the production function
 * (`orderLeaseRequests`). Safety invariants are checked in every state; EventualRelease is checked as "from every
 * reachable state, a state where no device is held is reachable" over the explored graph (the finite-graph form of
 * Held(d) ~> ~Held(d) under the spec's weak fairness on Lock/Conflict/Commit/Expire). Planted bugs must be caught.
 */

type Phase = 'idle' | 'acquiring' | 'holding' | 'crashed' | 'done';
type Row = {dev: string; job: string; fence: number};
type State = {
  phase: Record<string, Phase>; idx: Record<string, number>; pend: Record<string, string[]>; locks: Record<string, string | null>;
  rows: Row[]; fence: Record<string, number>; nextFence: number; attempts: Record<string, number>; staleFence: Record<string, number>;
};
type Faults = {unsortedOrder?: boolean; nonAtomicAcquire?: boolean; unfencedRelease?: boolean; noExpiry?: boolean};

const JOBS = ['j1', 'j2', 'j3'];
const DEVICES = ['a', 'b', 'c'];
/** Device sets as a caller lists them (j3 lists c before a). */
const RAW_NEEDS: Record<string, string[]> = {j1: ['a', 'b'], j2: ['b', 'c'], j3: ['c', 'a']};
const MAX_ATTEMPTS = 2;

function orders(faults: Faults): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const j of JOBS) out[j] = faults.unsortedOrder ? RAW_NEEDS[j] : orderLeaseRequests(RAW_NEEDS[j].map(d => ({name: `device:${d}`, mode: 'exclusive' as const}))).map(r => r.name.slice('device:'.length));
  return out;
}

const clone = (s: State): State => JSON.parse(JSON.stringify(s));
const key = (s: State) => JSON.stringify({...s, rows: [...s.rows].sort((x, y) => (x.dev + x.job + x.fence).localeCompare(y.dev + y.job + y.fence)), pend: Object.fromEntries(Object.entries(s.pend).map(([k, v]) => [k, [...v].sort()]))});

function transitions(s: State, order: Record<string, string[]>, faults: Faults): {action: string; next: State}[] {
  const out: {action: string; next: State}[] = [];
  const rollback = (n: State, j: string) => {
    n.phase[j] = 'idle'; n.pend[j] = []; n.idx[j] = 0;
    for (const d of DEVICES) if (n.locks[d] === j) n.locks[d] = null;
  };
  for (const j of JOBS) {
    const need = order[j];
    if (s.phase[j] === 'idle' && s.attempts[j] < MAX_ATTEMPTS) {
      const n = clone(s); n.phase[j] = 'acquiring'; n.idx[j] = 0; n.attempts[j] += 1;
      out.push({action: `Begin(${j})`, next: n});
    }
    if (s.phase[j] === 'acquiring' && s.idx[j] < need.length) {
      const d = need[s.idx[j]];
      if (s.locks[d] === null) {
        const taken = s.rows.some(r => r.dev === d);
        if (!taken) {
          const n = clone(s); n.locks[d] = j; n.idx[j] += 1;
          if (faults.nonAtomicAcquire) n.rows.push({dev: d, job: j, fence: s.nextFence + 100 * JOBS.indexOf(j)}); // visible before the whole set is granted
          else n.pend[j].push(d);
          out.push({action: `Lock(${j},${d})`, next: n});
        } else {
          const n = clone(s);
          // Planted: a non-atomic acquire keeps the rows it already wrote when a later device conflicts.
          rollback(n, j);
          out.push({action: `Conflict(${j},${d})`, next: n});
        }
      }
    }
    if (s.phase[j] === 'acquiring') {
      const n = clone(s); rollback(n, j);
      out.push({action: `TxnAbort(${j})`, next: n});
    }
    if (s.phase[j] === 'acquiring' && s.idx[j] === need.length) {
      const n = clone(s);
      const f = s.nextFence;
      if (faults.nonAtomicAcquire) n.rows = n.rows.map(r => (r.job === j ? {...r, fence: f} : r));
      else for (const d of s.pend[j]) n.rows.push({dev: d, job: j, fence: f});
      n.fence[j] = f; n.nextFence += 1; n.phase[j] = 'holding'; n.pend[j] = [];
      for (const d of DEVICES) if (n.locks[d] === j) n.locks[d] = null;
      out.push({action: `Commit(${j},fence=${f})`, next: n});
    }
    if (s.phase[j] === 'holding') {
      const n = clone(s); n.rows = n.rows.filter(r => !(r.job === j && r.fence === s.fence[j])); n.phase[j] = 'done';
      out.push({action: `Finish(${j})`, next: n});
      const c = clone(s); c.phase[j] = 'crashed';
      out.push({action: `WorkerCrash(${j})`, next: c});
    }
    if (!faults.noExpiry && (s.phase[j] === 'holding' || s.phase[j] === 'crashed')) {
      const n = clone(s); n.rows = n.rows.filter(r => r.job !== j);
      n.phase[j] = s.attempts[j] < MAX_ATTEMPTS ? 'idle' : 'done';
      n.staleFence[j] = s.phase[j] === 'holding' ? s.fence[j] : 0;
      out.push({action: `Expire(${j})`, next: n});
    }
    if (s.staleFence[j] !== 0) {
      const n = clone(s);
      // Production: DELETE ... WHERE job_id AND fence. Planted: delete by device name (the job's devices).
      n.rows = faults.unfencedRelease ? n.rows.filter(r => !RAW_NEEDS[j].includes(r.dev)) : n.rows.filter(r => !(r.job === j && r.fence === s.staleFence[j]));
      n.staleFence[j] = 0;
      out.push({action: `StaleRelease(${j})`, next: n});
    }
  }
  return out;
}

const heldBy = (s: State, j: string) => [...new Set(s.rows.filter(r => r.job === j).map(r => r.dev))].sort();
const waits = (s: State, order: Record<string, string[]>, j: string) => (s.phase[j] === 'acquiring' && s.idx[j] < order[j].length ? s.locks[order[j][s.idx[j]]] : null);

function invariants(order: Record<string, string[]>) {
  return [
    {name: 'TypeInvariant', holds: (s: State) => JOBS.every(j => ['idle', 'acquiring', 'holding', 'crashed', 'done'].includes(s.phase[j]) && s.attempts[j] <= MAX_ATTEMPTS)},
    {name: 'NoDoubleHold', holds: (s: State) => s.rows.every((r1, i) => s.rows.every((r2, k) => i === k || r1.dev !== r2.dev))},
    {name: 'NoPartialHold', holds: (s: State) => JOBS.every(j => {
      const held = heldBy(s, j).join();
      return s.phase[j] === 'holding' || s.phase[j] === 'crashed' ? held === [...order[j]].sort().join() : held === '';
    })},
    {name: 'FencedRows', holds: (s: State) => s.rows.every(r => (s.phase[r.job] === 'holding' || s.phase[r.job] === 'crashed') && r.fence === s.fence[r.job])},
    {name: 'NoLockWaitCycle', holds: (s: State) => {
      for (const j of JOBS) {
        // Follow the wait-for chain; a revisit is a cycle.
        const seen = new Set<string>([j]);
        let cur: string | null = waits(s, order, j);
        while (cur && cur !== j && !seen.has(cur)) { seen.add(cur); cur = waits(s, order, cur); }
        if (cur === j) return false;
      }
      return true;
    }},
  ];
}

type Result = {exploredStates: number; exploredTransitions: number; violation?: {invariant: string; trace: string[]; state: State}; stuck?: {trace: string[]; state: State}};

function checkMultiDeviceLease(faults: Faults = {}): Result {
  const order = orders(faults);
  const init: State = {
    phase: Object.fromEntries(JOBS.map(j => [j, 'idle'])), idx: Object.fromEntries(JOBS.map(j => [j, 0])), pend: Object.fromEntries(JOBS.map(j => [j, []])),
    locks: Object.fromEntries(DEVICES.map(d => [d, null])), rows: [], fence: Object.fromEntries(JOBS.map(j => [j, 0])), nextFence: 1,
    attempts: Object.fromEntries(JOBS.map(j => [j, 0])), staleFence: Object.fromEntries(JOBS.map(j => [j, 0])),
  };
  const invs = invariants(order);
  const k0 = key(init);
  const states = new Map<string, State>([[k0, init]]);
  const parent = new Map<string, {from: string; action: string} | null>([[k0, null]]);
  const succ = new Map<string, string[]>();
  const queue = [k0];
  let exploredTransitions = 0;
  const traceOf = (k: string) => {
    const t: string[] = [];
    for (let p = parent.get(k); p; p = parent.get(p.from)) t.unshift(p.action);
    return t;
  };
  while (queue.length) {
    const k = queue.shift()!;
    const s = states.get(k)!;
    for (const inv of invs) if (!inv.holds(s)) return {exploredStates: states.size, exploredTransitions, violation: {invariant: inv.name, trace: traceOf(k), state: s}};
    const next: string[] = [];
    for (const {action, next: n} of transitions(s, order, faults)) {
      exploredTransitions++;
      const nk = key(n);
      next.push(nk);
      if (!states.has(nk)) { states.set(nk, n); parent.set(nk, {from: k, action}); queue.push(nk); }
    }
    succ.set(k, next);
  }
  // EventualRelease: every reachable state can reach a state where no device is held (reverse reachability).
  const free = [...states.entries()].filter(([, s]) => s.rows.length === 0).map(([k]) => k);
  const pred = new Map<string, string[]>();
  for (const [k, ns] of succ) for (const n of ns) (pred.get(n) ?? pred.set(n, []).get(n)!).push(k);
  const canRelease = new Set(free);
  const work = [...free];
  while (work.length) for (const p of pred.get(work.pop()!) ?? []) if (!canRelease.has(p)) { canRelease.add(p); work.push(p); }
  const stuckKey = [...states.keys()].find(k => !canRelease.has(k));
  return {exploredStates: states.size, exploredTransitions, ...(stuckKey ? {stuck: {trace: traceOf(stuckKey), state: states.get(stuckKey)!}} : {})};
}

test('X5.2 M4: the TLA+ spec and config declare every checked invariant and the liveness property', () => {
  const tla = fs.readFileSync(path.join(root, 'specs/formal/MultiDeviceLease.tla'), 'utf8');
  const cfg = fs.readFileSync(path.join(root, 'specs/formal/MultiDeviceLease.cfg'), 'utf8');
  assert.match(tla, /MODULE MultiDeviceLease/);
  for (const name of ['NoDoubleHold', 'NoPartialHold', 'FencedRows', 'NoLockWaitCycle', 'EventualRelease', 'TypeInvariant']) {
    assert.match(tla, new RegExp(`${name} ==`), name);
    assert.match(cfg, new RegExp(name), name);
  }
  for (const action of ['Lock(j) ==', 'Conflict(j) ==', 'TxnAbort(j) ==', 'Commit(j) ==', 'Finish(j) ==', 'WorkerCrash(j) ==', 'Expire(j) ==', 'StaleRelease(j) ==']) assert.ok(tla.includes(action), action);
});

test('X5.2 M4: exhaustive BFS proves NoDoubleHold, NoPartialHold, FencedRows, NoLockWaitCycle and EventualRelease', () => {
  const r = checkMultiDeviceLease();
  assert.equal(r.violation, undefined, r.violation && `${r.violation.invariant}: ${r.violation.trace.join(' -> ')}`);
  assert.equal(r.stuck, undefined, r.stuck && `stuck after ${r.stuck.trace.join(' -> ')}`);
  assert.ok(r.exploredStates > 1000, `expected the full multi-job state space, got ${r.exploredStates}`);
  assert.ok(r.exploredTransitions > r.exploredStates);
  // Recorded for the evidence file.
  console.log(`MultiDeviceLease clean: ${r.exploredStates} states, ${r.exploredTransitions} transitions, 0 violations`);
});

test('X5.2 M4: unsorted acquisition order is caught as a lock wait cycle (the deadlock sorted keys prevent)', () => {
  const r = checkMultiDeviceLease({unsortedOrder: true});
  assert.equal(r.violation?.invariant, 'NoLockWaitCycle', r.violation?.trace.join(' -> '));
  assert.ok(r.violation!.trace.filter(a => a.startsWith('Lock(')).length === 3, r.violation!.trace.join(' -> '));
  console.log(`MultiDeviceLease unsorted: ${r.violation!.invariant} after ${r.violation!.trace.join(' -> ')}`);
});

test('X5.2 M4: a non-atomic acquire (rows visible before the whole set, kept on conflict) is caught as a partial hold', () => {
  const r = checkMultiDeviceLease({nonAtomicAcquire: true});
  assert.ok(r.violation, 'violation expected');
  assert.ok(['NoPartialHold', 'FencedRows'].includes(r.violation!.invariant), r.violation!.invariant);
  assert.ok(r.violation!.trace.length <= 3, `minimal counterexample expected, got ${r.violation!.trace.join(' -> ')}`);
  console.log(`MultiDeviceLease non-atomic: ${r.violation!.invariant} after ${r.violation!.trace.join(' -> ')}`);
});

test('X5.2 M4: an unfenced late release by an expired worker is caught (it strips a newer holder)', () => {
  const r = checkMultiDeviceLease({unfencedRelease: true});
  assert.equal(r.violation?.invariant, 'NoPartialHold', r.violation?.trace.join(' -> '));
  assert.ok(r.violation!.trace.some(a => a.startsWith('Expire(')) && r.violation!.trace.at(-1)!.startsWith('StaleRelease('), r.violation!.trace.join(' -> '));
  console.log(`MultiDeviceLease unfenced release: ${r.violation!.invariant} after ${r.violation!.trace.join(' -> ')}`);
});

test('X5.2 M4: without lease expiry a crashed worker holds its devices forever (EventualRelease fails)', () => {
  const r = checkMultiDeviceLease({noExpiry: true});
  assert.equal(r.violation, undefined);
  assert.ok(r.stuck, 'a state from which no release is reachable');
  assert.ok(r.stuck!.trace.some(a => a.startsWith('WorkerCrash(')), r.stuck!.trace.join(' -> '));
  console.log(`MultiDeviceLease no expiry: stuck after ${r.stuck!.trace.join(' -> ')}`);
});
