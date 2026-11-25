import crypto from 'node:crypto';
import type {FastifyInstance} from 'fastify';
import {auditKnowledgeText, experimentRunInputSchema} from '../../../../packages/contracts/src/index.ts';
import {redact} from '../config.ts';
import {admin} from '../auth/guards.ts';
import {audit} from '../services/audit.ts';
import type {Deps} from './types.ts';

const clean = <T>(value: T): T => JSON.parse(redact(JSON.stringify(value)));
const limitOf = (v: unknown, max = 200) => Math.max(1, Math.min(max, Number(v) || 50));

async function projectId(db: Deps['db'], name: unknown) {
  if (typeof name !== 'string' || !name) return null;
  const row = (await db.query('SELECT id FROM projects WHERE name=$1', [name])).rows[0];
  if (!row) throw Object.assign(Error('Unknown project'), {statusCode: 404});
  return row.id as string;
}

/**
 * M9 experiment ledger (Harness² v2 + every A/B in M9) and the locator-cache / flake / execution-memory read models the
 * dashboard shows. Writes are admin-only and redacted; a `candidate_ready` row is only promoted by an explicit owner
 * verdict, and promotion never applies a diff to code: it records the decision for the owner to land by review.
 */
export async function experimentRoutes(app: FastifyInstance, {db}: Deps) {
  app.get('/api/v1/experiments', async (req: any) => {
    admin(req);
    const q = req.query ?? {};
    const rows = await db.query(
      `SELECT e.*, p.name AS project FROM experiment_runs e LEFT JOIN projects p ON p.id=e.project_id
       WHERE ($1::text IS NULL OR e.component=$1) AND ($2::text IS NULL OR e.experiment_key LIKE $2 || '%') AND ($3::text IS NULL OR e.verdict=$3)
       ORDER BY e.created_at DESC LIMIT $4`,
      [q.component || null, q.key || null, q.verdict || null, limitOf(q.limit)],
    );
    return rows.rows;
  });

  app.post('/api/v1/experiments', async (req: any) => {
    admin(req);
    const input = experimentRunInputSchema.parse(req.body);
    const id = crypto.randomUUID();
    const row = (await db.query(
      `INSERT INTO experiment_runs(id,project_id,experiment_key,component,hypothesis,parent_experiment_id,baseline_metrics,candidate_metrics,delta_summary,candidate_diff,verdict,reason)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
      [id, await projectId(db, input.projectName), input.experimentKey, input.component, redact(input.hypothesis), input.parentExperimentId ?? null,
        clean(input.baselineMetrics), clean(input.candidateMetrics), clean(input.deltaSummary), input.candidateDiff ? redact(input.candidateDiff) : null,
        input.verdict, input.reason ? redact(input.reason) : null],
    )).rows[0];
    return row;
  });

  /** Owner decision on a `candidate_ready` run: adopt (promoted_at set) or reject. Only candidate_ready rows can change. */
  app.post('/api/v1/experiments/:id/verdict', async (req: any) => {
    admin(req);
    const verdict = req.body?.verdict;
    if (verdict !== 'adopted' && verdict !== 'rejected') throw Object.assign(Error('verdict must be adopted or rejected'), {statusCode: 400});
    const reason = typeof req.body?.reason === 'string' ? redact(req.body.reason).slice(0, 2000) : null;
    const r = await db.query(
      `UPDATE experiment_runs SET verdict=$2, reason=COALESCE($3, reason), promoted_at=CASE WHEN $2='adopted' THEN now() END, updated_at=now()
       WHERE id=$1 AND verdict='candidate_ready' RETURNING *`, [req.params.id, verdict, reason]);
    if (!r.rowCount) throw Object.assign(Error('Only a candidate_ready experiment can receive an owner verdict'), {statusCode: 409});
    await audit(db, 'admin', 'experiment.verdict', req.params.id, {verdict});
    return r.rows[0];
  });

  app.get('/api/v1/projects/:name/locator-cache', async (req: any) => {
    admin(req);
    const id = await projectId(db, req.params.name);
    const rows = (await db.query(
      `SELECT id,surface,flow_key,branch_name,intent,route_pattern,hit_count,miss_count,heal_count,last_latency_ms,last_healed_at,last_used_at,signal_weights
       FROM locator_cache WHERE project_id=$1 ORDER BY last_used_at DESC LIMIT $2`, [id, limitOf(req.query?.limit, 500)])).rows;
    const totals = rows.reduce((t, r) => ({hits: t.hits + r.hit_count, misses: t.misses + r.miss_count, heals: t.heals + r.heal_count}), {hits: 0, misses: 0, heals: 0});
    const lookups = totals.hits + totals.misses;
    return {entries: rows, totals: {...totals, hitRate: lookups ? Number((totals.hits / lookups).toFixed(4)) : null}};
  });

  app.get('/api/v1/projects/:name/flake-telemetry', async (req: any) => {
    admin(req);
    const id = await projectId(db, req.params.name);
    return (await db.query('SELECT * FROM flake_telemetry WHERE project_id=$1 ORDER BY created_at DESC LIMIT $2', [id, limitOf(req.query?.limit)])).rows;
  });

  app.get('/api/v1/projects/:name/execution-memory', async (req: any) => {
    admin(req);
    const id = await projectId(db, req.params.name);
    return (await db.query('SELECT * FROM execution_memory WHERE project_id=$1 AND expires_at>now() ORDER BY updated_at DESC LIMIT $2', [id, limitOf(req.query?.limit, 500)])).rows;
  });

  /** Harness² v2: record a rejected mutation as an `anti_pattern` so later cycles never re-propose it. Hygiene-audited. */
  app.post('/api/v1/projects/:name/execution-memory', async (req: any) => {
    admin(req);
    const id = await projectId(db, req.params.name);
    const b = req.body ?? {};
    if (b.kind !== 'anti_pattern' && b.kind !== 'outcome_lesson') throw Object.assign(Error('Admins may record anti_pattern or outcome_lesson memories'), {statusCode: 400});
    if (typeof b.fingerprint !== 'string' || !b.fingerprint || b.fingerprint.length > 200) throw Object.assign(Error('fingerprint required'), {statusCode: 400});
    const payload = clean(b.payload ?? {});
    const issues = auditKnowledgeText(JSON.stringify(payload), 4000);
    if (issues.length) throw Object.assign(Error('Memory payload refused by hygiene audit: ' + issues.join(', ')), {statusCode: 400});
    await db.query(
      `INSERT INTO execution_memory(id,project_id,surface,route_pattern,kind,fingerprint,payload) VALUES($1,$2,$3,'*',$4,$5,$6)
       ON CONFLICT (project_id,surface,kind,fingerprint) DO UPDATE SET payload=excluded.payload, hit_count=execution_memory.hit_count+1, expires_at=now()+interval '30 days', updated_at=now()`,
      [crypto.randomUUID(), id, String(b.surface ?? 'harness2').slice(0, 40), b.kind, b.fingerprint, payload]);
    return {ok: true};
  });

  app.delete('/api/v1/projects/:name/execution-memory/:id', async (req: any) => {
    admin(req);
    const id = await projectId(db, req.params.name);
    const r = await db.query('DELETE FROM execution_memory WHERE project_id=$1 AND id=$2', [id, req.params.id]);
    await audit(db, 'admin', 'execution-memory.prune', req.params.id, {});
    return {deleted: r.rowCount};
  });
}
