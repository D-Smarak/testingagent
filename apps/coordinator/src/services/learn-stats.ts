import {isLearnStat, mergeLearnStats, REWARD_RANK_LEVELS, type LearnStat, type RewardRankLevel} from '../../../../packages/contracts/src/reward.ts';

/**
 * W10 X3.3: pooled ranking statistics (`learn_stats`). Workers push the deltas their `LevelRanker` learned during a
 * slot (`exportLearnStats()`); the merge is the same pooled mean as `mergeLearnStat` in contracts, done in one
 * upsert so concurrent workers never lose an update. Reads return the most-evidenced rows first.
 */
type Query = {query: (sql: string, params?: unknown[]) => Promise<{rows: any[]}>};

export const LEARN_STATS_MAX_BATCH = 5000;
const SCOPE = /^[A-Za-z0-9._:/-]{1,200}$/;

export function validScope(scope: unknown): scope is string {
  return typeof scope === 'string' && SCOPE.test(scope);
}

/** Validate and pre-merge a pushed batch (an upsert cannot touch the same row twice in one statement). */
export function prepareLearnStatsBatch(stats: unknown): {rows: LearnStat[]; rejected: number} {
  if (!Array.isArray(stats)) return {rows: [], rejected: 0};
  const valid = stats.filter(isLearnStat);
  const rows = mergeLearnStats(valid).filter((s) => s.n > 0);
  return {rows, rejected: stats.length - valid.length};
}

const badRequest = (message: string, statusCode = 400) => Object.assign(Error(message), {statusCode});

export async function getLearnStats(db: Query, scope: string, opts: {level?: RewardRankLevel; keys?: string[]; limit?: number} = {}): Promise<LearnStat[]> {
  if (!validScope(scope)) throw badRequest('invalid learn_stats scope');
  if (opts.level && !(REWARD_RANK_LEVELS as readonly string[]).includes(opts.level)) throw badRequest('invalid level');
  const limit = Math.max(1, Math.min(LEARN_STATS_MAX_BATCH, Math.floor(opts.limit ?? 2000)));
  const params: unknown[] = [scope];
  let where = 'scope=$1';
  if (opts.level) { params.push(opts.level); where += ` AND level=$${params.length}`; }
  if (opts.keys?.length) { params.push(opts.keys.slice(0, LEARN_STATS_MAX_BATCH)); where += ` AND key = ANY($${params.length}::text[])`; }
  params.push(limit);
  const {rows} = await db.query(`SELECT level, key, n, mean FROM learn_stats WHERE ${where} ORDER BY n DESC, level, key LIMIT $${params.length}`, params);
  return rows.map((r) => ({level: r.level, key: r.key, n: Number(r.n), mean: Number(r.mean)}));
}

/** Pool a batch of deltas into `learn_stats` for a scope. Returns how many rows were merged and rejected. */
export async function mergeLearnStatsInto(db: Query, scope: string, stats: unknown): Promise<{merged: number; rejected: number}> {
  if (!validScope(scope)) throw badRequest('invalid learn_stats scope');
  if (Array.isArray(stats) && stats.length > LEARN_STATS_MAX_BATCH) throw badRequest('learn_stats batch too large', 413);
  const {rows, rejected} = prepareLearnStatsBatch(stats);
  if (!rows.length) return {merged: 0, rejected};
  await db.query(
    `INSERT INTO learn_stats(scope, level, key, n, mean)
     SELECT $1, u.level, u.key, u.n, u.mean FROM unnest($2::text[], $3::text[], $4::float8[], $5::float8[]) AS u(level, key, n, mean)
     ON CONFLICT (scope, level, key) DO UPDATE SET
       mean = CASE WHEN learn_stats.n + excluded.n > 0 THEN (learn_stats.n * learn_stats.mean + excluded.n * excluded.mean) / (learn_stats.n + excluded.n) ELSE learn_stats.mean END,
       n = learn_stats.n + excluded.n,
       updated_at = now()`,
    [scope, rows.map((r) => r.level), rows.map((r) => r.key), rows.map((r) => r.n), rows.map((r) => r.mean)],
  );
  return {merged: rows.length, rejected};
}
