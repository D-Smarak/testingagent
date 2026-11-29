import fs from 'node:fs';
import path from 'node:path';
import {root} from '../../config.ts';
import {evidence, logEvidence, run} from '../../runtime.ts';
import {redactText} from '../../shared/redact.ts';
import type {EngineContext} from '../types.ts';
import {apiSetup, finish, liveOperations, tokens} from './common.ts';
import {isLoopbackKind} from '../../../../contracts/src/environment.ts';

const OPENAPI_METHODS = new Set(['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace']);

function scopedFuzzSchema(spec: any, readOnly: boolean, include?: string, exclude?: string) {
  const includes = include ? new RegExp(include) : undefined;
  const excludes = exclude ? new RegExp(exclude) : undefined;
  const selected = new Set<string>();
  const paths = Object.entries<Record<string, unknown>>(spec.paths ?? {}).flatMap(([endpoint, item]) => {
    if (!endpoint.startsWith('/') || endpoint.startsWith('//') || (includes && !includes.test(endpoint)) || excludes?.test(endpoint))
      return [];
    const methods = Object.keys(item ?? {}).filter(method =>
      OPENAPI_METHODS.has(method) && !!item[method] && (readOnly ? method === 'get' : method !== 'delete'));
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

/** Bounded Schemathesis run (local/staging only by policy). The token reaches it through env substitution, never argv. */
export async function apiFuzz(job: any, signal?: AbortSignal, ctx: EngineContext = {}) {
  const {env, target, client, dir, assertions, pass, fail} = apiSetup(job, signal, ctx);
  const service = job.input?.servicePrefix === undefined ? undefined
    : target.serviceSchemas?.find((s: {prefix: string}) => s.prefix === job.input.servicePrefix);
  if (job.input?.servicePrefix !== undefined && !service) throw Error('Unknown declared API schema service');
  const readOnly = job.input?.readOnly === true;
  const schemaPath = service?.schemaPath ?? target.schemaPath;
  // Shards (job input) keep each run inside its time budget; the report is only written when Schemathesis finishes.
  const fuzz = {...(target.fuzz ?? {maxExamples: 25, maxMinutes: 10}), ...(job.input?.maxExamples ? {maxExamples: Math.min(Number(job.input.maxExamples), 50)} : {})};
  const includePathRegex: string | undefined = job.input?.includePathRegex;
  const details = {target: target.id, shard: includePathRegex ?? 'all', servicePrefix: service?.prefix, readOnly, maxExamples: fuzz.maxExamples};
  const blockedReport = (reason: string) => finish(dir, 'fuzz-report.json', {testcases: 0, measured: 0, reason},
    client, assertions, 'Schemathesis', details, reason);
  let scoped: ReturnType<typeof scopedFuzzSchema>;
  try {
    const {spec} = await liveOperations(client, schemaPath);
    scoped = scopedFuzzSchema(spec, readOnly, includePathRegex, fuzz.excludePathRegex);
  } catch (error) {
    signal?.throwIfAborted();
    ctx.guard?.assertValid();
    const status = /\bHTTP \d{3}\b/.exec(error instanceof Error ? error.message : '')?.[0];
    return blockedReport(status ? 'Live schema unavailable (' + status + ')' : 'Live schema could not be selected within the approved scope');
  }
  if (!scoped.selected.size) return blockedReport('No eligible operations for this schema shard');
  const {tokens: t, missing} = await tokens(job, client, ['userA']);
  if (env.config.accounts?.userA && (!t.userA || t.userA.startsWith('identity:')))
    return blockedReport('The configured synthetic bearer account could not sign in');
  const config = path.join(dir, 'schemathesis.toml');
  const insecure = isLoopbackKind(env.kind) && env.config.tls?.allowSelfSigned === true;
  fs.writeFileSync(config, [`tls-verify = ${insecure ? 'false' : 'true'}`, t.userA ? 'headers = { Authorization = "Bearer ${TA_FUZZ_TOKEN}", X-TestingAgent-Run = "' + job.id + '" }' : `headers = { X-TestingAgent-Run = "${job.id}" }`].join('\n') + '\n');
  const junit = path.join(dir, 'schemathesis-junit.xml');
  const schemaFile = path.join(dir, 'scoped-fuzz-schema.json');
  const args = [
    '--config-file', config, 'run', schemaFile,
    '--url', env.config.origin + (service?.prefix ?? ''),
    '--checks', 'not_a_server_error,status_code_conformance,response_schema_conformance', '--max-examples', String(fuzz.maxExamples),
    '--rate-limit', `${Math.min(env.safety?.maxRequestsPerMinute ?? 120, 600)}/m`, '--request-timeout', '15', '--workers', '1', '--seed', '1337',
    '--report', 'junit', '--report-junit-path', junit, '--no-color', '--max-redirects', '0',
  ];
  // Schemathesis combines CLI filters itself. Supply only explicitly eligible operations.
  fs.writeFileSync(schemaFile, scoped.text, {mode: 0o600});
  let r: Awaited<ReturnType<typeof run>>;
  try {
    ctx.guard?.assertValid();
    r = await run(path.join(root, '.tools/artemis-venv/bin/schemathesis'), args, {timeout: (fuzz.maxMinutes + 2) * 60_000, signal, env: t.userA ? {TA_FUZZ_TOKEN: t.userA} : {}});
  } finally {
    fs.rmSync(schemaFile, {force: true});
  }
  const clean = (raw: string) => redactText(t.userA ? raw.replaceAll(t.userA, '[REDACTED]') : raw);
  const log = await logEvidence(dir, 'schemathesis.log', clean(r.stdout + '\n' + r.stderr));
  const xml = fs.existsSync(junit) ? clean(fs.readFileSync(junit, 'utf8')) : '';
  if (xml) fs.writeFileSync(junit, xml, {mode: 0o600});
  const cases = fuzzCases(xml);
  const operationCases = cases.filter(c => /^(?:GET|POST|PATCH|PUT|DELETE|HEAD|OPTIONS|TRACE) \/\S*/.test(c.name));
  if (operationCases.some(c => !scoped.selected.has(c.name))) {
    const result = await blockedReport('Runner output included operations outside the approved schema scope');
    result.evidence.push(log, await evidence(junit, 'application/xml'));
    return result;
  }
  for (const {name, body} of operationCases) {
    const probe = {surface: 'api' as const, location: name.slice(0, 200), deviceProfile: t.userA ? 'userA' : 'anon', defectClass: 'fuzz'};
    if (/<failure|<error/.test(body)) {
      const kind = /Server error/i.test(body) ? 'server error' : /schema/i.test(body) ? 'response schema violation' : /status code/i.test(body) ? 'undocumented status code' : 'check failed';
      fail({...probe, defectClass: 'fuzz-' + kind.replace(/\s+/g, '-')}, kind === 'server error' ? 'P1' : 'P3', `${name} ${kind}`, `${name}: ${kind} under generated inputs`);
    } else if (/<skipped\b/.test(body)) assertions.push({probe, status: 'skipped'});
    else pass(probe);
  }
  const measured = assertions.filter(a => a.status === 'passed' || a.status === 'failed').length;
  const blocked = !xml ? `Schemathesis produced no report (exit ${r.code}${r.code === 143 ? ': time budget exceeded, use a narrower shard' : ''})`
    : measured === 0 ? 'Schemathesis produced no conclusive test cases'
      : r.code !== 0 && !assertions.some(a => a.status === 'failed') ? `Schemathesis exited ${r.code} without conclusive failure details` : undefined;
  const result = await finish(dir, 'fuzz-report.json', {exitCode: r.code, testcases: assertions.length, measured,
    selectedOperations: scoped.selected.size, nonOperationCases: cases.length - operationCases.length, missingAccounts: missing},
    client, assertions, 'Schemathesis', {...details, selectedOperations: scoped.selected.size}, blocked);
  result.evidence.push(log);
  if (xml) result.evidence.push(await evidence(junit, 'application/xml'));
  return result;
}
