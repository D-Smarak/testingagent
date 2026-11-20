import fs from 'node:fs';
import path from 'node:path';
import {root} from '../../config.ts';
import {logEvidence, run} from '../../runtime.ts';
import type {EngineContext} from '../types.ts';
import {apiSetup, finish, tokens} from './common.ts';

/** Bounded Schemathesis run (local/staging only by policy). The token reaches it through env substitution, never argv. */
export async function apiFuzz(job: any, signal?: AbortSignal, ctx: EngineContext = {}) {
  const {env, target, client, dir, assertions, pass, fail} = apiSetup(job, signal, ctx);
  const {tokens: t, missing} = await tokens(job, client, ['userA']);
  // Shards (job input) keep each run inside its time budget; the report is only written when Schemathesis finishes.
  const fuzz = {...(target.fuzz ?? {maxExamples: 25, maxMinutes: 10}), ...(job.input?.maxExamples ? {maxExamples: Math.min(Number(job.input.maxExamples), 50)} : {})};
  const includePathRegex: string | undefined = job.input?.includePathRegex;
  const config = path.join(dir, 'schemathesis.toml');
  const insecure = env.kind === 'local' && env.config.tls?.allowSelfSigned === true;
  fs.writeFileSync(config, [`tls-verify = ${insecure ? 'false' : 'true'}`, t.userA ? 'headers = { Authorization = "Bearer ${TA_FUZZ_TOKEN}", X-TestingAgent-Run = "' + job.id + '" }' : `headers = { X-TestingAgent-Run = "${job.id}" }`].join('\n') + '\n');
  const junit = path.join(dir, 'schemathesis-junit.xml');
  const args = [
    '--config-file', config, 'run', env.config.origin + target.schemaPath + '?format=json', '--url', env.config.origin,
    '--checks', 'not_a_server_error,status_code_conformance,response_schema_conformance', '--max-examples', String(fuzz.maxExamples),
    '--rate-limit', `${Math.min(env.safety?.maxRequestsPerMinute ?? 120, 600)}/m`, '--request-timeout', '15', '--workers', '1', '--seed', '1337',
    '--report', 'junit', '--report-junit-path', junit, '--no-color', '--exclude-method', 'DELETE',
    ...(fuzz.excludePathRegex ? ['--exclude-path-regex', fuzz.excludePathRegex] : []),
    ...(includePathRegex ? ['--include-path-regex', includePathRegex] : []),
  ];
  ctx.guard?.assertValid();
  const r = await run(path.join(root, '.tools/artemis-venv/bin/schemathesis'), args, {timeout: (fuzz.maxMinutes + 2) * 60_000, signal, env: t.userA ? {TA_FUZZ_TOKEN: t.userA} : {}});
  const log = await logEvidence(dir, 'schemathesis.log', r.stdout + '\n' + r.stderr);
  const xml = fs.existsSync(junit) ? fs.readFileSync(junit, 'utf8') : '';
  for (const m of xml.matchAll(/<testcase[^>]*name="([^"]+)"[^>]*?(\/>|>([\s\S]*?)<\/testcase>)/g)) {
    const name = m[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&');
    const body = m[3] ?? '';
    const probe = {surface: 'api' as const, location: name.slice(0, 200), deviceProfile: t.userA ? 'userA' : 'anon', defectClass: 'fuzz'};
    if (/<failure|<error/.test(body)) {
      const kind = /Server error/i.test(body) ? 'server error' : /schema/i.test(body) ? 'response schema violation' : /status code/i.test(body) ? 'undocumented status code' : 'check failed';
      fail({...probe, defectClass: 'fuzz-' + kind.replace(/\s+/g, '-')}, kind === 'server error' ? 'P1' : 'P3', `${name} ${kind}`, `${name}: ${kind} under generated inputs`);
    } else pass(probe);
  }
  const result = await finish(dir, 'fuzz-report.json', {exitCode: r.code, testcases: assertions.length, missingAccounts: missing}, client, assertions, 'Schemathesis', {target: target.id, shard: includePathRegex ?? 'all', maxExamples: fuzz.maxExamples}, !xml ? `Schemathesis produced no report (exit ${r.code}${r.code === 143 ? ': time budget exceeded, use a narrower shard' : ''})` : undefined);
  result.evidence.push(log);
  if (fs.existsSync(junit)) result.evidence.push(await (await import('../../runtime.ts')).evidence(junit, 'application/xml'));
  return result;
}
