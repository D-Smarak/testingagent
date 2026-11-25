import crypto from 'node:crypto';
import type {FastifyInstance} from 'fastify';
import {z} from 'zod';
import {auditKnowledgeText, branchConditionEntrySchema, causalSignalWeightsSchema, LOCATOR_SURFACES, locatorTargetFingerprintSchema} from '../../../../packages/contracts/src/index.ts';
import {redact} from '../config.ts';
import {ownsJob} from '../auth/guards.ts';
import type {Deps} from './types.ts';

const clean = <T>(v: T): T => JSON.parse(redact(JSON.stringify(v)));
const key = z.object({jobId: z.string().uuid(), fence: z.string().uuid(), surface: z.enum(LOCATOR_SURFACES), flowKey: z.string().min(1).max(160),
  branch: z.string().max(120).default('default'), stepIntentHash: z.string().regex(/^[a-f0-9]{64}$/)});
const recordSchema = key.extend({
  outcome: z.enum(['hit', 'miss', 'heal', 'store']),
  intent: z.string().max(300).optional(),
  routePattern: z.string().max(240).default('*'),
  primary: locatorTargetFingerprintSchema.optional(),
  weights: causalSignalWeightsSchema.optional(),
  alternatives: z.array(locatorTargetFingerprintSchema).max(5).optional(),
  branchConditions: z.array(branchConditionEntrySchema).max(8).optional(),
  latencyMs: z.number().int().min(0).max(600_000).optional(),
}).strict();
const MEMORY_KINDS = ['failed_locator', 'dismissed_overlay', 'false_positive_rule', 'route_quirk', 'anti_pattern', 'outcome_lesson'] as const;
const FLAKE_CLASSES = ['unreproducible', 'env-flake', 'test-drift-healable', 'transient-blocker'] as const;

/** Injection-audit every string inside a payload (execution memory is later shown to explorers as untrusted context). */
function auditPayload(value: unknown): string[] {
  const texts: string[] = [];
  const walk = (v: unknown) => {
    if (typeof v === 'string') texts.push(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  walk(value);
  return texts.flatMap(t => auditKnowledgeText(t, 2000));
}

/**
 * M9 worker-side read/write of the locator cache, execution memory and flake telemetry. Every call is fenced to the job
 * the worker currently holds; the project comes from that job (never from the request). Writes are redacted; memory
 * payloads failing the knowledge hygiene audit (size, prompt-injection markers) are refused.
 */
export async function locatorRoutes(app: FastifyInstance, {db}: Deps) {
  app.post('/api/v1/worker/locator/lookup', async (req: any) => {
    const k = key.parse(req.body);
    const job = await ownsJob(db, req, k.jobId, k.fence);
    if (job.status !== 'running') throw Object.assign(Error('Job no longer running'), {statusCode: 409});
    // Branch-aware with `default` fallback: a feature branch reuses main's knowledge until it heals its own entry.
    const rows = (await db.query(
      `SELECT * FROM locator_cache WHERE project_id=$1 AND surface=$2 AND flow_key=$3 AND step_intent_hash=$4 AND branch_name IN ($5,'default')
       ORDER BY (branch_name=$5) DESC LIMIT 1`, [job.project_id, k.surface, k.flowKey, k.stepIntentHash, k.branch])).rows;
    const e = rows[0];
    return {entry: e ? {id: e.id, branch: e.branch_name, intent: e.intent, routePattern: e.route_pattern, primary: e.primary_fingerprint, weights: e.signal_weights,
      alternatives: e.alternative_targets, branchConditions: e.branch_conditions, hitCount: e.hit_count, missCount: e.miss_count, healCount: e.heal_count} : null};
  });

  app.post('/api/v1/worker/locator/record', async (req: any) => {
    const r = recordSchema.parse(req.body);
    const job = await ownsJob(db, req, r.jobId, r.fence);
    if (job.status !== 'running') throw Object.assign(Error('Job no longer running'), {statusCode: 409});
    if (r.outcome === 'hit' || r.outcome === 'miss') {
      const col = r.outcome === 'hit' ? 'hit_count' : 'miss_count';
      const u = await db.query(
        `UPDATE locator_cache SET ${col}=${col}+1, last_latency_ms=COALESCE($6,last_latency_ms), last_used_at=now(), updated_at=now()
         WHERE project_id=$1 AND surface=$2 AND flow_key=$3 AND branch_name=$4 AND step_intent_hash=$5 RETURNING id`,
        [job.project_id, r.surface, r.flowKey, r.branch, r.stepIntentHash, r.latencyMs ?? null]);
      if (u.rowCount || r.branch === 'default') return {ok: true, updated: u.rowCount};
      await db.query(`UPDATE locator_cache SET ${col}=${col}+1, last_latency_ms=COALESCE($5,last_latency_ms), last_used_at=now(), updated_at=now()
         WHERE project_id=$1 AND surface=$2 AND flow_key=$3 AND branch_name='default' AND step_intent_hash=$4`, [job.project_id, r.surface, r.flowKey, r.stepIntentHash, r.latencyMs ?? null]);
      return {ok: true};
    }
    if (!r.primary || !r.weights || !r.intent) throw Object.assign(Error('store/heal needs intent, primary and weights'), {statusCode: 400});
    const heal = r.outcome === 'heal';
    const row = (await db.query(
      `INSERT INTO locator_cache(id,project_id,surface,flow_key,branch_name,step_intent_hash,intent,route_pattern,primary_fingerprint,signal_weights,alternative_targets,branch_conditions,last_latency_ms,heal_count,last_healed_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,CASE WHEN $14>0 THEN now() END)
       ON CONFLICT (project_id,surface,flow_key,branch_name,step_intent_hash) DO UPDATE SET
         primary_fingerprint=excluded.primary_fingerprint, signal_weights=excluded.signal_weights, alternative_targets=excluded.alternative_targets,
         branch_conditions=CASE WHEN jsonb_array_length(excluded.branch_conditions)>0 THEN excluded.branch_conditions ELSE locator_cache.branch_conditions END,
         intent=excluded.intent, route_pattern=excluded.route_pattern, last_latency_ms=excluded.last_latency_ms,
         heal_count=locator_cache.heal_count + excluded.heal_count, last_healed_at=CASE WHEN excluded.heal_count>0 THEN now() ELSE locator_cache.last_healed_at END,
         last_used_at=now(), updated_at=now()
       RETURNING id, heal_count`,
      [crypto.randomUUID(), job.project_id, r.surface, r.flowKey, r.branch, r.stepIntentHash, redact(r.intent), r.routePattern, clean(r.primary), r.weights,
        // node-postgres sends JS arrays as Postgres array literals; jsonb arrays must be sent as JSON text.
        JSON.stringify(clean(r.alternatives ?? [])), JSON.stringify(clean(r.branchConditions ?? [])), r.latencyMs ?? null, heal ? 1 : 0])).rows[0];
    return {ok: true, id: row.id, healCount: row.heal_count};
  });

  app.post('/api/v1/worker/memory/query', async (req: any) => {
    const b = z.object({jobId: z.string().uuid(), fence: z.string().uuid(), surface: z.string().max(40), kind: z.enum(MEMORY_KINDS).optional(),
      routePattern: z.string().max(240).optional(), limit: z.number().int().min(1).max(50).default(20)}).parse(req.body);
    const job = await ownsJob(db, req, b.jobId, b.fence);
    const rows = (await db.query(
      `SELECT kind, route_pattern, fingerprint, payload, hit_count, updated_at FROM execution_memory
       WHERE project_id=$1 AND surface=$2 AND expires_at>now() AND ($3::text IS NULL OR kind=$3) AND ($4::text IS NULL OR route_pattern IN ($4,'*'))
       ORDER BY hit_count DESC, updated_at DESC LIMIT $5`, [job.project_id, b.surface, b.kind ?? null, b.routePattern ?? null, b.limit])).rows;
    return {memories: rows};
  });

  app.post('/api/v1/worker/memory/record', async (req: any) => {
    const b = z.object({jobId: z.string().uuid(), fence: z.string().uuid(), surface: z.string().max(40), kind: z.enum(MEMORY_KINDS),
      routePattern: z.string().max(240).default('*'), fingerprint: z.string().min(1).max(200), payload: z.record(z.string(), z.unknown())}).strict().parse(req.body);
    const job = await ownsJob(db, req, b.jobId, b.fence);
    const payload = clean(b.payload);
    const issues = auditPayload(payload);
    if (issues.length) throw Object.assign(Error('Memory payload refused by hygiene audit: ' + issues.slice(0, 3).join(', ')), {statusCode: 400});
    await db.query(
      `INSERT INTO execution_memory(id,project_id,surface,route_pattern,kind,fingerprint,payload) VALUES($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (project_id,surface,kind,fingerprint) DO UPDATE SET payload=excluded.payload, route_pattern=excluded.route_pattern,
         hit_count=execution_memory.hit_count+1, expires_at=now()+interval '30 days', updated_at=now()`,
      [crypto.randomUUID(), job.project_id, b.surface, b.routePattern, b.kind, b.fingerprint, payload]);
    return {ok: true};
  });

  app.post('/api/v1/worker/flake', async (req: any) => {
    const b = z.object({jobId: z.string().uuid(), fence: z.string().uuid(), surface: z.string().max(40), route: z.string().max(240).optional(),
      classification: z.enum(FLAKE_CLASSES), fingerprint: z.string().min(1).max(200), summary: z.string().min(1).max(1000),
      evidence: z.record(z.string(), z.unknown()).default({})}).strict().parse(req.body);
    const job = await ownsJob(db, req, b.jobId, b.fence);
    const id = crypto.randomUUID();
    await db.query('INSERT INTO flake_telemetry(id,project_id,job_id,surface,route,classification,fingerprint,summary,evidence) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',
      [id, job.project_id, job.id, b.surface, b.route ?? null, b.classification, b.fingerprint, redact(b.summary), clean(b.evidence)]);
    return {ok: true, id};
  });
}
