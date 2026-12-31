import type pg from 'pg';
import {assertionSchema, benchSchema, countsFor, findTestType, testTypeStatus, type Assertion, type TestTypeJob} from '../../../../packages/contracts/src/index.ts';
import {fingerprintFor, probeKeyFor} from './incidents.ts';

const parse = (raw: unknown): Assertion[] => {
  const r = assertionSchema.array().safeParse(raw ?? []);
  return r.success ? r.data : [];
};

/**
 * The state of every test type, computed from the jobs that were started as one. Per type and project only the newest
 * job and the newest finished one matter. With `project`, only that project (and the benches) can give the target proof.
 */
export async function listTestTypes(db: pg.Pool | pg.PoolClient, projectName?: string) {
  let notApplicable: Record<string, string> = {};
  if (projectName !== undefined) {
    const project = (await db.query('SELECT config FROM projects WHERE name=$1', [projectName])).rows[0];
    if (!project) throw Object.assign(Error('Unknown project'), {statusCode: 404});
    notApplicable = project.config?.notApplicableTestTypes ?? {};
  }
  const rows = (await db.query(
    `WITH tagged AS (
       SELECT j.*, p.name AS project, p.config->'bench' AS bench,
              row_number() OVER (PARTITION BY j.test_type, j.project_id ORDER BY j.created_at DESC, j.id) AS nth,
              row_number() OVER (PARTITION BY j.test_type, j.project_id, j.status IN ('passed','failed') AND NOT j.input ? 'only' ORDER BY j.created_at DESC, j.id) AS nth_finished
       FROM jobs j JOIN projects p ON p.id=j.project_id
       WHERE j.test_type IS NOT NULL AND NOT j.input ? 'appVersion' AND ($1::text IS NULL OR p.name=$1 OR p.config ? 'bench'))
     SELECT id, project_id, environment_id, test_type, engine, input, status, created_at, project, bench,
            CASE WHEN status IN ('passed','failed') THEN result->'assertions' END AS assertions
     FROM tagged WHERE nth=1 OR (status IN ('passed','failed') AND NOT input ? 'only' AND nth_finished=1)`, [projectName ?? null])).rows;

  // A finding is triaged when its incident was closed or moved out of the triage column.
  const findings = rows.map(r => {
    const runner = findTestType(r.test_type)?.runner;
    const assertions = parse(r.assertions);
    const failed = runner && !r.bench ? assertions.filter(a => a.status === 'failed' && countsFor(runner, a.probe.defectClass)) : [];
    return {assertions, fingerprints: [...new Set(failed.map(a => fingerprintFor(probeKeyFor(r.project_id, r.environment_id, a.probe), a.probe, a.signature)))]};
  });
  const all = [...new Set(findings.flatMap(f => f.fingerprints))];
  const triaged = new Set(all.length ? (await db.query(
    "SELECT fingerprint FROM incidents WHERE fingerprint=ANY($1) AND (status IN ('resolved','dismissed') OR kanban_stage<>'triage')", [all])).rows.map(r => r.fingerprint) : []);

  const jobs: TestTypeJob[] = rows.map((r, i) => ({
    id: r.id, testType: r.test_type, engine: r.engine, input: r.input ?? {}, status: r.status, at: new Date(r.created_at).toISOString(),
    project: r.project, ...(r.bench ? {bench: benchSchema.parse(r.bench)} : {}), assertions: findings[i].assertions,
    untriaged: findings[i].fingerprints.filter(f => !triaged.has(f)).length,
  }));
  return testTypeStatus(jobs, notApplicable);
}
