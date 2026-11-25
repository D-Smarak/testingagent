#!/usr/bin/env tsx
/**
 * M7 offline Harness² prompt/playbook tutor: Propose → Probe → Compose (as described by the owner, after arXiv:2610.14224;
 * this runner does not claim to reproduce the paper's numbers).
 *
 *   npx tsx scripts/harness2/tutor.ts --project nepolive [--corpus <file.jsonl|dir> ...] [--allow-dirty-lock] [--dry-run]
 *
 * Rules (also in scripts/harness2/locked-files.json):
 *  - Only the tunable explorer-guidance block is optimized in M7 (applied at run time through job input `guidanceOverride`).
 *  - Guardrails and independent oracles are locked: tracked locked files must be committed (unless --allow-dirty-lock,
 *    which degrades to start/end sha256 pinning and is recorded), and any change during the run invalidates it.
 *  - Every model call runs inside a coordinator `prompt-tune` job (job-scoped token, metered, free-only).
 *  - Output goes only to `.state/harness2/<runId>/`. A winning candidate becomes `proposal.md` + `proposal.patch` for a
 *    human to review and commit. Nothing is promoted automatically.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(here, '../..');

export type LockReport = {ok: boolean; mode: 'git-clean' | 'hash-pinned (dirty tree)'; files: {file: string; sha256: string | null; tracked: boolean; dirty: boolean}[]; issues: string[]};

const sha = (b: Buffer | string) => crypto.createHash('sha256').update(b).digest('hex');

/** Snapshot the lock: sha256 of every locked file plus git cleanliness of tracked ones. */
export function snapshotLock(root = ROOT, opts: {allowDirty?: boolean} = {}): LockReport {
  const spec = JSON.parse(fs.readFileSync(path.join(root, 'scripts/harness2/locked-files.json'), 'utf8'));
  const files: LockReport['files'] = [];
  const issues: string[] = [];
  for (const file of spec.files as string[]) {
    const abs = path.join(root, file);
    const exists = fs.existsSync(abs);
    const tracked = spawnSync('git', ['ls-files', '--error-unmatch', file], {cwd: root, stdio: 'ignore'}).status === 0;
    const dirty = tracked ? spawnSync('git', ['diff', '--quiet', 'HEAD', '--', file], {cwd: root, stdio: 'ignore'}).status !== 0 : true;
    if (!exists) issues.push(`missing:${file}`);
    else if (fs.lstatSync(abs).isSymbolicLink()) issues.push(`symlink:${file}`);
    files.push({file, sha256: exists ? sha(fs.readFileSync(abs)) : null, tracked, dirty});
  }
  const dirtyFiles = files.filter(f => f.dirty).map(f => f.file);
  if (dirtyFiles.length && !opts.allowDirty) issues.push(`uncommitted-locked-files:${dirtyFiles.join(',')}`);
  return {ok: issues.length === 0, mode: dirtyFiles.length ? 'hash-pinned (dirty tree)' : 'git-clean', files, issues};
}

/** End-of-run check: every locked file must be byte-identical to the start snapshot. */
export function verifyLockUnchanged(start: LockReport, root = ROOT): string[] {
  return start.files.flatMap(f => {
    const abs = path.join(root, f.file);
    const now = fs.existsSync(abs) ? sha(fs.readFileSync(abs)) : null;
    return now === f.sha256 ? [] : [`changed-during-run:${f.file}`];
  });
}

/** Load decision points from `ai-decision-points.jsonl` files (dirs are searched recursively, bounded). */
export function loadCorpus(sources: string[], max = 40): any[] {
  const files: string[] = [];
  const walk = (p: string, depth = 0) => {
    if (!fs.existsSync(p) || depth > 6 || files.length > 200) return;
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) for (const e of fs.readdirSync(p)) walk(path.join(p, e), depth + 1);
    else if (path.basename(p) === 'ai-decision-points.jsonl' || p.endsWith('.decision-points.jsonl')) files.push(p);
  };
  sources.forEach(s => walk(path.resolve(s)));
  const seen = new Set<string>();
  const out: any[] = [];
  for (const f of files.sort()) {
    for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const dp = JSON.parse(line);
        const key = `${dp.route}|${dp.stateHash}|${dp.trigger}`;
        if (!Array.isArray(dp.candidates) || !dp.candidates.length || seen.has(key)) continue;
        seen.add(key);
        out.push(dp);
      } catch {}
    }
  }
  return out.slice(0, max);
}

/** Failure examples for Propose: picks that changed nothing or used ids off the candidate list. */
export function failureExamples(corpus: any[], max = 12) {
  return corpus.filter(dp => dp.outcome && (!dp.outcome.changed || (dp.chosen?.actionId && !dp.candidates.some((c: any) => c.id === dp.chosen.actionId)))).slice(0, max);
}

/** Probe score for ranking (deterministic): validity dominates, then history agreement, then untried picks, then cost. */
export function probeScore(r: {validRate: number | null; historyScore: number | null; untriedRate: number | null; meanPromptChars: number | null}) {
  if (r.validRate === null) return -Infinity;
  return r.validRate * 100 + (r.historyScore ?? 0) * 20 + (r.untriedRate ?? 0) * 10 - (r.meanPromptChars ?? 0) / 2000;
}

/** Proposal patch: replace the EXPLORER_GUIDANCE array body in explore-ai.ts with the winning lines (a diff for review). */
export function guidancePatch(root: string, lines: string[], workDir: string): string {
  const rel = 'packages/worker/src/engines/flutter/explore-ai.ts';
  const src = fs.readFileSync(path.join(root, rel), 'utf8');
  const m = src.match(/export const EXPLORER_GUIDANCE = \[\n([\s\S]*?)\n\];/);
  if (!m) return '# EXPLORER_GUIDANCE block not found; apply proposal.md by hand\n';
  const body = lines.map(l => `  ${JSON.stringify(l)},`).join('\n');
  const next = src.replace(m[0], `export const EXPLORER_GUIDANCE = [\n${body}\n];`);
  const a = path.join(workDir, 'explore-ai.orig.ts'), b = path.join(workDir, 'explore-ai.proposed.ts');
  fs.writeFileSync(a, src);
  fs.writeFileSync(b, next);
  const d = spawnSync('diff', ['-u', '--label', `a/${rel}`, '--label', `b/${rel}`, a, b], {encoding: 'utf8'});
  fs.rmSync(a);
  fs.rmSync(b);
  return d.stdout || '# no change\n';
}

// ---------------------------------------------------------------------------------------------------------------------
// Orchestration (only when run as a script).
// ---------------------------------------------------------------------------------------------------------------------
const arg = (name: string) => {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : undefined;
};
const args = (name: string) => process.argv.flatMap((v, i) => (v === '--' + name && process.argv[i + 1] ? [process.argv[i + 1]] : []));

async function main() {
  const projectName = arg('project') ?? 'nepolive';
  if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(projectName)) throw Error('Invalid --project');
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'targets', projectName, 'harness2.json'), 'utf8'));
  const runId = new Date().toISOString().replace(/[:.]/g, '-');
  const out = path.join(ROOT, '.state', 'harness2', runId);
  fs.mkdirSync(out, {recursive: true, mode: 0o700});
  const write = (name: string, v: unknown) => fs.writeFileSync(path.join(out, name), typeof v === 'string' ? v : JSON.stringify(v, null, 2) + '\n');

  const lock = snapshotLock(ROOT, {allowDirty: process.argv.includes('--allow-dirty-lock')});
  write('lock-start.json', lock);
  if (!lock.ok) {
    console.error('Harness² lock refused:', lock.issues.join('; '));
    process.exitCode = 3;
    return;
  }
  const corpusSources = args('corpus').length ? args('corpus') : [path.join(ROOT, '.state', 'reports', 'phase-a', 'M7'), path.join(ROOT, '.state', 'spool')];
  const corpus = loadCorpus(corpusSources, cfg.corpus?.maxPoints ?? 40);
  write('corpus-summary.json', {points: corpus.length, sources: corpusSources.map(s => path.relative(ROOT, path.resolve(s)))});
  if (process.argv.includes('--dry-run') || corpus.length < 4) {
    console.log(JSON.stringify({runId, lockMode: lock.mode, corpusPoints: corpus.length, note: corpus.length < 4 ? 'Need >= 4 decision points (run mobile-explore ai arm first)' : 'dry run'}, null, 2));
    return;
  }

  const {runtime} = await import('../../apps/coordinator/src/config.ts');
  const {server} = await import('../../packages/cli/src/api.ts');
  const api = async (p: string, body?: unknown) => {
    const r = await fetch(`${server}/api/v1${p}`, {method: body ? 'POST' : 'GET', headers: {authorization: 'Bearer ' + runtime.adminToken, ...(body ? {'content-type': 'application/json'} : {})}, body: body ? JSON.stringify(body) : undefined});
    const j: any = await r.json().catch(() => ({}));
    if (!r.ok) throw Error(j?.error ?? `API ${r.status}`);
    return j;
  };
  const project = (await api('/projects')).find((p: any) => p.name === projectName);
  if (!project) throw Error('Project not registered: ' + projectName);
  let calls = 0;
  const budget = cfg.budget?.maxProbeCallsPerRun ?? 250;
  const tune = async (input: any) => {
    const cost = input.mode === 'propose' ? 1 : input.mode === 'golden-floor' ? 10 * input.models.length : input.corpus.length * input.models.length;
    if (calls + cost > budget) throw Object.assign(Error(`Probe budget exhausted (${calls}/${budget})`), {budget: true});
    calls += cost;
    const job = await api('/jobs', {projectId: project.id, engine: 'prompt-tune', environment: 'local', maxAttempts: 1, input});
    for (;;) {
      const j = await api('/jobs/' + job.id);
      if (['passed', 'failed', 'blocked', 'cancelled'].includes(j.status)) return {jobId: job.id, status: j.status, details: j.result?.details};
      await new Promise(r => setTimeout(r, 3000));
    }
  };

  const models: string[] = cfg.models.slice(0, 2);
  const report: any = {runId, project: projectName, lockMode: lock.mode, models, corpusPoints: corpus.length, steps: []};
  try {
    // Baseline: current guidance on the first halving slice.
    const halving: number[] = cfg.corpus?.halving ?? [10, 20, 40];
    const baseline = await tune({mode: 'corpus', candidateId: 'baseline', models, corpus: corpus.slice(0, halving[0])});
    report.steps.push({step: 'probe-baseline', ...baseline});
    // Propose.
    const proposal = await tune({mode: 'propose', candidateId: 'propose', models: ['tier:deep'], failures: failureExamples(corpus)});
    report.steps.push({step: 'propose', ...proposal});
    let pool: {id: string; guidance?: string; score: number; results?: any}[] = [{id: 'baseline', score: 0}, ...((proposal.details?.candidates ?? []) as any[]).filter(c => c.accepted).map(c => ({id: c.id, guidance: c.guidance, score: 0}))];
    // Probe with successive halving.
    for (const n of halving) {
      const slice = corpus.slice(0, n);
      for (const c of pool) {
        const r = await tune({mode: 'corpus', candidateId: c.id, guidance: c.guidance, models, corpus: slice});
        c.results = r.details?.results ?? [];
        c.score = (c.results as any[]).reduce((s: number, x: any) => s + probeScore(x), 0) / Math.max(1, c.results.length);
        report.steps.push({step: `probe-${n}`, candidate: c.id, jobId: r.jobId, score: c.score});
      }
      pool.sort((a, b) => b.score - a.score);
      pool = pool.slice(0, Math.max(2, Math.ceil(pool.length / 2)));
      if (slice.length >= corpus.length) break;
    }
    // Compose (one live-tunable component in M7) + golden non-regression floor for the winner and the baseline.
    const winner = pool[0];
    const floors: any = {};
    for (const c of [winner, pool.find(p => p.id === 'baseline') ?? {id: 'baseline', score: 0}]) {
      const g = await tune({mode: 'golden-floor', candidateId: c.id, guidance: (c as any).guidance, models: cfg.goldenFloorModels ?? models});
      floors[c.id] = g.details?.results ?? [];
    }
    const floorOk = winner.id === 'baseline' || (floors[winner.id] as any[]).every((r: any, i: number) => r.complete && r.score !== null && r.score >= (floors.baseline?.[i]?.score ?? 1));
    report.compose = {winner: winner.id, winnerScore: winner.score, pool: pool.map(p => ({id: p.id, score: p.score})), goldenFloor: floors, goldenFloorOk: floorOk};
    if (winner.id !== 'baseline' && winner.guidance && floorOk) {
      const lines = winner.guidance.split('\n');
      write('proposal.patch', guidancePatch(ROOT, lines, out));
      write('proposal.md', [`# Harness² proposal ${runId}`, '', `Candidate \`${winner.id}\` beat the baseline on the offline corpus probe and kept the golden floor.`,
        '', 'Proposed EXPLORER_GUIDANCE (tunable block only):', '', ...lines, '', 'Before committing: confirm live with',
        '', '```sh', `npx tsx scripts/phase-a/m2-pilot.ts --build-job <id> --build-sha256 <sha> --arms ai --seed ${cfg.live.seed} --minutes ${cfg.live.minutes} --steps ${cfg.live.steps} --report-subdir ${cfg.live.reportSubdir}/${winner.id} --extra-input '${JSON.stringify({model: cfg.live.model, guidanceOverride: winner.guidance})}'`, '```',
        '', 'Run the baseline the same way without guidanceOverride, at least twice each; accept only with no regression beyond the noise band.', ''].join('\n'));
    }
  } catch (e: any) {
    report.error = String(e?.message ?? e).slice(0, 300);
  }
  const changed = verifyLockUnchanged(lock);
  report.lockEnd = {ok: changed.length === 0, issues: changed};
  if (changed.length) report.invalid = true;
  report.probeCalls = calls;
  write('report.json', report);
  console.log(JSON.stringify({runId, out: path.relative(ROOT, out), winner: report.compose?.winner, goldenFloorOk: report.compose?.goldenFloorOk, probeCalls: calls, invalid: !!report.invalid, error: report.error}, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(e => {
    console.error(String(e?.message ?? e));
    process.exitCode = 1;
  });
}
