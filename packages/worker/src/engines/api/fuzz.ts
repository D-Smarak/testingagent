import {fuzzCauses, groupFuzzCauses} from './fuzz-causes.ts';
import fs from 'node:fs';
import path from 'node:path';
import {root} from '../../config.ts';
import {restoreFixtureIfLeased} from '../../shared/fixture-reset.ts';
import {evidence, logEvidence, run} from '../../runtime.ts';
import {redactText} from '../../shared/redact.ts';
import type {EngineContext} from '../types.ts';
import {apiSetup, finish, liveOperations, tokens} from './common.ts';
import {extractCatalogOperations} from './coverage.ts';
import {reached, tryOddValues} from './odd-values.ts';
import {restoreBeforeJob} from '../../../../contracts/src/fixture-leases.ts';
import {isLoopbackKind} from '../../../../contracts/src/environment.ts';

const OPENAPI_METHODS = new Set(['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace']);

function scopedFuzzSchema(spec: any, readOnly: boolean, include?: string, exclude?: string, removals = false) {
  const includes = include ? new RegExp(include) : undefined;
  const excludes = exclude ? new RegExp(exclude) : undefined;
  const selected = new Set<string>();
  const paths = Object.entries<Record<string, unknown>>(spec.paths ?? {}).flatMap(([endpoint, item]) => {
    if (!endpoint.startsWith('/') || endpoint.startsWith('//') || (includes && !includes.test(endpoint)) || excludes?.test(endpoint))
      return [];
    const methods = Object.keys(item ?? {}).filter(method =>
      OPENAPI_METHODS.has(method) && !!item[method] && (readOnly ? method === 'get' : removals || method !== 'delete'));
    if (!methods.length) return [];
    methods.forEach(method => selected.add(`${method.toUpperCase()} ${endpoint}`));
    const sanitized = Object.fromEntries(Object.entries(item).flatMap(([field, value]) => {
      if (field === 'parameters' || field === 'summary' || field === 'description') return [[field, value]];
      if (!methods.includes(field)) return [];
      const {servers: _servers, ...operation} = value as Record<string, unknown>;
      return [[field, operation]];
    }));
    return [[endpoint, sanitized] as const];
  });
  const {servers: _servers, webhooks: _webhooks, ...document} = spec;
  const localSchema = {...document, paths: Object.fromEntries(paths)};
  const text = JSON.stringify(localSchema, (key, value) => {
    if (key === '$ref' && typeof value === 'string' && !value.startsWith('#/'))
      throw Error('The schema contains references outside the approved document');
    return value;
  });
  return {text, selected};
}

export function fuzzCases(xml: string) {
  return [...xml.matchAll(/<testcase[^>]*name="([^"]+)"[^>]*?(\/>|>([\s\S]*?)<\/testcase>)/g)].map(m => ({
    name: m[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&'), body: m[3] ?? '',
  }));
}

/** Runs the fuzz test; `allWrites` changes passwords and removes data, so the saved state goes back also after a failure. */
export async function apiFuzz(job: any, signal?: AbortSignal, ctx: EngineContext = {}) {
  try { return await fuzz(job, signal, ctx); }
  finally { if (job.input?.allWrites === true && restoreBeforeJob(job.engine, job.test_type, job.environment)) await restoreFixtureIfLeased(job); }
}

/** Bounded Schemathesis run (local/staging only by policy). The token reaches it through env substitution, never argv. */
async function fuzz(job: any, signal?: AbortSignal, ctx: EngineContext = {}) {
  const {env, target, client, dir, assertions, pass, fail} = apiSetup(job, signal, ctx);
  const service = job.input?.servicePrefix === undefined ? undefined
    : target.serviceSchemas?.find((s: {prefix: string}) => s.prefix === job.input.servicePrefix);
  if (job.input?.servicePrefix !== undefined && !service) throw Error('Unknown declared API schema service');
  const readOnly = job.input?.readOnly === true;
  // Every write, also the ones that remove data, end sessions or change a password. Only where a saved state is put back.
  const allWrites = job.input?.allWrites === true;
  const schemaPath = service?.schemaPath ?? target.schemaPath;
  // Shards (job input) keep each run inside its time budget; the report is only written when Schemathesis finishes.
  const limits = {...(target.fuzz ?? {maxExamples: 25, maxMinutes: 10}), ...(job.input?.maxExamples ? {maxExamples: Math.min(Number(job.input.maxExamples), 50)} : {})};
  const includePathRegex: string | undefined = job.input?.includePathRegex;
  const details = {target: target.id, shard: includePathRegex ?? 'all', servicePrefix: service?.prefix, readOnly, allWrites, maxExamples: limits.maxExamples};
  const blockedReport = (reason: string) => finish(dir, 'fuzz-report.json', {testcases: 0, measured: 0, reason},
    client, assertions, 'Schemathesis', details, reason);
  if (allWrites && (readOnly || !restoreBeforeJob(job.engine, job.test_type, env)))
    return blockedReport('allWrites needs a test type on a loopback environment with fixtures.restore.beforeTestTypes, because it changes and removes data');
  const tool = path.join(root, '.tools/artemis-venv/bin/schemathesis');
  let scoped: ReturnType<typeof scopedFuzzSchema>;
  try {
    const {spec} = await liveOperations(client, schemaPath);
    scoped = scopedFuzzSchema(spec, readOnly, includePathRegex, allWrites ? undefined : limits.excludePathRegex, allWrites);
  } catch (error) {
    signal?.throwIfAborted();
    ctx.guard?.assertValid();
    const status = /\bHTTP \d{3}\b/.exec(error instanceof Error ? error.message : '')?.[0];
    return blockedReport(status ? 'Live schema unavailable (' + status + ')' : 'Live schema could not be selected within the approved scope');
  }
  if (!scoped.selected.size) return blockedReport('No eligible operations for this schema shard');
  // One account per run: `role` picks it, because an operation of another role only refuses.
  const role = typeof job.input?.role === 'string' && Object.hasOwn(env.config.accounts ?? {}, job.input.role) ? job.input.role : 'userA';
  const {tokens: byRole, missing} = await tokens(job, client, [role]), token = byRole[role];
  if (env.config.accounts?.[role] && !token) return blockedReport('The configured synthetic account could not sign in');
  // A bearer token, or the headers of a signed-in session or an API key. They reach the tool through its environment only.
  const sent: [string, string][] = !token ? [] : token.startsWith('identity:') ? Object.entries(client.credentialHeaders.get(role) ?? {}) : [['Authorization', `Bearer ${token}`]];
  const secrets = Object.fromEntries(sent.map(([, value], i) => [`TA_FUZZ_HEADER_${i}`, value]));
  const config = path.join(dir, 'schemathesis.toml');
  const insecure = isLoopbackKind(env.kind) && env.config.tls?.allowSelfSigned === true;
  fs.writeFileSync(config, [`tls-verify = ${insecure ? 'false' : 'true'}`, `headers = { ${[...sent.map(([name], i) => `"${name}" = "\${TA_FUZZ_HEADER_${i}}"`), `X-TestingAgent-Run = "${job.id}"`].join(', ')} }`].join('\n') + '\n');
  const junit = path.join(dir, 'schemathesis-junit.xml');
  const schemaFile = path.join(dir, 'scoped-fuzz-schema.json');
  const args = [
    '--config-file', config, 'run', schemaFile,
    '--url', env.config.origin + (service?.prefix ?? ''),
    '--checks', 'not_a_server_error,status_code_conformance,response_schema_conformance', '--max-examples', String(limits.maxExamples),
    '--rate-limit', `${Math.min(env.safety?.maxRequestsPerMinute ?? 120, 600)}/m`, '--request-timeout', '15', '--workers', '1', '--seed', '1337',
    '--report', 'junit', '--report-junit-path', junit, '--no-color', '--max-redirects', '0',
  ];
  // Schemathesis combines CLI filters itself. Supply only explicitly eligible operations.
  fs.writeFileSync(schemaFile, scoped.text, {mode: 0o600});
  let r: Awaited<ReturnType<typeof run>> | undefined;
  try {
    ctx.guard?.assertValid();
    if (!allWrites) r = await run(tool, args, {timeout: (limits.maxMinutes + 2) * 60_000, signal, env: secrets});
  } finally {
    fs.rmSync(schemaFile, {force: true});
  }
  const clean = (raw: string) => redactText(Object.values(secrets).flatMap(v => [v, v.replace(/^Bearer /, '')]).reduce((text, v) => v ? text.replaceAll(v, '[REDACTED]') : text, raw));
  const log = await logEvidence(dir, 'schemathesis.log', clean(r ? r.stdout + '\n' + r.stderr : 'allWrites: only the fixed odd values, no random ones'));
  const xml = fs.existsSync(junit) ? clean(fs.readFileSync(junit, 'utf8')) : '';
  if (xml) fs.writeFileSync(junit, xml, {mode: 0o600});
  const cases = fuzzCases(xml);
  const operationCases = cases.filter(c => /^(?:GET|POST|PATCH|PUT|DELETE|HEAD|OPTIONS|TRACE) \/\S*/.test(c.name));
  if (operationCases.some(c => !scoped.selected.has(c.name))) {
    const result = await blockedReport('Runner output included operations outside the approved schema scope');
    result.evidence.push(log, await evidence(junit, 'application/xml'));
    return result;
  }
  const caseProbe = (location: string, defectClass = 'fuzz') => ({surface: 'api' as const, location: location.slice(0, 200), deviceProfile: token ? role : 'anon', defectClass});
  const violations: {name: string; body: string}[] = [];
  for (const {name, body} of operationCases) {
    if (/<failure|<error/.test(body)) {
      const crash = /Server error/i.test(body);
      if (crash) fail(caseProbe(name, 'fuzz-server-error'), 'P1', `${name} server error`, `${name}: server error under generated inputs`);
      if (fuzzCauses(body).length) violations.push({name, body});
      else if (!crash) fail(caseProbe(name, 'fuzz-check-failed'), 'P3', `${name} check failed`, `${name}: check failed under generated inputs`);
    } else if (/<skipped\b/.test(body)) assertions.push({probe: caseProbe(name), status: 'skipped'});
    else pass(caseProbe(name));
  }
  // One cause that shows on many operations is one finding; the report lists the operations.
  const causes = groupFuzzCauses(violations);
  for (const c of causes) {
    const defectClass = 'fuzz-' + c.kind.replace(/\s+/g, '-');
    if (c.operations.length === 1) fail(caseProbe(c.operations[0], defectClass), 'P3', `${c.operations[0]} ${c.kind}`, `${c.operations[0]}: ${c.kind} under generated inputs`);
    else fail(caseProbe('many operations', defectClass), 'P3', c.signature.slice(0, 200), `${c.operations.length} operations, one cause: ${c.signature.slice(0, 200)} (for example ${c.operations.slice(0, 3).join(', ')})`);
  }
  // The fixed odd values, after the random ones. A server error Schemathesis reported already is not reported twice.
  const crashed = new Set(assertions.filter(a => a.status === 'failed' && a.probe.defectClass === 'fuzz-server-error').map(a => a.probe.location));
  const odd = await tryOddValues(client, extractCatalogOperations(JSON.parse(scoped.text), {servicePrefix: service?.prefix}), {token: token, identity: token ? role : 'anon',
    maxRequests: job.input?.maxOddRequests ? Math.min(Number(job.input.maxOddRequests), 10_000) : 5000, until: Date.now() + (allWrites ? 25 : limits.maxMinutes) * 60_000, signal,
    restorable: allWrites, writesOnly: allWrites, renew: async () => (await tokens(job, client, [role])).tokens[role]});
  const oddProbe = (location: string) => ({surface: 'api' as const, location: location.slice(0, 200), deviceProfile: token ? role : 'anon', defectClass: 'fuzz-server-error'});
  for (const f of odd.findings) if (!crashed.has(f.operation)) {
    const all = odd.findings.filter(x => x.operation === f.operation).map(x => x.signature);
    crashed.add(f.operation);
    fail(oddProbe(f.operation), 'P1', f.signature.slice(0, 200), `${f.operation} answers ${f.status} to ${f.signature}${all.length > 1 ? ` and ${all.length - 1} more odd values` : ''}`);
  }
  for (const operation of odd.clean) if (!crashed.has(operation)) pass(oddProbe(operation));
  const measured = assertions.filter(a => a.status === 'passed' || a.status === 'failed').length;
  const blocked = !r ? (measured ? undefined : 'No write operation gave a conclusive answer') : !xml && !fs.existsSync(tool) ? 'Schemathesis is not installed on this host, so nothing was fuzzed' : !xml ? `Schemathesis produced no report (exit ${r.code}${r.code === 143 ? ': time budget exceeded, use a narrower shard' : ''})`
    : measured === 0 ? 'Schemathesis produced no conclusive test cases'
      : r.code !== 0 && !assertions.some(a => a.status === 'failed') ? `Schemathesis exited ${r.code} without conclusive failure details` : undefined;
  // How deep it went: an operation that refuses right values too shows only that its input check stands.
  const depth = {triedOperations: odd.tried.length, gotPastTheInputCheck: odd.tried.filter(reached).length};
  const result = await finish(dir, 'fuzz-report.json', {depth, exitCode: r?.code, testcases: assertions.length, measured,
    selectedOperations: scoped.selected.size, nonOperationCases: cases.length - operationCases.length, causes, oddValues: odd, missingAccounts: missing},
    client, assertions, r ? 'Schemathesis' : 'Odd values in every write', {...details, selectedOperations: scoped.selected.size, ...depth}, blocked);
  result.evidence.push(log);
  if (xml) result.evidence.push(await evidence(junit, 'application/xml'));
  return result;
}
