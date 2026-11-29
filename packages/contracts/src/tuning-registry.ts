/**
 * W10 X7.2 — parameter registry with bounds, versions and rollback (pure; no I/O, no clock reads).
 *
 * The bounds come from a locked file (`scripts/harness2/w10-tuning-bounds.json`). The registry holds a forward-only
 * version history: `apply` writes a new version with the changed values, `rollback` writes a new version equal to an
 * older one (history is never rewritten, like the coordinator migrations). A change is all-or-nothing: an unknown
 * parameter, a non-finite value, a value outside its bounds or off its step grid refuses the whole change.
 *
 * Reward weights are deliberately not registrable: they change only through experiments judged on outside measures,
 * never by a loop that is itself scored by reward (plan Appendix A).
 */

export type TuningParamBound = {
  key: string;
  /** Which component reads it (for reports). */
  component: 'ranker' | 'human';
  min: number;
  max: number;
  /** Grid step from `min`; values must land on it (within 1e-9). */
  step: number;
  default: number;
  note: string;
};

export type TuningBoundsFile = {version: string; note?: string; params: TuningParamBound[]};

export type TuningVersion = {
  version: number;
  parent: number | null;
  values: Record<string, number>;
  reason: string;
  /** Set when this version restores an older one. */
  rollbackOf?: number;
  /** Free-form tags (cycle, experiment id). */
  meta?: Record<string, string | number>;
};

export type ApplyResult =
  | {ok: true; version: TuningVersion}
  | {ok: false; refused: {key: string; value: unknown; reason: string}[]};

/** Parameter names that may never enter the registry (reward weights and anything that grades the explorer). */
export const FORBIDDEN_TUNING_KEYS = /reward|weight|pay|ledger/i;

const round = (x: number) => Math.round(x * 1e9) / 1e9;

export function validateBounds(file: unknown): TuningBoundsFile {
  const f = file as TuningBoundsFile;
  if (!f || typeof f !== 'object' || typeof f.version !== 'string' || !Array.isArray(f.params) || !f.params.length) throw Error('tuning bounds: {version, params[]} required');
  const seen = new Set<string>();
  for (const p of f.params) {
    if (!p || typeof p.key !== 'string' || !/^[a-zA-Z][a-zA-Z0-9]{1,40}$/.test(p.key)) throw Error(`tuning bounds: bad key ${JSON.stringify(p?.key)}`);
    if (FORBIDDEN_TUNING_KEYS.test(p.key)) throw Error(`tuning bounds: ${p.key} is not tunable (reward weights are judged only on outside measures)`);
    if (seen.has(p.key)) throw Error(`tuning bounds: duplicate key ${p.key}`);
    seen.add(p.key);
    if (p.component !== 'ranker' && p.component !== 'human') throw Error(`tuning bounds: ${p.key} has an unknown component`);
    for (const k of ['min', 'max', 'step', 'default'] as const) if (!Number.isFinite(p[k])) throw Error(`tuning bounds: ${p.key}.${k} must be finite`);
    if (!(p.min < p.max) || !(p.step > 0)) throw Error(`tuning bounds: ${p.key} needs min < max and step > 0`);
    if (!onGrid(p, p.default)) throw Error(`tuning bounds: ${p.key}.default ${p.default} is outside its bounds or grid`);
  }
  return f;
}

function onGrid(p: TuningParamBound, v: number): boolean {
  if (!Number.isFinite(v) || v < p.min - 1e-9 || v > p.max + 1e-9) return false;
  const k = (v - p.min) / p.step;
  return Math.abs(k - Math.round(k)) < 1e-6;
}

export class TuningRegistry {
  readonly bounds: TuningBoundsFile;
  private readonly byKey: Map<string, TuningParamBound>;
  private readonly versions: TuningVersion[];

  constructor(bounds: unknown, history?: readonly TuningVersion[]) {
    this.bounds = validateBounds(bounds);
    this.byKey = new Map(this.bounds.params.map((p) => [p.key, p]));
    if (history?.length) {
      this.versions = history.map((v) => ({...v, values: {...v.values}}));
      for (const v of this.versions) for (const [k, x] of Object.entries(v.values)) {
        const b = this.byKey.get(k);
        if (!b || !onGrid(b, x)) throw Error(`tuning registry: stored version ${v.version} has ${k}=${x} outside the current bounds`);
      }
    } else {
      this.versions = [{version: 0, parent: null, values: Object.fromEntries(this.bounds.params.map((p) => [p.key, p.default])), reason: 'bounds defaults'}];
    }
  }

  current(): TuningVersion { const v = this.versions[this.versions.length - 1]; return {...v, values: {...v.values}}; }
  get(version: number): TuningVersion | undefined { const v = this.versions.find((x) => x.version === version); return v ? {...v, values: {...v.values}} : undefined; }
  history(): TuningVersion[] { return this.versions.map((v) => ({...v, values: {...v.values}})); }
  param(key: string): TuningParamBound | undefined { return this.byKey.get(key); }

  /** Check a change without applying it. */
  check(changes: Record<string, unknown>): {key: string; value: unknown; reason: string}[] {
    const refused: {key: string; value: unknown; reason: string}[] = [];
    const entries = Object.entries(changes);
    if (!entries.length) refused.push({key: '*', value: undefined, reason: 'empty change'});
    for (const [key, value] of entries) {
      const b = this.byKey.get(key);
      if (!b) { refused.push({key, value, reason: 'unknown parameter'}); continue; }
      if (typeof value !== 'number' || !Number.isFinite(value)) { refused.push({key, value, reason: 'not a finite number'}); continue; }
      if (value < b.min - 1e-9 || value > b.max + 1e-9) { refused.push({key, value, reason: `out of bounds [${b.min}, ${b.max}]`}); continue; }
      if (!onGrid(b, value)) refused.push({key, value, reason: `off the ${b.step} grid from ${b.min}`});
    }
    return refused;
  }

  /** All-or-nothing: a new version with `changes` on top of the current values. */
  apply(changes: Record<string, number>, reason: string, meta?: Record<string, string | number>): ApplyResult {
    const refused = this.check(changes);
    if (refused.length) return {ok: false, refused};
    const cur = this.current();
    const values = {...cur.values};
    for (const [k, v] of Object.entries(changes)) values[k] = round(v);
    const version: TuningVersion = {version: cur.version + 1, parent: cur.version, values, reason: reason.slice(0, 400), ...(meta ? {meta} : {})};
    this.versions.push(version);
    return {ok: true, version: {...version, values: {...values}}};
  }

  /** A new version equal to `toVersion` (default: the current version's parent). */
  rollback(toVersion?: number, reason = 'rollback'): TuningVersion {
    const cur = this.current();
    const target = toVersion ?? cur.parent;
    const t = target === null || target === undefined ? undefined : this.versions.find((v) => v.version === target);
    if (!t) throw Error(`tuning registry: no version ${String(target)} to roll back to`);
    const version: TuningVersion = {version: cur.version + 1, parent: cur.version, values: {...t.values}, reason: reason.slice(0, 400), rollbackOf: t.version};
    this.versions.push(version);
    return {...version, values: {...version.values}};
  }

  /** Values that differ from the bounds defaults. */
  diffFromDefaults(values = this.current().values): Record<string, {default: number; value: number}> {
    const out: Record<string, {default: number; value: number}> = {};
    for (const p of this.bounds.params) if (Math.abs((values[p.key] ?? p.default) - p.default) > 1e-9) out[p.key] = {default: p.default, value: values[p.key]};
    return out;
  }

  toJSON() { return {boundsVersion: this.bounds.version, versions: this.history()}; }
  static fromJSON(bounds: unknown, json: unknown): TuningRegistry {
    const j = json as {versions?: TuningVersion[]} | null;
    return new TuningRegistry(bounds, Array.isArray(j?.versions) ? j!.versions : undefined);
  }
}

/** Signature of one proposed change (key = target value); a rejected signature is never proposed again. */
export const changeSignature = (key: string, value: number) => `${key}=${round(value)}`;
