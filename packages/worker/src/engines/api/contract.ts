import path from 'node:path';
import type {EngineContext} from '../types.ts';
import {apiSetup, finish, liveOperations} from './common.ts';
import {matches, norm, operations, parseSpec} from './openapi.ts';
import {dartHttpCallsites, openapiClientCallsites, readRepoFile, resolveRepo, tsHttpCallsites} from './repos.ts';
import {normalizeClient, type ClientAnalyzer} from '../../../../contracts/src/index.ts';

/** Contract drift: live OpenAPI schema vs client call sites and committed specs (all read-only). */
export async function apiContract(job: any, signal?: AbortSignal, ctx: EngineContext = {}) {
  const {target, client, dir, assertions, pass, fail} = apiSetup(job, signal, ctx);
  const {ops} = await liveOperations(client, target.schemaPath);
  const report: any = {liveOperations: ops.length, clients: {}, specs: {}, serviceSchemas: {}};
  // Other services behind the same origin (messaging, live chat) publish their own schemas under a prefix.
  const services: {prefix: string; ops: {path: string}[]}[] = [];
  for (const svc of target.serviceSchemas ?? []) {
    try {
      services.push({prefix: svc.prefix, ops: (await liveOperations(client, svc.schemaPath)).ops});
      report.serviceSchemas[svc.prefix] = services.at(-1)!.ops.length;
    } catch (e) {
      report.serviceSchemas[svc.prefix] = 'unavailable: ' + String((e as Error).message);
    }
  }
  const live = (p: string) => {
    const svc = services.find(s => p.startsWith(s.prefix + '/'));
    return svc ? svc.ops.some(o => matches(p.slice(svc.prefix.length), o.path)) : ops.some(o => matches(p, o.path));
  };
  const servicePrefixes = (target.serviceSchemas ?? []).map((x: any) => x.prefix);
  for (const raw of (target.clients ?? []) as ClientAnalyzer[]) {
    const c = normalizeClient(raw);
    const root = resolveRepo(job, c.repo);
    const sites: {path: string; file?: string; name?: string}[] = c.kind === 'ts-http' ? tsHttpCallsites(root, c.dirs, c.pathPrefix)
      : c.kind === 'dart-http' ? dartHttpCallsites(root, c.files, {constantPrefix: c.constantPrefix, basePath: c.basePath, servicePrefixes})
      : openapiClientCallsites(root, c.spec, parseSpec, operations);
    // A stable label keeps probe identities (and incident deduplication) across manifest edits.
    const label = c.label ?? `${c.kind}:${c.repo}`;
    const missing = new Map<string, string[]>();
    for (const s of sites) {
      const key = norm(s.path);
      const probe = {surface: 'api' as const, location: 'CLIENT ' + key, deviceProfile: label, defectClass: 'contract-missing-endpoint'};
      if (live(s.path)) pass(probe);
      else if (!missing.has(key)) {
        missing.set(key, [(s.file ?? s.name) as string]);
        fail(probe, 'P2', key, `${label} client calls ${key}, which the live API schema does not define`);
      } else missing.get(key)!.push((s.file ?? s.name) as string);
    }
    report.clients[label] = {analyzer: c.kind, callsites: sites.length, missing: Object.fromEntries(missing)};
  }
  for (const s of target.committedSpecs ?? []) {
    const root = resolveRepo(job, s.repo);
    const specOps = operations(parseSpec(readRepoFile(root, s.path)));
    const key = (o: {method: string; path: string}) => o.method + ' ' + norm(o.path).replace(/\/$/, '');
    const liveKeys = new Set(ops.map(key)), specKeys = new Set(specOps.map(key));
    const removed = [...specKeys].filter(k => !liveKeys.has(k)).sort(), undocumented = [...liveKeys].filter(k => !specKeys.has(k)).sort();
    report.specs[s.path] = {operations: specOps.length, inSpecNotLive: removed, liveNotInSpec: undocumented.length};
    const probe = {surface: 'api' as const, location: 'SPEC ' + path.basename(s.path), deviceProfile: s.repo, defectClass: 'spec-drift'};
    if (removed.length) fail(probe, 'P3', 'spec-drift', `${s.path}: ${removed.length} documented operations are not served by the live API`);
    else pass(probe);
  }
  return finish(dir, 'contract-report.json', report, client, assertions, 'API contract drift', {target: target.id, liveOperations: ops.length});
}
