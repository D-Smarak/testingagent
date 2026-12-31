import {OPERATION_SUITES, type ApiOperations, type OperationSuite} from '../../../../contracts/src/index.ts';
import {isLoopbackKind} from '../../../../contracts/src/environment.ts';
import {fixtureControl} from '../../shared/fixture-reset.ts';
import {Mailpit, matchingMail} from '../../shared/mailpit.ts';
import {apiSetup, finish, tokens} from '../api/common.ts';
import type {EngineContext} from '../types.ts';
import {installationSuite, monitoringSuite, type OperationsContext} from './suites.ts';

/** An installation may build the older version first. */
const DEPLOY_MS = 25 * 60_000;

/**
 * What an operator does with a local copy: installs, upgrades and rolls back, and reads the log (`operations` of the api
 * target). The environment's reviewed control does it. Whatever happens, also when the job is stopped, the normal app
 * is put back.
 */
export async function operationsEngine(job: any, signal?: AbortSignal, ctx: EngineContext = {}) {
  const suite = job.input?.suite as OperationSuite;
  if (!OPERATION_SUITES.includes(suite)) throw Error('operations needs input.suite: ' + OPERATION_SUITES.join(', '));
  const setup = apiSetup(job, signal, ctx), {client, assertions, env} = setup;
  if (!isLoopbackKind(env.kind) || env.safety?.allowFaultInjection !== true) throw Object.assign(Error('operations runs only in local environments that allow it (allowFaultInjection)'), {policyBlocked: true});
  const cfg: ApiOperations = setup.target.operations ?? {}, report: Record<string, unknown> = {suite, target: setup.target.id};
  const done = (summary: string, blocked?: string) => finish(setup.dir, 'operations-report.json', report, client, assertions, summary, {target: setup.target.id}, assertions.some(a => a.status === 'failed') ? undefined : blocked);
  if (!(suite === 'installation-deployment' ? cfg.installation : cfg.monitoring)) return done('', `The api target declares nothing for ${suite} testing (operations)`);

  const roles = [...new Set(suite === 'installation-deployment' ? (cfg.installation!.upgrade?.usable ?? []).flatMap(r => r.role ?? []) : cfg.monitoring!.events.flatMap(e => e.request.role ?? []))];
  const mailbox = env.config.fixtures?.mailbox, box = mailbox ? new Mailpit(mailbox.mailpit) : undefined;
  const context: OperationsContext = {...setup, operations: cfg, report, signal,
    signIn: async () => (await tokens(job, client, roles)).tokens,
    mail: box && (want => matchingMail(box, want)),
    control: (action, args = {}, always = false) => fixtureControl(job, action, args, always ? undefined : signal, undefined, action === 'deploy' ? DEPLOY_MS : undefined)};
  const summary = await (suite === 'installation-deployment' ? installationSuite : monitoringSuite)(context);
  const open = assertions.filter(a => a.status === 'blocked');
  return done(summary + (open.length ? `; ${open.length} without a verdict` : ''), open.length ? `${open.length} check(s) without a verdict: ${open[0].title}`.slice(0, 300) : assertions.length ? undefined : 'Nothing could be tested');
}
