import test from 'node:test';
import assert from 'node:assert/strict';
import {leaseGrantable} from '../../apps/coordinator/src/services/leases.ts';
import {jobEligibleForWorker, routableWorker, type RoutingJob} from '../../packages/contracts/src/index.ts';
import fs from 'node:fs';
import path from 'node:path';
import {root} from '../../packages/worker/src/config.ts';

/**
 * M8 Phase 8E: Exhaustive BFS State-Space Model Checker mirroring our formal TLA+ specs
 * (`specs/formal/CoordinatorLifecycle.tla` and `specs/formal/PrivateMessagingMonotonicity.tla`).
 *
 * Exhaustively explores every reachable interleaving, proves all safety invariants hold on the
 * sound models (0 counterexamples), AND verifies that injecting real historical bugs (A1
 * fail+pass auto-closure, stale worker fencing, premature promotion, NepoLive naive status
 * overwrite) immediately yields a minimal concrete counterexample trace.
 */

type ModelResult<S> = {
  exploredStates: number;
  exploredTransitions: number;
  violation?: {invariant: string; trace: string[]; state: S};
};

function bfsModelCheck<S>(opts: {
  init: S;
  key: (s: S) => string;
  transitions: (s: S) => {action: string; next: S}[];
  invariants: {name: string; holds: (s: S) => boolean}[];
  maxStates?: number;
}): ModelResult<S> {
  const maxStates = opts.maxStates ?? 40_000;
  const visited = new Set<string>([opts.key(opts.init)]);
  const queue: {state: S; trace: string[]}[] = [{state: opts.init, trace: []}];
  let exploredTransitions = 0;

  while (queue.length) {
    const {state, trace} = queue.shift()!;
    for (const inv of opts.invariants) {
      if (!inv.holds(state)) {
        return {exploredStates: visited.size, exploredTransitions, violation: {invariant: inv.name, trace, state}};
      }
    }
    if (visited.size >= maxStates) break;
    for (const {action, next} of opts.transitions(state)) {
      exploredTransitions++;
      const k = opts.key(next);
      if (!visited.has(k)) {
        visited.add(k);
        queue.push({state: next, trace: [...trace, action]});
      }
    }
  }
  return {exploredStates: visited.size, exploredTransitions};
}

// ---------------------------------------------------------------------------
// Model 1: CoordinatorLifecycle (job leases, fencing, incident closure, 3/3 promotion)
// ---------------------------------------------------------------------------
type CoordState = {
  jobStatus: 'queued' | 'running' | 'passed' | 'failed' | 'blocked';
  currentFence: number;
  workerFences: number[];
  assertions: ('passed' | 'failed' | 'blocked')[];
  diagnosticsComplete: boolean;
  incidentStatus: 'open' | 'resolved';
  staleFinalized: boolean;
  quarantineStatus: 'quarantined' | 'verified' | 'promoted';
  replayPassed: number;
  replayTrials: number;
};

function checkCoordinatorModel(faults: {
  allowFailPlusPassAutoClose?: boolean;
  allowStaleFenceFinalize?: boolean;
  allowPrematurePromotion?: boolean;
} = {}): ModelResult<CoordState> {
  const MAX_FENCE = 2;
  const MAX_TRIALS = 4;
  const uniqSort = <T>(arr: T[]) => [...new Set(arr)].sort();

  const init: CoordState = {
    jobStatus: 'queued',
    currentFence: 0,
    workerFences: [],
    assertions: [],
    diagnosticsComplete: true,
    incidentStatus: 'open',
    staleFinalized: false,
    quarantineStatus: 'quarantined',
    replayPassed: 0,
    replayTrials: 0,
  };

  return bfsModelCheck<CoordState>({
    init,
    key: s => [
      s.jobStatus, s.currentFence, s.workerFences.join(','), s.assertions.join(','),
      s.diagnosticsComplete ? 1 : 0, s.incidentStatus, s.staleFinalized ? 1 : 0,
      s.quarantineStatus, s.replayPassed, s.replayTrials,
    ].join('|'),
    transitions: s => {
      const out: {action: string; next: CoordState}[] = [];

      if (s.jobStatus === 'queued' && s.currentFence < MAX_FENCE) {
        const nf = s.currentFence + 1;
        out.push({
          action: `LeaseJob(fence=${nf})`,
          next: {...s, jobStatus: 'running', currentFence: nf, workerFences: uniqSort([...s.workerFences, nf]), assertions: [], diagnosticsComplete: true},
        });
      }
      if (s.jobStatus === 'running' && s.currentFence < MAX_FENCE) {
        const nf = s.currentFence + 1;
        out.push({
          action: `ExpireAndRelease(fence=${nf})`,
          next: {...s, currentFence: nf, workerFences: uniqSort([...s.workerFences, nf]), assertions: [], diagnosticsComplete: true},
        });
      }
      if (s.jobStatus === 'running') {
        for (const st of ['passed', 'failed', 'blocked'] as const) {
          if (!s.assertions.includes(st)) {
            out.push({
              action: `EmitAssertion(${st})`,
              next: {...s, assertions: uniqSort([...s.assertions, st])},
            });
          }
        }
        if (s.diagnosticsComplete) {
          out.push({action: 'ToggleIncompleteDiagnostics', next: {...s, diagnosticsComplete: false}});
        }
      }
      for (const f of s.workerFences) {
        const remaining = s.workerFences.filter(x => x !== f);
        if (f < s.currentFence) {
          if (faults.allowStaleFenceFinalize && s.jobStatus === 'running') {
            out.push({
              action: `BUG_StaleFinalize(staleFence=${f},current=${s.currentFence})`,
              next: {...s, jobStatus: 'passed', workerFences: remaining, staleFinalized: true},
            });
          } else {
            out.push({
              action: `StaleWorkerRejected(fence=${f})`,
              next: {...s, workerFences: remaining},
            });
          }
        } else if (f === s.currentFence && s.jobStatus === 'running') {
          const hasPass = s.assertions.includes('passed');
          const hasFail = s.assertions.includes('failed');
          const hasBlocked = s.assertions.includes('blocked');
          const nextJob = hasFail ? 'failed' : (hasBlocked || !s.diagnosticsComplete) ? 'blocked' : 'passed';
          const canResolve = faults.allowFailPlusPassAutoClose
            ? hasPass
            : hasPass && !hasFail && !hasBlocked && s.diagnosticsComplete;
          out.push({
            action: `ValidFinalize(fence=${f},job=${nextJob})`,
            next: {
              ...s,
              jobStatus: nextJob,
              incidentStatus: canResolve ? 'resolved' : s.incidentStatus,
              workerFences: remaining,
            },
          });
        }
      }

      if (s.quarantineStatus !== 'promoted' && s.replayTrials < MAX_TRIALS) {
        const nextTrials = s.replayTrials + 1;
        const nextPassed = s.replayPassed + 1;
        out.push({
          action: `RecordReplayPass(${nextPassed}/${nextTrials})`,
          next: {
            ...s,
            replayTrials: nextTrials,
            replayPassed: nextPassed,
            quarantineStatus: nextPassed >= 3 && nextPassed === nextTrials ? 'verified' : 'quarantined',
          },
        });
        out.push({
          action: `RecordReplayFail(${s.replayPassed}/${nextTrials})`,
          next: {...s, replayTrials: nextTrials, quarantineStatus: 'quarantined'},
        });
      }
      if (s.quarantineStatus !== 'promoted' && s.replayTrials > 0) {
        out.push({
          action: 'EditQuarantineContent(reset=0/0)',
          next: {...s, replayPassed: 0, replayTrials: 0, quarantineStatus: 'quarantined'},
        });
      }
      if (
        (s.quarantineStatus === 'verified' && s.replayPassed >= 3 && s.replayPassed === s.replayTrials) ||
        (faults.allowPrematurePromotion && s.quarantineStatus === 'quarantined' && s.replayPassed >= 1)
      ) {
        out.push({
          action: `PromoteQuarantine(${s.replayPassed}/${s.replayTrials})`,
          next: {...s, quarantineStatus: 'promoted'},
        });
      }
      return out;
    },
    invariants: [
      {
        name: 'NoStaleFenceOverwrite',
        holds: s => !s.staleFinalized,
      },
      {
        name: 'NoFalseIncidentAutoClose',
        holds: s =>
          s.incidentStatus !== 'resolved' ||
          (s.jobStatus === 'passed' &&
            s.assertions.includes('passed') &&
            !s.assertions.includes('failed') &&
            !s.assertions.includes('blocked') &&
            s.diagnosticsComplete),
      },
      {
        name: 'PromotionRequiresThreeOfThree',
        holds: s => s.quarantineStatus !== 'promoted' || (s.replayPassed >= 3 && s.replayPassed === s.replayTrials),
      },
    ],
  });
}

// ---------------------------------------------------------------------------
// Model 2: PrivateMessagingMonotonicity (two-peer delayed echo protocol)
// ---------------------------------------------------------------------------
type MsgState = {
  serverRank: number;
  inFlightRanks: number[];
  clientRank: number;
  highWaterRank: number;
  echoCount: number;
};

function checkMessagingModel(opts: {naiveOverwriteBug?: boolean} = {}): ModelResult<MsgState> {
  const MAX_ECHOES = 2;
  const init: MsgState = {serverRank: 1, inFlightRanks: [1], clientRank: 0, highWaterRank: 0, echoCount: 0};

  return bfsModelCheck<MsgState>({
    init,
    key: s => `${s.serverRank}|${s.inFlightRanks.join(',')}|${s.clientRank}|${s.highWaterRank}|${s.echoCount}`,
    transitions: s => {
      const out: {action: string; next: MsgState}[] = [];
      if (s.serverRank === 1) {
        out.push({action: 'ServerAdvance(delivered)', next: {...s, serverRank: 2, inFlightRanks: [...new Set([...s.inFlightRanks, 2])].sort()}});
      }
      if (s.serverRank === 2) {
        out.push({action: 'ServerAdvance(read)', next: {...s, serverRank: 3, inFlightRanks: [...new Set([...s.inFlightRanks, 3])].sort()}});
      }
      if (s.echoCount < MAX_ECHOES) {
        out.push({action: 'NetworkDelayedEcho(sent)', next: {...s, inFlightRanks: [...new Set([...s.inFlightRanks, 1])].sort(), echoCount: s.echoCount + 1}});
      }
      for (const r of s.inFlightRanks) {
        const label = r === 1 ? 'sent' : r === 2 ? 'delivered' : 'read';
        const nextClient = opts.naiveOverwriteBug ? r : Math.max(s.clientRank, r);
        const nextHigh = Math.max(s.highWaterRank, nextClient);
        out.push({
          action: `ClientReceive(${label})`,
          next: {...s, clientRank: nextClient, highWaterRank: nextHigh},
        });
      }
      return out;
    },
    invariants: [
      {
        name: 'MonotonicClientStatus',
        holds: s => s.clientRank >= s.highWaterRank,
      },
    ],
  });
}

test('M8 Phase 8E: formal TLA+ specification files exist and declare all verified invariants', () => {
  const coordTla = fs.readFileSync(path.join(root, 'specs/formal/CoordinatorLifecycle.tla'), 'utf8');
  const coordCfg = fs.readFileSync(path.join(root, 'specs/formal/CoordinatorLifecycle.cfg'), 'utf8');
  assert.match(coordTla, /MODULE CoordinatorLifecycle/);
  assert.match(coordTla, /NoFalseIncidentAutoClose ==/);
  assert.match(coordTla, /PromotionRequiresThreeOfThree ==/);
  assert.match(coordCfg, /NoFalseIncidentAutoClose/);
  assert.match(coordCfg, /PromotionRequiresThreeOfThree/);

  const msgTla = fs.readFileSync(path.join(root, 'specs/formal/PrivateMessagingMonotonicity.tla'), 'utf8');
  const msgCfg = fs.readFileSync(path.join(root, 'specs/formal/PrivateMessagingMonotonicity.cfg'), 'utf8');
  assert.match(msgTla, /MODULE PrivateMessagingMonotonicity/);
  assert.match(msgTla, /MonotonicClientStatus ==/);
  assert.match(msgCfg, /MonotonicClientStatus/);
});

test('M8 Phase 8E: exhaustive BFS proves CoordinatorLifecycle safety invariants across all reachable states', () => {
  const clean = checkCoordinatorModel();
  assert.equal(clean.violation, undefined);
  assert.ok(clean.exploredStates > 500, `expected > 500 reachable states, got ${clean.exploredStates}`);

  // Planted historical A1 defect: fail+pass in same job falsely closes incident.
  const a1Bug = checkCoordinatorModel({allowFailPlusPassAutoClose: true});
  assert.equal(a1Bug.violation?.invariant, 'NoFalseIncidentAutoClose');
  assert.ok(a1Bug.violation!.trace.length <= 5, `expected minimal counterexample, got ${a1Bug.violation!.trace.join(' -> ')}`);

  // Planted stale-fence defect: expired worker overwrites newer lease.
  const fenceBug = checkCoordinatorModel({allowStaleFenceFinalize: true});
  assert.equal(fenceBug.violation?.invariant, 'NoStaleFenceOverwrite');
  assert.ok(fenceBug.violation!.trace.some(t => t.startsWith('ExpireAndRelease')));

  // Planted premature promotion defect: promoting before 3/3 passes.
  const promoBug = checkCoordinatorModel({allowPrematurePromotion: true});
  assert.equal(promoBug.violation?.invariant, 'PromotionRequiresThreeOfThree');
});

test('M8 Phase 8E: exhaustive BFS proves PrivateMessagingMonotonicity and catches naive overwrite counterexample', () => {
  const clean = checkMessagingModel();
  assert.equal(clean.violation, undefined);
  assert.ok(clean.exploredStates >= 20);

  // Planted real NepoLive chat_room_provider.dart:1414-1425 defect: naive overwrite downgrades delivered -> sent.
  const bug = checkMessagingModel({naiveOverwriteBug: true});
  assert.equal(bug.violation?.invariant, 'MonotonicClientStatus');
  assert.equal(bug.violation?.state.clientRank, 1);
  assert.equal(bug.violation?.state.highWaterRank, 2);
  assert.ok(bug.violation!.trace.includes('ClientReceive(delivered)'));
  assert.ok(bug.violation!.trace.at(-1) === 'ClientReceive(sent)');
});

// ---------------------------------------------------------------------------
// M9: SharedExclusiveLeaseExclusion (cooperative resource leases), mirroring CoordinatorLifecycle.tla's lease actions.
// The grant decision is the production function (apps/coordinator/src/services/leases.ts#leaseGrantable).
// ---------------------------------------------------------------------------
type LeaseState = {leases: [string, 'shared' | 'exclusive'][]; pending: [string, 'shared' | 'exclusive'][]};
function checkLeaseModel(opts: {nonAtomicAcquire?: boolean} = {}): ModelResult<LeaseState> {
  const holders = ['h1', 'h2', 'h3'];
  const norm = (s: LeaseState): LeaseState => ({leases: [...s.leases].sort(), pending: [...s.pending].sort()});
  return bfsModelCheck<LeaseState>({
    init: {leases: [], pending: []},
    key: s => JSON.stringify(norm(s)),
    transitions: s => {
      const out: {action: string; next: LeaseState}[] = [];
      const live = s.leases.map(([holder, mode]) => ({holder, mode}));
      for (const h of holders) {
        const holds = s.leases.some(l => l[0] === h) || s.pending.some(l => l[0] === h);
        for (const mode of ['shared', 'exclusive'] as const) {
          if (holds || !leaseGrantable(mode, live, h)) continue;
          // Atomic (production): check and insert under one per-name advisory lock. Planted race: the check and the
          // insert are separate steps, so two acquirers can both pass the check against the same snapshot.
          if (opts.nonAtomicAcquire) out.push({action: `Check${mode}(${h})`, next: norm({...s, pending: [...s.pending, [h, mode]]})});
          else out.push({action: `Acquire${mode}(${h})`, next: norm({...s, leases: [...s.leases, [h, mode]]})});
        }
        const p = s.pending.find(l => l[0] === h);
        if (p) out.push({action: `Insert${p[1]}(${h})`, next: norm({leases: [...s.leases, p], pending: s.pending.filter(l => l[0] !== h)})});
        if (s.leases.some(l => l[0] === h)) out.push({action: `Release(${h})`, next: norm({...s, leases: s.leases.filter(l => l[0] !== h)})});
      }
      return out;
    },
    invariants: [{name: 'SharedExclusiveLeaseExclusion', holds: s => s.leases.every((a, i) => s.leases.every((b, j) => i === j || (a[1] === 'shared' && b[1] === 'shared')))}],
  });
}

test('M9 Phase 9D: SharedExclusiveLeaseExclusion holds for atomic acquisition and a planted check-then-insert race is caught minimally', () => {
  const tla = fs.readFileSync(path.join(root, 'specs/formal/CoordinatorLifecycle.tla'), 'utf8');
  const cfg = fs.readFileSync(path.join(root, 'specs/formal/CoordinatorLifecycle.cfg'), 'utf8');
  assert.match(tla, /SharedExclusiveLeaseExclusion ==/);
  assert.match(tla, /AcquireExclusive\(h\) ==/);
  assert.match(cfg, /SharedExclusiveLeaseExclusion/);
  const clean = checkLeaseModel();
  assert.equal(clean.violation, undefined);
  assert.ok(clean.exploredStates >= 8, `expected the full lease state space, got ${clean.exploredStates}`);
  const race = checkLeaseModel({nonAtomicAcquire: true});
  assert.equal(race.violation?.invariant, 'SharedExclusiveLeaseExclusion');
  assert.ok(race.violation!.trace.length <= 4, `minimal counterexample expected, got ${race.violation!.trace.join(' -> ')}`);
  assert.ok(race.violation!.trace.some(t => t.startsWith('Checkexclusive')), race.violation!.trace.join(' -> '));
});

// ---------------------------------------------------------------------------
// C2: LeaseOnlyToEligibleWorker / IneligibleJobStaysQueued (fleet lease routing), mirroring CoordinatorLifecycle.tla's
// LeaseJob(w) / ExpireAndRelease(w). Eligibility is the production function (packages/contracts/src/worker-routing.ts).
// ---------------------------------------------------------------------------
type RouteState = {status: ('queued' | 'running' | 'done')[]; holder: (string | null)[]};
function checkRoutingModel(opts: {ignoreEligibility?: boolean} = {}): ModelResult<RouteState> & {states: RouteState[]} {
  const workers = [
    routableWorker('lab', {engines: ['web', 'mobile-flow'], platform: 'linux', site: 'contabo', tools: ['containerEngine']}),
    routableWorker('mac', {engines: ['web', 'mobile-flow'], platform: 'darwin', site: 'mac-lab', devicePlatforms: ['android']}),
  ];
  const states: RouteState[] = [];
  const jobs: RoutingJob[] = [
    {engine: 'web', environment: {hostSite: 'contabo', logs: {kind: 'container'}}},
    {engine: 'mobile-flow', deviceId: 'R5', device: {id: 'R5', workerId: 'mac', platform: 'android', connected: true}},
    {engine: 'web'},
    // No registered worker can take this one (device owned by an unregistered worker): it must stay queued.
    {engine: 'mobile-flow', deviceId: 'R9', device: {id: 'R9', workerId: 'gone', platform: 'android', connected: true}},
  ];
  const ok = (w: (typeof workers)[number], j: RoutingJob) => opts.ignoreEligibility || jobEligibleForWorker(w, j);
  const result = bfsModelCheck<RouteState>({
    init: {status: jobs.map(() => 'queued'), holder: jobs.map(() => null)},
    key: s => JSON.stringify(s),
    transitions: s => {
      states.push(s);
      const out: {action: string; next: RouteState}[] = [];
      for (const w of workers) {
        // tryLease: the first queued job (creation order) this worker may lease; ineligible ones are skipped, not claimed.
        const i = s.status.findIndex((st, k) => st === 'queued' && ok(w, jobs[k]));
        if (i >= 0) out.push({action: `LeaseJob(${w.id},j${i})`, next: {status: s.status.map((st, k) => (k === i ? 'running' : st)), holder: s.holder.map((h, k) => (k === i ? w.id : h))}});
        for (const [k, st] of s.status.entries()) {
          if (st === 'running' && ok(w, jobs[k]) && s.holder[k] !== w.id)
            out.push({action: `ExpireAndRelease(${w.id},j${k})`, next: {...s, holder: s.holder.map((h, n) => (n === k ? w.id : h))}});
        }
      }
      for (const [k, st] of s.status.entries())
        if (st === 'running') out.push({action: `Finish(j${k})`, next: {...s, status: s.status.map((x, n) => (n === k ? 'done' : x))}});
      return out;
    },
    invariants: [
      {name: 'LeaseOnlyToEligibleWorker', holds: s => s.status.every((st, k) => st === 'queued' || jobEligibleForWorker(workers.find(w => w.id === s.holder[k])!, jobs[k]))},
      {name: 'IneligibleJobStaysQueued', holds: s => s.status[3] === 'queued'},
    ],
  });
  return {...result, states};
}

test('C2: leases go only to eligible workers, an unservable job stays queued, and the jobs behind it still finish', () => {
  const tla = fs.readFileSync(path.join(root, 'specs/formal/CoordinatorLifecycle.tla'), 'utf8');
  const cfg = fs.readFileSync(path.join(root, 'specs/formal/CoordinatorLifecycle.cfg'), 'utf8');
  assert.match(tla, /LeaseOnlyToEligibleWorker ==/);
  assert.match(tla, /IneligibleJobStaysQueued ==/);
  assert.match(tla, /LeaseJob\(w\) ==/);
  assert.match(cfg, /LeaseOnlyToEligibleWorker/);
  const clean = checkRoutingModel();
  assert.equal(clean.violation, undefined);
  // No starvation behind an unservable job: a reachable state has every servable job done while j3 still waits.
  assert.ok(clean.states.some(s => s.status.slice(0, 3).every(st => st === 'done') && s.status[3] === 'queued'), 'servable jobs complete while j3 waits');
  const bug = checkRoutingModel({ignoreEligibility: true});
  assert.ok(bug.violation, 'a lease that ignores eligibility (pre-C2 LIMIT 1) is caught');
  assert.ok(bug.violation!.trace.length <= 2, `minimal counterexample expected, got ${bug.violation!.trace.join(' -> ')}`);
});
