import fs from 'node:fs';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {
  apiCoverageInputSchema,
  type ApiCoverageInput,
  type CatalogCoverageItem,
} from '../../../../contracts/src/index.ts';
import {LeaseExpiredError} from '../../lease.ts';
import {evidence, safeText} from '../../runtime.ts';
import {PolicyRefusal, type TargetClient} from '../../shared/http-client.ts';
import {redactBody} from '../../shared/redact.ts';
import type {EngineContext} from '../types.ts';
import {apiSetup, finish, liveOperations, tokens, type ApiAssertion} from './common.ts';
import {operations, type Operation} from './openapi.ts';
import {resolveRef} from './openapi-ref.ts';
import {answerChecker} from './response-schema.ts';

export {resolveRef};

export const MAX_SYNTHESIS_DEPTH = 4;
export const SLOW_OP_MS = 1500;
export const MAX_DEFECT_ASSERTIONS = 500;
const MAX_PASS_ASSERTIONS = 4000;

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const MAX_RESPONSE_BYTES = 1024 * 1024;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INT_RE = /^[1-9]\d{0,11}$/;
const SAFE_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const JWT_LIKE_RE = /^eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\./;
const SEED_FIELD_RE = /^(?:id|pk|uuid|slug|code|username|handle)$|(?:_id|Id|_pk|Pk|_uuid|Uuid|_slug|Slug|_code|Code)$/;
const SENSITIVE_FIELD_RE = /pass(word)?|token|secret|access|refresh|otp|pin|auth|cookie|session|api[_-]?key|private|email|phone|mobile/i;

export const DESTRUCTIVE_PATH_RE = /(?:^|[/_-])(?:logout|signout|sign-out|deactivate|delete|delete_all|delete-account|remove|remove_user|remove-account|clear|purge|cancel|reject|refund|archive|close|end|release|withdraw|payout|reset-password|change-password|ban|suspend|revoke|terminate|destroy|wipe)(?:$|[/_-])/i;
const LOGOUT_PATH_RE = /(?:^|[/_-])(?:logout|signout|sign-out)(?:$|[/_-])/i;
const SELF_DELETE_PATH_RE = /(?:^|[/_-])(?:deactivate|delete-account|remove-account|delete_account|delete_all|clear|purge)(?:$|[/_-])|\/(?:me|self|account|profile)\/?$/i;
const TRANSIENT_UPSTREAM_STATUSES = new Set([429, 502, 503, 504]);
const UPSTREAM_UNAVAILABLE_STATUSES = new Set([502, 503, 504]);

export const SYNTHETIC_NORMAL = {
  uuid: '00000000-0000-4000-8000-000000000001',
  int: '1',
  string: 'ta-probe',
} as const;

export const SYNTHETIC_DESTRUCTIVE = {
  uuid: '00000000-0000-4000-8000-000000000999',
  int: '999999999',
  string: 'ta-nonexistent-probe',
} as const;

export type SeedKind = 'int' | 'uuid' | 'string';

export type CatalogOperation = Operation & {
  rawPath: string;
  fullPath: string;
  servicePrefix: string;
  key: string;
  parameters: any[];
  requestBody?: any;
  spec: any;
};

export type CoverageOpRecord = {
  method: string;
  path: string;
  resolvedPath?: string;
  servicePrefix: string;
  operationId?: string;
  tags: string[];
  role: string;
  safeGuardApplied: boolean;
  status: number;
  catalogStatus: CatalogCoverageItem['status'];
  durationMs: number;
  bucket: string;
  error?: string;
  responseSnippet?: string;
};

export type CoverageCounts = {
  ok2xx: number;
  redirect3xx: number;
  validated4xx: number;
  defect5xx: number;
  error: number;
  skipped: number;
};

type CoverageEntry = {
  surface: 'api';
  location: string;
  deviceProfile: 'any';
  contentHash: string;
};

export function deref(node: any, spec: any, maxHops = 8): any {
  let cur = node;
  const seen = new Set<string>();
  let hops = 0;
  while (cur && typeof cur === 'object' && typeof cur.$ref === 'string' && hops < maxHops) {
    if (seen.has(cur.$ref)) return undefined;
    seen.add(cur.$ref);
    const resolved = resolveRef(cur.$ref, spec);
    if (!resolved || typeof resolved !== 'object') return undefined;
    const siblingKeys = Object.keys(cur).filter(k => k !== '$ref');
    cur = siblingKeys.length ? {...resolved, ...Object.fromEntries(siblingKeys.map(k => [k, cur[k]]))} : resolved;
    hops++;
  }
  return cur;
}

/** Normalize snake_case / camelCase / kebab-case identifiers to lowercase snake_case. */
function normalizeKey(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
}

/** Lightweight English singularization for REST collection path segments (e.g. categories -> category, products -> product). */
export function singularize(segment: string): string {
  const clean = normalizeKey(segment);
  if (!clean) return '';
  if (clean.endsWith('ies') && clean.length > 4) return clean.slice(0, -3) + 'y';
  if (/(?:s|x|z|ch|sh)es$/.test(clean) && clean.length > 4) return clean.slice(0, -2);
  if (clean.endsWith('s') && clean.length > 3 && !/(?:ss|us|is)$/.test(clean)) return clean.slice(0, -1);
  return clean;
}

/** Extract all OpenAPI operations from one spec, keeping merged parameters and requestBody for synthesis. */
export function extractCatalogOperations(
  spec: any,
  opts: {servicePrefix?: string; undeclaredSecurity?: 'public' | 'protected'} = {},
): CatalogOperation[] {
  const prefix = (opts.servicePrefix ?? '').replace(/\/+$/, '');
  const ops = operations(spec, {undeclaredSecurity: opts.undeclaredSecurity});
  const out: CatalogOperation[] = [];
  for (const op of ops) {
    const pathItem = spec?.paths?.[op.path] ?? {};
    const rawOp = pathItem?.[op.method.toLowerCase()] ?? {};
    const paramMap = new Map<string, any>();
    for (const list of [pathItem.parameters, rawOp.parameters]) {
      if (!Array.isArray(list)) continue;
      for (const rawParam of list) {
        const param = deref(rawParam, spec);
        if (!param || typeof param.name !== 'string' || typeof param.in !== 'string') continue;
        paramMap.set(`${param.in}:${param.name}`, param);
      }
    }
    const joined = prefix && !op.path.startsWith(prefix + '/') && op.path !== prefix ? `${prefix}${op.path}` : op.path;
    const fullPath = joined.replace(/\/+/g, '/');
    out.push({
      ...op,
      rawPath: op.path,
      fullPath,
      servicePrefix: prefix,
      key: `${op.method} ${fullPath}`,
      parameters: [...paramMap.values()],
      requestBody: rawOp.requestBody ? deref(rawOp.requestBody, spec) : undefined,
      spec,
    });
  }
  return out;
}

export function isDestructiveOperation(method: string, fullPath: string): boolean {
  const upper = method.toUpperCase();
  if (SAFE_METHODS.has(upper)) return false;
  return upper === 'DELETE' || DESTRUCTIVE_PATH_RE.test(fullPath);
}

function hasRequiredBodyFields(op: CatalogOperation): boolean {
  const rb = deref(op.requestBody, op.spec);
  if (!rb?.content || typeof rb.content !== 'object') return false;
  const media = pickJsonMedia(rb.content) ?? rb.content['application/x-www-form-urlencoded'] ?? rb.content['multipart/form-data'];
  const schema = media?.schema ? deref(media.schema, op.spec) : undefined;
  return Array.isArray(schema?.required) && schema.required.length > 0;
}

/**
 * Parameterless DELETE or self-mutating/clearing destructive endpoints with no required body fields
 * could wipe the active synthetic test account's data if called with a live auth token. Running them
 * unauthenticated exercises the route safely while preserving seeded test state.
 */
export function requiresAuthOmitGuard(op: CatalogOperation): boolean {
  if (!isDestructiveOperation(op.method, op.fullPath)) return false;
  if (op.params.length > 0) return false;
  if (LOGOUT_PATH_RE.test(op.fullPath)) return false;
  const upper = op.method.toUpperCase();
  if (upper === 'DELETE') return true;
  return SELF_DELETE_PATH_RE.test(op.fullPath) && !hasRequiredBodyFields(op);
}

function classifySeedValue(raw: unknown): {value: string; kind: SeedKind} | undefined {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw > 0 && raw < 1_000_000_000_000) {
    return {value: String(raw), kind: 'int'};
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 80 || JWT_LIKE_RE.test(trimmed) || trimmed.includes('@')) return undefined;
    if (UUID_RE.test(trimmed)) return {value: trimmed, kind: 'uuid'};
    if (INT_RE.test(trimmed)) return {value: trimmed, kind: 'int'};
    if (SAFE_SLUG_RE.test(trimmed)) return {value: trimmed, kind: 'string'};
  }
  return undefined;
}

/** In-memory collection of live IDs/UUIDs/slugs harvested from parameterless 2xx GET responses. */
export class SeedBag {
  private readonly byKey = new Map<string, {value: string; kind: SeedKind}[]>();
  private readonly byKind: Record<SeedKind, string[]> = {int: [], uuid: [], string: []};

  add(key: string, raw: unknown): boolean {
    const normalized = normalizeKey(key);
    if (!normalized) return false;
    const entry = classifySeedValue(raw);
    if (!entry) return false;
    const list = this.byKey.get(normalized) ?? [];
    if (!list.some(item => item.value === entry.value && item.kind === entry.kind) && list.length < 5) {
      list.push(entry);
      this.byKey.set(normalized, list);
    }
    const kindList = this.byKind[entry.kind];
    if (!kindList.includes(entry.value) && kindList.length < 20) kindList.push(entry.value);
    return true;
  }

  get(candidateKeys: string[], expectedKind?: SeedKind, allowGenericFallback = true): string | undefined {
    for (const rawKey of candidateKeys) {
      const key = normalizeKey(rawKey);
      if (!key) continue;
      const list = this.byKey.get(key);
      if (!list?.length) continue;
      if (!expectedKind) return list[0].value;
      const matched = list.find(entry => entry.kind === expectedKind || expectedKind === 'string');
      if (matched) return matched.value;
    }
    if (allowGenericFallback && expectedKind && this.byKind[expectedKind].length > 0 && candidateKeys.some(k => /(?:^|_)id$|^pk$|uuid/i.test(k))) {
      return this.byKind[expectedKind][0];
    }
    return undefined;
  }

  get count(): number {
    let total = 0;
    for (const list of this.byKey.values()) total += list.length;
    return total;
  }
}

/** Harvest live resource identifiers from a 2xx JSON response into `seeds`. */
export function harvestSeedsFromResponse(fullPath: string, json: unknown, seeds: SeedBag): void {
  if (!json || typeof json !== 'object') return;
  const staticSegments = fullPath
    .split('?')[0]
    .split('/')
    .filter(seg => seg && !seg.startsWith('{') && !/^v\d+$/i.test(seg) && seg !== 'api');
  const lastSegment = staticSegments.at(-1) ?? '';
  const resourceNoun = singularize(lastSegment);

  const visit = (node: unknown, depth: number, noun: string) => {
    if (depth > 4 || !node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node.slice(0, 5)) visit(item, depth + 1, noun);
      return;
    }
    const obj = node as Record<string, unknown>;
    for (const [k, v] of Object.entries(obj)) {
      if (SENSITIVE_FIELD_RE.test(k)) continue;
      if (v === null || v === undefined) continue;
      if (typeof v === 'object') {
        if (['results', 'data', 'items', 'records', 'rows', 'list'].includes(k.toLowerCase())) {
          visit(v, depth + 1, noun);
        } else {
          visit(v, depth + 1, singularize(k) || noun);
        }
        continue;
      }
      if (!SEED_FIELD_RE.test(k)) continue;
      const normField = normalizeKey(k);
      seeds.add(normField, v);
      if (noun && (normField === 'id' || normField === 'pk')) {
        seeds.add(`${noun}_id`, v);
        seeds.add(`${noun}_pk`, v);
        if (lastSegment && noun === resourceNoun) seeds.add(`${normalizeKey(lastSegment)}_id`, v);
      } else if (noun && normField === 'uuid') {
        seeds.add(`${noun}_uuid`, v);
        seeds.add(`${noun}_id`, v);
      } else if (noun && normField === 'slug') {
        seeds.add(`${noun}_slug`, v);
      }
    }
  };

  visit(json, 0, resourceNoun);
}

function primarySchemaType(schema: any): string | undefined {
  if (!schema || typeof schema !== 'object') return undefined;
  if (typeof schema.type === 'string') return schema.type;
  if (Array.isArray(schema.type)) return schema.type.find((t: unknown) => typeof t === 'string' && t !== 'null');
  if (schema.properties || schema.additionalProperties) return 'object';
  if (schema.items) return 'array';
  return undefined;
}

function inferParamKind(paramName: string, schema: any): SeedKind {
  const format = typeof schema?.format === 'string' ? schema.format.toLowerCase() : '';
  const type = primarySchemaType(schema);
  if (format === 'uuid' || /uuid|guid/i.test(paramName)) return 'uuid';
  if (type === 'integer' || type === 'number') return 'int';
  if (type === 'string') return 'string';
  if (/(?:^|_)id$|^pk$/i.test(paramName)) return 'int';
  return 'string';
}

function fitStringBounds(base: string, schema: any): string {
  let value = base;
  const minLength = typeof schema?.minLength === 'number' && schema.minLength > 0 ? Math.min(schema.minLength, 64) : 0;
  const maxLength = typeof schema?.maxLength === 'number' && schema.maxLength > 0 ? schema.maxLength : undefined;
  while (value.length < minLength) value += 'a';
  if (maxLength !== undefined && value.length > maxLength) value = value.slice(0, maxLength);
  return value;
}

function synthesizeString(schema: any, fieldName?: string): string {
  const format = typeof schema?.format === 'string' ? schema.format.toLowerCase() : '';
  if (format === 'email') return 'ta-probe@example.test';
  if (format === 'uuid') return SYNTHETIC_NORMAL.uuid;
  if (format === 'date') return '2026-01-15';
  if (format === 'date-time') return '2026-01-15T00:00:00Z';
  if (format === 'uri' || format === 'url') return 'https://example.test/probe';
  if (format === 'time') return '12:00:00';
  if (format === 'ipv4') return '127.0.0.1';
  if (format === 'ipv6') return '::1';
  if (format === 'decimal') return '1.00';
  if (format === 'byte' || format === 'binary') return 'dGEtcHJvYmU=';
  if (format === 'password') return 'TaProbe!1234';
  if (fieldName) {
    if (/email/i.test(fieldName)) return fitStringBounds('ta-probe@example.test', schema);
    if (/uuid/i.test(fieldName)) return SYNTHETIC_NORMAL.uuid;
    if (/(?:^|_)(?:url|uri|website|link)$/i.test(fieldName)) return fitStringBounds('https://example.test/probe', schema);
  }
  return fitStringBounds(SYNTHETIC_NORMAL.string, schema);
}

function synthesizeNumber(schema: any, integer: boolean): number {
  let value = 1;
  if (typeof schema?.minimum === 'number') {
    value = Math.max(value, schema.exclusiveMinimum === true ? schema.minimum + 1 : schema.minimum);
  }
  if (typeof schema?.exclusiveMinimum === 'number') {
    value = Math.max(value, integer ? Math.floor(schema.exclusiveMinimum) + 1 : schema.exclusiveMinimum + 0.5);
  }
  if (typeof schema?.maximum === 'number') {
    const upper = schema.exclusiveMaximum === true ? schema.maximum - 1 : schema.maximum;
    value = Math.min(value, upper);
  }
  if (typeof schema?.exclusiveMaximum === 'number') {
    const upper = integer ? Math.ceil(schema.exclusiveMaximum) - 1 : schema.exclusiveMaximum - 0.5;
    value = Math.min(value, upper);
  }
  return integer ? Math.trunc(value) : value;
}

function mergeAllOf(branches: any[], spec: any, seenRefs: Set<string>, depth = 0): {merged: any; nextSeen: Set<string>} {
  const merged: any = {};
  const properties: Record<string, any> = {};
  const required = new Set<string>();
  const nextSeen = new Set(seenRefs);
  if (depth > MAX_SYNTHESIS_DEPTH + 2) return {merged, nextSeen};
  for (const rawBranch of branches) {
    if (!rawBranch || typeof rawBranch !== 'object') continue;
    let branch = rawBranch;
    if (typeof branch.$ref === 'string') {
      if (nextSeen.has(branch.$ref)) continue;
      nextSeen.add(branch.$ref);
      const resolved = deref(branch, spec);
      if (!resolved || typeof resolved !== 'object') continue;
      branch = resolved;
    }
    if (Array.isArray(branch.allOf) && branch.allOf.length > 0) {
      const nested = mergeAllOf(branch.allOf, spec, nextSeen, depth + 1);
      for (const s of nested.nextSeen) nextSeen.add(s);
      if (nested.merged.properties) Object.assign(properties, nested.merged.properties);
      if (Array.isArray(nested.merged.required)) nested.merged.required.forEach((r: string) => required.add(r));
      for (const k of ['type', 'format', 'enum', 'const', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'minLength', 'maxLength', 'items', 'minItems', 'maxItems', 'minProperties', 'nullable', 'additionalProperties', 'oneOf', 'anyOf']) {
        if (nested.merged[k] !== undefined && merged[k] === undefined) merged[k] = nested.merged[k];
      }
    }
    if (branch.properties && typeof branch.properties === 'object') Object.assign(properties, branch.properties);
    if (Array.isArray(branch.required)) branch.required.forEach((r: string) => required.add(r));
    for (const k of ['type', 'format', 'enum', 'const', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'minLength', 'maxLength', 'items', 'minItems', 'maxItems', 'minProperties', 'nullable', 'additionalProperties', 'oneOf', 'anyOf']) {
      if (branch[k] !== undefined && merged[k] === undefined) merged[k] = branch[k];
    }
  }
  if (Object.keys(properties).length) merged.properties = properties;
  if (required.size) merged.required = [...required];
  return {merged, nextSeen};
}

/**
 * Synthesize a minimal schema-valid JSON value from an OpenAPI schema with cycle protection
 * and recursion depth capped at `MAX_SYNTHESIS_DEPTH` (<= 4).
 */
export function synthesizeSchemaValue(
  schema: any,
  spec: any,
  opts: {depth?: number; seenRefs?: Set<string>; fieldName?: string} = {},
): unknown {
  if (!schema || typeof schema !== 'object') return undefined;
  const depth = opts.depth ?? 0;
  const seenRefs = opts.seenRefs ?? new Set<string>();

  if (typeof schema.$ref === 'string') {
    if (seenRefs.has(schema.$ref) || depth > MAX_SYNTHESIS_DEPTH) return undefined;
    const resolved = resolveRef(schema.$ref, spec);
    if (!resolved || typeof resolved !== 'object') return undefined;
    const nextSeen = new Set(seenRefs);
    nextSeen.add(schema.$ref);
    const siblings = Object.keys(schema).filter(k => k !== '$ref');
    const combined = siblings.length ? {...resolved, ...Object.fromEntries(siblings.map(k => [k, schema[k]]))} : resolved;
    return synthesizeSchemaValue(combined, spec, {depth, seenRefs: nextSeen, fieldName: opts.fieldName});
  }

  if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
    const {merged, nextSeen} = mergeAllOf(schema.allOf, spec, seenRefs);
    const {allOf: _allOf, properties: restProps, required: restReq, ...rest} = schema;
    const combinedProps = {...(merged.properties ?? {}), ...(restProps && typeof restProps === 'object' ? restProps : {})};
    const combinedReq = [...new Set([...(Array.isArray(merged.required) ? merged.required : []), ...(Array.isArray(restReq) ? restReq : [])])];
    const combined = {
      ...merged,
      ...rest,
      ...(Object.keys(combinedProps).length ? {properties: combinedProps} : {}),
      ...(combinedReq.length ? {required: combinedReq} : {}),
    };
    return synthesizeSchemaValue(combined, spec, {depth, seenRefs: nextSeen, fieldName: opts.fieldName});
  }

  for (const key of ['oneOf', 'anyOf'] as const) {
    if (Array.isArray(schema[key]) && schema[key].length > 0) {
      const branches = schema[key] as any[];
      let fallback: unknown = undefined;
      for (const rawBranch of branches) {
        if (!rawBranch || typeof rawBranch !== 'object') continue;
        const resolvedBranch = typeof rawBranch.$ref === 'string' && !seenRefs.has(rawBranch.$ref) ? deref(rawBranch, spec) : rawBranch;
        if (resolvedBranch?.type === 'null') continue;
        const val = synthesizeSchemaValue(rawBranch, spec, {depth, seenRefs, fieldName: opts.fieldName});
        if (val !== undefined && val !== null) return val;
        if (val !== undefined && fallback === undefined) fallback = val;
      }
      if (fallback !== undefined) return fallback;
      return synthesizeSchemaValue(branches[0], spec, {depth, seenRefs, fieldName: opts.fieldName});
    }
  }

  if (schema.const !== undefined) return schema.const;
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    const nonNull = schema.enum.find((v: unknown) => v !== null && v !== undefined);
    return nonNull !== undefined ? nonNull : schema.enum[0];
  }

  const type = primarySchemaType(schema);
  if (type === 'string') return synthesizeString(schema, opts.fieldName);
  if (type === 'integer') return synthesizeNumber(schema, true);
  if (type === 'number') return synthesizeNumber(schema, false);
  if (type === 'boolean') return false;

  if (type === 'array') {
    if (depth >= MAX_SYNTHESIS_DEPTH || schema.maxItems === 0 || !schema.items) return [];
    const itemValue = synthesizeSchemaValue(schema.items, spec, {depth: depth + 1, seenRefs, fieldName: opts.fieldName});
    if (itemValue === undefined) return [];
    const targetLen = typeof schema.minItems === 'number' && schema.minItems > 1 ? Math.min(schema.minItems, 2) : 1;
    return Array.from({length: targetLen}, () => itemValue);
  }

  if (type === 'object') {
    if (depth >= MAX_SYNTHESIS_DEPTH) return {};
    const out: Record<string, unknown> = {};
    const props: Record<string, any> = schema.properties && typeof schema.properties === 'object' ? schema.properties : {};
    const reqList: string[] = Array.isArray(schema.required) ? schema.required : [];
    const keysToFill = new Set<string>(reqList);
    const minProps = typeof schema.minProperties === 'number' ? Math.min(schema.minProperties, 5) : 0;
    if (keysToFill.size < minProps) {
      for (const propName of Object.keys(props)) {
        if (keysToFill.size >= minProps) break;
        const resolvedProp = deref(props[propName], spec);
        if (resolvedProp?.readOnly) continue;
        keysToFill.add(propName);
      }
    }
    for (const propName of keysToFill) {
      const propSchema = props[propName];
      const resolvedProp = propSchema ? deref(propSchema, spec) : undefined;
      if (resolvedProp?.readOnly) continue;
      if (!propSchema) {
        out[propName] = typeof schema.additionalProperties === 'object'
          ? synthesizeSchemaValue(schema.additionalProperties, spec, {depth: depth + 1, seenRefs, fieldName: propName}) ?? SYNTHETIC_NORMAL.string
          : SYNTHETIC_NORMAL.string;
        continue;
      }
      const val = synthesizeSchemaValue(propSchema, spec, {depth: depth + 1, seenRefs, fieldName: propName});
      if (val !== undefined) {
        out[propName] = val;
      } else if (resolvedProp?.nullable) {
        out[propName] = null;
      } else if (primarySchemaType(resolvedProp) === 'array') {
        out[propName] = [];
      } else if (primarySchemaType(resolvedProp) === 'object') {
        out[propName] = {};
      }
    }
    return out;
  }

  return undefined;
}

function pickJsonMedia(content: Record<string, any>): any {
  if (content['application/json']) return content['application/json'];
  const key = Object.keys(content).find(k => /^application\/(?:[a-z0-9.+-]+\+)?json\b/i.test(k));
  return key ? content[key] : undefined;
}

/** Synthesize the HTTP request body (and optional content-type header) for one operation. */
export function synthesizeRequestBody(
  op: Pick<CatalogOperation, 'method' | 'requestBody' | 'spec'>,
  safeDestructive: boolean,
): {body: unknown; headers?: Record<string, string>} | undefined {
  const method = op.method.toUpperCase();
  if (SAFE_METHODS.has(method)) return undefined;
  if (safeDestructive) {
    if (method === 'DELETE' && !op.requestBody) return undefined;
    return {body: {}};
  }
  const rb = op.requestBody ? deref(op.requestBody, op.spec) : undefined;
  if (!rb?.content || typeof rb.content !== 'object') {
    return method === 'DELETE' ? undefined : {body: {}};
  }
  const jsonMedia = pickJsonMedia(rb.content);
  if (jsonMedia?.schema) {
    const synthesized = synthesizeSchemaValue(jsonMedia.schema, op.spec, {depth: 0});
    return {body: synthesized !== undefined ? synthesized : {}};
  }
  const formMedia = rb.content['application/x-www-form-urlencoded'];
  if (formMedia?.schema) {
    const synthesized = synthesizeSchemaValue(formMedia.schema, op.spec, {depth: 0});
    const params = new URLSearchParams();
    if (synthesized && typeof synthesized === 'object' && !Array.isArray(synthesized)) {
      for (const [k, v] of Object.entries(synthesized as Record<string, unknown>)) {
        if (v !== undefined && v !== null) params.set(k, String(v));
      }
    }
    return {body: params.toString(), headers: {'content-type': 'application/x-www-form-urlencoded'}};
  }
  const multipartMedia = rb.content['multipart/form-data'];
  if (multipartMedia?.schema) {
    const synthesized = synthesizeSchemaValue(multipartMedia.schema, op.spec, {depth: 0});
    const boundary = '----TestingAgentBoundary7e9a3c';
    const parts: string[] = [];
    if (synthesized && typeof synthesized === 'object' && !Array.isArray(synthesized)) {
      for (const [k, v] of Object.entries(synthesized as Record<string, unknown>)) {
        if (v === undefined || v === null) continue;
        const field = deref(deref(multipartMedia.schema, op.spec)?.properties?.[k], op.spec);
        // A declared file must look like one, or the API only answers that it is not a file.
        if (field?.format === 'binary' || field?.contentMediaType) {
          parts.push(`--${boundary}\r\nContent-Disposition: form-data; name="${k.replace(/"/g, '')}"; filename="ta-probe.txt"\r\nContent-Type: text/plain\r\n\r\nTestingAgent probe file\r\n`);
          continue;
        }
        parts.push(`--${boundary}\r\nContent-Disposition: form-data; name="${k.replace(/"/g, '')}"\r\n\r\n${typeof v === 'object' ? JSON.stringify(v) : String(v)}\r\n`);
      }
    }
    if (!parts.length) {
      parts.push(`--${boundary}\r\nContent-Disposition: form-data; name="probe"\r\n\r\nta-probe\r\n`);
    }
    parts.push(`--${boundary}--\r\n`);
    return {body: parts.join(''), headers: {'content-type': `multipart/form-data; boundary=${boundary}`}};
  }
  return method === 'DELETE' ? undefined : {body: {}};
}

/** Substitute all `{param}` path placeholders and required query params for an operation. */
export function substitutePathParams(
  op: Pick<CatalogOperation, 'fullPath' | 'parameters' | 'spec'> & {method?: string},
  seeds: SeedBag,
  safeDestructive: boolean,
): {resolvedPath: string; queryString: string; fullUrlPath: string; substitutedParams: Record<string, string>} {
  const pathParams = new Map<string, any>();
  const requiredQueryParams: any[] = [];
  for (const raw of op.parameters ?? []) {
    const param = deref(raw, op.spec);
    if (!param?.name) continue;
    if (param.in === 'path') pathParams.set(param.name, param);
    else if (param.in === 'query' && param.required === true) requiredQueryParams.push(param);
  }

  const isMutating = op.method ? !SAFE_METHODS.has(op.method.toUpperCase()) : false;
  const substitutedParams: Record<string, string> = {};
  const segments = op.fullPath.split('/');
  const resolvedSegments = segments.map((seg, idx) => {
    if (!seg.includes('{')) return seg;
    const prevStatic = segments
      .slice(0, idx)
      .reverse()
      .find(s => s && !s.includes('{') && !/^v\d+$/i.test(s) && s !== 'api');
    const prevNoun = prevStatic ? singularize(prevStatic) : '';
    return seg.replace(/\{([^}]+)\}/g, (_, paramName: string) => {
      const paramDef = pathParams.get(paramName);
      const schema = paramDef?.schema ? deref(paramDef.schema, op.spec) : undefined;
      const kind = inferParamKind(paramName, schema);
      let value: string;
      if (safeDestructive) {
        value = SYNTHETIC_DESTRUCTIVE[kind];
      } else if (Array.isArray(schema?.enum) && schema.enum.length > 0 && schema.enum[0] !== null && schema.enum[0] !== undefined) {
        value = String(schema.enum[0]);
      } else {
        const normParam = normalizeKey(paramName);
        const candidates: string[] = [normParam];
        if (prevNoun && (normParam === 'id' || normParam === 'pk' || normParam === 'uuid' || normParam === 'slug')) {
          candidates.unshift(`${prevNoun}_${normParam}`);
          if (normParam === 'pk') candidates.splice(1, 0, `${prevNoun}_id`);
          if (normParam === 'id') candidates.splice(1, 0, `${prevNoun}_pk`);
          if (prevStatic) candidates.push(`${normalizeKey(prevStatic)}_${normParam}`);
        }
        if (normParam.endsWith('_pk')) candidates.push(normParam.slice(0, -3) + '_id');
        if (!isMutating) {
          if (normParam === 'id' || normParam.endsWith('_id')) candidates.push('id');
          if (normParam === 'uuid' || normParam.endsWith('_uuid')) candidates.push('uuid');
          if (normParam === 'slug' || normParam.endsWith('_slug')) candidates.push('slug');
        }
        value = seeds.get(candidates, kind, !isMutating) ?? SYNTHETIC_NORMAL[kind];
      }
      substitutedParams[paramName] = value;
      return encodeURIComponent(value);
    });
  });

  const resolvedPath = resolvedSegments.join('/');
  const query = new URLSearchParams();
  for (const param of requiredQueryParams) {
    const schema = param.schema ? deref(param.schema, op.spec) : undefined;
    const kind = inferParamKind(param.name, schema);
    let val: string;
    if (safeDestructive) {
      val = SYNTHETIC_DESTRUCTIVE[kind];
    } else {
      const synthesized = schema ? synthesizeSchemaValue(schema, op.spec, {depth: 0, fieldName: param.name}) : undefined;
      if (synthesized !== undefined && synthesized !== null && typeof synthesized !== 'object') {
        val = String(synthesized);
      } else {
        val = seeds.get([param.name], kind) ?? SYNTHETIC_NORMAL[kind];
      }
    }
    query.set(param.name, val);
  }
  const queryString = query.toString();
  const fullUrlPath = queryString ? `${resolvedPath}?${queryString}` : resolvedPath;
  return {resolvedPath, queryString, fullUrlPath, substitutedParams};
}

/** Classify an HTTP status code into unified catalog status and granular bucket. */
export function classifyStatus(status: number, error?: string): {catalogStatus: CatalogCoverageItem['status']; bucket: string} {
  if (status >= 200 && status <= 299) return {catalogStatus: '2xx', bucket: '2xx-ok'};
  if (status >= 300 && status <= 399) return {catalogStatus: 'redirected', bucket: '3xx-redirect'};
  if (status >= 400 && status <= 499) {
    if (status === 400 || status === 422) return {catalogStatus: '4xx', bucket: '400/422-validation'};
    if (status === 401 || status === 403) return {catalogStatus: '4xx', bucket: '401/403-auth'};
    if (status === 404 || status === 410) return {catalogStatus: '4xx', bucket: '404-not-found'};
    if (status === 405) return {catalogStatus: '4xx', bucket: '405-method'};
    if (status === 429) return {catalogStatus: '4xx', bucket: '429-rate-limit'};
    return {catalogStatus: '4xx', bucket: '4xx-other'};
  }
  if (UPSTREAM_UNAVAILABLE_STATUSES.has(status)) {
    return {catalogStatus: 'error', bucket: 'upstream-unavailable'};
  }
  if (status >= 500 && status <= 599) return {catalogStatus: '5xx', bucket: '5xx-server-error'};
  return {catalogStatus: 'error', bucket: /timeout|abort/i.test(error ?? '') ? 'timeout' : 'transport-error'};
}

type UpstreamGate = {
  cooldownUntil: number;
  baseBackoffMs: number;
  maxRetries: number;
};

async function safeRequest(
  client: TargetClient,
  method: string,
  urlPath: string,
  opts: Parameters<TargetClient['request']>[2],
  jobSignal?: AbortSignal,
  gate?: UpstreamGate,
) {
  const maxRetries = gate?.maxRetries ?? 0;
  const baseBackoffMs = gate?.baseBackoffMs ?? 2000;
  let attempt = 0;
  while (true) {
    if (gate && gate.cooldownUntil > Date.now()) {
      const pauseMs = Math.min(12_000, gate.cooldownUntil - Date.now());
      if (pauseMs > 0) await delay(pauseMs, undefined, {signal: jobSignal});
    }
    const started = performance.now();
    try {
      const res = await client.request(method, urlPath, opts);
      if (TRANSIENT_UPSTREAM_STATUSES.has(res.status) && attempt < maxRetries) {
        attempt++;
        const retryAfterSec = Number(res.headers?.['retry-after'] ?? '');
        const backoff = Number.isFinite(retryAfterSec) && retryAfterSec > 0
          ? Math.min(12_000, retryAfterSec * 1000)
          : Math.min(12_000, baseBackoffMs * attempt + Math.floor(Math.random() * 400));
        if (gate && UPSTREAM_UNAVAILABLE_STATUSES.has(res.status)) {
          // Pause peer workers briefly so nginx/gunicorn fail_timeout windows recover cleanly instead of cascading 502s.
          gate.cooldownUntil = Math.max(gate.cooldownUntil, Date.now() + Math.min(10_500, backoff));
        }
        await delay(backoff, undefined, {signal: jobSignal});
        continue;
      }
      return res;
    } catch (e: any) {
      if (e instanceof PolicyRefusal || e instanceof LeaseExpiredError || jobSignal?.aborted || e?.message === 'Job aborted') {
        throw e;
      }
      const code = String(e?.cause?.code || e?.code || '');
      const isTransientSocket = SAFE_METHODS.has(method.toUpperCase()) && /^(ECONNRESET|ECONNREFUSED|UND_ERR_SOCKET|EPIPE)$/.test(code);
      if (isTransientSocket && attempt < maxRetries) {
        attempt++;
        const backoff = Math.min(10_000, baseBackoffMs * attempt + Math.floor(Math.random() * 400));
        if (gate) gate.cooldownUntil = Math.max(gate.cooldownUntil, Date.now() + backoff);
        await delay(backoff, undefined, {signal: jobSignal});
        continue;
      }
      const ms = Math.max(0, Math.round(performance.now() - started));
      const isTimeout = e?.name === 'TimeoutError' || e?.name === 'AbortError' || /timeout/i.test(String(e?.message ?? ''));
      const error = isTimeout ? `timeout after ${opts?.timeoutMs ?? 8000}ms` : String(e?.cause?.code || e?.message || e).slice(0, 120);
      return {status: 0, headers: {} as Record<string, string>, text: '', json: undefined as any, ms, error};
    }
  }
}

async function runWithConcurrency<T>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
  shouldStop: () => boolean,
): Promise<void> {
  if (!items.length) return;
  let cursor = 0;
  let fatal: unknown;
  const workers = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(
    Array.from({length: workers}, async () => {
      while (!fatal && !shouldStop()) {
        const index = cursor++;
        if (index >= items.length) break;
        try {
          await worker(items[index]);
        } catch (err) {
          fatal = err;
          throw err;
        }
      }
    }),
  );
}

/** Render a human-readable Markdown coverage report for `api-coverage-summary.md`. */
export function buildSummaryMarkdown(params: {
  targetId: string;
  totalOps: number;
  selectedOps: number;
  executedOps: number;
  coveragePct: number;
  counts: CoverageCounts;
  slowOpsCount: number;
  missingAccounts: string[];
  serviceSchemaErrors: Record<string, string>;
  records: CoverageOpRecord[];
}): string {
  const {targetId, totalOps, selectedOps, executedOps, coveragePct, counts, slowOpsCount, missingAccounts, serviceSchemaErrors, records} = params;
  const bucketCounts = new Map<string, number>();
  const serviceCounts = new Map<string, {total: number; ok2xx: number; validated4xx: number; defect5xx: number; error: number; other: number}>();
  for (const r of records) {
    bucketCounts.set(r.bucket, (bucketCounts.get(r.bucket) ?? 0) + 1);
    const svcKey = r.servicePrefix || '/';
    const svc = serviceCounts.get(svcKey) ?? {total: 0, ok2xx: 0, validated4xx: 0, defect5xx: 0, error: 0, other: 0};
    svc.total++;
    if (r.catalogStatus === '2xx') svc.ok2xx++;
    else if (r.catalogStatus === '4xx') svc.validated4xx++;
    else if (r.catalogStatus === '5xx') svc.defect5xx++;
    else if (r.catalogStatus === 'error') svc.error++;
    else svc.other++;
    serviceCounts.set(svcKey, svc);
  }
  const defects = records.filter(r => r.catalogStatus === '5xx' || r.catalogStatus === 'error').slice(0, 50);
  const slowest = [...records].filter(r => r.durationMs > 0).sort((a, b) => b.durationMs - a.durationMs).slice(0, 20);
  const esc = (s: string) => s.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

  const lines: string[] = [
    `# API Full-Catalog Coverage Summary (${targetId})`,
    '',
    `- **Catalog operations:** ${totalOps} (selected: ${selectedOps}, executed: ${executedOps}, coverage: **${coveragePct}%**)`,
    `- **2xx OK:** ${counts.ok2xx} | **3xx Redirect:** ${counts.redirect3xx} | **4xx Validated:** ${counts.validated4xx} | **5xx Server Errors:** ${counts.defect5xx} | **Transport/Timeout Errors:** ${counts.error} | **Skipped/Uncovered:** ${counts.skipped}`,
    `- **Slow operations (>= ${SLOW_OP_MS} ms):** ${slowOpsCount}`,
  ];
  if (missingAccounts.length) lines.push(`- **Missing/unavailable accounts:** ${missingAccounts.join(', ')}`);
  if (Object.keys(serviceSchemaErrors).length) {
    lines.push(`- **Service schema errors:** ${Object.entries(serviceSchemaErrors).map(([k, v]) => `${k} (${v})`).join('; ')}`);
  }
  lines.push('', '## Breakdown by Status Bucket', '', '| Bucket | Count |', '| --- | ---: |');
  for (const [bucket, count] of [...bucketCounts.entries()].sort((a, b) => b[1] - a[1])) {
    lines.push(`| ${esc(bucket)} | ${count} |`);
  }
  lines.push('', '## Breakdown by Service Prefix', '', '| Service Prefix | Total | 2xx | 4xx | 5xx | Error | Other |', '| --- | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const [svc, c] of [...serviceCounts.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    lines.push(`| \`${esc(svc)}\` | ${c.total} | ${c.ok2xx} | ${c.validated4xx} | ${c.defect5xx} | ${c.error} | ${c.other} |`);
  }
  lines.push('', '## Top 5xx & Transport Defects', '');
  if (!defects.length) {
    lines.push('_None observed._');
  } else {
    lines.push('| Method | Path | Status | Role | Duration (ms) | Detail |', '| --- | --- | ---: | --- | ---: | --- |');
    for (const d of defects) {
      lines.push(`| ${d.method} | \`${esc(d.path)}\` | ${d.status} | ${esc(d.role)} | ${d.durationMs} | ${esc((d.error ?? d.responseSnippet ?? d.bucket).slice(0, 120))} |`);
    }
  }
  lines.push('', '## Slowest Operations (Top 20)', '');
  if (!slowest.length) {
    lines.push('_No executed operations._');
  } else {
    lines.push('| Method | Path | Status | Role | Duration (ms) |', '| --- | --- | ---: | --- | ---: |');
    for (const s of slowest) {
      lines.push(`| ${s.method} | \`${esc(s.path)}\` | ${s.status} | ${esc(s.role)} | ${s.durationMs} |`);
    }
  }
  return lines.join('\n') + '\n';
}

/**
 * Full-catalog live OpenAPI operation coverage engine.
 * Discovers 100% of live operations across primary + declared service schemas, harvests live IDs
 * from parameterless GETs, synthesizes minimal schema-valid bodies, guards destructive routes,
 * and records honest per-operation HTTP statuses and 5xx/transport defect assertions.
 */
export async function apiCoverage(job: any, signal?: AbortSignal, ctx: EngineContext = {}) {
  const {target, client, dir, assertions, pass, fail} = apiSetup(job, signal, ctx);
  let clientClosed = false;
  const finishAndClose = async (
    report: unknown,
    summaryLabel: string,
    details: Record<string, unknown>,
    blocked?: string,
    coverageEntries: CoverageEntry[] = [],
  ) => {
    clientClosed = true;
    const base = await finish(dir, 'api-coverage-catalog.json', report, client, assertions, summaryLabel, details, blocked);
    return {...base, coverage: coverageEntries};
  };

  try {
    const input: ApiCoverageInput = apiCoverageInputSchema.parse(job.input ?? {});
    let includeRe: RegExp | undefined;
    if (input.includePathRegex) {
      try {
        includeRe = new RegExp(input.includePathRegex);
      } catch (e) {
        return await finishAndClose(
          {error: `Invalid includePathRegex: ${(e as Error).message}`, operations: []},
          'API coverage',
          {target: target.id, totalOps: 0, executedOps: 0, coveragePct: 0, catalogCoverage: []},
          `Invalid includePathRegex: ${(e as Error).message}`,
        );
      }
    }

    // 1. Discover 100% of live operations across primary + all declared service schemas.
    const seenKeys = new Set<string>();
    const allOps: CatalogOperation[] = [];
    const schemaSources: {servicePrefix: string; schemaPath: string; operations: number; error?: string}[] = [];
    const serviceSchemaErrors: Record<string, string> = {};

    const addOps = (spec: any, servicePrefix: string) => {
      const extracted = extractCatalogOperations(spec, {servicePrefix, undeclaredSecurity: target.undeclaredSecurity});
      let added = 0;
      for (const op of extracted) {
        if (seenKeys.has(op.key)) continue;
        seenKeys.add(op.key);
        allOps.push(op);
        added++;
      }
      return added;
    };

    try {
      const primary = await liveOperations(client, target.schemaPath, {undeclaredSecurity: target.undeclaredSecurity});
      const count = addOps(primary.spec, '');
      schemaSources.push({servicePrefix: '', schemaPath: target.schemaPath, operations: count});
    } catch (e: any) {
      if (e instanceof LeaseExpiredError || signal?.aborted) throw e;
      const reason = `Primary live schema unavailable (${String(e?.message || e).slice(0, 140)})`;
      return await finishAndClose(
        {target: target.id, schemaSources: [{servicePrefix: '', schemaPath: target.schemaPath, operations: 0, error: reason}], operations: []},
        'API coverage',
        {target: target.id, totalOps: 0, executedOps: 0, coveragePct: 0, catalogCoverage: []},
        reason,
      );
    }

    for (const svc of target.serviceSchemas ?? []) {
      ctx.guard?.assertValid();
      if (signal?.aborted) throw Error('Job aborted');
      try {
        const loaded = await liveOperations(client, svc.schemaPath, {undeclaredSecurity: target.undeclaredSecurity});
        const count = addOps(loaded.spec, svc.prefix);
        schemaSources.push({servicePrefix: svc.prefix, schemaPath: svc.schemaPath, operations: count});
      } catch (e: any) {
        if (e instanceof LeaseExpiredError || signal?.aborted) throw e;
        const msg = String(e?.message || e).slice(0, 140);
        serviceSchemaErrors[svc.prefix] = msg;
        schemaSources.push({servicePrefix: svc.prefix, schemaPath: svc.schemaPath, operations: 0, error: msg});
      }
    }

    const totalOps = allOps.length;
    if (totalOps === 0) {
      return await finishAndClose(
        {target: target.id, schemaSources, operations: []},
        'API coverage',
        {target: target.id, totalOps: 0, executedOps: 0, coveragePct: 0, catalogCoverage: []},
        'Live OpenAPI catalog returned 0 operations',
      );
    }

    let selectedOps = includeRe ? allOps.filter(op => includeRe.test(op.fullPath)) : [...allOps];
    if (input.maxOps !== undefined) selectedOps = selectedOps.slice(0, input.maxOps);
    const selectedSet = new Set(selectedOps.map(op => op.key));

    // 2. Authenticate multi-role tokens (userRole + adminRole).
    const rolesToResolve = [...new Set([input.userRole, input.adminRole].filter(Boolean))];
    const {tokens: roleTokens, missing: missingAccounts} = await tokens(job, client, rolesToResolve);
    const needsAuthOps = selectedOps.some(op => !op.public);
    if (rolesToResolve.length > 0 && Object.keys(roleTokens).length === 0 && needsAuthOps) {
      const reason = `No authenticated role tokens could be resolved (${missingAccounts.join(', ') || rolesToResolve.join(', ')}); refusing false-pass coverage on unauthenticated 401s`;
      return await finishAndClose(
        {target: target.id, totalOps, selectedOps: selectedOps.length, executedOps: 0, coveragePct: 0, missingAccounts, schemaSources, operations: []},
        'API coverage',
        {target: target.id, totalOps, executedOps: 0, coveragePct: 0, missingAccounts, catalogCoverage: []},
        reason,
      );
    }
    const adminPrefixes: string[] = target.adminPathPrefixes ?? [];
    const isAdminOp = (op: CatalogOperation) =>
      adminPrefixes.some(prefix => op.fullPath.startsWith(prefix) || op.rawPath.startsWith(prefix)) ||
      /\/admin(?:\/|$)/i.test(op.fullPath) ||
      op.tags.some(t => /\badmin(?:istrator)?\b/i.test(t));

    // Upstream gateway recovery gate: retries transient 502/503/504/429 (e.g. nginx worker-recycle windows)
    // so genuine app responses are measured instead of recording cascading 502s as 5xx app defects.
    const upstreamGate: UpstreamGate = {
      cooldownUntil: 0,
      baseBackoffMs: Math.min(3000, Math.max(250, Math.floor(input.timeoutMs / 4))),
      maxRetries: 4,
    };

    // 3. Partition into ordered execution phases:
    //    Phase 1: parameterless GETs (harvest live seeds while recording coverage)
    //    Phase 2: parameterized GETs + safe HEAD/OPTIONS
    //    Phase 3: non-destructive POST/PUT/PATCH
    //    Phase 4a: destructive ops (non-logout)
    //    Phase 4b: logout/signout ops (last, so session revocation can never affect other ops)
    const phase1: CatalogOperation[] = [];
    const phase2: CatalogOperation[] = [];
    const phase3: CatalogOperation[] = [];
    const phase4a: CatalogOperation[] = [];
    const phase4b: CatalogOperation[] = [];
    for (const op of selectedOps) {
      const destructive = isDestructiveOperation(op.method, op.fullPath);
      if (destructive) {
        if (LOGOUT_PATH_RE.test(op.fullPath)) phase4b.push(op);
        else phase4a.push(op);
      } else if (op.method === 'GET' && op.params.length === 0) {
        phase1.push(op);
      } else if (SAFE_METHODS.has(op.method)) {
        phase2.push(op);
      } else {
        phase3.push(op);
      }
    }

    const seeds = new SeedBag();
    const counts: CoverageCounts = {ok2xx: 0, redirect3xx: 0, validated4xx: 0, defect5xx: 0, error: 0, skipped: 0};
    const recordsByKey = new Map<string, CoverageOpRecord>();
    const catalogByKey = new Map<string, CatalogCoverageItem>();
    const coverage: CoverageEntry[] = [];
    let slowOpsCount = 0;
    let emittedDefects = 0;
    let assertionsCapped = false;

    // What was right is said too, so that a run without findings proves something. Findings keep their place in the result.
    const recordPass = (op: CatalogOperation, role: string, defectClass: string) => {
      if (passes++ < MAX_PASS_ASSERTIONS) pass({surface: 'api', location: op.key.slice(0, 300), deviceProfile: role.slice(0, 80) || 'any', defectClass});
    };
    const checkers = new Map<any, ReturnType<typeof answerChecker>>(), bodies = {checked: 0, wrong: 0, notDeclared: 0, unusable: [] as string[]};
    const slowReads: {op: CatalogOperation; role: string; token?: string; path: string; ms: number}[] = [];
    let passes = 0;

    const recordDefect = (op: CatalogOperation, role: string, defectClass: 'server-error' | 'transport-error' | 'response-body' | 'response-slow', severity: 'P1' | 'P2' | 'P3', signature: string, title: string) => {
      if (emittedDefects >= MAX_DEFECT_ASSERTIONS) {
        assertionsCapped = true;
        return;
      }
      emittedDefects++;
      fail(
        {
          surface: 'api',
          location: op.key.slice(0, 300),
          deviceProfile: role.slice(0, 80) || 'any',
          defectClass,
        },
        severity,
        signature,
        title.slice(0, 240),
      );
    };

    const executeOp = async (op: CatalogOperation) => {
      ctx.guard?.assertValid();
      if (signal?.aborted) throw Error('Job aborted');

      // Respect environment mutating policy without ever bypassing TargetClient.
      if (!SAFE_METHODS.has(op.method) && !client.mutatingAllowed) {
        counts.skipped++;
        recordsByKey.set(op.key, {
          method: op.method,
          path: op.fullPath,
          servicePrefix: op.servicePrefix,
          operationId: op.operationId,
          tags: op.tags,
          role: 'none',
          safeGuardApplied: false,
          status: 0,
          catalogStatus: 'skipped',
          durationMs: 0,
          bucket: 'policy-skipped',
          error: 'Mutating HTTP disallowed by environment policy',
        });
        catalogByKey.set(op.key, {
          catalogKind: 'api-op',
          itemKey: op.key.slice(0, 320),
          status: 'skipped',
          source: 'api-coverage',
          detail: {bucket: 'policy-skipped', reason: 'mutating-http-disallowed', servicePrefix: op.servicePrefix},
        });
        return;
      }

      const destructive = isDestructiveOperation(op.method, op.fullPath);
      const isMutating = !SAFE_METHODS.has(op.method);
      const safeGuardApplied = input.safeDestructiveProbe && destructive;
      // When safeDestructiveProbe is enabled, use non-existent synthetic IDs on destructive ops AND
      // parameterized DELETE/PUT/PATCH updates so seeded records are never overwritten or deleted, while
      // letting non-destructive sub-resource POSTs (e.g. POST /threads/{id}/messages/) use same-resource seeds.
      const useSyntheticIds =
        safeGuardApplied ||
        (input.safeDestructiveProbe && (op.method === 'DELETE' || op.method === 'PUT' || op.method === 'PATCH') && op.params.length > 0);

      let role = 'anon';
      let token: string | undefined;
      if (safeGuardApplied && requiresAuthOmitGuard(op)) {
        role = 'anon';
        token = undefined;
      } else if (isAdminOp(op)) {
        if (roleTokens[input.adminRole]) {
          role = input.adminRole;
          token = roleTokens[input.adminRole];
        } else {
          counts.skipped++;
          recordsByKey.set(op.key, {
            method: op.method,
            path: op.fullPath,
            servicePrefix: op.servicePrefix,
            operationId: op.operationId,
            tags: op.tags,
            role: 'none',
            safeGuardApplied,
            status: 0,
            catalogStatus: 'skipped',
            durationMs: 0,
            bucket: 'missing-admin-role',
            error: `Admin role ${input.adminRole} token unavailable`,
          });
          catalogByKey.set(op.key, {
            catalogKind: 'api-op',
            itemKey: op.key.slice(0, 320),
            status: 'skipped',
            source: 'api-coverage',
            detail: {bucket: 'missing-admin-role', servicePrefix: op.servicePrefix},
          });
          return;
        }
      } else if (!op.public) {
        if (roleTokens[input.userRole]) {
          role = input.userRole;
          token = roleTokens[input.userRole];
        } else {
          counts.skipped++;
          recordsByKey.set(op.key, {
            method: op.method,
            path: op.fullPath,
            servicePrefix: op.servicePrefix,
            operationId: op.operationId,
            tags: op.tags,
            role: 'none',
            safeGuardApplied,
            status: 0,
            catalogStatus: 'skipped',
            durationMs: 0,
            bucket: 'missing-user-role',
            error: `User role ${input.userRole} token unavailable`,
          });
          catalogByKey.set(op.key, {
            catalogKind: 'api-op',
            itemKey: op.key.slice(0, 320),
            status: 'skipped',
            source: 'api-coverage',
            detail: {bucket: 'missing-user-role', servicePrefix: op.servicePrefix},
          });
          return;
        }
      }

      const {resolvedPath, fullUrlPath} = substitutePathParams(op, seeds, useSyntheticIds);
      const bodySpec = synthesizeRequestBody(op, safeGuardApplied);
      let res = await safeRequest(
        client,
        op.method,
        fullUrlPath,
        {
          token,
          identity: role,
          body: bodySpec?.body,
          headers: bodySpec?.headers,
          timeoutMs: input.timeoutMs,
          maxResponseBytes: MAX_RESPONSE_BYTES,
        },
        signal,
        upstreamGate,
      );
      // If a non-admin-prefixed operation rejects userRole with 403 and an admin token is available,
      // retry safely as adminRole so hidden admin/staff routes get genuinely exercised.
      if (
        res.status === 403 &&
        role === input.userRole &&
        roleTokens[input.adminRole] &&
        (SAFE_METHODS.has(op.method) || useSyntheticIds || safeGuardApplied)
      ) {
        role = input.adminRole;
        token = roleTokens[input.adminRole];
        res = await safeRequest(
          client,
          op.method,
          fullUrlPath,
          {
            token,
            identity: role,
            body: bodySpec?.body,
            headers: bodySpec?.headers,
            timeoutMs: input.timeoutMs,
            maxResponseBytes: MAX_RESPONSE_BYTES,
          },
          signal,
          upstreamGate,
        );
      }

      const durationMs = Math.max(0, Math.round(res.ms ?? 0));
      if (durationMs >= SLOW_OP_MS) {
        slowOpsCount++;
        if (op.method === 'GET' && res.status >= 200 && res.status < 300 && !(res as {stream?: boolean}).stream) slowReads.push({op, role, token, path: fullUrlPath, ms: durationMs});
      }

      // Harvest real live seeds from 2xx GET responses.
      if (op.method === 'GET' && res.status >= 200 && res.status < 300 && res.json !== undefined) {
        harvestSeedsFromResponse(op.fullPath, res.json, seeds);
      }

      const errText = 'error' in res && typeof res.error === 'string' ? res.error : undefined;
      const {catalogStatus, bucket} = classifyStatus(res.status, errText);
      const responseSnippet = res.status >= 400 && res.text ? redactBody(res.text, 300) : undefined;

      if (catalogStatus === '2xx') counts.ok2xx++;
      else if (catalogStatus === 'redirected') counts.redirect3xx++;
      else if (catalogStatus === '4xx') counts.validated4xx++;
      else if (catalogStatus === '5xx') {
        counts.defect5xx++;
        recordDefect(op, role, 'server-error', 'P1', `http-${res.status}`, `${op.key} returned HTTP ${res.status}`);
      } else {
        counts.error++;
        const reason = errText ?? (res.status ? `HTTP ${res.status} (${bucket})` : bucket);
        recordDefect(op, role, 'transport-error', 'P2', bucket, `${op.key} failed: ${reason}`);
      }

      // A refusal is no server error, but it does not show that the operation works either: only success is a pass.
      if (catalogStatus === '2xx') recordPass(op, role, 'server-error');
      const answer = res as Partial<Awaited<ReturnType<TargetClient['request']>>>;
      if (catalogStatus === '2xx' && res.status !== 204 && !answer.truncated && !answer.stream) {
        if (!checkers.has(op.spec)) checkers.set(op.spec, answerChecker(op.spec));
        const verdict = checkers.get(op.spec)!(op.spec?.paths?.[op.rawPath]?.[op.method.toLowerCase()], res);
        if (verdict.status === 'unknown') { if (verdict.reason.startsWith('no JSON')) bodies.notDeclared++; else bodies.unusable.push(`${op.key}: ${verdict.reason}`); }
        else bodies.checked++;
        if (verdict.status === 'passed') recordPass(op, role, 'response-body');
        if (verdict.status === 'failed') { bodies.wrong++; recordDefect(op, role, 'response-body', 'P2', verdict.at, `${op.key}: the answer does not fit its schema: ${verdict.text}`); }
      }

      recordsByKey.set(op.key, {
        method: op.method,
        path: op.fullPath,
        resolvedPath,
        servicePrefix: op.servicePrefix,
        operationId: op.operationId,
        tags: op.tags,
        role,
        safeGuardApplied,
        status: res.status,
        catalogStatus,
        durationMs,
        bucket,
        ...(errText ? {error: errText} : {}),
        ...(responseSnippet ? {responseSnippet} : {}),
      });

      catalogByKey.set(op.key, {
        catalogKind: 'api-op',
        itemKey: op.key.slice(0, 320),
        status: catalogStatus,
        source: 'api-coverage',
        statusCode: Math.max(0, Math.min(599, Math.trunc(res.status))),
        durationMs,
        detail: {
          bucket,
          role,
          servicePrefix: op.servicePrefix,
          safeGuardApplied,
          ...(errText ? {error: errText} : {}),
        },
      });

      if (catalogStatus !== 'error') {
        coverage.push({
          surface: 'api',
          location: op.key.slice(0, 300),
          deviceProfile: 'any',
          contentHash: String(res.status),
        });
      }
    };

    const shouldStop = () => Boolean(signal?.aborted);
    for (const phase of [phase1, phase2, phase3, phase4a, phase4b]) {
      if (shouldStop()) throw Error('Job aborted');
      await runWithConcurrency(phase, input.concurrency, executeOp, shouldStop);
    }

    // A slow answer counts only when it stays slow twice more with nothing else going on.
    for (const slow of slowReads) {
      const times = [slow.ms];
      while (times.length < 3 && times.at(-1)! >= SLOW_OP_MS) {
        if (shouldStop()) throw Error('Job aborted');
        const again = await safeRequest(client, 'GET', slow.path, {token: slow.token, identity: slow.role, timeoutMs: input.timeoutMs, maxResponseBytes: MAX_RESPONSE_BYTES}, signal);
        times.push(again.status >= 200 && again.status < 300 ? Math.round(again.ms ?? 0) : 0);
      }
      if (times.every(ms => ms >= SLOW_OP_MS)) recordDefect(slow.op, slow.role, 'response-slow', 'P3', `slower than ${SLOW_OP_MS} ms`, `${slow.op.key} needs ${Math.min(...times)} ms or more, three times in a row`);
      else recordPass(slow.op, slow.role, 'response-slow');
    }

    // 4. Assemble complete catalogCoverage & ordered records (100% of totalOps represented).
    const catalogCoverage: CatalogCoverageItem[] = [];
    const orderedRecords: CoverageOpRecord[] = [];
    for (const op of allOps) {
      const existingCatalog = catalogByKey.get(op.key);
      const existingRecord = recordsByKey.get(op.key);
      if (existingCatalog && existingRecord) {
        catalogCoverage.push(existingCatalog);
        orderedRecords.push(existingRecord);
      } else {
        counts.skipped++;
        const reason = !selectedSet.has(op.key)
          ? (includeRe ? 'filtered-by-includePathRegex' : 'excluded-by-maxOps')
          : 'not-executed';
        catalogCoverage.push({
          catalogKind: 'api-op',
          itemKey: op.key.slice(0, 320),
          status: 'uncovered',
          source: 'api-coverage',
          detail: {bucket: 'uncovered', reason, servicePrefix: op.servicePrefix},
        });
        orderedRecords.push({
          method: op.method,
          path: op.fullPath,
          servicePrefix: op.servicePrefix,
          operationId: op.operationId,
          tags: op.tags,
          role: 'none',
          safeGuardApplied: false,
          status: 0,
          catalogStatus: 'uncovered',
          durationMs: 0,
          bucket: 'uncovered',
          error: reason,
        });
      }
    }

    const executedOps = counts.ok2xx + counts.redirect3xx + counts.validated4xx + counts.defect5xx;
    const coveragePct = totalOps > 0 ? Number(((executedOps / totalOps) * 100).toFixed(2)) : 0;
    const hasServiceSchemaErrors = Object.keys(serviceSchemaErrors).length > 0;
    const blockedReason = hasServiceSchemaErrors && counts.defect5xx === 0 && counts.error === 0
      ? `One or more declared service schemas were unavailable (${Object.keys(serviceSchemaErrors).join(', ')})`
      : undefined;

    const catalogReport = {
      target: target.id,
      totalOps,
      selectedOps: selectedOps.length,
      executedOps,
      coveragePct,
      counts,
      slowOpsCount,
      slowThresholdMs: SLOW_OP_MS,
      bodies,
      seedsHarvested: seeds.count,
      missingAccounts,
      serviceSchemaErrors,
      schemaSources,
      assertionsCapped,
      operations: orderedRecords,
    };

    const summaryMd = buildSummaryMarkdown({
      targetId: target.id,
      totalOps,
      selectedOps: selectedOps.length,
      executedOps,
      coveragePct,
      counts,
      slowOpsCount,
      missingAccounts,
      serviceSchemaErrors,
      records: orderedRecords,
    });
    const summaryPath = path.join(dir, 'api-coverage-summary.md');
    fs.writeFileSync(summaryPath, safeText(summaryMd));
    const summaryEvidence = await evidence(summaryPath, 'text/markdown');

    const details: Record<string, unknown> = {
      target: target.id,
      totalOps,
      selectedOps: selectedOps.length,
      executedOps,
      coveragePct,
      counts,
      slowOpsCount,
      slowThresholdMs: SLOW_OP_MS,
      bodies,
      seedsHarvested: seeds.count,
      missingAccounts,
      serviceSchemaErrors,
      assertionsCapped,
      catalogCoverage,
    };

    const result = await finishAndClose(catalogReport, 'API coverage', details, blockedReason, coverage);
    const summary = blockedReason ??
      `API coverage: ${executedOps}/${totalOps} ops (${coveragePct}%), ${counts.ok2xx} 2xx, ${counts.validated4xx} 4xx, ${counts.defect5xx} 5xx, ${counts.error} errors`;

    return {
      ...result,
      summary,
      evidence: [...result.evidence, summaryEvidence],
    };
  } finally {
    if (!clientClosed) {
      await client.close().catch(() => {});
    }
  }
}
