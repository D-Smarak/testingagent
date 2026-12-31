import crypto from 'node:crypto';
import type {FastifyInstance} from 'fastify';
import {isAllowlistedPackage, PACKAGE_DENIED_MESSAGE, parseProject} from '../../../../packages/contracts/src/index.ts';
import {digest} from '../config.ts';
import {admin, transaction} from '../auth/guards.ts';
import {audit} from '../services/audit.ts';
import {syncManifestBrdRules} from '../services/qa-platform.ts';
import {protectedHosts} from '../db/settings.ts';
import {protectedHostHit} from '../services/policy.ts';
import {syncSchedules} from '../services/scheduler.ts';
import type {Deps} from './types.ts';

export async function projectRoutes(app: FastifyInstance, {db}: Deps) {
  app.get('/api/v1/projects', async (req: any) => {
    admin(req);
    return (await db.query('SELECT * FROM projects ORDER BY created_at')).rows;
  });

  app.post('/api/v1/projects', async (req: any) => {
    admin(req);
    const parsed = parseProject(req.body);
    const hit = protectedHostHit(parsed.value, await protectedHosts(db));
    if (hit) throw Object.assign(Error(`${hit.origin} is protected on this install (${hit.rule}); a project may not target it`), {statusCode: 403});
    if (parsed.version === 1) {
      const value = parsed.value;
      if (value.packageName && !isAllowlistedPackage(value.packageName)) throw Object.assign(Error(PACKAGE_DENIED_MESSAGE), {statusCode: 400});
      const r = await db.query(
        'INSERT INTO projects(id,name,config) VALUES($1,$2,$3) ON CONFLICT(name) DO UPDATE SET config=excluded.config RETURNING *',
        [crypto.randomUUID(), value.name, value],
      );
      return r.rows[0];
    }
    const value = parsed.value;
    return transaction(db, async c => {
      const existing = (await c.query('SELECT id, schema_version FROM projects WHERE name=$1 FOR UPDATE', [value.name])).rows[0];
      if (existing && existing.schema_version < 2) throw Object.assign(Error('A Phase 1 project with this name exists; choose another name'), {statusCode: 409});
      const project = (
        await c.query(
          'INSERT INTO projects(id,name,config,schema_version) VALUES($1,$2,$3,2) ON CONFLICT(name) DO UPDATE SET config=excluded.config RETURNING *',
          [crypto.randomUUID(), value.name, value],
        )
      ).rows[0];
      for (const env of value.environments) {
        const before = (await c.query('SELECT kind FROM environments WHERE project_id=$1 AND name=$2', [project.id, env.name])).rows[0];
        await c.query(
          'INSERT INTO environments(id,project_id,name,kind,config,config_sha256) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(project_id,name) DO UPDATE SET kind=excluded.kind,config=excluded.config,config_sha256=excluded.config_sha256,updated_at=now()',
          [crypto.randomUUID(), project.id, env.name, env.kind, env, digest(JSON.stringify(env))],
        );
        if (before && before.kind !== env.kind) await audit(c, 'admin', 'environment.kind-changed', `${value.name}/${env.name}`, {from: before.kind, to: env.kind});
      }
      const schedules = await syncSchedules(c, project.id, value);
      await syncManifestBrdRules(c, project.id, value, {force: true});
      await audit(c, 'admin', 'project.upsert', value.name, {schemaVersion: 2, environments: value.environments.map(e => ({name: e.name, kind: e.kind})), targets: value.targets.map(t => t.id), schedules});
      return {...project, environments: (await c.query('SELECT id,name,kind,config_sha256 FROM environments WHERE project_id=$1 ORDER BY name', [project.id])).rows};
    });
  });

  app.get('/api/v1/environments', async (req: any) => {
    admin(req);
    return (await db.query('SELECT e.id,e.name,e.kind,e.config,e.updated_at,p.name AS project FROM environments e JOIN projects p ON p.id=e.project_id ORDER BY p.name,e.name')).rows;
  });
}
