import {z} from 'zod';
import {findingFeatureSchema} from './feature-inventory.ts';

export const surfaceSchema = z.enum(['web', 'api', 'websocket', 'flutter', 'android', 'security', 'infra']);
export const severitySchema = z.enum(['P0', 'P1', 'P2', 'P3']);
export const probeSchema = z.object({
  surface: surfaceSchema,
  /** Route template, screen id or `METHOD /path/{param}`. */
  location: z.string().min(1).max(300),
  deviceProfile: z.string().min(1).max(80).default('any'),
  defectClass: z.string().regex(/^[a-z0-9][a-z0-9-]{0,60}$/),
});
export type Probe = z.infer<typeof probeSchema>;

export const assertionSchema = z.object({
  probe: probeSchema,
  status: z.enum(['passed', 'failed', 'blocked', 'skipped']),
  signature: z.string().max(2000).optional(),
  severity: severitySchema.optional(),
  title: z.string().max(240).optional(),
  expected: z.json().optional(),
  actual: z.json().optional(),
  evidenceRefs: z.array(z.string().max(180)).max(50).optional(),
  /** W11 Y4.1: when the run saw the failure (UTC ISO); joins the finding to server log lines by time. */
  observedAt: z.iso.datetime().optional(),
  /** D-43: the product feature the finding belongs to and its expected behaviour (from the feature catalogue). */
  feature: findingFeatureSchema.optional(),
});
export type Assertion = z.infer<typeof assertionSchema>;

/**
 * Strip volatile parts so the same defect deduplicates across runs. Short integers are kept on purpose:
 * HTTP status codes (500 vs 404) distinguish different defects.
 */
export function normalizeSignature(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<uuid>')
    .replace(/\b\d{4}-\d{2}-\d{2}[t ][\d:.]+z?\b/g, '<time>')
    .replace(/\b[0-9a-f]{16,}\b/g, '<hex>')
    .replace(/overflowed by [\d.]+ pixels/g, 'overflowed by <n> pixels')
    .replace(/\/\d+(?=[/?#\s]|$)/g, '/<id>')
    .replace(/\b\d+\.\d+\b/g, '<n>')
    .replace(/\b\d{5,}\b/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}
