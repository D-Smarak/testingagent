import type {FastifyInstance} from 'fastify';
import {z} from 'zod';
import {DEVICE_ENGINES, ENGINE_POLICY, type FeatureMapEntry} from '../../../../packages/contracts/src/index.ts';
import {admin} from '../auth/guards.ts';
import {actorOf, adminOrDeveloper, developerActor} from '../auth/developer.ts';
import {createJob} from '../services/job-create.ts';
import type {Deps} from './types.ts';

const tokens = (s: string) => s.toLowerCase().split(/[^a-z0-9]+/).filter(t => t.length >= 3 && !['src', 'lib', 'app', 'apps', 'views', 'view', 'widgets', 'index', 'main', 'test', 'tests', 'dart', 'tsx', 'py', 'api', 'v1', 'features', 'components', 'services', 'screens', 'pages', 'submodules', 'module', 'modules'].includes(t));

/** Map changed files and/or named features onto the project's M8 Feature Map (deterministic token overlap, explained). */
export function mapChangeToFeatures(featureMap: FeatureMapEntry[], changedFiles: string[], featureNames: string[]) {
  const byName = featureNames.map(n => n.toLowerCase());
  const out: {feature: FeatureMapEntry; reasons: string[]}[] = [];
  for (const f of featureMap) {
    const reasons: string[] = [];
    if (byName.some(n => n === f.id || n === f.name.toLowerCase())) reasons.push('named');
    const vocab = new Set([f.id, f.name, ...f.routes, ...f.apiPrefixes, ...f.keyControls].flatMap(tokens));
    for (const file of changedFiles) {
      const hit = tokens(file).filter(t => vocab.has(t));
      if (hit.length) reasons.push(`${file} ↔ ${[...new Set(hit)].slice(0, 3).join(',')}`);
    }
    if (reasons.length) out.push({feature: f, reasons: reasons.slice(0, 6)});
  }
  return out;
}

const verifySchema = z.object({
  changedFiles: z.array(z.string().max(300)).max(200).default([]),
  featureNames: z.array(z.string().max(120)).max(20).default([]),
  includeApi: z.boolean().default(true), includeWeb: z.boolean().default(true), includeMobile: z.boolean().default(false),
  environment: z.string().max(60).default('local'),
  mobile: z.object({deviceId: z.string().max(80), buildJobId: z.string().uuid(), buildSha256: z.string().regex(/^[a-f0-9]{64}$/)}).strict().optional(),
}).strict();

/**
 * M9 developer-loop routes behind the outbound MCP: Feature-Map-targeted verification of a change, prioritized open
 * bugs, incident reproduction after a fix, and the stored preview step a splice must match. Every job goes through
 * `createJob` (policy, production kill switch, device grant) — the MCP has no other way to execute anything.
 */
export async function devVerifyRoutes(app: FastifyInstance, {db}: Deps) {
  app.post('/api/v1/projects/:name/verify-change', async (req: any, reply) => {
    adminOrDeveloper(req);
    // C1: for a developer every queued check goes through decideObserveOnly; a refused one is listed as denied.
    const actor = actorOf(req, 'dev-mcp'), developer = developerActor(req);
    const b = verifySchema.parse(req.body ?? {});
    const project = (await db.query('SELECT id, config FROM projects WHERE name=$1', [req.params.name])).rows[0];
    if (!project) return reply.code(404).send({error: 'Unknown project'});
    const featureMap: FeatureMapEntry[] = project.config?.featureMap ?? [];
    const matched = mapChangeToFeatures(featureMap, b.changedFiles, b.featureNames);
    const routes = [...new Set(matched.flatMap(m => m.feature.routes))].filter(r => !r.includes('*') && !r.includes(':'));
    const apiPrefixes = [...new Set(matched.flatMap(m => m.feature.apiPrefixes))];
    const targets = (project.config?.targets ?? []).filter((t: any) => t.environment === b.environment);
    const jobs: {id?: string; engine: string; targetId?: string; purpose: string; denied?: unknown}[] = [];
    const queue = async (engine: string, targetId: string | undefined, input: Record<string, unknown>, purpose: string, extra: Record<string, unknown> = {}) => {
      const r: any = await createJob(db, {projectId: project.id, engine, environment: b.environment, maxAttempts: 1, ...(targetId ? {targetId} : {}), input, ...extra}, actor, {developer});
      jobs.push(r.denied ? {engine, targetId, purpose, denied: r.denied} : {id: r.job.id, engine, targetId, purpose});
    };
    const web = targets.find((t: any) => t.kind === 'web');
    if (b.includeWeb && web) {
      const seeds: string[] = web.routeSeeds ?? [];
      const webRoutes = matched.length ? seeds.filter(s => routes.some(r => s === r || s.startsWith(r.replace(/\/$/, '') + '/'))).concat(routes.filter(r => !seeds.includes(r))).slice(0, 20) : seeds.slice(0, 10);
      if (webRoutes.length) await queue('web', web.id, {routes: webRoutes, viewports: [web.viewports?.[0] ?? 'web-desktop']}, `web matrix on ${webRoutes.length} affected route(s)`);
    }
    const api = targets.find((t: any) => t.kind === 'api');
    // api-contract always checks the full live schema (it has no prefix filter); the affected prefixes are reported for triage.
    if (b.includeApi && api) await queue('api-contract', api.id, {}, `API contract (full live schema)${apiPrefixes.length ? '; affected prefixes ' + apiPrefixes.slice(0, 4).join(', ') : ''}`);
    const flutter = targets.find((t: any) => t.kind === 'flutter');
    if (b.includeMobile && flutter && b.mobile) {
      const missions = [...new Set(matched.flatMap(m => m.feature.missionIds))].slice(0, 4);
      await queue('mobile-explore', flutter.id, {buildJobId: b.mobile.buildJobId, buildSha256: b.mobile.buildSha256, strategy: 'rule', maxMinutes: 4, maxSteps: 25,
        ...(missions.length ? {missionIds: missions} : {})}, `mobile exploration${missions.length ? ' with missions ' + missions.join(', ') : ''}`, {deviceId: b.mobile.deviceId});
    }
    return {project: req.params.name, features: matched.map(m => ({id: m.feature.id, name: m.feature.name, reasons: m.reasons, brdRuleIds: m.feature.brdRuleIds, routes: m.feature.routes})),
      unmappedFiles: b.changedFiles.filter(f => !matched.some(m => m.reasons.some(r => r.startsWith(f + ' ')))), jobs};
  });

  /** Open confirmed incidents + open Decision Cards, prioritized (severity, then recency). */
  app.get('/api/v1/projects/:name/open-bugs', async (req: any, reply) => {
    adminOrDeveloper(req);
    const project = (await db.query('SELECT id FROM projects WHERE name=$1', [req.params.name])).rows[0];
    if (!project) return reply.code(404).send({error: 'Unknown project'});
    const limit = Math.max(1, Math.min(100, Number(req.query?.limit) || 20));
    const severity = typeof req.query?.severity === 'string' ? req.query.severity.split(',').filter((s: string) => /^P[0-3]$/.test(s)) : [];
    const surface = typeof req.query?.surface === 'string' ? req.query.surface : null;
    const incidents = (await db.query(
      `SELECT id, title, status, severity, surface, location, defect_class, occurrence_count, last_seen_at, kanban_stage, last_job_id,
              details->'diagnosis'->'citations' AS citations
       FROM incidents WHERE project_id=$1 AND status NOT IN ('resolved','dismissed')
         AND (cardinality($2::text[])=0 OR severity = ANY($2)) AND ($3::text IS NULL OR surface=$3)
       ORDER BY CASE severity WHEN 'P0' THEN 0 WHEN 'P1' THEN 1 WHEN 'P2' THEN 2 ELSE 3 END, last_seen_at DESC LIMIT $4`, [project.id, severity, surface, limit])).rows;
    const cards = (await db.query("SELECT id, title, status, created_at FROM decision_cards WHERE project_id=$1 AND status='open' ORDER BY created_at DESC LIMIT 10", [project.id])).rows;
    return {incidents, decisionCards: cards};
  });

  /**
   * Re-run the job that last observed an incident (same engine, input, target, device), so a coding agent can confirm a
   * fix. Today's policy and grants are re-checked by createJob; an incident closes only through the normal per-probe
   * auto-closure when the probe passes.
   */
  app.post('/api/v1/incidents/:id/reproduce', async (req: any, reply) => {
    adminOrDeveloper(req);
    const inc = (await db.query('SELECT id, project_id, last_job_id, job_id, status FROM incidents WHERE id=$1', [req.params.id])).rows[0];
    if (!inc) return reply.code(404).send({error: 'Unknown incident'});
    const src = (await db.query(`SELECT j.*, e.name AS env_name FROM jobs j LEFT JOIN environments e ON e.id=j.environment_id WHERE j.id=$1`, [inc.last_job_id ?? inc.job_id])).rows[0];
    if (!src?.env_name) return reply.code(409).send({error: 'The incident has no reproducible source job'});
    const cls = ENGINE_POLICY[src.engine as keyof typeof ENGINE_POLICY];
    if (!['observe', 'device', 'mutating'].includes(cls)) return reply.code(403).send({error: `Engine class ${cls} is not reproducible from the MCP`});
    const r: any = await createJob(db, {projectId: src.project_id, engine: src.engine, input: src.input, environment: src.env_name, maxAttempts: 1,
      ...(src.target_id ? {targetId: src.target_id} : {}), ...(src.scenario_id ? {scenarioId: src.scenario_id} : {}),
      ...((DEVICE_ENGINES as string[]).includes(src.engine) && src.device_id ? {deviceId: src.device_id, packageName: src.policy_snapshot?.packageName} : {})},
      actorOf(req, 'dev-mcp-reproduce'), {parentJobId: src.id, developer: developerActor(req)});
    if (r.denied) return reply.code(403).send(r.denied);
    return {incidentId: inc.id, jobId: r.job.id, engine: src.engine, sourceJobId: src.id};
  });

  /** The stored preview command a `ta_splice_flow` step must match (status, step and result). */
  app.get('/api/v1/sessions/:id/commands/:commandId', async (req: any, reply) => {
    admin(req);
    const row = (await db.query('SELECT id, seq, status, command, result FROM session_commands WHERE job_id=$1 AND id=$2', [req.params.id, req.params.commandId])).rows[0];
    if (!row) return reply.code(404).send({error: 'Unknown session command'});
    return row;
  });
}
