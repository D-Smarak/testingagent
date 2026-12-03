/**
 * W10 X2.4 — the clean-room reproducer gate on the gym (Tier S).
 *
 * The device gate (`engines/flutter/reproducer-gate.ts`) replays a candidate's shrunk steps from cleared app data with
 * zero model calls and confirms it only when the same deterministic signal reproduces in every attempt. This is the
 * same decision on the simulator: each attempt is a fresh gym instance (its own seed, so flaky transitions differ),
 * the recorded action path from launch is replayed verbatim with no model, and only the generic symptom checks see
 * the result. The verdict comes from the locked `gateVerdict` in `packages/contracts/src/reproducer.ts`.
 */
import {deriveSeed} from '../../../contracts/src/experiment-stats.ts';
import {gateVerdict, type GateVerdict} from '../../../contracts/src/reproducer.ts';
import type {CheckFinding} from '../engines/flutter/explore-driver.ts';
import type {ExploreStepAction} from '../engines/flutter/explore-graph.ts';
import {gymDefaultChecks} from './gym-checks.ts';
import {createGym} from './gym-driver.ts';
import type {GymShape} from './shape-model.ts';

export type GymReplayAttempt = {reproduced: boolean; modelCalls: 0; failedStepIndex: number | null; signatures: string[]; error?: string};

/** Replay `path` on a fresh gym with `seed`; reproduced when a check reports `signature` again. */
export async function gymReplay(shape: GymShape, path: readonly ExploreStepAction[], signature: string, seed: number): Promise<GymReplayAttempt> {
  const gym = createGym(shape, seed);
  const checks = gymDefaultChecks();
  const found: CheckFinding[] = [];
  let failedStepIndex: number | null = null;
  try {
    let before = await gym.driver.observe();
    found.push(...checks.observation(before, 0));
    for (let i = 0; i < path.length; i++) {
      const step = path[i];
      const result = await gym.driver.act(step, undefined);
      let after = await gym.driver.observe();
      found.push(...checks.observation(after, i));
      // The loop re-checks a spinner once after 5.1 s; the replay does the same so a stuck spinner can reproduce.
      if (after.uiHealth?.spinners) {
        await gym.driver.idle(5100);
        after = await gym.driver.observe();
        found.push(...checks.observation(after, i));
      }
      found.push(...checks.act(step, result, before, after, i));
      if (result.performed === false) { failedStepIndex = i; break; }
      if (!after.foreground) break;
      before = after;
    }
    const signatures = [...new Set(found.map(f => f.signature))];
    return {reproduced: signatures.includes(signature), modelCalls: 0, failedStepIndex, signatures};
  } catch (e) {
    return {reproduced: false, modelCalls: 0, failedStepIndex, signatures: [], error: String((e as Error)?.message ?? e).slice(0, 160)};
  } finally {
    await gym.driver.close();
  }
}

/** The gate: `attempts` fresh replays (default 2), confirmed only if every one reproduces with zero model calls. */
export async function gymCleanRoomGate(shape: GymShape, candidate: {id: string; signature: string; path: readonly ExploreStepAction[]}, opts: {seed: number; attempts?: number}):
  Promise<GateVerdict & {replays: GymReplayAttempt[]}> {
  const replays: GymReplayAttempt[] = [];
  // Attempt seeds come from the signature and path length (not the run-specific candidate id), so a gate is repeatable.
  for (let a = 0; a < (opts.attempts ?? 2); a++) replays.push(await gymReplay(shape, candidate.path, candidate.signature, deriveSeed(opts.seed, `gate:${candidate.signature}:${candidate.path.length}:${a}`)));
  return {...gateVerdict(candidate.id, replays.map(r => ({reproduced: r.reproduced, modelCalls: r.modelCalls, ...(r.error ? {error: r.error} : {})}))), replays};
}
