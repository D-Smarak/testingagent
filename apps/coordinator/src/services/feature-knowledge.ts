import fs from 'node:fs';
import path from 'node:path';
import type pg from 'pg';
import {buildFeatureBrief, featureCatalogueSchema, webOnlyAreas, type FeatureBrief, type FeatureCatalogue} from '../../../../packages/contracts/src/index.ts';
import {state} from '../config.ts';

/**
 * D-43 — the product feature catalogue on the coordinator host.
 *
 * `<dir>/<project>/features.json` (written by `scripts/feature-inventory.ts`), where `<dir>` is the setting
 * `TESTINGAGENT_KNOWLEDGE_DIR` (default `.state/knowledge`, git-ignored: the catalogue is product-confidential). Absent
 * or invalid = no catalogue: every planner and job behaves as before. Cached by modification time.
 */
const SAFE_PROJECT = /^[a-z0-9][a-z0-9-]{0,60}$/;
const cache = new Map<string, {mtimeMs: number; size: number; catalogue: FeatureCatalogue | undefined}>();

export function featureKnowledgeDir(): string {
  return path.resolve(process.env.TESTINGAGENT_KNOWLEDGE_DIR || path.join(state, 'knowledge'));
}

export function featureCataloguePath(project: string, dir = featureKnowledgeDir()): string | undefined {
  return SAFE_PROJECT.test(project) ? path.join(dir, project, 'features.json') : undefined;
}

/** The project's catalogue, or undefined (no file, unreadable or invalid). Never throws. */
export function loadFeatureCatalogue(project: string, dir?: string): FeatureCatalogue | undefined {
  // Unit tests (node's test runner) never read the host's real catalogue unless a directory is given explicitly.
  if (dir === undefined && process.env.NODE_TEST_CONTEXT && !process.env.TESTINGAGENT_KNOWLEDGE_DIR) return undefined;
  const file = featureCataloguePath(project, dir ?? featureKnowledgeDir());
  if (!file) return undefined;
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > 16 * 1024 * 1024) return undefined;
    const hit = cache.get(file);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.catalogue;
    const parsed = featureCatalogueSchema.safeParse(JSON.parse(fs.readFileSync(file, 'utf8')));
    const catalogue = parsed.success ? parsed.data : undefined;
    cache.set(file, {mtimeMs: st.mtimeMs, size: st.size, catalogue});
    return catalogue;
  } catch {
    return undefined;
  }
}

/** feature id -> recent mobile runs of the project that reached it (`details.featureCoverage`), for the brief's order. */
export async function featureReachCounts(db: pg.Pool | pg.PoolClient, projectId: string, days = 30): Promise<Record<string, number>> {
  const rows = (await db.query(
    `SELECT f->>'id' AS id, count(*)::int AS n FROM jobs j, jsonb_array_elements(j.result->'details'->'featureCoverage'->'features') f
     WHERE j.project_id=$1 AND j.engine='mobile-explore' AND j.created_at > now() - make_interval(days => $2::int)
       AND jsonb_typeof(j.result->'details'->'featureCoverage'->'features')='array' AND f->>'state' <> 'not-reached'
     GROUP BY 1`, [projectId, days])).rows as {id: string; n: number}[];
  return Object.fromEntries(rows.map(r => [r.id, Number(r.n)]));
}

/**
 * The brief for a mobile job that did not get one from the prompt planner (scheduled runs, W10 arms): every mobile area,
 * the features earlier runs reached least first. Undefined without a catalogue.
 */
export async function defaultFeatureBrief(db: pg.Pool | pg.PoolClient, project: {id: string; name: string; config?: any}, deps: {load?: typeof loadFeatureCatalogue} = {}): Promise<FeatureBrief | undefined> {
  const catalogue = (deps.load ?? loadFeatureCatalogue)(String(project.name ?? ''));
  if (!catalogue) return undefined;
  let reachCounts: Record<string, number> = {};
  try { reachCounts = await featureReachCounts(db, project.id); } catch { /* order by catalogue only */ }
  return buildFeatureBrief(catalogue, {excludeAreas: webOnlyAreas(project.config?.featureMap), reachCounts});
}
