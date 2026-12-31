import {z} from 'zod';

/**
 * A4 model-engine contracts. Model output is untrusted: everything here is bounded, enum-heavy and verified by
 * deterministic code before it is stored (see packages/worker/src/engines/diagnose and engines/ux-review).
 */

export const DIAGNOSIS_VERDICTS = ['root-cause', 'likely-cause', 'not-a-bug', 'inconclusive'] as const;
export const citationSchema = z.object({
  repo: z.string().regex(/^[a-z0-9][a-z0-9-]{0,60}$/),
  file: z.string().min(1).max(300),
  line: z.number().int().min(1).max(1_000_000),
  quote: z.string().min(1).max(240),
  role: z.enum(['cause', 'context']).default('cause'),
});
export type Citation = z.infer<typeof citationSchema>;

/** What the model submits (validated, then grounded). */
export const diagnosisSubmissionSchema = z.object({
  verdict: z.enum(DIAGNOSIS_VERDICTS),
  confidence: z.enum(['high', 'medium', 'low']),
  summary: z.string().min(1).max(600),
  rootCause: z.string().max(1500).default(''),
  citations: z.array(citationSchema).max(8).default([]),
  logQuotes: z.array(z.string().min(1).max(300)).max(5).default([]),
  suggestedFix: z.string().max(1000).default(''),
  invariant: z.string().max(64).optional(),
});
export type DiagnosisSubmission = z.infer<typeof diagnosisSubmissionSchema>;

/** What the worker reports per incident after grounding; the coordinator stores it in incident_diagnoses. */
export const groundedDiagnosisSchema = z.object({
  incidentId: z.uuid(),
  status: z.enum(['grounded', 'ungrounded', 'inconclusive', 'model-unavailable', 'error']),
  verdict: z.enum(DIAGNOSIS_VERDICTS),
  confidence: z.enum(['high', 'medium', 'low']).optional(),
  summary: z.string().max(600),
  rootCause: z.string().max(1500).default(''),
  suggestedFix: z.string().max(1000).default(''),
  citations: z.array(citationSchema.extend({verified: z.literal(true)})).max(8).default([]),
  rejectedCitations: z.array(z.object({repo: z.string().max(80), file: z.string().max(300), line: z.number(), reason: z.string().max(120)})).max(16).default([]),
  logQuotes: z.array(z.string().max(300)).max(5).default([]),
  invariant: z.string().max(64).optional(),
  model: z.string().max(120).optional(),
  toolCalls: z.number().int().min(0).max(100).default(0),
  turns: z.number().int().min(0).max(50).default(0),
  correlatedLogLines: z.number().int().min(0).default(0),
  error: z.string().max(300).optional(),
});
export type GroundedDiagnosis = z.infer<typeof groundedDiagnosisSchema>;

/** "Fix broken UX, don't redesign": the only classes a vision review may report. */
export const UX_DEFECT_CLASSES = [
  'overlap',
  'clipped-content',
  'distorted-media',
  'unreadable-text',
  'raw-error-shown',
  'blank-or-broken-screen',
  'missing-affordance',
  'offscreen-control',
  'stuck-loading-or-empty',
  'broken-media-or-placeholder',
  'unclear-action',
] as const;
export type UxDefectClass = (typeof UX_DEFECT_CLASSES)[number];
export const UX_RUBRIC_VERSION = 4;
export const uxBoxSchema = z.object({x: z.number().int().min(0).max(1000), y: z.number().int().min(0).max(1000), w: z.number().int().min(1).max(1000), h: z.number().int().min(1).max(1000)});
export type UxBox = z.infer<typeof uxBoxSchema>;
export const uxFindingSchema = z.object({
  defectClass: z.enum(UX_DEFECT_CLASSES),
  severity: z.enum(['P1', 'P2', 'P3']),
  box: uxBoxSchema,
  observed: z.string().min(1).max(300),
  whyBroken: z.string().min(1).max(300),
  confidence: z.enum(['high', 'medium', 'low']),
});
export type UxFinding = z.infer<typeof uxFindingSchema>;

/** Deterministic signature cell (3×3 grid of the box centre): stable across runs, free of model prose. */
export function uxCell(box: UxBox) {
  const cx = Math.min(999, box.x + box.w / 2), cy = Math.min(999, box.y + box.h / 2);
  return `r${Math.floor(cy / 334)}c${Math.floor(cx / 334)}`;
}
