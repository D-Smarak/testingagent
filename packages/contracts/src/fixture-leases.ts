import {laneLeaseName, type DeclaredLease} from './campaigns.ts';
import type {Engine} from './engines.ts';
import {isLoopbackKind} from './environment.ts';
import {READS_CODE, targetKindOf} from './test-plan.ts';
import {readsEnvironmentLogs} from './worker-routing.ts';

type FixtureEnvironment = {name: string; kind: unknown; config: any};

const restoreOf = (env: FixtureEnvironment) => {
  const restore = env.config?.fixtures?.restore;
  return isLoopbackKind(env.kind) && restore?.beforeTestTypes === true ? restore as {script: string; snapshot: string} : undefined;
};

/** The saved state a job starts from (`fixtures.restore.beforeTestTypes`): only a test type on a web or API target. */
export function restoreBeforeJob(engine: Engine, testType: string | null | undefined, env: FixtureEnvironment) {
  return testType && targetKindOf(engine) !== 'project' ? restoreOf(env) : undefined;
}

/**
 * Leases that keep a restore from changing the data under a running job: a job that restores holds the app alone, every
 * other job that uses the running app shares it. Environments with the same restore script (the web and the API address
 * of one stack) are one app, so a job takes the lease of each.
 */
export function fixtureLeases(project: string, engine: Engine, testType: string | null | undefined, env: FixtureEnvironment, all: FixtureEnvironment[]): DeclaredLease[] {
  const restore = restoreOf(env);
  if (!restore || !readsEnvironmentLogs(engine) || READS_CODE.includes(engine)) return [];
  const mode = restoreBeforeJob(engine, testType, env) ? 'exclusive' : 'shared';
  const names = [env, ...all.filter(e => restoreOf(e)?.script === restore.script)].map(e => laneLeaseName(project, e.name));
  return [...new Set(names)].map(name => ({name, mode}));
}
