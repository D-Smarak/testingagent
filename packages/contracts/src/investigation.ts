import {z} from 'zod';

const slug = z.string().regex(/^[a-z0-9][a-z0-9-]{0,60}$/);
const note = z.string().trim().min(1).max(600);
const sourcePath = z.string().max(240).regex(/^(?!\/)[A-Za-z0-9_./ -]+$/)
  .refine(p => !p.split('/').includes('..'), 'Expected a repository-relative path');
const targetPath = z.string().max(300).regex(/^\/(?!\/)[A-Za-z0-9_./?=&%-]*$/)
  .refine(p => !p.split('?')[0].split('/').some(segment => segment === '.' || segment === '..' || segment.includes('%')),
    'Expected a literal origin-relative path');
const sourceRead = z.strictObject({
  id: slug, kind: z.literal('source-read'), repo: slug, file: sourcePath, from: z.number().int().positive(),
  to: z.number().int().positive(),
}).refine(p => p.to >= p.from && p.to - p.from < 60, 'Read at most 60 source lines');
const offlineCase = z.discriminatedUnion('kind', [
  z.strictObject({kind: z.literal('basis-points'), name: slug, baseMinor: z.number().int().min(0).max(1e9),
    basisPoints: z.number().int().min(0).max(10000), expectedMinor: z.number().int().min(0).max(1e9)}),
  z.strictObject({kind: z.literal('monotonic-status'), name: slug, order: z.array(slug).min(2).max(12),
    observed: z.array(slug).min(2).max(30), expectedRegressions: z.number().int().min(0).max(29)}),
]);

export const investigationProbeSchema = z.discriminatedUnion('kind', [
  sourceRead,
  z.strictObject({id: slug, kind: z.literal('source-search'), repo: slug.optional(), query: z.string().trim().min(3).max(100)}),
  z.strictObject({id: slug, kind: z.literal('http'), path: targetPath, method: z.enum(['GET', 'HEAD']),
    samples: z.number().int().min(1).max(10), role: z.enum(['userA', 'userB']).optional(),
    expectedStatuses: z.array(z.number().int().min(100).max(599)).min(1).max(8).optional(),
    arrayAt: z.string().max(80).regex(/^[A-Za-z_][A-Za-z0-9_.]*$/).optional(),
    media: z.strictObject({
      field: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,50}$/),
      pathPrefixes: z.array(targetPath.refine(p => p.endsWith('/') && !p.includes('?') && p !== '/')).min(1).max(5),
    }).optional()}),
  z.strictObject({id: slug, kind: z.literal('websocket'), path: targetPath, holdMs: z.number().int().min(100).max(65000),
    roles: z.tuple([z.literal('userA'), z.literal('userB')]).optional()}),
  z.strictObject({id: slug, kind: z.literal('websocket-history'), scenario: slug,
    maxAgeMinutes: z.number().int().min(1).max(1440).default(120)}),
  z.strictObject({id: slug, kind: z.literal('web-performance'), route: targetPath, viewport: slug}),
  z.strictObject({id: slug, kind: z.literal('android-profile'), profile: slug.optional(), maxAgeMinutes: z.number().int().min(1).max(1440).default(60)}),
  z.strictObject({id: slug, kind: z.literal('history'), surface: z.enum(['web', 'api', 'websocket', 'flutter', 'android']).optional()}),
  z.strictObject({id: slug, kind: z.literal('offline'), cases: z.array(offlineCase).min(1).max(20)}),
]);
export type InvestigationProbe = z.infer<typeof investigationProbeSchema>;

export const investigationRecipeSchema = z.strictObject({
  id: slug, question: note, match: z.array(z.array(z.string().trim().min(2).max(40)).min(1).max(6)).max(10),
  probes: z.array(investigationProbeSchema).min(1).max(12),
  boundaries: z.array(note).max(8).default([]),
  references: z.array(z.strictObject({label: note, url: z.url({protocol: /^https$/}), scope: note})).max(8).default([]),
}).refine(r => new Set(r.probes.map(p => p.id)).size === r.probes.length, 'Probe ids must be unique');

export const investigationInputSchema = z.strictObject({
  question: note, recipe: slug.optional(), deterministicOnly: z.boolean().default(false),
});
export type InvestigationRecipe = z.infer<typeof investigationRecipeSchema>;
export type InvestigationInput = z.infer<typeof investigationInputSchema>;

export function investigationPlan(recipes: InvestigationRecipe[], input: InvestigationInput): InvestigationRecipe | undefined {
  const normalize = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const question = normalize(input.question);
  const exact = recipes.find(r => input.recipe ? r.id === input.recipe : normalize(r.question) === question);
  if (exact || input.recipe) return exact;
  const padded = ' ' + question + ' ';
  const matched = recipes.filter(r => r.match.some(group => group.every(term => padded.includes(' ' + normalize(term) + ' '))));
  return matched.length === 1 ? matched[0] : undefined;
}

const observationId = z.string().regex(/^[a-z0-9][a-z0-9.-]{0,110}$/);
const text = z.string().trim().min(1).max(500);
export const investigationObservationSchema = z.discriminatedUnion('kind', [
  z.strictObject({id: observationId, kind: z.literal('metric'), label: text, value: z.number(), unit: z.enum(['ms', 'bytes', 'count', 'status', 'minor-units', 'KiB', 'percent'])}),
  z.strictObject({id: observationId, kind: z.literal('source'), repo: slug, file: sourcePath, line: z.number().int().positive(), quote: text}),
  z.strictObject({id: observationId, kind: z.literal('log'), quote: text}),
]);
export type InvestigationObservation = z.infer<typeof investigationObservationSchema>;

/** The model can cite measured observations and offer interpretation. It cannot supply a replacement measurement. */
export const investigationSubmissionSchema = z.strictObject({
  verdict: z.enum(['answered', 'partial', 'inconclusive']),
  claims: z.array(z.strictObject({
    observationIds: z.array(observationId).min(1).max(8),
    interpretation: text, verification: text, proposal: text.optional(),
    confidence: z.enum(['low', 'medium', 'high']),
  })).max(8),
});
export type InvestigationSubmission = z.infer<typeof investigationSubmissionSchema>;

export const investigationReportSchema = z.strictObject({
  question: note, recipe: slug, status: z.enum(['answered', 'partial', 'inconclusive', 'blocked']),
  model: z.string().max(150).optional(), synthesisReason: text.optional(),
  probes: z.array(z.strictObject({id: slug, kind: slug, status: z.enum(['measured', 'blocked']), reason: text.optional()})).max(12),
  observations: z.array(investigationObservationSchema).max(240),
  claims: investigationSubmissionSchema.shape.claims,
  rejectedClaims: z.number().int().min(0).max(8),
  boundaries: investigationRecipeSchema.shape.boundaries,
  references: investigationRecipeSchema.shape.references,
});
export type InvestigationReport = z.infer<typeof investigationReportSchema>;
