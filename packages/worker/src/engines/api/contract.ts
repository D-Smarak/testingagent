import path from 'node:path';
import {createHash} from 'node:crypto';
import type {EngineContext} from '../types.ts';
import {apiSetup, finish, initialLiveOperations, liveOperations} from './common.ts';
import {matches, norm, operations, parseSpec} from './openapi.ts';
import {dartHttpCallsites, openapiClientCallsites, readRepoFile, resolveRepo, tsHttpCallsites} from './repos.ts';
import {liveApiInventorySchema, normalizeClient, type ClientAnalyzer} from '../../../../contracts/src/index.ts';

/** Contract drift: live OpenAPI schema vs client call sites and committed specs (all read-only). */
export async function apiContract(job: any, signal?: AbortSignal, ctx: EngineContext = {}) {
  const {target, client, dir, assertions, pass, fail} = apiSetup(job, signal, ctx);
  const {ops, spec} = await initialLiveOperations(client, target.schemaPath);
  const report: any = {liveOperations: ops.length, clients: {}, specs: {}, serviceSchemas: {}};
  const snapshot = (schemaPath: string, content: unknown, operations: {method: string; path: string}[], prefix = '') => ({
    schemaPath, schemaSha256: createHash('sha256').update(JSON.stringify(content)).digest('hex'),
    operations: operations.map(o => ({method: o.method, path: prefix + o.path})),
  });
  const inventory = [snapshot(target.schemaPath, spec, ops)];
  // Other services behind the same origin (messaging, live chat) publish their own schemas under a prefix.
  const services: {prefix: string; ops: {path: string}[]}[] = [];
  for (const svc of target.serviceSchemas ?? []) {
    try {
      const schema = await liveOperations(client, svc.schemaPath);
      services.push({prefix: svc.prefix, ops: schema.ops});
      inventory.push(snapshot(svc.schemaPath, schema.spec, schema.ops, svc.prefix));
      report.serviceSchemas[svc.prefix] = services.at(-1)!.ops.length;
    } catch (e) {
      report.serviceSchemas[svc.prefix] = 'unavailable: ' + String((e as Error).message);
    }
  }
  const live = (p: string) => {
    const svc = services.find(s => p.startsWith(s.prefix + '/'));
    if (!svc && (target.serviceSchemas ?? []).some((s: {prefix: string}) => p.startsWith(s.prefix + '/'))) return undefined;
    return svc ? svc.ops.some(o => matches(p.slice(svc.prefix.length), o.path)) : ops.some(o => matches(p, o.path));
  };
  const servicePrefixes = (target.serviceSchemas ?? []).map((x: any) => x.prefix);
  for (const raw of (target.clients ?? []) as ClientAnalyzer[]) {
    const c = normalizeClient(raw);
    const root = resolveRepo(job, c.repo);
    const sites: {path: string; file?: string; name?: string; method?: string}[] = c.kind === 'ts-http' ? tsHttpCallsites(root, c.dirs, c.pathPrefix, c.basePath)
      : c.kind === 'dart-http' ? dartHttpCallsites(root, c.files, {constantPrefix: c.constantPrefix, basePath: c.basePath, servicePrefixes})
      : openapiClientCallsites(root, c.spec, parseSpec, operations);
    // A stable label keeps probe identities (and incident deduplication) across manifest edits.
    const label = c.label ?? `${c.kind}:${c.repo}`;
    const missing = new Map<string, string[]>();
    for (const site of sites) {
      // `/faqs${query}`: an expression glued to the last segment is usually a query string. Used only when the full path is unknown.
      const bare = site.path.replace(/([^/}])\$\{[^}]*\}$/, '$1');
      const s = bare !== site.path && !live(site.path) && live(bare) ? {...site, path: bare} : site;
      const key = norm(s.path);
      const probe = {surface: 'api' as const, location: 'CLIENT ' + key, deviceProfile: label, defectClass: 'contract-missing-endpoint'};
      const exists = live(s.path);
      if (exists === undefined) assertions.push({probe, status: 'blocked', title: 'The declared service schema was unavailable'});
      else if (exists) {
        pass(probe);
        // Only the main schema carries methods here; a path another service answers is checked by path alone.
        const served = ops.filter(o => matches(s.path, o.path)).map(o => o.method);
        if (!s.method || !served.length) continue;
        const call = `${s.method} ${key}`, methodProbe = {...probe, location: 'CLIENT ' + call, defectClass: 'contract-missing-method'};
        if (served.includes(s.method)) pass(methodProbe);
        else if (!missing.has(call)) {
          missing.set(call, [(s.file ?? s.name) as string]);
          fail(methodProbe, 'P2', call, `${label} client sends ${call}, but the live API only serves ${[...new Set(served)].join(', ')} there`);
        } else missing.get(call)!.push((s.file ?? s.name) as string);
      }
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
  const validatedInventory = inventory.flatMap(item => {
    const validated = liveApiInventorySchema.safeParse([item]);
    return validated.success ? validated.data : [];
  });
  const incomplete = services.length !== (target.serviceSchemas ?? []).length || validatedInventory.length !== inventory.length;
  const result = await finish(dir, 'contract-report.json', {...report, inventory}, client, assertions,
    assertions.length ? 'API contract drift' : `API contract: ${ops.length} live operations recorded, nothing compared because the target declares no client code or committed spec`,
    {target: target.id, liveOperations: ops.length, inventory: validatedInventory});
  return incomplete && result.status === 'passed' ? {...result, status: 'blocked' as const, summary: 'At least one schema could not be fully inventoried'} : result;
}
