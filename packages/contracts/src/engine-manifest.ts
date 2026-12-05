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
