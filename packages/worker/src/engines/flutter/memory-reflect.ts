import fs from 'node:fs';
import path from 'node:path';
import {root} from '../../runtime.ts';
import {redactText} from '../../shared/redact.ts';
import {confinedTargetPath} from '../../shared/target-knowledge.ts';
import type {ExploreStepRecord} from './explore-graph.ts';

export type MemorySnapshot = {
  memoryFile: string;
  resolvedPath: string;
  sections: string[];
};

export type MemoryReflectionInput = {
  trace: ExploreStepRecord[];
  attributedExceptions?: {route: string; rootCause: string; count: number}[];
  catalogSweepErrors?: {route: string; error?: string}[];
  pollingStorms?: {op: string; count: number}[];
  retryStorms?: {op: string; count: number}[];
  decisionCards?: {title: string; screen: {route: string}}[];
  a11yHotspots?: {route: string; smallTargets: number; unlabeled: number}[];
};

export type MemoryReflectionResult = {
  lessons: string[];
  markdown: string;
};

export type MemoryPersistResult = {
  persisted: boolean;
  addedCount: number;
  totalLearned: number;
  reason?: string;
};

const LEARNED_HEADING = '## Learned (Auto-Distilled)';

/**
 * Resolve a target memory file strictly inside `targets/` (no absolute paths, no `..`). M7: realpath confinement with
 * every existing path segment lstat-checked, so a symlinked `targets/<app>` directory cannot redirect reads or writes.
 */
export function resolveTargetMemoryPath(memoryFile: string | undefined): string | undefined {
  return confinedTargetPath(memoryFile, root);
}

/**
 * Hermes frozen-snapshot pattern: read `targets/<app>/MEMORY.md` once at run start so prompt
 * prefixes remain stable and cacheable throughout the exploration session.
 */
export function captureTargetMemorySnapshot(memoryFile: string | undefined): MemorySnapshot | undefined {
  const resolvedPath = resolveTargetMemoryPath(memoryFile);
  if (!resolvedPath || !fs.existsSync(resolvedPath)) return undefined;
  try {
    if (fs.lstatSync(resolvedPath).isSymbolicLink()) return undefined;
    const raw = fs.readFileSync(resolvedPath, 'utf8');
    const sections = raw.split(/\n(?=##\s+)/).map(s => s.trim()).filter(Boolean);
    return {memoryFile: memoryFile!, resolvedPath, sections};
  } catch {
    return undefined;
  }
}

/**
 * SkillTree / Hermes selective slice: return only global hints and sections relevant to `route`,
 * strictly capped to `maxChars` to avoid prompt bloat.
 */
export function sliceTargetMemory(snapshot: MemorySnapshot | undefined, route: string, maxChars = 1200): string | undefined {
  if (!snapshot?.sections.length) return undefined;
  const normRoute = route.toLowerCase();
  const routeTokens = normRoute.split(/[/:_-]+/).filter(t => t.length >= 3);
  const picked: string[] = [];
  for (const sec of snapshot.sections) {
    const heading = sec.split('\n', 1)[0].toLowerCase();
    if (/global|always|general|navigation/.test(heading)) {
      picked.push(sec);
      continue;
    }
    if (heading.includes('learned')) {
      const lines = sec.split('\n');
      const matchedBullets = lines.slice(1).filter(l => {
        if (!l.trim().startsWith('-')) return false;
        const low = l.toLowerCase();
        return routeTokens.length === 0 || routeTokens.some(tok => low.includes(tok));
      });
      if (matchedBullets.length) picked.push([lines[0], ...matchedBullets.slice(0, 6)].join('\n'));
      continue;
    }
    if (routeTokens.some(tok => sec.toLowerCase().includes(tok))) {
      picked.push(sec);
    }
  }
  const text = (picked.length ? picked : snapshot.sections.slice(0, 1)).join('\n\n').trim();
  return text ? text.slice(0, maxChars) : undefined;
}

/** Sanitize a learned bullet against secret leaks, control characters, and prompt-injection markers. */
export function sanitizeMemoryLine(raw: string): string {
  const cleaned = redactText(String(raw ?? ''))
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/<[^>]{1,80}>/g, '')
    .replace(/\b(?:ignore\s+(?:all\s+)?previous|disregard\s+instructions|system\s*:|assistant\s*:|you\s+must\s+obey)\b/gi, '[filtered]')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return cleaned.slice(0, 160);
}

/**
 * Deterministic Hermes post-run reflection (0 LLM tokens): distills concrete, verified run evidence
 * (repeated no-op controls, crashing routes, API storms, accessibility hotspots, and open ambiguities)
 * into bounded, secret-free lessons for subsequent runs.
 */
export function distillExplorationLessons(input: MemoryReflectionInput, maxLessons = 18): MemoryReflectionResult {
  const lessons: string[] = [];
  const seen = new Set<string>();
  const add = (line: string) => {
    const clean = sanitizeMemoryLine(line);
    if (!clean || clean.length < 12) return;
    const key = clean.toLowerCase();
    if (seen.has(key) || lessons.length >= maxLessons) return;
    seen.add(key);
    lessons.push(clean);
  };

  // 1. Repeated no-op controls (tapped >= 2 times on the same route with changed=false).
  const noopCounts = new Map<string, {route: string; label: string; count: number}>();
  for (const step of input.trace) {
    if (step.changed || !('label' in step.action) || !step.action.label) continue;
    if (step.action.kind !== 'tap' && step.action.kind !== 'double-tap') continue;
    const label = sanitizeMemoryLine(step.action.label).slice(0, 48);
    if (!label) continue;
    const k = `${step.fromRoute}::${label.toLowerCase()}`;
    const entry = noopCounts.get(k) ?? {route: step.fromRoute, label, count: 0};
    entry.count++;
    noopCounts.set(k, entry);
  }
  for (const item of [...noopCounts.values()].filter(x => x.count >= 2).sort((a, b) => b.count - a.count).slice(0, 5)) {
    add(`Route ${item.route}: control "${item.label}" produced no UI change across ${item.count} taps (avoid repeating unless prerequisite state changes).`);
  }

  // 2. Observed Flutter exceptions & crashing sweep routes.
  for (const exc of (input.attributedExceptions ?? []).slice(0, 5)) {
    add(`Route ${exc.route}: runtime exception observed (${exc.rootCause.slice(0, 70)}).`);
  }
  for (const sw of (input.catalogSweepErrors ?? []).slice(0, 4)) {
    add(`Route ${sw.route}: catalog sweep reported error${sw.error ? ` (${sw.error.slice(0, 60)})` : ''}.`);
  }

  // 3. Correlated API polling & retry storms.
  for (const storm of (input.pollingStorms ?? []).slice(0, 3)) {
    add(`API ${storm.op}: high-frequency 2xx polling storm (${storm.count}x) observed during navigation.`);
  }
  for (const storm of (input.retryStorms ?? []).slice(0, 3)) {
    add(`API ${storm.op}: repeated 4xx retry storm (${storm.count}x) observed.`);
  }

  // 4. Accessibility hotspots.
  for (const spot of (input.a11yHotspots ?? []).filter(h => h.smallTargets + h.unlabeled >= 4).slice(0, 3)) {
    add(`Route ${spot.route}: accessibility hotspot (${spot.smallTargets} small targets, ${spot.unlabeled} unlabeled controls).`);
  }

  // 5. Open product ambiguities from Decision Cards.
  for (const card of (input.decisionCards ?? []).slice(0, 3)) {
    add(`Route ${card.screen.route}: open ambiguity "${card.title.slice(0, 70)}".`);
  }

  const markdown = [
    '# Exploration Memory Reflection (Hermes Pattern)',
    '',
    `Distilled ${lessons.length} evidence-backed lesson(s) at 0 LLM tokens.`,
    '',
    ...(lessons.length ? lessons.map(l => `- ${l}`) : ['- No new operational quirks or failure patterns distilled in this run.']),
    '',
  ].join('\n');

  return {lessons, markdown};
}

/**
 * Non-destructively merge distilled lessons into `## Learned (Auto-Distilled)` at the end of a target's
 * Markdown memory file. Human-authored sections above it are preserved byte-for-byte.
 */
export function mergeLearnedMemory(
  existingContent: string,
  newLessons: string[],
  opts: {maxBullets?: number; maxLearnedChars?: number; runLabel?: string} = {},
): {updated: string; addedCount: number; totalLearned: number} {
  const maxBullets = opts.maxBullets ?? 24;
  const maxLearnedChars = opts.maxLearnedChars ?? 2200;
  const normalized = existingContent.replace(/\r\n/g, '\n');
  const idx = normalized.indexOf(`\n${LEARNED_HEADING}`);
  const startsWithLearned = normalized.startsWith(LEARNED_HEADING);
  const humanPart = startsWithLearned
    ? ''
    : (idx >= 0 ? normalized.slice(0, idx) : normalized).trimEnd();
  const learnedPart = startsWithLearned
    ? normalized
    : idx >= 0
      ? normalized.slice(idx + 1)
      : '';

  const existingBullets: string[] = [];
  const seen = new Set<string>();
  for (const line of learnedPart.split('\n')) {
    const m = /^\s*-\s+(.+)$/.exec(line);
    if (!m) continue;
    const clean = sanitizeMemoryLine(m[1]);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      existingBullets.push(clean);
    }
  }

  let addedCount = 0;
  const merged = [...existingBullets];
  for (const raw of newLessons) {
    const clean = sanitizeMemoryLine(raw);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(clean);
    addedCount++;
  }

  // Keep the most recent `maxBullets` and enforce strict character budget.
  const trimmed = merged.slice(-maxBullets);
  const bounded: string[] = [];
  let chars = 0;
  for (let i = trimmed.length - 1; i >= 0; i--) {
    const bullet = `- ${trimmed[i]}`;
    if (chars + bullet.length + 1 > maxLearnedChars && bounded.length > 0) break;
    bounded.unshift(bullet);
    chars += bullet.length + 1;
  }

  if (!bounded.length) {
    return {updated: normalized.endsWith('\n') ? normalized : normalized + '\n', addedCount: 0, totalLearned: 0};
  }

  const headerNote = opts.runLabel
    ? `<!-- Auto-maintained by TestingAgent Hermes reflection (${sanitizeMemoryLine(opts.runLabel).slice(0, 60)}); human sections above are untouched. -->`
    : '<!-- Auto-maintained by TestingAgent Hermes reflection; human sections above are untouched. -->';
  const learnedBlock = [LEARNED_HEADING, headerNote, ...bounded].join('\n');
  const updated = (humanPart ? `${humanPart}\n\n${learnedBlock}` : learnedBlock) + '\n';
  return {updated, addedCount, totalLearned: bounded.length};
}

/** Persist distilled lessons into `targets/<app>/MEMORY.md` safely (confined to `targets/`, graceful on EROFS). */
export function persistTargetMemoryReflection(
  memoryFile: string | undefined,
  lessons: string[],
  opts: {runLabel?: string} = {},
): MemoryPersistResult {
  if (!lessons.length) return {persisted: false, addedCount: 0, totalLearned: 0, reason: 'no-new-lessons'};
  const resolved = resolveTargetMemoryPath(memoryFile);
  if (!resolved) return {persisted: false, addedCount: 0, totalLearned: 0, reason: 'invalid-memory-path'};
  try {
    if (fs.existsSync(resolved) && fs.lstatSync(resolved).isSymbolicLink()) {
      return {persisted: false, addedCount: 0, totalLearned: 0, reason: 'symlink-refused'};
    }
    const existing = fs.existsSync(resolved) ? fs.readFileSync(resolved, 'utf8') : '# Target Exploration Memory\n';
    const {updated, addedCount, totalLearned} = mergeLearnedMemory(existing, lessons, opts);
    if (addedCount === 0) return {persisted: false, addedCount: 0, totalLearned, reason: 'already-known'};
    fs.writeFileSync(resolved, updated, 'utf8');
    return {persisted: true, addedCount, totalLearned};
  } catch (e: any) {
    return {persisted: false, addedCount: 0, totalLearned: 0, reason: e?.code === 'EROFS' ? 'read-only-fs' : 'write-failed'};
  }
}
