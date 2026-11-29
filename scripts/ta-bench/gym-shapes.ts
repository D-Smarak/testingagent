// W10 X1.1 — freeze or check the five `ta-gym` shapes (`scripts/ta-bench/gym-shapes.json`).
//   npx tsx scripts/ta-bench/gym-shapes.ts           # check: regenerate every shape and compare its sha256
//   npx tsx scripts/ta-bench/gym-shapes.ts --write   # refreeze (only together with a GYM_SHAPE_VERSION bump)
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {GYM_SHAPE_VERSION} from '../../packages/worker/src/gym/shape-model.ts';
import {GYM_SHAPE_NAMES, shapeManifestEntry, type ShapeManifestEntry} from './gym/shapes.ts';

export const MANIFEST_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'gym-shapes.json');

export type GymShapeManifest = {version: number; generator: string; shapes: ShapeManifestEntry[]};

export function currentManifest(): GymShapeManifest {
  return {version: GYM_SHAPE_VERSION, generator: 'scripts/ta-bench/gym/shapes.ts', shapes: GYM_SHAPE_NAMES.map((n) => shapeManifestEntry(n))};
}

export function checkManifest(file = MANIFEST_PATH): {ok: boolean; problems: string[]} {
  const frozen = JSON.parse(fs.readFileSync(file, 'utf8')) as GymShapeManifest;
  const now = currentManifest();
  const problems: string[] = [];
  if (frozen.version !== now.version) problems.push(`manifest version ${frozen.version} != generator version ${now.version}`);
  for (const s of now.shapes) {
    const f = frozen.shapes.find((x) => x.name === s.name);
    if (!f) { problems.push(`${s.name}: missing from manifest`); continue; }
    if (f.sha256 !== s.sha256) problems.push(`${s.name}: sha256 ${s.sha256} != frozen ${f.sha256}`);
  }
  return {ok: problems.length === 0, problems};
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  if (process.argv.includes('--write')) {
    fs.writeFileSync(MANIFEST_PATH, JSON.stringify(currentManifest(), null, 2) + '\n');
    console.log(`wrote ${MANIFEST_PATH}`);
  } else {
    const r = checkManifest();
    for (const s of currentManifest().shapes) console.log(`${s.name.padEnd(10)} ${s.sha256} routes=${s.routes} reachable=${s.reachableRoutes} arg=${s.argumentRoutes} plants=${s.plants}`);
    if (!r.ok) { console.error(r.problems.join('\n')); process.exit(1); }
    console.log('gym shapes match the frozen manifest');
  }
}
