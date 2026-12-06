/**
 * D-43 — distil a product feature inventory into `features.json` (model-free).
 *
 *   pdftotext -layout inventory.pdf inventory.txt
 *   npx tsx scripts/feature-inventory.ts --in inventory.txt --project nepolive \
 *     [--map area-rules.json] [--out .state/knowledge/nepolive/features.json]
 *
 * `--map` (optional) is a JSON file `{areaRules?: [{section?, feature?, area}], synonyms?: {word: [ui words]}}`; without
 * it the area comes from the project's Feature Map vocabulary (`targets/<project>/project.json`). The default output is
 * the git-ignored `.state/knowledge/<project>/features.json`; the catalogue is product-confidential: never commit it.
 * Prints counts per status, activation, area and surface.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {catalogueCounts, distillInventory, parseInventoryLayout, type AreaRule} from '../packages/contracts/src/feature-inventory.ts';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const input = arg('in');
const project = arg('project') ?? 'nepolive';
if (!input || !/^[a-z0-9][a-z0-9-]{0,60}$/.test(project)) {
  console.error('usage: tsx scripts/feature-inventory.ts --in <inventory.txt> --project <name> [--map <rules.json>] [--out <features.json>]');
  process.exit(2);
}
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const out = path.resolve(arg('out') ?? path.join(root, '.state', 'knowledge', project, 'features.json'));
const text = fs.readFileSync(input, 'utf8');
const map: {areaRules?: AreaRule[]; synonyms?: Record<string, string[]>} = arg('map') ? JSON.parse(fs.readFileSync(arg('map')!, 'utf8')) : {};
let featureMap: any[] = [];
try { featureMap = JSON.parse(fs.readFileSync(path.join(root, 'targets', project, 'project.json'), 'utf8')).featureMap ?? []; } catch { /* no manifest: rules only */ }

const parsed = parseInventoryLayout(text);
const catalogue = distillInventory(parsed, {project, sourceSha256: crypto.createHash('sha256').update(text).digest('hex'), areaRules: map.areaRules,
  synonyms: map.synonyms, featureMap});
fs.mkdirSync(path.dirname(out), {recursive: true, mode: 0o700});
fs.writeFileSync(out, JSON.stringify(catalogue, null, 1) + '\n', {mode: 0o600});
const counts = catalogueCounts(catalogue);
console.log(JSON.stringify({out, headings: parsed.sections.length, rows: parsed.rows.length, skippedBlocks: parsed.skipped.length, ...counts}, null, 2));
