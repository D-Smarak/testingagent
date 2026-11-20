import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type pg from 'pg';
import {db, setting} from './db.ts';
import {config, secretDir, digest, redact} from './config.ts';
import {FAILOVER_STATUSES, ROUTER_MODEL, TIER_REQUIREMENTS, modelTierSchema, modelTiersSchema, tierOf, type ModelProbe, type ModelTier, type ModelTiers} from '../../../packages/contracts/src/models.ts';

let catalog: {data: any[]} | undefined;
export async function modelsCatalog(refresh = false) {
  if (!catalog || refresh) {
    const r = await fetch(config.openrouterUrl + '/models', {signal: AbortSignal.timeout(20000)});
    if (!r.ok) throw Error('Model catalog unavailable: ' + r.status);
    catalog = (await r.json()) as any;
  }
  return catalog!;
}

export async function providerKey() {
  const bao = path.join(secretDir, 'bao-app-token');
  if (fs.existsSync(bao)) {
    const r = await fetch(config.baoUrl + '/v1/secret/data/providers/openrouter', {headers: {'X-Vault-Token': fs.readFileSync(bao, 'utf8').trim()}, signal: AbortSignal.timeout(5000)});
    if (r.ok) {
      const j: any = await r.json();
      return j.data.data.apiKey as string;
    }
  }
  throw Error('OpenRouter key must be imported into OpenBao first');
}

export async function scopedToken(jobId: string, pool: {query: (...a: any[]) => Promise<any>} = db) {
  const token = crypto.randomBytes(32).toString('hex');
  await pool.query("INSERT INTO model_tokens(token_hash,job_id,expires_at) VALUES($1,$2,now()+interval '1 hour')", [digest(token), jobId]);
  return token;
}

/** Provider transport. Replaceable in tests so failover can be exercised without the real key or network. */
export const gateway = {
  send: (url: string, init: RequestInit) => fetch(url, init),
  key: () => providerKey(),
  catalog: (refresh?: boolean) => modelsCatalog(refresh),
  now: () => Date.now(),
};

/** In-memory circuit breaker: a candidate that answered 429/502/503/504 or timed out is skipped until `until`. */
export const cooldowns = new Map<string, {until: number; reason: string}>();
/**
 * Account-wide quota (e.g. OpenRouter's free-models-per-day): every free candidate shares it, so failing over
 * only burns attempts. Held until the provider's reset time; requests fail fast without a provider call.
 */
export const accountQuota: {until: number; limit?: number; reason?: string} = {until: 0};

/** Recognize an account-wide quota 429 and its reset time (epoch ms), from the provider's error metadata. */
export function accountQuotaExhausted(response: any, now = Date.now()) {
  const message = String(response?.error?.message ?? '');
  const headers = response?.error?.metadata?.headers ?? {};
  if (!/free-models-per-day|per-day|daily/i.test(message)) return undefined;
  const reset = Number(headers['X-RateLimit-Reset'] ?? headers['x-ratelimit-reset']);
  const midnight = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate() + 1);
  const until = Number.isFinite(reset) && reset > now && reset < now + 2 * 86400_000 ? reset : midnight;
  return {until, limit: Number(headers['X-RateLimit-Limit']) || undefined, reason: message.split('.')[0].slice(0, 120)};
}

type Pool = pg.Pool | pg.PoolClient;
type Attempt = {model: string; outcome: string; status?: number};

export async function tierSettings(pool: Pool = db): Promise<ModelTiers> {
  return modelTiersSchema.parse((await setting('modelTiers', pool)) ?? {tiers: {}});
}
export async function modelProbes(pool: Pool = db): Promise<Record<string, ModelProbe>> {
  return (await setting('modelProbes', pool)) ?? {};
}
export function probeFresh(probe: ModelProbe | undefined, maxAgeDays: number, now = Date.now()) {
  return !!probe?.pass && now - Date.parse(probe.probedAt) <= maxAgeDays * 86400_000;
}

const zeroPriced = (model: any) => [model.pricing?.prompt, model.pricing?.completion, model.pricing?.request || 0, model.pricing?.image || 0].every(v => Number(v) === 0);
const forcedTool = (body: any): string | undefined => (typeof body.tool_choice === 'object' ? body.tool_choice?.function?.name : undefined);
const hasForcedCall = (response: any, name: string) => {
  const call = response?.choices?.[0]?.message?.tool_calls?.find((t: any) => t.function?.name === name);
  try {
    return !!call && typeof JSON.parse(call.function.arguments) === 'object';
  } catch {
    return false;
  }
};

/** Free-only request shaping: local function tools only, no provider fallback lists, no paid plugins, hard $0 price cap. */
function freeOnlyBody(body: any) {
  if (body.tools?.some((t: any) => t.type !== 'function')) throw Error('Free-only mode permits local function tools only');
  return {...body, models: undefined, provider: {...(body.provider || {}), max_price: {prompt: 0, completion: 0, request: 0, image: 0}}, plugins: [], web_search_options: undefined};
}

/** Why a catalog entry cannot serve this request, or undefined. */
function incapable(model: any, need: {tools: boolean; toolChoice: boolean; image: boolean}) {
  const params: string[] = model.supported_parameters ?? [];
  if (need.tools && !params.includes('tools')) return 'Model lacks tool calling';
  if (need.toolChoice && !params.includes('tool_choice')) return 'Model lacks forced tool choice';
  if (need.image && !model.architecture?.input_modalities?.includes('image')) return 'Model lacks image input';
}

/**
 * One metered call to the provider for one candidate. A reservation row is written first (under the
 * global budget lock) and always settled: settled, failover (transient provider failure) or uncertain.
 */
async function attempt(pool: pg.Pool, jobId: string | null, body: any, model: any, tier: string | null, rank: number, maxTokens: number, imageCount: number, budget: any) {
  const encoded = JSON.stringify(body);
  const promptRate = Number(model.pricing?.prompt), completionRate = Number(model.pricing?.completion);
  if (!Number.isFinite(promptRate) || !Number.isFinite(completionRate)) throw Error('Unknown model pricing');
  // Deliberately conservative: count text bytes as tokens and reserve image allowance.
  const reservation = (encoded.length + imageCount * 20000) * promptRate + maxTokens * completionRate + Number(model.pricing?.request || 0);
  // Resolve the provider key before metering: a sealed or unreachable secret store is not a model outage and must
  // never cool candidates down or be recorded as a provider failure.
  const key = await gateway.key();
  const id = crypto.randomUUID();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(79183642)');
    const total = Number((await client.query('SELECT COALESCE(SUM(COALESCE(actual_usd,reserved_usd)),0) AS total FROM model_usage')).rows[0].total);
    const active = Number((await client.query("SELECT COUNT(*) AS n FROM model_usage WHERE status='reserved'")).rows[0].n);
    if (active >= budget.maxParallel) throw Error('Model concurrency limit reached');
    if (reservation > 0 && total + reservation > budget.limitUsd) throw Error('Application model budget exhausted');
    await client.query("INSERT INTO model_usage(id,job_id,model,status,reserved_usd,tier,attempt) VALUES($1,$2,$3,'reserved',$4,$5,$6)", [id, jobId, model.id, reservation, tier, rank]);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
  let r: Response;
  try {
    r = await gateway.send(config.openrouterUrl + '/chat/completions', {
      method: 'POST',
      headers: {Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', 'X-Title': 'TestingAgent internal pilot'},
      body: JSON.stringify({...body, model: model.id, stream: false, max_tokens: maxTokens, usage: {include: true}}),
      signal: AbortSignal.timeout(budget.requestTimeoutSeconds * 1000),
    });
  } catch (e: any) {
    // Timeouts and transport failures are availability problems: fail over, never bill.
    const reason = e?.name === 'TimeoutError' || e?.name === 'AbortError' ? 'timeout' : 'transport';
    await pool.query("UPDATE model_usage SET status='failed',actual_usd=0,outcome=$2,error=$3 WHERE id=$1", [id, 'failover:' + reason, redact(String(e)).slice(0, 400)]);
    return {transient: true as const, reason};
  }
  let response: any;
  try {
    response = await r.json();
  } catch {
    response = {};
  }
  if (!r.ok) {
    const error = 'Provider request failed (' + r.status + '): ' + redact(JSON.stringify(response.error || {})).slice(0, 300);
    const quota = r.status === 429 ? accountQuotaExhausted(response, gateway.now()) : undefined;
    if (quota) {
      Object.assign(accountQuota, quota);
      await pool.query("UPDATE model_usage SET status='failed',actual_usd=0,outcome='quota:account',error=$2 WHERE id=$1", [id, error]);
      return {transient: true as const, reason: 'account-quota', status: r.status, quota};
    }
    if (FAILOVER_STATUSES.has(r.status)) {
      await pool.query("UPDATE model_usage SET status='failed',actual_usd=0,outcome=$2,error=$3 WHERE id=$1", [id, 'failover:' + r.status, error]);
      return {transient: true as const, reason: String(r.status), status: r.status};
    }
    await pool.query("UPDATE model_usage SET status='uncertain',outcome='error',error=$2 WHERE id=$1", [id, error.slice(0, 400)]);
    throw Object.assign(Error(error), {statusCode: r.status});
  }
  const usage = response.usage || {};
  let actual = Number(usage.cost);
  if (!Number.isFinite(actual)) actual = Number(usage.prompt_tokens || 0) * promptRate + Number(usage.completion_tokens || 0) * completionRate;
  // Missing usage remains conservatively reserved rather than silently billed as zero.
  if (!usage.prompt_tokens && !usage.completion_tokens && !Number.isFinite(Number(usage.cost))) actual = reservation;
  await pool.query("UPDATE model_usage SET status='settled',actual_usd=$2,input_tokens=$3,output_tokens=$4,generation_id=$5,outcome='ok' WHERE id=$1", [id, actual, usage.prompt_tokens || 0, usage.completion_tokens || 0, response.id]);
  return {transient: false as const, response, usageId: id};
}

/**
 * Gateway entry point. `body.model` is either a configured role model or `tier:<light|standard|deep|vision>`.
 * The coordinator walks the tier's ordered candidate pool: the requested model first, then probed free
 * alternates, skipping cooled-down ones. Every candidate is re-checked against the live catalog ($0 when
 * free-only, required capabilities) and every provider attempt is a model_usage row. There is no paid
 * fallback and no provider-side model list: a free-only request either finds a free candidate or fails.
 */
export async function modelRequest(jobId: string, body: any, deps: {pool?: pg.Pool} = {}) {
  const pool = deps.pool ?? db;
  const budget = await setting('budget', pool);
  const roles: Record<string, string> = (await setting('models', pool)) ?? {};
  const tiers = await tierSettings(pool);
  const probes = await modelProbes(pool);
  if (!Array.isArray(body.messages) || !body.messages.length) throw Error('messages required');
  if (JSON.stringify(body).length > 2_000_000) throw Error('Model payload too large');
  const requested = String(body.model || '');
  let tier: ModelTier | undefined, primary: string | undefined;
  if (requested.startsWith('tier:')) tier = modelTierSchema.parse(requested.slice(5));
  else {
    const pooled = Object.values(tiers.tiers).flat();
    if (!Object.values(roles).includes(requested) && !pooled.includes(requested)) throw Error('Model is not in the configured allowlist');
    primary = requested;
    tier = tierOf(roles, tiers.tiers, requested);
  }
  const candidates = [...(primary ? [primary] : []), ...(tier ? tiers.tiers[tier].filter(m => m !== primary) : [])];
  const images = body.messages.flatMap((m: any) => (Array.isArray(m.content) ? m.content : [])).filter((p: any) => p.type === 'image_url');
  const forced = forcedTool(body);
  const maxTokens = Math.min(Number(body.max_tokens || body.max_completion_tokens || budget.maxOutputTokens), budget.maxOutputTokens);
  if (!Number.isFinite(maxTokens) || maxTokens < 1) throw Error('Invalid token limit');
  const shaped = budget.freeOnly ? freeOnlyBody(body) : body;
  const quotaError = () => Object.assign(Error(`Free model quota exhausted for this provider account (${accountQuota.reason ?? 'daily limit'}${accountQuota.limit ? ', ' + accountQuota.limit + '/day' : ''}); resets ${new Date(accountQuota.until).toISOString()}. No paid fallback.`), {statusCode: 429, quotaResetAt: new Date(accountQuota.until).toISOString()});
  if (budget.freeOnly && accountQuota.until > gateway.now()) throw quotaError();
  const catalogData = (await gateway.catalog()).data;
  const attempts: Attempt[] = [];
  let lastStructuralMiss: any;
  for (const [rank, id] of candidates.entries()) {
    const isPrimary = id === primary;
    const skip = (outcome: string) => attempts.push({model: id, outcome});
    if (ROUTER_MODEL.test(id)) {
      if (isPrimary) throw Error('Auto routers are not admissible model candidates');
      skip('skipped:router');
      continue;
    }
    // Alternates must be proven by a live structured-verdict probe; the explicitly configured model is the owner's choice.
    if (!isPrimary && !probeFresh(probes[id], tiers.probeMaxAgeDays, gateway.now())) {
      skip('skipped:unprobed');
      continue;
    }
    const cooled = cooldowns.get(id);
    if (cooled && cooled.until > gateway.now()) {
      skip('skipped:cooldown');
      continue;
    }
    const model = catalogData.find((m: any) => m.id === id);
    if (!model) {
      if (isPrimary && candidates.length === 1) throw Error('Configured model unavailable');
      skip('skipped:not-in-catalog');
      continue;
    }
    if (budget.freeOnly && !zeroPriced(model)) {
      if (isPrimary) throw Error('Free-only policy rejects nonzero model pricing');
      skip('skipped:nonzero-price');
      continue;
    }
    const need = {tools: !!body.tools?.length, toolChoice: !!forced && !isPrimary, image: images.length > 0};
    if (tier && !isPrimary) Object.assign(need, {image: need.image || TIER_REQUIREMENTS[tier].image});
    const gap = incapable(model, need);
    if (gap) {
      if (isPrimary && candidates.length === 1) throw Error(gap);
      skip('skipped:' + gap.toLowerCase().replace(/\s+/g, '-'));
      continue;
    }
    const result = await attempt(pool, jobId, shaped, model, tier ?? null, rank, maxTokens, images.length, budget);
    if (result.transient && 'quota' in result && result.quota) throw quotaError();
    if (result.transient) {
      cooldowns.set(id, {until: gateway.now() + tiers.cooldownSeconds * 1000, reason: result.reason});
      attempts.push({model: id, outcome: 'failover:' + result.reason, status: result.status});
      continue;
    }
    // A forced structured verdict that did not come back is a quality miss: try the next candidate, keep the answer as a last resort.
    if (forced && !hasForcedCall(result.response, forced)) {
      await pool.query("UPDATE model_usage SET outcome='no-structured-verdict' WHERE id=$1", [result.usageId]);
      attempts.push({model: id, outcome: 'no-structured-verdict'});
      lastStructuralMiss = result.response;
      continue;
    }
    attempts.push({model: id, outcome: 'ok'});
    return {...result.response, testingagent: {tier: tier ?? null, servedBy: id, attempts}};
  }
  if (lastStructuralMiss) return {...lastStructuralMiss, testingagent: {tier: tier ?? null, servedBy: attempts.findLast(a => a.outcome === 'no-structured-verdict')?.model, attempts, structuredVerdict: false}};
  throw Object.assign(Error(`No free model candidate is available for ${tier ? 'tier ' + tier : requested}: ` + attempts.map(a => `${a.model} ${a.outcome}`).join('; ')), {statusCode: 503, attempts});
}
