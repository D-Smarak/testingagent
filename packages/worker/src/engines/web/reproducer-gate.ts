import {gateVerdict, signalReproduced, type GateVerdict, type ReproCandidate, type ReproObservation} from '../../../../contracts/src/index.ts';
import {TargetClient} from '../../shared/http-client.ts';
import {resolveAccounts} from '../../shared/credentials.ts';
import {runStep, WebDriver} from '../../sessions/manager.ts';
import {isLoopbackKind} from '../../../../contracts/src/environment.ts';

/**
 * M9 Clean-Room Reproducer Gate — web and API candidates (Harness²-locked). Each attempt: fixture reset (declared
 * `fixtures.resetHttp`), a brand-new isolated browser child process + context, and a replay of the shrunk steps with
 * model calls disabled (locator cache / deterministic match only). The candidate is confirmed only if every attempt
 * reproduces its own deterministic signal (`signalReproduced`).
 */
async function resetFixture(job: any, signal?: AbortSignal) {
  const reset = job.environment?.config?.fixtures?.resetHttp;
  if (!reset) return false;
  if (!isLoopbackKind(job.environment?.kind)) throw Error('Fixture reset is only allowed in local environments');
  const r = await new TargetClient(job.environment.config.origin, job, {signal}).request(reset.method, reset.path, {auth: true, timeoutMs: 15_000});
  if (r.status >= 400) throw Error(`Fixture reset answered HTTP ${r.status}`);
  return true;
}

async function attemptWeb(job: any, c: ReproCandidate, dir: string, signal?: AbortSignal) {
  const cleanJob = {...job, input: {...job.input, baseUrl: c.steps[0]?.action === 'goto' ? '/' : c.route ?? '/', locatorMode: 'cache', allowModel: false}};
  const driver = await WebDriver.start(cleanJob, dir, signal);
  const o: ReproObservation = {http: [], texts: [], consoleErrors: [], failedStepIndex: null};
  let modelCalls = 0;
  try {
    for (const [i, step] of c.steps.entries()) {
      const r = await runStep(driver, cleanJob, step, `repro-${c.id}`, {screenshot: false, dir});
      modelCalls += (r as any).resolution?.modelCalls ?? 0;
      o.http.push(...r.correlatedHttp);
      o.consoleErrors.push(...r.consoleOrFlutterErrors);
      if (!r.ok && o.failedStepIndex === null) {
        o.failedStepIndex = i;
        break;
      }
    }
    o.texts = await driver.texts().catch(() => []);
  } finally {
    await driver.close();
  }
  return {reproduced: signalReproduced(c.signal, o), modelCalls};
}

async function attemptApi(job: any, c: ReproCandidate, signal?: AbortSignal) {
  if (c.signal.kind !== 'http-status' && c.signal.kind !== 'http-5xx') throw Error('API candidates need an HTTP signal');
  const method = c.signal.kind === 'http-status' ? c.signal.method : 'GET';
  const p = c.route ?? (c.signal.kind === 'http-status' ? c.signal.path : c.signal.path ?? '/');
  let token: string | undefined;
  if (c.auth) {
    const {found} = await resolveAccounts(job, [c.auth.role]);
    token = found[c.auth.role]?.token ?? found[c.auth.role]?.accessToken;
    if (!token) throw Error(`Account ${c.auth.role} has no bearer token in the credential broker`);
  }
  const r = await new TargetClient(job.environment.config.origin, job, {signal}).request(method, p, {timeoutMs: 20_000, ...(token ? {token} : {})});
  const o: ReproObservation = {http: [{method, path: p.split('?')[0], status: r.status}], texts: [], consoleErrors: [], failedStepIndex: null};
  return {reproduced: signalReproduced(c.signal.kind === 'http-status' ? {...c.signal, path: c.signal.path.split('?')[0]} : c.signal, o), modelCalls: 0};
}

export async function webCleanRoomReproduce(job: any, c: ReproCandidate, opts: {attempts?: number; dir: string; signal?: AbortSignal}): Promise<GateVerdict & {resetUsed: boolean}> {
  const results: {reproduced: boolean; modelCalls: number; error?: string}[] = [];
  let resetUsed = false;
  for (let i = 0; i < (opts.attempts ?? 2); i++) {
    try {
      resetUsed = (await resetFixture(job, opts.signal)) || resetUsed;
      results.push(c.surface === 'api' ? await attemptApi(job, c, opts.signal) : await attemptWeb(job, c, opts.dir, opts.signal));
    } catch (e: any) {
      results.push({reproduced: false, modelCalls: 0, error: String(e?.message ?? e).slice(0, 160)});
    }
  }
  return {...gateVerdict(c.id, results), resetUsed};
}
