/**
 * W10 X4.2 — shared shapes for the twelve check families (Appendix D).
 *
 * Every detector here is pure and deterministic: it sees independent observations (screen labels, driver results,
 * API facts, screenshots, logs, journey outcomes), never the explorer's own state, and never calls a model.
 * A family exposes one batch detector (`analyze`) over its own input and, where the explorer's per-step stream
 * carries enough, a streaming `ExploreCheck` adapter (`createCheck`) that feeds the same detector.
 */
import {normalizeClusterMessage, routeShape} from '../../../../../contracts/src/finding-rank.ts';
import type {CheckFinding, DriverActResult, DriverObservation, ExploreCheck} from '../explore-driver.ts';

export type Severity = CheckFinding['severity'];

/** One API response the screen depends on, reduced to facts (never headers or bodies). */
export type ApiFact = {
  method: string;
  pathShape: string;
  status: number;
  ms?: number;
  /** Number of items in the response's list, when the response is a list (or wraps one). */
  itemCount?: number;
  /** Server-side total when the list is paginated (`total`, `count`, `meta.total`). */
  total?: number;
  atMs?: number;
  /** Network-level failure (no HTTP status: offline, DNS, reset). `status` is then 0. */
  networkError?: boolean;
};

/**
 * Drivers that can attribute API facts to a step add them here. Compatible with `DriverActResult` (all optional),
 * so the seam file does not change: a check reads `(result as FactfulActResult).apiFacts`.
 */
export type FactfulActResult = DriverActResult & {apiFacts?: ApiFact[]};

export interface CheckFamily<I> {
  /** Appendix D row number (1..12). */
  readonly n: number;
  /** Family id, used as `CheckFinding.family` and as the cluster family. */
  readonly family: string;
  readonly title: string;
  /** Pure batch detector over the family's own input. */
  analyze(input: I): CheckFinding[];
  /** Streaming adapter for the `CheckRegistry`. Fresh per run; holds only the check's own memory. */
  createCheck(): ExploreCheck;
}

const MAX_MESSAGE = 300;

/** Build a finding with a stable signature: `family/kind@route-shape:normalised detail`. */
export function finding(family: string, kind: string, severity: Severity, message: string, route: string | null, step: number, detail = ''): CheckFinding {
  const shaped = routeShape(route);
  const sigDetail = detail ? `:${normalizeClusterMessage(detail).slice(0, 120)}` : '';
  return {family, signature: `${family}/${kind}@${shaped}${sigDetail}`, severity, message: message.slice(0, MAX_MESSAGE), route, step};
}

/** Keep the first finding per signature (a check must not spam the same defect every step). */
export function dedupe(findings: CheckFinding[]): CheckFinding[] {
  const seen = new Set<string>();
  return findings.filter(f => (seen.has(f.signature) ? false : (seen.add(f.signature), true)));
}

/** ASCII digits for Devanagari digits (०..९). */
export const asciiDigits = (s: string): string => s.replace(/[०-९]/g, ch => String(ch.charCodeAt(0) - 0x0966));

export const lower = (labels: readonly string[]) => labels.map(l => l.trim().toLowerCase()).filter(Boolean);

/** An ExploreCheck with no hooks: the family is batch-only (its input is not a per-step observation). */
export function batchOnlyCheck(family: string): ExploreCheck {
  return {family};
}

export type ScreenSnapshot = Pick<DriverObservation, 'route' | 'stateId' | 'labels'> & {atMs?: number; step?: number; values?: Record<string, string>};
