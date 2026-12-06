import {z} from 'zod';

/**
 * D-42 self-report: a job that ended because of TestingAgent itself (not because of the app under test) becomes an
 * issue of TestingAgent, classification `testingagent-issue`, that the lead agent on `contabo` labels and fixes.
 *
 * Pure and deterministic: the same job outcome always yields the same kind, site and fingerprint key. No user data goes
 * into the key or the title: the site is a code location or a summary template with ids, numbers, quoted text, URLs,
 * e-mail addresses and paths replaced by placeholders. The coordinator hashes the key (services/own-issues.ts).
 */
export const OWN_ISSUE_CLASSIFICATION = 'testingagent-issue' as const;

export const OWN_ISSUE_KINDS = {
  'engine-exception': 'A JavaScript fault in TestingAgent code (TypeError/ReferenceError)',
  'tool-crash': 'A runner, driver or tool could not start or died',
  'coordinator-error': 'The coordinator API rejected or did not answer a worker request',
  'host-disk-low': 'The worker host was below its free-disk floor',
  'target-unavailable': 'The chosen target environment did not answer before any check ran',
  'device-unavailable': 'The device lease failed: device gone, offline or not available',
  'lease-expired': 'The worker lost its own job lease while running',
  'worker-lost': 'The job lease expired with no result (worker crash, restart or hang)',
  'policy-blocked': 'TestingAgent refused its own planned job (policy or allowlist)',
  'model-error': 'A model, gateway or sandbox step failed',
  'evidence-upload': 'Evidence could not be uploaded to storage',
  'step-timeout': 'A TestingAgent step timed out',
  'unclassified-exception': 'An engine threw an error that is not yet classified',
  'could-not-run': 'The job ended blocked without running its checks',
} as const;
export type OwnIssueKind = keyof typeof OWN_ISSUE_KINDS;

/** The lead's queue: new → labelled → fixing → fixed (with the fixing commit). A repeat of a fixed issue reopens it. */
export const OWN_ISSUE_STATES = ['new', 'labelled', 'fixing', 'fixed'] as const;
export type OwnIssueState = (typeof OWN_ISSUE_STATES)[number];
export const OPEN_OWN_ISSUE_STATES: readonly OwnIssueState[] = ['new', 'labelled', 'fixing'];

export const ownIssueUpdateSchema = z.strictObject({
  state: z.enum(OWN_ISSUE_STATES),
  labels: z.array(z.string().regex(/^[a-z0-9][a-z0-9:._-]{0,39}$/)).max(12).optional(),
  commit: z.string().regex(/^[0-9a-f]{7,40}$/).optional(),
  note: z.string().max(1000).optional(),
}).refine(v => v.state !== 'fixed' || !!v.commit, {message: 'state fixed requires the fixing commit', path: ['commit']});
export type OwnIssueUpdate = z.infer<typeof ownIssueUpdateSchema>;

export type OwnIssueReport = {
  kind: OwnIssueKind;
  engine: string;
  /** Code location (`file.ts:function`) or a summary template: never user data. */
  site: string;
  title: string;
  /** Canonical fingerprint input; the coordinator stores its sha256. */
  key: string;
  /** The error text as reported, for the redactor in the caller. Never part of the fingerprint. */
  error: string;
};

const PLACEHOLDERS: [RegExp, string][] = [
  [/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"<>)]+/gi, '<url>'],
  [/\b[^\s@'"<>]+@[^\s@'"<>]+\.[a-z]{2,}\b/gi, '<email>'],
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<id>'],
  [/"[^"]*"|“[^”]*”|(?<=^|[\s(:=,])'[^']*'|`[^`]*`/g, '<q>'],
  [/(?:\/[\w.@:~-]+){2,}\/?/g, '<path>'],
  [/\b(?=[0-9a-f]*\d)[0-9a-f]{8,}\b/gi, '<hex>'],
  [/\d+(?:\.\d+)*/g, '<n>'],
];

/** A summary reduced to its shape: the same failure with different ids, numbers, quotes or paths gives the same text. */
export function summaryTemplate(summary: string): string {
  let out = String(summary ?? '');
  for (const [pattern, placeholder] of PLACEHOLDERS) out = out.replace(pattern, placeholder);
  return out.replace(/\s+/g, ' ').trim().slice(0, 160) || '<empty>';
}

const TIMEOUT = /\bTimeoutError\b|\btimed?[ -]?out\b|\btimeout\b/i;

type Job = {engine?: string | null};
type Result = {status?: string; summary?: unknown; details?: Record<string, any> | null; assertions?: unknown} | null | undefined;

/** Which kind of TestingAgent issue a finished job represents, or undefined when the outcome is the app's (or nobody's). */
export function ownIssueKind(status: string | undefined, result: Result): OwnIssueKind | undefined {
  const d = result?.details ?? {};
  if (status === 'interrupted') return 'worker-lost';
  if (status !== 'failed' && status !== 'blocked') return undefined; // passed, cancelled, queued, running
  if (d.cancelled === true) return undefined; // a person cancelled it
  // `failed` is a verdict about the app (or its tests): an app finding, never ours. That includes an engine exception the
  // worker could not classify (`Maestro acceptance failed` is thrown too): shared/error-class.ts keeps those `failed`.
  if (status === 'failed') return undefined;
  if (d.evidencePending === true) return 'evidence-upload';
  const summary = String(result?.summary ?? '');
  switch (d.errorClass) {
    case 'engine-exception': case 'tool-crash': case 'coordinator-error': case 'host-disk-low': return d.errorClass;
    case 'upstream-unavailable': return 'target-unavailable';
  }
  if (d.targetDown === true) return 'target-unavailable';
  if (d.localLeaseExpired === true) return 'lease-expired';
  if (d.deviceUnavailable === true || d.recoverableDevice === true || d.interrupted === true) return 'device-unavailable';
  if (d.policyBlocked === true) return 'policy-blocked';
  if (d.engineError === true) return 'model-error';
  if (TIMEOUT.test(summary)) return 'step-timeout';
  if (d.exception === true) return 'unclassified-exception';
  return 'could-not-run';
}

const SITE = /^[A-Za-z0-9_./-]{1,120}(?::[A-Za-z0-9_$.<>-]{1,80})?$/;

/** Build the self-report for a finished job, or undefined when the job did not end because of TestingAgent. */
export function ownIssueFor(job: Job, status: string | undefined, result: Result): OwnIssueReport | undefined {
  const kind = ownIssueKind(status, result);
  if (!kind) return undefined;
  const d = result?.details ?? {};
  const engine = String(job.engine ?? 'unknown').replace(/[^a-z0-9-]/gi, '').slice(0, 40) || 'unknown';
  const summary = String(result?.summary ?? (status === 'interrupted' ? 'Lease expired with no result' : ''));
  // Prefer the code location the worker attached (no line numbers, so a fix elsewhere in the file keeps the identity).
  const site = typeof d.errorSite === 'string' && SITE.test(d.errorSite)
    ? d.errorSite
    : kind === 'worker-lost' ? 'lease-reconcile' : summaryTemplate(summary);
  const title = `${engine}: ${kind} at ${site}`.slice(0, 240);
  return {kind, engine, site, title, key: ['own-v1', kind, engine, site].join('\u001f'), error: summary.slice(0, 1000)};
}
