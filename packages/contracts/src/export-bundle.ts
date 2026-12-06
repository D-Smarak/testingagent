/**
 * D-42 export and share bundles (pure; no I/O). Shared by the coordinator (which builds and serves bundles) and the
 * dashboard (which previews selections and shows the same limits).
 *
 * A bundle is a folder per finding or run: `summary.md`, a JSON record, the screenshots, the trace/steps and a short
 * excerpt of the logs TestingAgent already stored. Every text that goes into a bundle passes `exportRedact`
 * (credentials, tokens, IPs, tailnet host names, emails, phone numbers); JSON passes `exportRedactDeep`, which also drops
 * secret-bearing keys. Screenshots cannot be redacted: a Class 1 bundle says so on its first line, and shares stay on
 * this host (CONTRACTS.md §5, §6).
 */
import {z} from 'zod';

/** Size limits. A bundle is meant to be read by a coding agent, not to archive a run. */
export const EXPORT_LIMITS = {
  /** Items in one batch export or one share. */
  maxItems: 200,
  /** Screenshots per finding (the primary one first) and per run. */
  findingShots: 6,
  runShots: 30,
  /** A single screenshot larger than this is listed but not copied. */
  maxShotBytes: 4 * 1024 ** 2,
  /** Trace/step JSON files are read up to this size, then redacted. */
  maxTraceBytes: 2 * 1024 ** 2,
  /** Log files are read up to this size; the excerpt kept from them is at most `logExcerptBytes`. */
  maxLogReadBytes: 2 * 1024 ** 2,
  logExcerptBytes: 48 * 1024,
  /** Binary budget (screenshots) for one item and for a whole archive. Past it, files are listed as omitted. */
  itemBytes: 48 * 1024 ** 2,
  archiveBytes: 256 * 1024 ** 2,
  /** Job steps (job_events) per run. */
  maxSteps: 500,
} as const;

/** Share links: required expiry, at most 7 days. */
export const SHARE_MAX_HOURS = 168;
export const SHARE_DEFAULT_HOURS = 24;

const iso = z.iso.datetime({offset: true});
export const exportFilterSchema = z.object({
  project: z.string().min(1).max(120).optional(),
  jobId: z.uuid().optional(),
  classification: z.string().min(1).max(60).optional(),
  severity: z.array(z.enum(['P0', 'P1', 'P2', 'P3'])).max(4).optional(),
  status: z.array(z.string().min(1).max(40)).max(10).optional(),
  dataClass: z.union([z.literal(0), z.literal(1)]).optional(),
  since: iso.optional(),
  until: iso.optional(),
}).strict();
export type ExportFilter = z.infer<typeof exportFilterSchema>;

export const exportSelectionSchema = z.object({
  incidentIds: z.array(z.uuid()).max(EXPORT_LIMITS.maxItems).default([]),
  jobIds: z.array(z.uuid()).max(EXPORT_LIMITS.maxItems).default([]),
  filter: exportFilterSchema.optional(),
  includeScreenshots: z.boolean().default(true),
  includeLogs: z.boolean().default(true),
  label: z.string().max(80).optional(),
}).strict().refine(s => s.incidentIds.length + s.jobIds.length > 0 || s.filter, {message: 'Select findings or runs, or give a filter'});
export type ExportSelection = z.infer<typeof exportSelectionSchema>;

export const shareCreateSchema = z.object({
  selection: z.object({
    incidentIds: z.array(z.uuid()).max(EXPORT_LIMITS.maxItems).default([]),
    jobIds: z.array(z.uuid()).max(EXPORT_LIMITS.maxItems).default([]),
    filter: exportFilterSchema.optional(),
    includeScreenshots: z.boolean().default(true),
    includeLogs: z.boolean().default(true),
  }).strict().default({incidentIds: [], jobIds: [], includeScreenshots: true, includeLogs: true}),
  label: z.string().min(1).max(80).default('T3 Code'),
  expiresInHours: z.number().int().min(1).max(SHARE_MAX_HOURS).default(SHARE_DEFAULT_HOURS),
  /** Also lets the holder read docs/fleet/handoffs/. */
  handoffs: z.boolean().default(false),
  /** Write the link (not the bundle) into the shared folder, so T3 Code finds it without copy-paste. */
  writeToSharedFolder: z.boolean().default(false),
}).strict().refine(s => s.handoffs || s.selection.incidentIds.length + s.selection.jobIds.length > 0 || s.selection.filter, {
  message: 'A share needs findings, runs, a filter, or handoffs',
});
export type ShareCreate = z.infer<typeof shareCreateSchema>;

/** What a share token may read. Frozen at creation: a filter is resolved to ids then, never re-run later. */
export type ShareScope = {incidentIds: string[]; jobIds: string[]; handoffs: boolean; includeScreenshots: boolean; includeLogs: boolean};

/* ---------- redaction ---------- */

const RULES: [RegExp, string | ((m: string, ...a: any[]) => string)][] = [
  // Credentials and tokens (the coordinator's `redact` set plus TestingAgent's own token prefixes).
  [/\b(?:tad|tas|taw)_[A-Za-z0-9]{16,}/g, '[REDACTED-TOKEN]'],
  [/\bsk-(?:or-v1-)?[a-zA-Z0-9_-]{12,}\b/g, '[REDACTED-KEY]'],
  [/\bxpl_[A-Za-z0-9._-]{12,}/g, '[REDACTED-KEY]'],
  [/\bAIza[0-9A-Za-z_-]{30,}/g, '[REDACTED-KEY]'],
  [/\bAQ\.[0-9A-Za-z_-]{30,}/g, '[REDACTED-KEY]'],
  [/\b(?:ghp|gho|ghs|ghu|github_pat|xox[abprs]|AKIA|ASIA)[-_A-Za-z0-9]{12,}\b/g, '[REDACTED-KEY]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g, '[REDACTED-JWT]'],
  [/((?:Bearer|Token|Basic)\s+)[A-Za-z0-9._~+/=-]{6,}/gi, '$1[REDACTED]'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED-PRIVATE-KEY]'],
  // key=value / "key": "value" for secret-ish keys
  [/((?<![A-Za-z0-9_])["']?(?:password|passwd|pwd|secret|token|access[_-]?token|refresh[_-]?token|api[_-]?key|apikey|authorization|cookie|set-cookie|session[_-]?id|otp|client[_-]?secret)["']?\s*[:=]\s*["']?)([^\s"',;&}]{3,})/gi, '$1[REDACTED]'],
  // URL userinfo: scheme://user:pass@host
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s@]+@/gi, '$1[REDACTED]@'],
  // Hosts: IPv4, IPv6, tailnet names. Loopback stays readable (it carries no host identity).
  [/\b(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}\b/g, (m: string) => (m.startsWith('127.') || m === '0.0.0.0' ? m : '[IP]')],
  // IPv6: colon groups with a hex letter or a `::`. Clock times (12:30:45) and `::1` stay.
  [/(?<![\w:])[0-9a-f]{0,4}(?::[0-9a-f]{0,4}){2,7}(?![\w:])/gi, (m: string) => (m === '::1' || (/^[\d:]+$/.test(m) && !m.includes('::')) ? m : '[IP]')],
  [/\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.ts\.net\b/gi, '[tailnet-host]'],
  // People
  [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[email]'],
  [/(?<![\w./:-])\+?\d[\d -]{8,14}\d(?![\w/:-])/g, (m: string) => (/^\d{4}-\d{2}-\d{2}/.test(m) || /^1[5-9]\d{8}(?:\d{3})?$/.test(m) ? m : '[phone]')],
];

/** Redact one text for an export or a share. Idempotent. */
export function exportRedact(text: unknown): string {
  let s = String(text ?? '');
  for (const [re, to] of RULES) s = s.replace(re, to as any);
  return s;
}

/** Keys whose values never leave TestingAgent, at any depth (superset of the developer-token view). */
export const EXPORT_STRIPPED_KEYS = /^(fence|token|token_hash|tokenHash|adminToken|secret|secrets|value|password|apiKey|api_key|bao_path|baoPath|credentials|modelAccess|modelRoles|class1Subscription|object_key|objectKey|headers|cookies|cookie|authorization|env|environment_config|policy_snapshot|worker_id|workerId)$/i;
/** Hash-valued keys that stay as they are (a 64-hex digest is not a secret). */
const HASH_KEYS = /^(sha256|fingerprint|signature|digest)$/i;

/** Deep copy with stripped keys removed and every string redacted. */
export function exportRedactDeep<T>(value: T, depth = 0): T {
  if (depth > 40) return '[TRUNCATED]' as T;
  if (typeof value === 'string') return exportRedact(value) as T;
  if (Array.isArray(value)) return value.map(v => exportRedactDeep(v, depth + 1)) as T;
  if (value instanceof Date) return value.toISOString() as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .filter(([k]) => !EXPORT_STRIPPED_KEYS.test(k))
      .map(([k, v]) => [k, HASH_KEYS.test(k) && typeof v === 'string' && /^[0-9a-f]{16,128}$/i.test(v) ? v : exportRedactDeep(v, depth + 1)])) as T;
  }
  return value;
}

/* ---------- names and excerpts ---------- */

/** A file or folder name safe in a tar archive and on disk: ASCII, no separators, no dot-dot, bounded. */
export function safeName(value: unknown, max = 60): string {
  const s = String(value ?? '').normalize('NFKD').replace(/[^\w.-]+/g, '-').replace(/\.{2,}/g, '.').replace(/^[-.]+|[-.]+$/g, '').slice(0, max);
  return s || 'item';
}

const INTERESTING = /\b(error|exception|fatal|panic|crash|traceback|failed|failure|denied|refused|timeout|timed out|unauthori[sz]ed|forbidden|5\d\d)\b|^\s*[EF]\/|\s[EF]\s/i;

/**
 * A short excerpt of a log: the interesting lines with one line of context, else the tail. Redacted, at most
 * `maxBytes`. Returns '' for an empty log.
 */
export function logExcerpt(text: string, maxBytes: number = EXPORT_LIMITS.logExcerptBytes): string {
  const lines = String(text ?? '').split(/\r?\n/);
  if (!lines.some(l => l.trim())) return '';
  const keep = new Set<number>();
  lines.forEach((l, i) => { if (INTERESTING.test(l)) for (let j = Math.max(0, i - 1); j <= Math.min(lines.length - 1, i + 1); j++) keep.add(j); });
  let out: string[];
  if (keep.size) {
    out = [];
    let last = -2;
    for (const i of [...keep].sort((a, b) => a - b)) {
      if (i !== last + 1 && out.length) out.push('…');
      out.push(lines[i]);
      last = i;
    }
  } else out = lines.slice(-400);
  let s = exportRedact(out.join('\n'));
  const bytes = new TextEncoder().encode(s);
  if (bytes.length > maxBytes) s = '… (excerpt cut to the last ' + Math.round(maxBytes / 1024) + ' KB)\n' + new TextDecoder().decode(bytes.subarray(-maxBytes)).replace(/^[^\n]*\n/, '');
  return s;
}

/* ---------- Markdown ---------- */

export type BundleFile = {path: string; kind: 'summary' | 'json' | 'screenshot' | 'trace' | 'log' | 'steps'; bytes: number};
export type OmittedFile = {name: string; reason: string};

export type FindingSummary = {
  id: string; title: string; severity?: string | null; status?: string | null; surface?: string | null; location?: string | null;
  deviceProfile?: string | null; defectClass?: string | null; classification?: string | null; occurrences?: number | null;
  firstSeen?: string | null; lastSeen?: string | null; project?: string | null; dataClass: 0 | 1;
  sourceJob?: {id: string; engine?: string | null; status?: string | null; summary?: string | null} | null;
  diagnosis?: {status?: string; confidence?: string | number | null; summary?: string; rootCause?: string; suggestedFix?: string; citations?: {repo?: string; file: string; line: number | string}[]; logQuotes?: string[]} | null;
  steps?: string[];
};

export type RunSummary = {
  id: string; engine?: string | null; status?: string | null; project?: string | null; device?: string | null; lane?: string | null;
  dataClass: 0 | 1; createdAt?: string | null; updatedAt?: string | null; summary?: string | null;
  incidents: {id: string; title: string; severity?: string | null; location?: string | null}[];
  failedChecks: string[];
};

const classBanner = (c: 0 | 1) => c === 1
  ? '> **Class 1 (staging/live data).** Screenshots and logs may show real people. This bundle stays on this host: never commit it, never put it in a PR, a handoff, a public link or a hosted model other than those CONTRACTS.md §6 allows.'
  : '> Class 0 (synthetic data from a local or qa-clone run).';

function filesSection(files: BundleFile[], omitted: OmittedFile[]): string[] {
  const out = ['## Files in this folder', ''];
  for (const f of files) out.push(`- \`${f.path}\` (${f.kind}, ${f.bytes} bytes)`);
  if (omitted.length) {
    out.push('', '### Not included');
    for (const o of omitted) out.push(`- \`${exportRedact(o.name)}\`: ${o.reason}`);
  }
  return out;
}

/** summary.md for one finding. All text redacted. */
export function findingMarkdown(f: FindingSummary, files: BundleFile[], omitted: OmittedFile[]): string {
  const r = exportRedact;
  const lines = [`# [${f.severity ?? 'P?'}] ${r(f.title)}`, '', classBanner(f.dataClass), '', '## Facts', ''];
  const fact = (k: string, v: unknown) => { if (v !== undefined && v !== null && v !== '') lines.push(`- **${k}:** ${r(v)}`); };
  fact('Finding id', f.id); fact('Project', f.project); fact('Status', f.status); fact('Surface', f.surface); fact('Screen / endpoint', f.location);
  fact('Device profile', f.deviceProfile); fact('Defect class', f.defectClass); fact('Classification', f.classification);
  fact('Seen', f.occurrences ? `${f.occurrences} time(s)` : undefined); fact('First seen', f.firstSeen); fact('Last seen', f.lastSeen);
  if (f.sourceJob) fact('Evidence run', `${f.sourceJob.id} (${f.sourceJob.engine ?? '?'}, ${f.sourceJob.status ?? '?'})`);
  if (f.sourceJob?.summary) lines.push('', '## Run summary', '', r(f.sourceJob.summary));
  const d = f.diagnosis;
  if (d && (d.summary || d.rootCause)) {
    lines.push('', `## Diagnosis (${r(d.status ?? 'recorded')}${d.confidence != null ? `, confidence ${r(d.confidence)}` : ''})`, '');
    if (d.summary) lines.push(r(d.summary));
    if (d.rootCause) lines.push('', '**Root cause:** ' + r(d.rootCause));
    if (d.suggestedFix) lines.push('', '**Suggested fix:** ' + r(d.suggestedFix));
    if (d.citations?.length) { lines.push('', '**Code:**'); for (const c of d.citations.slice(0, 20)) lines.push(`- \`${r(`${c.repo ? c.repo + '/' : ''}${c.file}:${c.line}`)}\``); }
    if (d.logQuotes?.length) { lines.push('', '**Log lines:**'); for (const q of d.logQuotes.slice(0, 10)) lines.push('- `' + r(q).replace(/`/g, "'") + '`'); }
  }
  if (f.steps?.length) { lines.push('', '## Steps to reproduce', ''); f.steps.forEach((s, i) => lines.push(`${i + 1}. ${r(s)}`)); }
  lines.push('', ...filesSection(files, omitted), '', '## How to verify a fix', '',
    '1. Reproduce on `qa-clone` or the local stack first (`testingagent reproduce <run-id> --wait` or the developer MCP tool `ta_reproduce_incident`).',
    '2. Fix the root cause without weakening tests or business-rule checks.',
    '3. Re-run the check (`ta_verify_change`) and confirm the finding closes.');
  return lines.join('\n') + '\n';
}

/** summary.md for one run. All text redacted. */
export function runMarkdown(run: RunSummary, files: BundleFile[], omitted: OmittedFile[]): string {
  const r = exportRedact;
  const lines = [`# Test run ${run.id.slice(0, 8)} (${r(run.engine ?? 'unknown')}, ${r(run.status ?? 'unknown')})`, '', classBanner(run.dataClass), '', '## Facts', ''];
  const fact = (k: string, v: unknown) => { if (v !== undefined && v !== null && v !== '') lines.push(`- **${k}:** ${r(v)}`); };
  fact('Run id', run.id); fact('Project', run.project); fact('Engine', run.engine); fact('Status', run.status); fact('Device', run.device); fact('Lane', run.lane);
  fact('Started', run.createdAt); fact('Last update', run.updatedAt);
  if (run.summary) lines.push('', '## Summary', '', r(run.summary));
  lines.push('', `## Findings from this run (${run.incidents.length})`, '');
  if (run.incidents.length) for (const i of run.incidents.slice(0, 50)) lines.push(`- [${i.severity ?? 'P?'}] ${r(i.title)}${i.location ? ` (\`${r(i.location)}\`)` : ''}, id \`${i.id}\``);
  else lines.push('None recorded.');
  if (run.failedChecks.length) { lines.push('', `## Failed checks (${run.failedChecks.length})`, ''); for (const c of run.failedChecks.slice(0, 50)) lines.push('- ' + r(c)); }
  lines.push('', ...filesSection(files, omitted));
  return lines.join('\n') + '\n';
}

export type IndexItem = {kind: 'finding' | 'run'; id: string; title: string; severity?: string | null; dataClass: 0 | 1; folder: string; files: number; omitted: number};

/** INDEX.md of a batch archive or a shared-folder drop. */
export function indexMarkdown(meta: {label?: string; generatedAt: string; filter?: ExportFilter; items: IndexItem[]; truncated?: number}): string {
  const r = exportRedact;
  const class1 = meta.items.some(i => i.dataClass === 1);
  const lines = [`# TestingAgent export${meta.label ? `: ${r(meta.label)}` : ''}`, '', `Generated ${meta.generatedAt}. ${meta.items.length} item(s).`, '', classBanner(class1 ? 1 : 0), ''];
  if (meta.filter && Object.keys(meta.filter).length) lines.push('Filter: `' + r(JSON.stringify(meta.filter)) + '`', '');
  if (meta.truncated) lines.push(`Only the first ${meta.items.length} items are included; ${meta.truncated} more matched. Narrow the filter to see them.`, '');
  const findings = meta.items.filter(i => i.kind === 'finding'), runs = meta.items.filter(i => i.kind === 'run');
  if (findings.length) {
    lines.push(`## Findings (${findings.length})`, '', '| Severity | Finding | Class | Folder |', '|---|---|---|---|');
    for (const i of findings) lines.push(`| ${i.severity ?? '—'} | ${r(i.title).replace(/\|/g, '\\|')} | ${i.dataClass} | [${i.folder}](${i.folder}/summary.md) |`);
    lines.push('');
  }
  if (runs.length) {
    lines.push(`## Runs (${runs.length})`, '', '| Run | Class | Folder |', '|---|---|---|');
    for (const i of runs) lines.push(`| ${r(i.title).replace(/\|/g, '\\|')} | ${i.dataClass} | [${i.folder}](${i.folder}/summary.md) |`);
    lines.push('');
  }
  lines.push('Each folder holds `summary.md` (start here), a JSON record, `screenshots/`, `trace/` and `logs/` (excerpts, redacted).');
  return lines.join('\n') + '\n';
}

/** Share status at `now`. */
export function shareStatus(row: {expires_at: string | Date; revoked_at?: string | Date | null}, now = Date.now()): 'active' | 'expired' | 'revoked' {
  if (row.revoked_at) return 'revoked';
  return new Date(row.expires_at).getTime() > now ? 'active' : 'expired';
}

/** Whether a share's frozen scope covers one item. Unknown kinds are denied. */
export function scopeAllows(scope: ShareScope, kind: 'incident' | 'job' | 'handoffs', id?: string): boolean {
  if (kind === 'handoffs') return scope.handoffs === true;
  if (!id) return false;
  if (kind === 'incident') return scope.incidentIds.includes(id);
  if (kind === 'job') return scope.jobIds.includes(id);
  return false;
}
