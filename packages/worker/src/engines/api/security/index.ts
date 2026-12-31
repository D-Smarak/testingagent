import {SECURITY_SUITES, apiSecuritySchema, type SecuritySuite} from '../../../../../contracts/src/index.ts';
import {isLoopbackKind} from '../../../../../contracts/src/environment.ts';
import {evidence} from '../../../runtime.ts';
import type {EngineContext} from '../../types.ts';
import {apiSetup, finish} from '../common.ts';
import type {Setup, SuiteResult} from './context.ts';
import {limitSuite} from './limits.ts';
import {penetrationSuite} from './penetration.ts';
import {privacySuite} from './privacy.ts';
import {sessionSuite} from './session.ts';
import {uploadSuite} from './uploads.ts';

const SUITES: Record<SecuritySuite, (s: Setup) => Promise<SuiteResult>> = {
  'authentication-session': sessionSuite, penetration: penetrationSuite, 'sensitive-data': privacySuite, 'rate-limit-abuse': limitSuite, 'file-upload': uploadSuite,
};

/**
 * Security checks of one suite (`input.suite`) against a local copy. The probes are harmless: they show that a weakness
 * exists and go no further. They do lock accounts and leave odd texts and files behind, so only loopback environments
 * are allowed. Values that a check finds are never written down, only the names of their fields.
 */
export async function apiSecurity(job: any, signal?: AbortSignal, ctx: EngineContext = {}) {
  const suite = job.input?.suite as SecuritySuite;
  if (!SECURITY_SUITES.includes(suite)) throw Error('api-security needs input.suite: ' + SECURITY_SUITES.join(', '));
  const setup = apiSetup(job, signal, ctx);
  if (!isLoopbackKind(setup.env.kind)) throw Object.assign(Error('api-security runs in local environments only'), {policyBlocked: true});
  const r = await SUITES[suite]({...setup, job, signal, security: apiSecuritySchema.parse(setup.target.security ?? {})});
  const open = setup.assertions.filter(a => a.status === 'blocked');
  // A run without a single verdict has tested nothing.
  const blocked = r.blocked ?? (setup.assertions.some(a => a.status === 'passed') ? undefined : `Nothing could be tested${open[0] ? ': ' + open[0].title : ''}`.slice(0, 300));
  const result = await finish(setup.dir, 'security-report.json', {suite, target: setup.target.id, ...r.report}, setup.client, setup.assertions,
    r.summary + (open.length ? `; ${open.length} without a verdict` : ''), {target: setup.target.id}, setup.assertions.some(a => a.status === 'failed') ? undefined : blocked);
  for (const file of r.evidence ?? []) result.evidence.push(await evidence(file));
  return result;
}
