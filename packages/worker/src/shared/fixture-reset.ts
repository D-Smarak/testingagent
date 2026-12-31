import fs from 'node:fs/promises';
import path from 'node:path';
import {isLoopbackKind} from '../../../contracts/src/environment.ts';
import {restoreBeforeJob, targetKindOf, type Engine} from '../../../contracts/src/index.ts';
import {root, run, state} from '../runtime.ts';
import {TargetClient} from './http-client.ts';

/** Calls the reset endpoint a local fixture declares (`fixtures.resetHttp`). False when there is none. */
export async function resetFixture(job: any, signal?: AbortSignal) {
  const reset = job.environment?.config?.fixtures?.resetHttp;
  if (!reset) return false;
  if (!isLoopbackKind(job.environment?.kind)) throw Error('Fixture reset is only allowed in local environments');
  const r = await new TargetClient(job.environment.config.origin, job, {signal}).request(reset.method, reset.path, {auth: true, timeoutMs: 15_000});
  if (r.status >= 400) throw Error(`Fixture reset answered HTTP ${r.status}`);
  return true;
}

const holdsExclusiveFixture = (job: any) =>
  (job.input?.resourceLeases ?? []).some((l: any) => l.mode === 'exclusive' && String(l.name).startsWith('fixture:'));

/**
 * Restores the saved state an environment declares (`fixtures.restore`) with its reviewed script, only for a job that
 * holds the exclusive `fixture:` lease. Saved browser sessions of the project go too: the restored app does not know them.
 */
export async function restoreFixtureIfLeased(job: any, signal?: AbortSignal, exec: typeof run = run) {
  const restore = job.environment?.config?.fixtures?.restore;
  if (!restore || !holdsExclusiveFixture(job)) return false;
  const script = path.join(root, restore.script);
  if (!script.startsWith(path.join(root, 'targets') + path.sep)) throw Error('Fixture restore script must live under targets/');
  const r = await exec('python3', ['-B', script, 'restore', restore.snapshot], {timeout: 15 * 60_000, signal});
  if (r.code !== 0) throw Error('Fixture restore failed: ' + r.stderr.trim().slice(-200));
  if (job.project_id) await fs.rm(path.join(state, 'secure/auth', String(job.project_id)), {recursive: true, force: true});
  return true;
}

/**
 * One action of the environment's `fixtures.control`: moving the clock, signing a payment message. A script runs only for
 * a job that holds the environment alone, because it changes the data for everybody.
 */
export async function fixtureControl(job: any, action: string, args: Record<string, unknown>, signal?: AbortSignal, exec: typeof run = run, timeoutMs = 120_000): Promise<any> {
  const control = job.environment?.config?.fixtures?.control;
  if (!control) throw Error('the environment declares no fixtures.control');
  if (!isLoopbackKind(job.environment?.kind)) throw Error('Fixture control is only allowed in local environments');
  if (control.path) {
    const client = new TargetClient(job.environment.config.origin, job, {signal});
    try {
      const r = await client.request('POST', control.path, {auth: true, timeoutMs: 30_000, body: {...args, action}});
      if (r.status >= 400) throw Error(`control ${action} answered HTTP ${r.status}`);
      return r.json;
    } finally { await client.close(); }
  }
  if (!holdsExclusiveFixture(job)) throw Error('the job does not hold the environment alone; start it as a test type');
  const script = path.join(root, control.script);
  if (!script.startsWith(path.join(root, 'targets') + path.sep)) throw Error('Fixture control script must live under targets/');
  const r = await exec('python3', ['-B', script, action, JSON.stringify(args)], {timeout: timeoutMs, signal});
  if (r.code !== 0) throw Error(`control ${action} failed: ` + r.stderr.trim().slice(-200));
  return JSON.parse(r.stdout);
}

/**
 * Puts the version of the app in place that the job is for (`fixtures.version`): a commit of a comparison, otherwise the
 * normal one. A job that shares the app cannot switch it, so it only asks whether the normal version runs.
 */
async function useVersion(job: any, signal?: AbortSignal, exec: typeof run = run) {
  const version = job.environment?.config?.fixtures?.version, wanted = job.input?.appVersion;
  if (!version) {
    if (wanted !== undefined) throw Error('the environment declares no fixtures.version');
    return;
  }
  if (!isLoopbackKind(job.environment?.kind)) throw Error('Another version of the app is only allowed in local environments');
  if (wanted !== undefined && !/^[0-9a-f]{40}$/.test(String(wanted))) throw Error('appVersion must be a full commit id');
  const script = path.join(root, version.script);
  if (!script.startsWith(path.join(root, 'targets') + path.sep)) throw Error('The version script must live under targets/');
  const alone = holdsExclusiveFixture(job);
  if (wanted !== undefined && !alone) throw Error('the job does not hold the environment alone; start it as a test type');
  const r = await exec('python3', ['-B', script, ...(alone ? ['use', wanted ?? 'default'] : ['check'])], {timeout: 40 * 60_000, signal});
  if (r.code !== 0) throw Error((alone ? 'switching the version failed: ' : 'the app does not run its normal version: ') + r.stderr.trim().slice(-200));
}

/**
 * A job started as a test type begins from the fixture's known state, so its answer does not depend on the tests before
 * it (a coupon can be redeemed once). Returns why it cannot start, or nothing.
 */
export async function prepareTestType(job: any, signal?: AbortSignal, exec: typeof run = run): Promise<string | undefined> {
  if (targetKindOf(job.engine as Engine) === 'project') return undefined;
  try {
    const env = job.environment;
    await useVersion(job, signal, exec);
    if (!job.test_type) return undefined;
    if (env && restoreBeforeJob(job.engine, job.test_type, env) && !(await restoreFixtureIfLeased(job, signal, exec)))
      throw Error('the job does not hold the fixture lease; start it again');
    await resetFixture(job, signal);
  } catch (e) {
    return `The fixture could not be reset; job not run: ${String((e as Error).message).slice(0, 200)}`;
  }
}
