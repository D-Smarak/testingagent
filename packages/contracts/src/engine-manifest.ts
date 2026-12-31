import {z} from 'zod';
import {ENGINE_POLICY, engineSchema, type Engine} from './engines.ts';
import {engineToolRequirements, WORKER_TOOLS} from './worker-routing.ts';

/**
 * Uniform, fail-closed engine registration. The six policy classes stay closed: an engine can only register
 * under the class ENGINE_POLICY already assigns to its name, so a new engine cannot declare itself into a
 * weaker class, and an unknown engine name cannot register at all. Adding an engine therefore always means
 * reviewing ENGINE_POLICY (contracts) first.
 */
export const POLICY_CLASSES = ['observe', 'mutating', 'destructive', 'device', 'source', 'model'] as const;
export const TARGET_KINDS = ['web', 'api', 'websocket', 'flutter', 'project', 'legacy'] as const;

/**
 * The target kinds each engine accepts, known before a job is made: a job on the wrong kind of target can never run.
 * A unit test compares this with the manifests of the worker.
 */
export const ENGINE_TARGET_KINDS: Partial<Record<Engine, readonly (typeof TARGET_KINDS)[number][]>> = {
  playwright: ['legacy'], maestro: ['legacy'], artemis: ['legacy'], repair: ['legacy', 'project'], command: ['legacy'], install: ['legacy'],
  web: ['web'], 'web-compare': ['web'], 'session-web': ['web'], 'repro-gate': ['web', 'api', 'project'],
  'api-contract': ['api'], 'api-authz': ['api'], 'api-coverage': ['api'], 'api-oracles': ['api'], 'api-fuzz': ['api'], 'api-race': ['api'], 'api-scenario': ['api'], 'api-security': ['api'], load: ['api'], 'fault-injection': ['api'], operations: ['api'],
  'infra-security': ['api'], 'ws-auth': ['api', 'websocket'], 'ws-scenario': ['api'], 'repo-secrets': ['api', 'project'], 'image-scan': ['api', 'project'],
  'flutter-test': ['flutter'], 'flutter-build': ['flutter'], 'mobile-flow': ['flutter'], 'mobile-explore': ['flutter'], 'android-profile': ['flutter'],
  'session-mobile': ['flutter'], 'repro-gate-mobile': ['flutter', 'project'], 'mobile-scenario': ['flutter'], 'apk-audit': ['flutter'], 'ios-explore': ['flutter'], 'apk-import': ['flutter'],
  'static-analysis': ['project'], 'code-tests': ['project'], diagnose: ['project'], investigate: ['project'], 'ux-review': ['project'], 'prompt-tune': ['project'], 'log-correlate': ['api', 'flutter', 'project'],
};

/** Why a job of this engine cannot run on this target, in words for the person who asked; undefined when it can. */
export function targetMismatch(engine: Engine, target: {id: string; kind: string} | undefined): string | undefined {
  const kinds: readonly string[] | undefined = ENGINE_TARGET_KINDS[engine];
  if (!target || !kinds || kinds.includes(target.kind)) return undefined;
  const accepted = kinds.filter(k => k !== 'project' && k !== 'legacy');
  return `${engine} cannot run on ${target.id}, which is a target of kind ${target.kind}. ` + (accepted.length ? `Choose a target of kind ${accepted.join(' or ')}.` : 'It looks at the whole project: start it without a target.');
}

export const engineManifestSchema = z
  .object({
    name: engineSchema,
    policyClass: z.enum(POLICY_CLASSES),
    /** Target kinds the engine accepts (`project`: whole-project engines; `legacy`: Phase 1 projects). */
    targetKinds: z.array(z.enum(TARGET_KINDS)).min(1),
    requires: z.object({
      device: z.boolean().default(false),
      flutterSdk: z.boolean().default(false),
      containerEngine: z.boolean().default(false),
      modelGateway: z.boolean().default(false),
      androidSdk: z.boolean().default(false),
    }).strict().default({device: false, flutterSdk: false, containerEngine: false, modelGateway: false, androidSdk: false}),
    defaults: z.object({timeoutMinutes: z.number().int().min(1).max(120), memoryMiB: z.number().int().min(64).max(8192)}).strict(),
    summary: z.string().min(10).max(200),
  })
  .strict()
  .superRefine((m, ctx) => {
    if (ENGINE_POLICY[m.name as Engine] !== m.policyClass)
      ctx.addIssue({code: 'custom', path: ['policyClass'], message: `Engine ${m.name} is ${ENGINE_POLICY[m.name as Engine]} in ENGINE_POLICY; it cannot register as ${m.policyClass}`});
    if (m.policyClass === 'device' && !m.requires.device) ctx.addIssue({code: 'custom', path: ['requires', 'device'], message: 'Device-class engines must require a device'});
    if (m.policyClass !== 'device' && m.requires.device) ctx.addIssue({code: 'custom', path: ['requires', 'device'], message: 'Only device-class engines may drive a device'});
    // Fleet routing (C2) reads the reviewed tool table in contracts; a manifest may not silently disagree with it.
    const declared = WORKER_TOOLS.filter(tool => m.requires[tool]), reviewed = engineToolRequirements(m.name);
    if (declared.length !== reviewed.length || declared.some(tool => !reviewed.includes(tool)))
      ctx.addIssue({code: 'custom', path: ['requires'], message: `Engine ${m.name} tools must match ENGINE_TOOL_REQUIREMENTS (${reviewed.join(', ') || 'none'})`});
  });
export type EngineManifest = z.infer<typeof engineManifestSchema>;
