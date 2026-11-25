import fs from 'node:fs';
import path from 'node:path';
import {
  KNOWLEDGE_LIMITS, LEARNED_HEADING, auditMemoryContent, estimateTokens, parseTargetSkill, routePrefixScore, selectSkillsForRoute, splitMemorySections,
  type KnowledgeSurface, type TargetSkill,
} from '../../../contracts/src/index.ts';
import {root} from '../config.ts';
import {redactText} from './redact.ts';

/**
 * M7 target knowledge loader (SkillTree + Hermes memory). Files are confined under `<root>/targets/` by realpath, every
 * existing path segment is lstat-checked (no symlinks anywhere), and each file passes the same audit that CI runs
 * (`tests/unit/target-knowledge-hygiene.test.ts`). A file that fails is skipped whole — never partially injected.
 */
export type KnowledgeRejection = {file: string; issues: string[]};
export type KnowledgeSnapshot = {
  memoryFile?: string;
  memory?: {raw: string; sections: {heading: string; text: string}[]};
  skills: TargetSkill[];
  rejected: KnowledgeRejection[];
};

/** Resolve a repo-relative path strictly inside `<base>/targets/`, refusing `..`, absolute paths and symlinked segments. */
export function confinedTargetPath(rel: string | undefined, base = root): string | undefined {
  if (!rel || typeof rel !== 'string' || !rel.trim() || rel.includes('\0') || path.isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) return undefined;
  let baseReal: string;
  try {
    baseReal = fs.realpathSync(base);
  } catch {
    return undefined;
  }
  const targetsDir = path.join(baseReal, 'targets');
  const resolved = path.resolve(baseReal, rel);
  if (!resolved.startsWith(targetsDir + path.sep)) return undefined;
  // Every existing segment from <base>/targets down to the file must be a real (non-symlink) entry.
  let cur = baseReal;
  for (const seg of path.relative(baseReal, resolved).split(path.sep)) {
    cur = path.join(cur, seg);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cur);
    } catch (e: any) {
      if (e?.code === 'ENOENT') break;
      return undefined;
    }
    if (st.isSymbolicLink()) return undefined;
  }
  return resolved;
}

/** Secret probe: the redactor must not change trusted-channel knowledge text. */
export function secretIssues(text: string): string[] {
  return redactText(text) === text ? [] : ['secret-like-content'];
}

function readConfined(file: string): string | undefined {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink()) return undefined;
    return fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}

/** Frozen snapshot of a target's memory + skills, read once at job start (keeps prompt prefixes cache-stable). */
export function loadTargetKnowledge(opts: {memoryFile?: string; skillsDir?: string}, base = root): KnowledgeSnapshot {
  const snap: KnowledgeSnapshot = {memoryFile: opts.memoryFile, skills: [], rejected: []};
  const memPath = confinedTargetPath(opts.memoryFile, base);
  if (opts.memoryFile && !memPath) snap.rejected.push({file: opts.memoryFile, issues: ['path-refused']});
  if (memPath && fs.existsSync(memPath)) {
    const raw = readConfined(memPath);
    if (raw === undefined) snap.rejected.push({file: opts.memoryFile!, issues: ['unreadable-or-symlink']});
    else {
      const issues = [...auditMemoryContent(raw), ...secretIssues(raw)];
      if (issues.length) snap.rejected.push({file: opts.memoryFile!, issues});
      else snap.memory = {raw, sections: splitMemorySections(raw)};
    }
  }
  const skillsDir = opts.skillsDir ?? (opts.memoryFile ? path.posix.join(path.posix.dirname(opts.memoryFile), 'skills') : undefined);
  const dirPath = confinedTargetPath(skillsDir, base);
  if (dirPath && fs.existsSync(dirPath) && fs.lstatSync(dirPath).isDirectory()) {
    const files = fs.readdirSync(dirPath).filter(f => /^[a-z0-9][a-z0-9-]{0,40}\.md$/.test(f)).sort();
    for (const f of files.slice(0, KNOWLEDGE_LIMITS.skillsPerTarget)) {
      const rel = path.posix.join(skillsDir!, f);
      const raw = readConfined(path.join(dirPath, f));
      if (raw === undefined) {
        snap.rejected.push({file: rel, issues: ['unreadable-or-symlink']});
        continue;
      }
      const {skill, issues} = parseTargetSkill(rel, raw);
      const all = [...issues, ...secretIssues(raw)];
      if (!skill || all.length) snap.rejected.push({file: rel, issues: all.length ? all : ['invalid']});
      else snap.skills.push(skill);
    }
    if (files.length > KNOWLEDGE_LIMITS.skillsPerTarget) snap.rejected.push({file: skillsDir!, issues: [`too-many-skills:${files.length}`]});
    const names = new Set(snap.skills.map(s => s.name));
    const orphans = snap.skills.filter(s => s.parent && !names.has(s.parent));
    for (const s of orphans) snap.rejected.push({file: s.file, issues: [`unknown-parent:${s.parent}`]});
    snap.skills = snap.skills.filter(s => !orphans.includes(s));
  }
  return snap;
}

/** Full audit of one `targets/<app>/` directory (CI hygiene guard + Dashboard audit chips). */
export function auditTargetKnowledge(targetDirRel: string, base = root) {
  const memoryFile = path.posix.join(targetDirRel, 'MEMORY.md');
  const snap = loadTargetKnowledge({memoryFile, skillsDir: path.posix.join(targetDirRel, 'skills')}, base);
  // Symlinks inside the skills dir are rejected by readConfined; also report symlinked dirs themselves.
  for (const rel of [targetDirRel, memoryFile, path.posix.join(targetDirRel, 'skills')]) {
    const abs = path.join(base, rel);
    try {
      if (fs.lstatSync(abs).isSymbolicLink()) snap.rejected.push({file: rel, issues: ['symlink-refused']});
    } catch {}
  }
  return {ok: snap.rejected.length === 0, skills: snap.skills.map(s => ({name: s.name, parent: s.parent, chars: s.body.length})), rejected: snap.rejected,
    memoryChars: snap.memory?.raw.length ?? 0};
}

/** Human memory sections relevant to a route: `## Global`-style headings plus headings that share a route token. */
export function selectMemory(snap: KnowledgeSnapshot, route: string, opts: {includeLearned: boolean; maxChars: number}) {
  const sections = snap.memory?.sections ?? [];
  const tokens = String(route ?? '').toLowerCase().split(/[/:_\s-]+/).filter(t => t.length >= 3);
  const human: string[] = [], learned: string[] = [];
  for (const sec of sections) {
    if (sec.text.startsWith(LEARNED_HEADING)) {
      if (!opts.includeLearned) continue;
      const bullets = sec.text.split('\n').filter(l => l.trim().startsWith('-') && tokens.some(t => l.toLowerCase().includes(t)));
      learned.push(...bullets.slice(0, 6));
      continue;
    }
    if (/^#\s/.test(sec.text)) continue; // file title / preamble
    const heading = sec.heading.toLowerCase();
    if (/global|always|general|navigation/.test(heading) || routePrefixScore([sec.heading], route) > 0) human.push(sec.text);
  }
  const humanText = human.join('\n\n').slice(0, opts.maxChars);
  const learnedText = learned.length ? learned.join('\n').slice(0, Math.max(0, opts.maxChars - humanText.length)) : '';
  return {human: humanText, learned: learnedText};
}

/** Skills for a surface + route under a char budget (progressive disclosure). */
export function selectSkills(snap: KnowledgeSnapshot, surface: KnowledgeSurface, route: string, budgetChars: number) {
  return selectSkillsForRoute(snap.skills, {surface, route, budgetChars});
}

/** Per-section accounting for `context-budget.json` evidence. */
export function budgetEntry(name: string, text: string | undefined) {
  const t = text ?? '';
  return {name, chars: t.length, estTokens: estimateTokens(t)};
}

/** Knowledge refs for a project: the M7 `knowledge` block, else a flutter explorer `memoryFile` (backward compatible). */
export function projectKnowledgeRefs(project: any): {memoryFile?: string; skillsDir?: string} {
  if (project?.knowledge?.memoryFile || project?.knowledge?.skillsDir) return {memoryFile: project.knowledge.memoryFile, skillsDir: project.knowledge.skillsDir};
  const explorer = (project?.targets ?? []).find((t: any) => t?.kind === 'flutter' && t?.explorer?.memoryFile)?.explorer;
  return explorer ? {memoryFile: explorer.memoryFile} : {};
}
