import {assertAllowlistedPackage, decide, maxDataClass, testAccountsOnly, safetyPolicySchema, type Engine} from '../../../contracts/src/index.ts';

/** Global allowlist check (exact match). Kept under its Phase 1 name for tests and scripts. */
export function assertPackage(pkg: string) {
  return assertAllowlistedPackage(pkg);
}

/** The package a device job may touch: coordinator-resolved first, then the legacy project field. */
export function jobPackage(job: any): string {
  return assertAllowlistedPackage(job.packageName ?? job.policy_snapshot?.packageName ?? job.project?.packageName);
}

/** Defense in depth: re-evaluate the coordinator's decision from the lease payload before any side effect. */
export function assertJobPolicy(job: any) {
  const env = job.environment;
  if (!env) return; // Phase 1 lease payloads (older coordinator) carry no environment.
  const decision = decide(env.kind, safetyPolicySchema.parse(env.safety ?? {}), {engine: job.engine as Engine, clearState: job.input?.clearState === true, mutatingHttp: job.input?.mutatingHttp === true, repairPolicy: job.engine === 'repair' ? job.project?.repairPolicy : undefined, dataClass: maxDataClass(job.modelAccess?.dataClass, job.data_class), testAccountsOnly: testAccountsOnly(env.config?.accounts)}, job.execution ?? {productionEnabled: false});
  if (!decision.allowed) throw Object.assign(Error('Worker policy check refused job: ' + decision.reason), {policyBlocked: true});
}
