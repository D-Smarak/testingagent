import {engineManifestSchema, type EngineManifest, type EngineResult} from '../../../contracts/src/index.ts';
import type {EngineContext} from './types.ts';

export type EngineFn = (job: any, signal?: AbortSignal, ctx?: EngineContext) => Promise<EngineResult>;
export type RegisteredEngine = {manifest: EngineManifest; run: EngineFn};

/** Fail-closed registration: invalid manifests, policy-class mismatches and duplicates throw at startup. */
export function registerEngines(entries: [unknown, EngineFn][]) {
  const engines = new Map<string, RegisteredEngine>();
  for (const [raw, run] of entries) {
    const manifest = engineManifestSchema.parse(raw);
    if (engines.has(manifest.name)) throw Error(`Engine ${manifest.name} is registered twice`);
    if (typeof run !== 'function') throw Error(`Engine ${manifest.name} has no implementation`);
    engines.set(manifest.name, {manifest, run});
  }
  return engines;
}

/** Defense in depth before an engine runs: its manifest must exist and its declared requirements must hold. */
export function admitJob(engines: Map<string, RegisteredEngine>, job: any) {
  const engine = engines.get(job.engine);
  if (!engine) throw Object.assign(Error('Unsupported engine'), {policyBlocked: true});
  const {manifest} = engine;
  if (manifest.requires.device && !job.device_id) throw Object.assign(Error(`${manifest.name} requires a granted device`), {policyBlocked: true});
  const target = job.target_id ? (job.project?.targets ?? []).find((t: any) => t.id === job.target_id) : undefined;
  if (target && !manifest.targetKinds.includes(target.kind)) throw Object.assign(Error(`${manifest.name} does not accept ${target.kind} targets`), {policyBlocked: true});
  return engine;
}
