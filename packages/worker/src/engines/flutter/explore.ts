/**
 * `mobile-explore` engine entry (W10 X0.4: thin). The work is split into `explore-android-setup.ts` (APK, device,
 * bridge, sign-in setup), `explore-core.ts` (driver-neutral loop on the `explore-driver.ts` plug-ins),
 * `explore-passes.ts` (missions, adaptability, fault UX, catalog sweep) and `explore-report.ts` (evidence and report).
 */
import {redactSecretValuesDeep} from '../../shared/redact.ts';
import {loadSessionSecrets} from '../../shared/session-secrets.ts';
import type {EngineContext} from '../types.ts';
import {mobileExploreRun} from './explore-android-setup.ts';

/**
 * `mobile-explore` (M2): Autonomous mobile exploration supporting three controlled arms:
 *  - `rule`: DroidBot/Ape abstract state graph + unvisited frontier + BFS backtracking
 *  - `fast-check`: seeded stateful `fc.commands` walker (edge inputs, Nepali Unicode, double-taps, rapid Back, shrinking)
 *  - `ai`: hybrid Screen-Graph + LLMDroid stall/new-route AI guidance (sandboxed Codex CLI or free gateway)
 *
 * Independent oracles (Flutter logcat errors, IME occlusion, correlated backend 5xx/retry storms,
 * declarative backend BRD & Mailpit checks) grade every outcome. The explorer never emits pass assertions.
 */
export async function mobileExplore(job: any, signal?: AbortSignal, ctx: EngineContext = {}) {
  const set = Array.isArray(job.input?.sessionSecrets) && job.input.sessionSecrets.length ? await loadSessionSecrets(job) : undefined;
  try {
    const result = await mobileExploreRun(job, signal, ctx, set);
    // Every string leaving this process for the job is scrubbed of secret values (also registered with redactText for evidence logs).
    return set ? redactSecretValuesDeep(result) : result;
  } finally {
    set?.dispose();
  }
}
