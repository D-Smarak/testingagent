import {z} from 'zod';

/**
 * Engine taxonomy. Policy class decides what an environment may run:
 *  observe     – reads only (navigation, GET probes, static scans)
 *  mutating    – may change target data through normal product APIs
 *  destructive – fuzzing, races, load and fault injection
 *  device      – controls an Android device (install, launch, flows)
 *  source      – edits or builds source (repair)
 *  model       – model-driven analysis over existing evidence
 */
export const ENGINE_POLICY = {
  // Phase 1 engines
  playwright: 'observe',
  maestro: 'device',
  artemis: 'device',
  repair: 'source',
  command: 'source',
  install: 'device',
  // Phase A engines (implemented in A2–A4; declared now so policy is enforced from day one)
  web: 'observe',
  'api-contract': 'observe',
  'api-authz': 'mutating',
  'ws-auth': 'observe',
  'ws-scenario': 'mutating',
  'infra-security': 'observe',
  'repo-secrets': 'observe',
  'image-scan': 'observe',
  'api-fuzz': 'destructive',
  'api-race': 'destructive',
  load: 'destructive',
  'fault-injection': 'destructive',
  'flutter-build': 'source',
  'flutter-test': 'observe',
  'mobile-flow': 'device',
  'android-profile': 'device',
  'mobile-explore': 'device',
  'apk-audit': 'observe',
  'static-analysis': 'observe',
  diagnose: 'model',
  investigate: 'model',
  'ux-review': 'model',
} as const;

export type Engine = keyof typeof ENGINE_POLICY;
export type EnginePolicyClass = (typeof ENGINE_POLICY)[Engine];
export const ENGINES = Object.keys(ENGINE_POLICY) as [Engine, ...Engine[]];
export const engineSchema = z.enum(ENGINES);
export const LEGACY_ENGINES: Engine[] = ['playwright', 'maestro', 'artemis', 'repair', 'command', 'install'];
export const DEVICE_ENGINES: Engine[] = (Object.keys(ENGINE_POLICY) as Engine[]).filter(e => ENGINE_POLICY[e] === 'device');
