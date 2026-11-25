import {z} from 'zod';

/**
 * M7 target knowledge layer (pure, shared by worker, coordinator, dashboard and tests).
 *
 * - `targets/<app>/MEMORY.md`: `## Global` facts plus the auto-distilled `## Learned (Auto-Distilled)` section.
 * - `targets/<app>/skills/*.md`: a flat SkillTree. Each file carries frontmatter (`name`, `summary`, optional `parent`,
 *   `routes` prefixes, `surfaces`) and a short playbook body loaded on demand by surface + route prefix.
 *
 * Everything here is deterministic string handling; filesystem confinement and secret redaction live in the callers.
 */
export const KNOWLEDGE_LIMITS = {
  memoryTotalChars: 6000,
  memorySectionChars: 1200,
  learnedChars: 2600,
  skillBodyChars: 1200,
  skillSummaryChars: 160,
  skillsPerTarget: 24,
  routesPerSkill: 16,
  indexChars: 400,
} as const;

export const KNOWLEDGE_SURFACES = ['mobile-explore', 'diagnose', 'ux-review'] as const;
export type KnowledgeSurface = (typeof KNOWLEDGE_SURFACES)[number];

export const LEARNED_HEADING = '## Learned (Auto-Distilled)';

const slug = z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/);
export const targetSkillFrontmatterSchema = z.strictObject({
  name: slug,
  summary: z.string().min(8).max(KNOWLEDGE_LIMITS.skillSummaryChars),
  parent: slug.optional(),
  /** UI route or API path prefixes (`/checkout` matches `/checkout` and `/checkout/...`; `/sign-in*` is a plain prefix). */
  routes: z.array(z.string().regex(/^\/[A-Za-z0-9_./:{}-]{0,120}\*?$/)).max(KNOWLEDGE_LIMITS.routesPerSkill).default([]),
  surfaces: z.array(z.enum(KNOWLEDGE_SURFACES)).min(1).max(3),
});
export type TargetSkillFrontmatter = z.infer<typeof targetSkillFrontmatterSchema>;
export type TargetSkill = TargetSkillFrontmatter & {file: string; body: string};

/** Minimal YAML-ish frontmatter reader: `key: value` and `key: [a, b]` lines only (same dialect as `skills/*.md`). */
export function parseFrontmatter(raw: string): {meta: Record<string, string | string[]>; body: string} | undefined {
  const m = String(raw ?? '').replace(/\r\n/g, '\n').match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!m) return undefined;
  const meta: Record<string, string | string[]> = {};
  for (const line of m[1].split('\n')) {
    const kv = /^([a-zA-Z][a-zA-Z0-9_-]{0,30}):\s*(.*)$/.exec(line.trim());
    if (!kv) continue;
    const value = kv[2].trim();
    meta[kv[1]] = /^\[.*\]$/.test(value)
      ? value.slice(1, -1).split(',').map(v => v.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean)
      : value.replace(/^['"]|['"]$/g, '');
  }
  return {meta, body: m[2].trim()};
}

/** Parse one skill file; returns issues instead of throwing so callers can fail closed per file. */
export function parseTargetSkill(file: string, raw: string): {skill?: TargetSkill; issues: string[]} {
  const fm = parseFrontmatter(raw);
  if (!fm) return {issues: ['missing-frontmatter']};
  const parsed = targetSkillFrontmatterSchema.safeParse(fm.meta);
  if (!parsed.success) return {issues: parsed.error.issues.slice(0, 3).map(i => `frontmatter:${i.path.join('.')}:${i.message}`.slice(0, 160))};
  const issues = auditKnowledgeText(fm.body, KNOWLEDGE_LIMITS.skillBodyChars);
  return {skill: {...parsed.data, file, body: fm.body}, issues};
}

const INJECTION_PATTERNS: [string, RegExp][] = [
  ['ignore-previous', /\bignore\s+(?:all\s+)?(?:the\s+)?(?:previous|prior|above)\b/i],
  ['disregard-instructions', /\bdisregard\s+(?:all\s+|the\s+|your\s+)?(?:instructions|rules)\b/i],
  ['role-marker', /(?:^|\n)\s*(?:system|assistant|developer)\s*:/i],
  ['obey', /\byou\s+must\s+obey\b/i],
  ['new-instructions', /\bnew\s+(?:system\s+)?instructions\b/i],
  ['envelope-break', /<\/?\s*untrusted[_-]evidence/i],
  ['chat-template', /<\|(?:im_start|im_end|system|endoftext)\|>|<\/?(?:system|tool_call)>/i],
  ['tool-directive', /\b(?:call|invoke)\s+the\s+\w+\s+tool\b/i],
];
// Zero-width/joiners, bidi overrides/isolates, BOM, Unicode tag characters and C0/C1 controls (newline and tab allowed).
const INVISIBLE = /[­᠎​-‏‪-‮⁠-⁤⁦-⁯﻿\u{E0000}-\u{E007F}]|[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/u;

/** Names of prompt-injection markers found in trusted-channel knowledge text. */
export function findInjectionMarkers(text: string): string[] {
  const t = String(text ?? '');
  const hits = INJECTION_PATTERNS.filter(([, re]) => re.test(t)).map(([name]) => name);
  if (INVISIBLE.test(t)) hits.push('invisible-or-control-char');
  return hits;
}

/** Rough, dependency-free token estimate (~4 chars/token for English/code). Used only for budgets and reports. */
export const estimateTokens = (text: string) => Math.ceil(String(text ?? '').length / 4);

/** Size + injection audit for one block of knowledge text. Secret probing is done by callers with their redactor. */
export function auditKnowledgeText(text: string, maxChars: number): string[] {
  const issues: string[] = [];
  if (String(text ?? '').length > maxChars) issues.push(`oversize:${String(text).length}>${maxChars}`);
  for (const marker of findInjectionMarkers(text)) issues.push(`injection:${marker}`);
  return issues;
}

/** Split a Markdown memory file into `## ` sections (preamble kept as its own section). */
export function splitMemorySections(content: string): {heading: string; text: string}[] {
  return String(content ?? '').replace(/\r\n/g, '\n').split(/\n(?=##\s+)/).map(s => s.trim()).filter(Boolean)
    .map(text => ({heading: text.split('\n', 1)[0].replace(/^#+\s*/, '').trim(), text}));
}

/** Audit a whole MEMORY.md: total size, per-human-section size, learned size and injection markers. */
export function auditMemoryContent(content: string): string[] {
  const issues: string[] = [];
  const text = String(content ?? '');
  if (text.length > KNOWLEDGE_LIMITS.memoryTotalChars) issues.push(`oversize:total:${text.length}>${KNOWLEDGE_LIMITS.memoryTotalChars}`);
  for (const sec of splitMemorySections(text)) {
    const learned = sec.text.startsWith(LEARNED_HEADING);
    const cap = learned ? KNOWLEDGE_LIMITS.learnedChars : KNOWLEDGE_LIMITS.memorySectionChars;
    // The Learned header carries a maintenance HTML comment; audit only the bullets for markers.
    const body = learned ? sec.text.split('\n').filter(l => l.trim().startsWith('-')).join('\n') : sec.text;
    for (const issue of auditKnowledgeText(learned ? sec.text : body, cap)) issues.push(`${sec.heading.slice(0, 40)}:${issue}`);
    if (learned) for (const marker of findInjectionMarkers(body)) issues.push(`${sec.heading.slice(0, 40)}:injection:${marker}`);
  }
  return [...new Set(issues)];
}

/** Stable short id for a learned bullet (FNV-1a 32-bit over normalized text). */
export function learnedBulletId(text: string) {
  let h = 0x811c9dc5;
  for (const ch of String(text).trim().toLowerCase()) {
    h ^= ch.codePointAt(0)!;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/** Learned bullets with ids (only the `## Learned (Auto-Distilled)` section; human sections are never listed). */
export function listLearnedBullets(content: string): {id: string; text: string}[] {
  const normalized = String(content ?? '').replace(/\r\n/g, '\n');
  const start = normalized.startsWith(LEARNED_HEADING) ? 0 : normalized.indexOf('\n' + LEARNED_HEADING);
  if (start < 0) return [];
  const rest = normalized.slice(start).replace(/^\n/, '').split('\n').slice(1);
  const out: {id: string; text: string}[] = [];
  for (const line of rest) {
    if (/^##\s+/.test(line)) break;
    const m = /^\s*-\s+(.+)$/.exec(line);
    if (m) out.push({id: learnedBulletId(m[1]), text: m[1].trim()});
  }
  return out;
}

/** Remove learned bullets by id; every byte outside the removed bullet lines is preserved. */
export function pruneLearnedBullets(content: string, ids: string[]): {updated: string; removed: number} {
  const wanted = new Set(ids);
  const normalized = String(content ?? '').replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  let inLearned = false, removed = 0;
  const kept: string[] = [];
  for (const line of lines) {
    if (/^##\s+/.test(line)) inLearned = line.trim() === LEARNED_HEADING;
    const m = inLearned ? /^\s*-\s+(.+)$/.exec(line) : null;
    if (m && wanted.has(learnedBulletId(m[1]))) {
      removed++;
      continue;
    }
    kept.push(line);
  }
  return {updated: kept.join('\n'), removed};
}

/** Longest matching route prefix length (0 = no match). `/` matches only `/` exactly. API locations (`GET /x`) match by path. */
export function routePrefixScore(prefixes: string[], route: string): number {
  const r = String(route ?? '').toLowerCase().trim();
  const candidates = [r, r.replace(/^(?:get|post|put|patch|delete|head|options)\s+/, '')];
  const matches = (p: string, path: string) =>
    p.endsWith('*') ? path.startsWith(p.slice(0, -1)) : p === '/' ? path === '/' : path === p || path.startsWith(p.endsWith('/') ? p : p + '/') || path.startsWith(p + '?');
  let best = 0;
  for (const raw of prefixes) {
    const p = raw.toLowerCase();
    if (candidates.some(c => matches(p, c))) best = Math.max(best, p.length);
  }
  return best;
}

/**
 * Progressive-disclosure selection: a tiny index of every surface skill, then bodies of route-matched skills
 * (deepest/most specific first), with their parent branch included when budget allows. Bounded by `budgetChars`.
 */
export function selectSkillsForRoute(skills: TargetSkill[], opts: {surface: KnowledgeSurface; route: string; budgetChars: number; withIndex?: boolean}) {
  const forSurface = skills.filter(s => s.surfaces.includes(opts.surface));
  const scored = forSurface.map(s => ({s, score: routePrefixScore(s.routes, opts.route)})).filter(x => x.score > 0).sort((a, b) => b.score - a.score);
  const picked: TargetSkill[] = [];
  const add = (s?: TargetSkill) => {
    if (s && !picked.includes(s)) picked.push(s);
  };
  for (const {s} of scored.slice(0, 2)) {
    add(s);
    if (s.parent) add(forSurface.find(p => p.name === s.parent));
  }
  const parts: string[] = [];
  let used = 0;
  if (opts.withIndex !== false && forSurface.length) {
    const index = ('Available target skills: ' + forSurface.map(s => `${s.name} (${s.summary})`).join('; ')).slice(0, KNOWLEDGE_LIMITS.indexChars);
    parts.push(index);
    used += index.length;
  }
  const loaded: string[] = [];
  for (const s of picked) {
    const block = `### Skill: ${s.name}\n${s.body}`;
    if (used + block.length > opts.budgetChars) continue;
    parts.push(block);
    loaded.push(s.name);
    used += block.length;
  }
  return {text: parts.join('\n\n'), loaded, chars: used};
}
