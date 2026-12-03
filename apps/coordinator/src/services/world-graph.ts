import type pg from 'pg';
import {
  advanceBuild, mergeWorldCell, mergeWorldEdge, mergeWorldRecipe, rankFrontier, recipeSuccessRate, worldGraphLaneAllowed,
  type StoredWorldCell, type StoredWorldEdge, type StoredWorldRecipe, type WorldMergeBatch, type WorldMergeSummary,
} from '../../../../packages/contracts/src/world-graph.ts';

/**
 * W10 X2.1 coordinator side of the world graph. Every write runs inside the caller's transaction under a per-key
 * advisory lock (one family is merged by one writer at a time), reads the affected rows, applies the pure merge from
 * `packages/contracts/src/world-graph.ts` and writes the results back. Synthetic lanes only: the caller passes the
 * job's environment kind and anything but `local` is refused before a row is touched.
 */
type Q = pg.Pool | pg.PoolClient;
export type WorldKey = {projectId: string; platform: string; buildFamily: string};

const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : v == null ? null : String(v));
const lockKey = (k: WorldKey) => `ta-world:${k.projectId}:${k.platform}:${k.buildFamily}`;

export class WorldLaneError extends Error {
  statusCode = 403;
  code = 'world-graph-lane';
}

/** Refuse writes from anything but a synthetic lane (staging-live and production never reach the map). */
export function assertWorldLane(envKind: string | null | undefined) {
  if (!worldGraphLaneAllowed(envKind)) throw new WorldLaneError(`World graph merges are accepted only from synthetic lanes (environment kind local or qa); got ${envKind ?? 'none'}`);
}

const cellFromRow = (r: any): StoredWorldCell => ({stateId: r.state_id, route: r.route, structureKey: r.structure_key, firstSeenAt: iso(r.first_seen_at)!, lastSeenAt: iso(r.last_seen_at)!,
  visits: r.visits, untriedActions: r.untried_actions, stale: r.stale, lastBuildId: r.last_build_id});
const edgeFromRow = (r: any): StoredWorldEdge => ({fromState: r.from_state, toState: r.to_state, actionKey: r.action_key, count: r.count, changed: r.changed, lastBuildId: r.last_build_id});
const recipeFromRow = (r: any): StoredWorldRecipe => ({stateId: r.state_id, route: r.route, steps: r.steps, addressed: r.addressed, stepsHash: r.steps_hash, length: r.length,
  attempts: r.attempts, successes: r.successes, verifiedAt: iso(r.verified_at), verifiedBuildId: r.verified_build_id, stale: r.stale});

/**
 * Move a family to `buildId`. On a change every cell (and every recipe not verified on the new build) goes stale until
 * a run on that build revisits it. Cells in `revisited` (the batch that moves the build) are seen on the new build, so
 * they are not staled. Returns how many cells were staled. Must run inside a transaction.
 */
export async function advanceWorldBuild(c: pg.PoolClient, key: WorldKey, buildId: string, revisited: readonly string[] = []) {
  await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [lockKey(key)]);
  const current = (await c.query('SELECT build_id FROM world_builds WHERE project_id=$1 AND platform=$2 AND build_family=$3 FOR UPDATE', [key.projectId, key.platform, key.buildFamily])).rows[0];
  const step = advanceBuild(current?.build_id, buildId);
  if (!current) {
    await c.query('INSERT INTO world_builds(project_id,platform,build_family,build_id) VALUES($1,$2,$3,$4)', [key.projectId, key.platform, key.buildFamily, buildId]);
    return {changed: true, staled: 0};
  }
  if (!step.changed) return {changed: false, staled: 0};
  await c.query('UPDATE world_builds SET previous_build_id=build_id,build_id=$4,changed_at=now() WHERE project_id=$1 AND platform=$2 AND build_family=$3', [key.projectId, key.platform, key.buildFamily, buildId]);
  const staled = await c.query('UPDATE world_cells SET stale=true WHERE project_id=$1 AND platform=$2 AND build_family=$3 AND NOT stale AND last_build_id IS DISTINCT FROM $4 AND NOT (state_id = ANY($5::text[]))', [key.projectId, key.platform, key.buildFamily, buildId, [...revisited]]);
  await c.query('UPDATE world_recipes SET stale=true WHERE project_id=$1 AND platform=$2 AND build_family=$3 AND NOT stale AND verified_build_id IS DISTINCT FROM $4', [key.projectId, key.platform, key.buildFamily, buildId]);
  return {changed: true, staled: staled.rowCount ?? 0};
}

/** Merge one worker batch (already schema-validated and redacted). Must run inside a transaction. */
export async function mergeWorldBatch(c: pg.PoolClient, key: WorldKey, batch: WorldMergeBatch, jobId: string | null, now = new Date().toISOString()): Promise<WorldMergeSummary> {
  const build = await advanceWorldBuild(c, key, batch.buildId, batch.cells.map(cell => cell.stateId));
  const params = [key.projectId, key.platform, key.buildFamily];
  const summary: WorldMergeSummary = {buildChanged: build.changed, staled: build.staled, cells: 0, newEver: [], newForBuild: [], edges: 0, recipesReplaced: 0, recipes: 0};

  // Cells: aggregate duplicates inside the batch first, so one batch is one merge per cell.
  const cellInputs = new Map<string, WorldMergeBatch['cells'][number]>();
  for (const cell of batch.cells) {
    const prev = cellInputs.get(cell.stateId);
    cellInputs.set(cell.stateId, prev ? {...cell, visits: prev.visits + cell.visits, route: cell.route ?? prev.route} : cell);
  }
  if (cellInputs.size) {
    const existing = new Map((await c.query('SELECT * FROM world_cells WHERE project_id=$1 AND platform=$2 AND build_family=$3 AND state_id=ANY($4::text[]) FOR UPDATE',
      [...params, [...cellInputs.keys()]])).rows.map(r => [r.state_id, cellFromRow(r)]));
    for (const input of cellInputs.values()) {
      const {cell, newEver, newForBuild} = mergeWorldCell(existing.get(input.stateId), input, batch.buildId, now);
      if (newEver) summary.newEver.push(cell.stateId);
      if (newForBuild) summary.newForBuild.push(cell.stateId);
      await c.query(
        `INSERT INTO world_cells(project_id,platform,build_family,state_id,route,structure_key,first_seen_at,last_seen_at,visits,untried_actions,stale,last_build_id,last_job_id)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
         ON CONFLICT(project_id,platform,build_family,state_id) DO UPDATE SET route=excluded.route,structure_key=excluded.structure_key,first_seen_at=excluded.first_seen_at,
           last_seen_at=excluded.last_seen_at,visits=excluded.visits,untried_actions=excluded.untried_actions,stale=excluded.stale,last_build_id=excluded.last_build_id,last_job_id=excluded.last_job_id`,
        [...params, cell.stateId, cell.route, cell.structureKey, cell.firstSeenAt, cell.lastSeenAt, cell.visits, cell.untriedActions, cell.stale, cell.lastBuildId, jobId]);
      summary.cells++;
    }
  }

  const edgeInputs = new Map<string, WorldMergeBatch['edges'][number]>();
  for (const edge of batch.edges) {
    const k = `${edge.fromState}\u0000${edge.actionKey}\u0000${edge.toState}`;
    const prev = edgeInputs.get(k);
    edgeInputs.set(k, prev ? {...edge, count: prev.count + edge.count, changed: prev.changed || edge.changed} : edge);
  }
  for (const input of edgeInputs.values()) {
    const prevRow = (await c.query('SELECT * FROM world_edges WHERE project_id=$1 AND platform=$2 AND build_family=$3 AND from_state=$4 AND action_key=$5 AND to_state=$6 FOR UPDATE',
      [...params, input.fromState, input.actionKey, input.toState])).rows[0];
    const edge = mergeWorldEdge(prevRow ? edgeFromRow(prevRow) : undefined, input, batch.buildId);
    await c.query(
      `INSERT INTO world_edges(project_id,platform,build_family,from_state,to_state,action_key,count,changed,last_build_id,last_seen_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT(project_id,platform,build_family,from_state,action_key,to_state) DO UPDATE SET count=excluded.count,changed=excluded.changed,last_build_id=excluded.last_build_id,last_seen_at=excluded.last_seen_at`,
      [...params, edge.fromState, edge.toState, edge.actionKey, edge.count, edge.changed, edge.lastBuildId, now]);
    summary.edges++;
  }

  for (const input of batch.recipes) {
    const prevRow = (await c.query('SELECT * FROM world_recipes WHERE project_id=$1 AND platform=$2 AND build_family=$3 AND state_id=$4 FOR UPDATE', [...params, input.stateId])).rows[0];
    const {recipe, replaced} = mergeWorldRecipe(prevRow ? recipeFromRow(prevRow) : undefined, input, batch.buildId, now);
    if (replaced) summary.recipesReplaced++;
    await c.query(
      `INSERT INTO world_recipes(project_id,platform,build_family,state_id,route,steps,addressed,steps_hash,length,attempts,successes,verified_at,verified_build_id,stale,updated_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
       ON CONFLICT(project_id,platform,build_family,state_id) DO UPDATE SET route=excluded.route,steps=excluded.steps,addressed=excluded.addressed,steps_hash=excluded.steps_hash,
         length=excluded.length,attempts=excluded.attempts,successes=excluded.successes,verified_at=excluded.verified_at,verified_build_id=excluded.verified_build_id,stale=excluded.stale,updated_at=excluded.updated_at`,
      [...params, recipe.stateId, recipe.route, JSON.stringify(recipe.steps), recipe.addressed ? JSON.stringify(recipe.addressed) : null, recipe.stepsHash, recipe.length,
        recipe.attempts, recipe.successes, recipe.verifiedAt, recipe.verifiedBuildId, recipe.stale, now]);
    summary.recipes++;
  }
  return summary;
}

/** Known cells of a family for a worker opening the graph: frontier (stale and untried first) plus every known id. */
export async function worldSnapshot(db: Q, key: WorldKey, opts: {frontierLimit?: number; knownLimit?: number} = {}) {
  const params = [key.projectId, key.platform, key.buildFamily];
  const build = (await db.query('SELECT build_id,previous_build_id,changed_at FROM world_builds WHERE project_id=$1 AND platform=$2 AND build_family=$3', params)).rows[0];
  const rows = (await db.query('SELECT * FROM world_cells WHERE project_id=$1 AND platform=$2 AND build_family=$3 ORDER BY last_seen_at DESC LIMIT $4',
    [...params, Math.min(20_000, opts.knownLimit ?? 5000)])).rows.map(cellFromRow);
  const frontier = rankFrontier(rows, Math.min(500, opts.frontierLimit ?? 50));
  const recipes = frontier.length
    ? (await db.query('SELECT * FROM world_recipes WHERE project_id=$1 AND platform=$2 AND build_family=$3 AND state_id=ANY($4::text[])', [...params, frontier.map(f => f.stateId)])).rows.map(recipeFromRow)
    : [];
  return {
    buildId: build?.build_id ?? null,
    previousBuildId: build?.previous_build_id ?? null,
    known: rows.map(r => ({stateId: r.stateId, route: r.route, stale: r.stale, untriedActions: r.untriedActions, visits: r.visits})),
    frontier,
    recipes: recipes.map(r => ({stateId: r.stateId, route: r.route, steps: r.steps, addressed: r.addressed, successRate: recipeSuccessRate(r), verifiedAt: r.verifiedAt, stale: r.stale})),
  };
}

/** Coverage summary of a project's map (dashboard / campaign reports). */
export async function worldSummary(db: Q, projectId: string) {
  return (await db.query(
    `SELECT b.platform, b.build_family, b.build_id, b.changed_at,
       count(c.state_id)::int AS cells, count(c.state_id) FILTER (WHERE c.stale)::int AS stale,
       count(DISTINCT c.route)::int AS routes, COALESCE(sum(c.untried_actions),0)::int AS untried,
       (SELECT count(*)::int FROM world_recipes r WHERE r.project_id=b.project_id AND r.platform=b.platform AND r.build_family=b.build_family) AS recipes
     FROM world_builds b LEFT JOIN world_cells c ON c.project_id=b.project_id AND c.platform=b.platform AND c.build_family=b.build_family
     WHERE b.project_id=$1 GROUP BY b.project_id, b.platform, b.build_family, b.build_id, b.changed_at ORDER BY b.platform, b.build_family`, [projectId])).rows;
}

/** Frontier cells for a campaign plan (pure ranking over the stored rows). */
export async function worldFrontier(db: Q, key: WorldKey, limit = 200) {
  const rows = (await db.query('SELECT * FROM world_cells WHERE project_id=$1 AND platform=$2 AND build_family=$3 AND (untried_actions > 0 OR stale)',
    [key.projectId, key.platform, key.buildFamily])).rows.map(cellFromRow);
  return rankFrontier(rows, limit);
}
