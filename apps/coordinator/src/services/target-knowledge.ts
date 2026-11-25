import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  LEARNED_HEADING, auditMemoryContent, auditSkillCatalogDrift, collectKnownCatalogPrefixes, estimateTokens, listLearnedBullets, parseTargetSkill, pruneLearnedBullets, splitMemorySections,
  type FeatureMapEntry, type TargetSkill,
} from '../../../../packages/contracts/src/index.ts';
import {root} from '../config.ts';

/**
 * M7 dashboard view and pruning of a target's knowledge files (`targets/<app>/MEMORY.md` + `skills/*.md`).
 * File-backed, with no new tables: reads are confined under `targets/` by realpath with every path segment lstat-checked.
 * Prune edits only the `## Learned (Auto-Distilled)` bullets, takes a sha256 precondition (409 on drift, since the
 * worker may have written a reflection meanwhile), writes a temp file with O_EXCL|O_NOFOLLOW and renames it atomically,
 * and verifies the human-authored part is byte-identical before replacing anything.
 */
const httpError = (message: string, statusCode: number) => Object.assign(Error(message), {statusCode});
const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

export function confinedTargetFile(rel: string | undefined, base = root): string | undefined {
  if (!rel || typeof rel !== 'string' || rel.includes('\0') || path.isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) return undefined;
  let baseReal: string;
  try {
    baseReal = fs.realpathSync(base);
  } catch {
    return undefined;
  }
  const resolved = path.resolve(baseReal, rel);
  if (!resolved.startsWith(path.join(baseReal, 'targets') + path.sep)) return undefined;
  let cur = baseReal;
  for (const seg of path.relative(baseReal, resolved).split(path.sep)) {
    cur = path.join(cur, seg);
    try {
      if (fs.lstatSync(cur).isSymbolicLink()) return undefined;
    } catch (e: any) {
      if (e?.code === 'ENOENT') break;
      return undefined;
    }
  }
  return resolved;
}

export function knowledgeRefs(config: any): {memoryFile?: string; skillsDir?: string} {
  const k = config?.knowledge;
  const explorer = (config?.targets ?? []).find((t: any) => t?.kind === 'flutter' && t?.explorer?.memoryFile)?.explorer;
  const memoryFile = k?.memoryFile ?? explorer?.memoryFile;
  return {memoryFile, skillsDir: k?.skillsDir ?? (memoryFile ? path.posix.join(path.posix.dirname(memoryFile), 'skills') : undefined)};
}

function humanPart(content: string) {
  const n = content.replace(/\r\n/g, '\n');
  const i = n.startsWith(LEARNED_HEADING) ? 0 : n.indexOf('\n' + LEARNED_HEADING);
  return i < 0 ? n : n.slice(0, i);
}

export function getTargetKnowledge(config: any, base = root) {
  const refs = knowledgeRefs(config);
  const featureMap: FeatureMapEntry[] = Array.isArray(config?.featureMap) ? config.featureMap : [];
  const out: any = {memoryFile: refs.memoryFile ?? null, skillsDir: refs.skillsDir ?? null, memory: null, skills: [], featureMap, skillDrift: [], issues: [] as string[]};
  const memPath = confinedTargetFile(refs.memoryFile, base);
  if (refs.memoryFile && !memPath) out.issues.push('memory-path-refused');
  if (memPath && fs.existsSync(memPath)) {
    const raw = fs.readFileSync(memPath, 'utf8');
    out.memory = {
      sha256: sha(raw), chars: raw.length, estTokens: estimateTokens(raw),
      humanSections: splitMemorySections(humanPart(raw)).filter(s => !/^#\s/.test(s.text)).map(s => ({heading: s.heading, chars: s.text.length})),
      learned: listLearnedBullets(raw),
      audit: auditMemoryContent(raw),
    };
  }
  const parsedSkills: TargetSkill[] = [];
  const dir = confinedTargetFile(refs.skillsDir, base);
  if (dir && fs.existsSync(dir) && fs.lstatSync(dir).isDirectory()) {
    for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.md')).sort()) {
      const p = path.join(dir, f);
      if (fs.lstatSync(p).isSymbolicLink()) {
        out.skills.push({file: f, issues: ['symlink-refused']});
        continue;
      }
      const {skill, issues} = parseTargetSkill(path.posix.join(refs.skillsDir!, f), fs.readFileSync(p, 'utf8'));
      if (skill) parsedSkills.push(skill);
      out.skills.push(skill
        ? {file: f, name: skill.name, parent: skill.parent ?? null, summary: skill.summary, routes: skill.routes, surfaces: skill.surfaces, chars: skill.body.length, estTokens: estimateTokens(skill.body), issues}
        : {file: f, issues});
    }
  }
  const knownCatalog = collectKnownCatalogPrefixes(config);
  out.skillDrift = auditSkillCatalogDrift(parsedSkills, knownCatalog);
  return out;
}

export function pruneTargetLearned(config: any, body: {ids?: unknown; sha256?: unknown}, base = root) {
  const ids = Array.isArray(body?.ids) ? body.ids.filter((x): x is string => typeof x === 'string' && /^[a-f0-9]{8}$/.test(x)).slice(0, 100) : [];
  if (!ids.length) throw httpError('ids (8-hex learned bullet ids) required', 400);
  if (typeof body?.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(body.sha256)) throw httpError('sha256 of the current memory file required', 400);
  const refs = knowledgeRefs(config);
  const file = confinedTargetFile(refs.memoryFile, base);
  if (!file || !fs.existsSync(file)) throw httpError('Target memory file not found or refused', 404);
  const raw = fs.readFileSync(file, 'utf8');
  if (sha(raw) !== body.sha256) throw httpError('Memory file changed since it was loaded; reload and retry', 409);
  const {updated, removed} = pruneLearnedBullets(raw, ids);
  if (!removed) return {removed: 0, sha256: sha(raw)};
  if (humanPart(updated) !== humanPart(raw)) throw httpError('Refusing a prune that would change human-authored sections', 500);
  const tmp = path.join(path.dirname(file), `.MEMORY.${crypto.randomBytes(6).toString('hex')}.tmp`);
  const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o644);
  try {
    fs.writeFileSync(fd, updated, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
  // Re-check right before the swap: a worker reflection that landed meanwhile wins and the prune is retried.
  if (sha(fs.readFileSync(file, 'utf8')) !== body.sha256) {
    fs.rmSync(tmp, {force: true});
    throw httpError('Memory file changed during prune; reload and retry', 409);
  }
  fs.renameSync(tmp, file);
  return {removed, sha256: sha(updated), remaining: listLearnedBullets(updated).length};
}

/**
 * M7 persona × display matrix for `mobile-explore`, aggregated from existing `jobs.result->'details'` (no new table).
 * One row per persona + display variant: runs, mean routes/states/API ops, confirmed defects, cards, a11y uniques, tokens.
 */
export async function getPersonaMatrix(db: {query: (sql: string, params?: any[]) => Promise<{rows: any[]}>}, projectId: string) {
  const r = await db.query(
    `SELECT id, status, created_at, result->'details' AS details FROM jobs
     WHERE project_id=$1 AND engine='mobile-explore' AND status IN ('passed','failed','blocked') ORDER BY created_at DESC LIMIT 500`, [projectId]);
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const rows = new Map<string, any>();
  for (const job of r.rows) {
    const d = job.details ?? {};
    const persona = typeof d.persona === 'string' ? d.persona : 'default';
    const adaptModes: string[] = Array.isArray(d.adaptability?.modes) ? d.adaptability.modes : [];
    const display = d.displayOverrides?.variant
      ?? (d.displayOverrides?.status === 'skipped-physical-device'
        ? 'physical (overrides skipped)'
        : d.adaptability?.enabled && adaptModes.length
          ? `in-app (${adaptModes.join(', ')})`
          : 'default');
    const key = `${persona}|${display}`;
    const row = rows.get(key) ?? {persona, display, runs: 0, strategies: new Set<string>(), routes: 0, states: 0, apiOps: 0, defects: 0, decisionCards: 0,
      smallTargets: 0, unlabeled: 0, tokens: 0, lastJobId: job.id, lastAt: job.created_at};
    row.runs++;
    if (d.strategy) row.strategies.add(d.strategy);
    row.routes += num(d.uniqueRoutes);
    row.states += num(d.uniqueAbstractStates);
    row.apiOps += num(d.uniqueApiOpsCount);
    row.defects += num(d.confirmedDefectsCount);
    row.decisionCards += num(d.decisionCardsCount);
    const uniq = d.accessibilityTotals?.uniqueTotals ?? d.accessibilityTotals ?? {};
    row.smallTargets += num(uniq.smallTouchTargets ?? uniq.smallTargets);
    row.unlabeled += num(uniq.unlabeledButtons ?? uniq.unlabeledInteractive ?? uniq.unlabeled);
    row.tokens += num(d.modelStats?.tokens);
    rows.set(key, row);
  }
  const mean = (n: number, runs: number) => Number((n / Math.max(1, runs)).toFixed(1));
  return [...rows.values()].map(x => ({
    persona: x.persona, display: x.display, runs: x.runs, strategies: [...x.strategies],
    meanRoutes: mean(x.routes, x.runs), meanStates: mean(x.states, x.runs), meanApiOps: mean(x.apiOps, x.runs),
    defects: x.defects, decisionCards: x.decisionCards, smallTargets: x.smallTargets, unlabeled: x.unlabeled, meanTokens: mean(x.tokens, x.runs),
    lastJobId: x.lastJobId, lastAt: x.lastAt,
  })).sort((a, b) => a.persona.localeCompare(b.persona) || a.display.localeCompare(b.display));
}
