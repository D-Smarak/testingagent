import {z} from 'zod';
import {evaluateExpression, jsonPath, normalizeText} from '../../../contracts/src/index.ts';
import {TargetClient} from '../shared/http-client.ts';
import {Mailpit} from '../shared/mailpit.ts';
import {resolveAccounts} from '../shared/credentials.ts';
import {redactJson} from '../shared/redact.ts';
import {untrustedLabel} from '../shared/untrusted.ts';
import {isLoopbackKind} from '../../../contracts/src/environment.ts';

/**
 * M9 independent full-stack oracles for the developer MCP (`ta_assert_oracle`). They read the backend API, Mailpit and
 * the live screen directly — never the explorer's or the coding agent's own claim. Requests carry the session's
 * `X-TestingAgent-Run` id; mutating methods follow the environment policy (TargetClient refuses them otherwise).
 */
const httpSource = z.object({
  method: z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']).default('GET'),
  path: z.string().startsWith('/').max(500),
  body: z.unknown().optional(),
  /** Local environments only: an accept header. Values are never echoed back. */
  headers: z.partialRecord(z.enum(['accept']), z.string().max(300)).optional(),
  /** Act as a declared environment account; its bearer token is resolved by the fenced credential broker, never passed in. */
  auth: z.object({role: z.enum(['userA', 'userB', 'admin', 'creator'])}).strict().optional(),
}).strict();

export const oracleSpecs = {
  'api-op': httpSource.extend({
    expectStatus: z.union([z.number().int(), z.array(z.number().int()).max(10)]).optional(),
    expectJson: z.record(z.string().max(120), z.unknown()).optional(),
    maxMs: z.number().int().min(1).max(60_000).optional(),
  }).strict(),
  brd: z.object({
    ruleId: z.string().max(60).optional(),
    source: httpSource,
    forEach: z.string().max(120).optional(),
    expect: z.string().min(3).max(500),
  }).strict(),
  mailpit: z.object({
    to: z.string().email().max(200),
    subjectContains: z.string().max(120).optional(),
    withinSec: z.number().int().min(1).max(3600).default(300),
    mailpitUrl: z.url().optional(),
  }).strict(),
  'ui-api-persistence': z.object({
    api: httpSource.extend({jsonPath: z.string().max(120)}).strict(),
    /** How the UI must show the API value: a literal template with `{value}` (e.g. "Rs. {value}") or bare. */
    uiTemplate: z.string().max(120).default('{value}'),
  }).strict(),
};
export type OracleKind = keyof typeof oracleSpecs;
/** `holds` (not `pass`): the worker redactor treats keys matching /pass/ as secrets and would blank the verdict. */
export type OracleResult = {kind: OracleKind; holds: boolean; summary: string; details: Record<string, unknown>};

async function call(client: TargetClient, job: any, src: z.infer<typeof httpSource>) {
  if (src.headers && !isLoopbackKind(job.environment?.kind)) throw Error('Custom oracle headers are only allowed in local environments');
  let token: string | undefined;
  if (src.auth) {
    const {found, missing} = await resolveAccounts(job, [src.auth.role]);
    token = found[src.auth.role]?.token ?? found[src.auth.role]?.accessToken;
    if (missing.length || !token) throw Error(`Account ${src.auth.role} has no bearer token in the credential broker`);
  }
  return client.request(src.method, src.path, {body: src.body, headers: src.headers, timeoutMs: 20_000, ...(token ? {token} : {})});
}

export async function runOracle(kind: OracleKind, rawSpec: unknown, ctx: {job: any; signal?: AbortSignal; screenTexts?: () => Promise<string[]>}): Promise<OracleResult> {
  const spec: any = oracleSpecs[kind].parse(rawSpec);
  const client = new TargetClient(ctx.job.environment.config.origin, ctx.job, {signal: ctx.signal});
  switch (kind) {
    case 'api-op': {
      const r = await call(client, ctx.job, spec);
      const want = spec.expectStatus === undefined ? undefined : Array.isArray(spec.expectStatus) ? spec.expectStatus : [spec.expectStatus];
      const mismatches: string[] = [];
      if (want ? !want.includes(r.status) : r.status >= 400) mismatches.push(`status ${r.status}${want ? ' not in ' + want.join('/') : ''}`);
      for (const [p, v] of Object.entries(spec.expectJson ?? {})) {
        const got = jsonPath(r.json, p);
        if (JSON.stringify(got) !== JSON.stringify(v)) mismatches.push(`${p}: expected ${JSON.stringify(v)}, got ${untrustedLabel(JSON.stringify(got) ?? 'undefined', 80)}`);
      }
      if (spec.maxMs && r.ms > spec.maxMs) mismatches.push(`latency ${r.ms} ms > ${spec.maxMs} ms`);
      return {kind, holds: !mismatches.length, summary: mismatches.length ? mismatches.join('; ') : `${spec.method} ${spec.path} → ${r.status} in ${r.ms} ms`,
        details: {status: r.status, ms: r.ms, mismatches}};
    }
    case 'brd': {
      const r = await call(client, ctx.job, spec.source);
      if (r.status >= 400) return {kind, holds: false, summary: `source ${spec.source.path} answered HTTP ${r.status}`, details: {status: r.status}};
      const rows = spec.forEach ? jsonPath(r.json, spec.forEach) : [r.json];
      if (!Array.isArray(rows) || !rows.length) return {kind, holds: false, summary: `no rows at "${spec.forEach ?? '$'}"`, details: {}};
      const violations: unknown[] = [];
      for (const [i, row] of rows.slice(0, 500).entries()) {
        let ok: unknown;
        try {
          ok = evaluateExpression(spec.expect, row && typeof row === 'object' ? row as Record<string, unknown> : {value: row});
        } catch (e: any) {
          return {kind, holds: false, summary: `rule could not be evaluated: ${String(e.message).slice(0, 120)}`, details: {row: i}};
        }
        if (ok !== true) violations.push(redactJson({index: i, row}));
      }
      return {kind, holds: !violations.length, summary: violations.length ? `${violations.length}/${rows.length} row(s) violate ${spec.ruleId ?? 'the rule'}: ${spec.expect}` : `${rows.length} row(s) satisfy ${spec.expect}`,
        details: {ruleId: spec.ruleId ?? null, checked: rows.length, violations: violations.slice(0, 10)}};
    }
    case 'mailpit': {
      const target = (ctx.job.project?.targets ?? []).find((t: any) => t.explorer?.mailpitUrl);
      const base = spec.mailpitUrl ?? target?.explorer?.mailpitUrl;
      if (!base) return {kind, holds: false, summary: 'no Mailpit URL is configured for this project', details: {}};
      const mp = new Mailpit(base);
      const since = Date.now() - spec.withinSec * 1000;
      const found = (await mp.search(`to:"${spec.to}"${spec.subjectContains ? ` subject:"${spec.subjectContains.replace(/"/g, '')}"` : ''}`, 10))
        .filter(m => new Date(m.Created).getTime() >= since);
      return {kind, holds: found.length > 0, summary: found.length ? `${found.length} message(s) to ${spec.to} within ${spec.withinSec}s` : `no message to ${spec.to} within ${spec.withinSec}s`,
        details: {count: found.length, subjects: found.slice(0, 3).map(m => untrustedLabel(m.Subject, 80))}};
    }
    case 'ui-api-persistence': {
      const r = await call(client, ctx.job, spec.api);
      const value = jsonPath(r.json, spec.api.jsonPath);
      if (r.status >= 400 || value === undefined || value === null) return {kind, holds: false, summary: `API value unavailable (HTTP ${r.status})`, details: {status: r.status}};
      const expected = normalizeText(spec.uiTemplate.replace('{value}', String(value)));
      const texts = (await ctx.screenTexts?.()) ?? [];
      const shown = texts.some(t => normalizeText(t).includes(expected));
      return {kind, holds: shown, summary: shown ? `UI shows "${expected}" matching ${spec.api.path} ${spec.api.jsonPath}` : `UI does not show "${expected}" (API ${spec.api.jsonPath}=${untrustedLabel(String(value), 40)})`,
        details: {apiValue: redactJson(value), expected, screenTextsChecked: texts.length}};
    }
  }
}
