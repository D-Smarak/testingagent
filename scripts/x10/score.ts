#!/usr/bin/env node
// W10 X4.2 — the final scoring of explorer findings by evidence level (bars B1, B2, B4), by script only.
//
//   node_modules/.bin/tsx scripts/x10/score.ts --findings <file|dir> [--findings …] [--suite C|D|CD] [--min-level E2] [--out <dir>]
//   node_modules/.bin/tsx scripts/x10/score.ts --score-heldout <held-out ground truth path> --findings <file|dir> [--lock <file>]
//
// Inputs: packet run files that carry levelled findings (`outcome.json` from the direct harness, a `{findings: [...]}`
// document, or a directory searched for `outcome.json`). Findings are reduced and matched by the FROZEN Suite C/D
// matcher (`scripts/ta-bench/suite-cd.ts`, sha256 pinned in the manifest); this script never changes its logic.
//
// Default mode reads only the open ground truth: level histogram (E0…E5), cards (one per cluster at E2+, 3-of-3 flag),
// and the open-set score at the minimum level (default E2; decoys and unmatched findings count as false alarms).
//
// Held-out mode is opt-in and runs once: the held-out file is read ONLY when `--score-heldout <path>` is given; its
// sha256 must match the manifest pin recorded before scoring, a lock file refuses a second scoring, and the output is
// counts only — found / plants at E2+, precision, false alarms and the B1 verdict. No plant id, family, route or text is
// ever printed or written.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {EVIDENCE_LEVELS, extractFindings, renderMarkdown, scoreSuiteCD, verifyPins, type GroundTruthSet, type Level, type ScoreResult, type SuiteSelect} from '../ta-bench/suite-cd.ts';
import {repoRoot} from './host.ts';

const here = fileURLToPath(import.meta.url);

/** Bar B1 (scorecard): ≥ 10 of the 12 held-out plants found at E2+, precision ≥ 90% with decoys as false alarms. */
export const B1 = {minFound: 10, minPrecision: 0.9} as const;

export type HeldOutCounts = {set: 'held-out'; minLevel: Level; plants: number; found: number; scoredFindings: number; truePositives: number; falseAlarms: number;
  precision: number | null; b1: 'met' | 'not met'};

/** Counts only: everything that could name a plant (ids, families, routes, findings) is dropped. */
export function heldOutCounts(r: ScoreResult): HeldOutCounts {
  const met = r.found >= B1.minFound && r.precision !== null && r.precision >= B1.minPrecision;
  return {set: 'held-out', minLevel: r.minLevel, plants: r.plants, found: r.found, scoredFindings: r.scoredFindings, truePositives: r.truePositives,
    falseAlarms: r.falseAlarms, precision: r.precision, b1: met ? 'met' : 'not met'};
}

export const renderHeldOut = (c: HeldOutCounts) =>
  `held-out set: found ${c.found}/${c.plants} at ${c.minLevel}+; precision ${c.precision === null ? '—' : (c.precision * 100).toFixed(1) + '%'} (${c.truePositives}/${c.scoredFindings}); false alarms ${c.falseAlarms}; B1 ${c.b1} (needs ≥ ${B1.minFound} found and ≥ ${B1.minPrecision * 100}% precision)`;

/** Finding documents under the inputs: files as given, directories searched for `outcome.json` (bounded depth). */
export function findingDocs(inputs: string[]): {file: string; doc: any}[] {
  const out: {file: string; doc: any}[] = [];
  const walk = (dir: string, depth: number) => {
    for (const e of fs.readdirSync(dir, {withFileTypes: true})) {
      const p = path.join(dir, e.name);
      if (e.isDirectory() && depth < 6) walk(p, depth + 1);
      else if (e.isFile() && e.name === 'outcome.json') out.push({file: p, doc: JSON.parse(fs.readFileSync(p, 'utf8'))});
    }
  };
  for (const i of inputs) {
    if (fs.statSync(i).isDirectory()) walk(i, 0);
    else out.push({file: i, doc: JSON.parse(fs.readFileSync(i, 'utf8'))});
  }
  return out;
}

/** Level histogram over the raw levelled findings of the documents (a finding without a level counts as E0). */
export function levelHistogram(docs: {doc: any}[]): Record<Level, number> {
  const h = Object.fromEntries(EVIDENCE_LEVELS.map(l => [l, 0])) as Record<Level, number>;
  for (const {doc} of docs) for (const f of Array.isArray(doc?.findings) ? doc.findings : []) {
    const l = String(f?.level ?? f?.evidenceLevel ?? 'E0').toUpperCase() as Level;
    h[EVIDENCE_LEVELS.includes(l) ? l : 'E0']++;
  }
  return h;
}

/** Cards the runs reported (B4): count, and how many replay 3 of 3. */
export function cardStats(docs: {doc: any}[]): {cards: number; replays3of3: number; byLevel: Record<string, number>} {
  const cards = docs.flatMap(({doc}) => (Array.isArray(doc?.evidence?.cards) ? doc.evidence.cards : Array.isArray(doc?.cards) ? doc.cards : []) as {level?: string; replays3of3?: boolean}[]);
  const byLevel: Record<string, number> = {};
  for (const c of cards) byLevel[String(c.level)] = (byLevel[String(c.level)] ?? 0) + 1;
  return {cards: cards.length, replays3of3: cards.filter(c => c.replays3of3 === true).length, byLevel};
}

export type ScoreOptions = {root?: string; log?: (s: string) => void; err?: (s: string) => void};

export async function main(argv: string[], opts: ScoreOptions = {}): Promise<number> {
  const root = opts.root ?? repoRoot;
  const log = opts.log ?? ((s: string) => console.log(s));
  const err = opts.err ?? ((s: string) => console.error(s));
  const args = (name: string) => argv.flatMap((a, i) => (a === `--${name}` && argv[i + 1] && !argv[i + 1].startsWith('--') ? [argv[i + 1]] : []));
  const one = (name: string, d?: string) => args(name).at(-1) ?? d;
  const suite = one('suite', 'CD')!.toUpperCase() as SuiteSelect;
  const minLevel = one('min-level', 'E2')!.toUpperCase() as Level;
  const inputs = args('findings');
  if (!['C', 'D', 'CD'].includes(suite) || !EVIDENCE_LEVELS.includes(minLevel) || !inputs.length) {
    err('usage: score.ts --findings <file|dir> [--findings …] [--suite C|D|CD] [--min-level E0..E5] [--out <dir>] | --score-heldout <path> --findings …');
    return 2;
  }
  const heldOutFlag = argv.includes('--score-heldout');
  const heldOutPath = one('score-heldout');
  if (heldOutFlag && !heldOutPath) { err('usage: --score-heldout <path to the held-out ground truth>'); return 2; }

  const docs = findingDocs(inputs);
  const findings = docs.flatMap(d => extractFindings(d.doc, path.basename(path.dirname(d.file))));
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'scripts/ta-bench/manifest.json'), 'utf8')).suites;
  const out = one('out', path.join(root, '.state/reports/fleet/W10/X4.2/score', new Date().toISOString().replace(/[:.]/g, '-')))!;

  if (heldOutPath) {
    // Held-out mode: pins first (the file is hashed, never parsed, until its sha256 matches the pre-recorded pin).
    const lock = one('lock', path.join(root, '.state/ta-bench/heldout-scored.json'))!;
    if (fs.existsSync(lock)) { err(`REFUSED: the held-out set was already scored (${path.relative(root, lock)}); it is scored once (plan Appendix G)`); return 3; }
    const pins = verifyPins({heldOutPath, root});
    if (!pins.ok) { err(`REFUSED: ${pins.reason}`); return 3; }
    const open = JSON.parse(fs.readFileSync(path.join(root, manifest.C.groundTruth), 'utf8')) as GroundTruthSet;
    const heldOut = JSON.parse(fs.readFileSync(heldOutPath, 'utf8')) as GroundTruthSet;
    const counts = heldOutCounts(scoreSuiteCD({open, heldOut, findings, suite: 'CD', minLevel: 'E2'}));
    fs.mkdirSync(out, {recursive: true});
    fs.writeFileSync(path.join(out, 'heldout-counts.json'), JSON.stringify({...counts, matcherSha256: pins.matcher, heldOutSha256: pins.heldOut, inputs: docs.length}, null, 2) + '\n');
    fs.mkdirSync(path.dirname(lock), {recursive: true});
    fs.writeFileSync(lock, JSON.stringify({scoredAt: new Date().toISOString(), by: 'scripts/x10/score.ts', heldOutSha256: pins.heldOut, matcherSha256: pins.matcher, out}, null, 2) + '\n', {flag: 'wx'});
    log(renderHeldOut(counts));
    return 0;
  }

  // Default mode: open ground truth only.
  const pins = verifyPins({root});
  if (!pins.ok) { err(`REFUSED: ${pins.reason}`); return 3; }
  const open = JSON.parse(fs.readFileSync(path.join(root, manifest.C.groundTruth), 'utf8')) as GroundTruthSet;
  const r = scoreSuiteCD({open, findings, suite, minLevel});
  const levels = levelHistogram(docs);
  const cards = cardStats(docs);
  fs.mkdirSync(out, {recursive: true});
  const summary = {levels, cards, open: {suite, minLevel, plants: r.plants, found: r.found, recall: r.recall, precision: r.precision, falseAlarms: r.falseAlarms,
    decoyHits: r.decoyHits, unmatched: r.unmatched, unmapped: r.unmapped, belowLevel: r.belowLevel}, inputs: docs.map(d => path.relative(root, path.resolve(d.file)))};
  fs.writeFileSync(path.join(out, 'score.json'), JSON.stringify({...summary, matcherSha256: pins.matcher, openSha256: pins.open, result: r}, null, 2) + '\n');
  const md = [
    `# Explorer findings by evidence level (W10 X4.2)`, '',
    `Levels: ${EVIDENCE_LEVELS.map(l => `${l} ${levels[l]}`).join(', ')} over ${docs.length} run file(s).`,
    `Cards (one per cluster at E2+): ${cards.cards}, ${cards.replays3of3} replay 3 of 3 (B4 needs all).`, '',
    renderMarkdown(r, {groundTruthSha256: pins.open}),
  ].join('\n');
  fs.writeFileSync(path.join(out, 'score.md'), md);
  log(md);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === here) process.exitCode = await main(process.argv.slice(2));
