import fs from 'node:fs';
import path from 'node:path';

export type Licensed = {name: string; version: string; licence: string};

/** Licences that ask a company to publish its own code or forbid business use. LGPL and MPL parts may be used unchanged. */
const RESTRICTIVE = /^(AGPL|GPL|SSPL|BUSL|CC-BY-NC|Commons-Clause|Elastic)/i;
/** `MIT OR GPL-3.0` leaves a free choice; `MIT AND GPL-3.0` does not. */
export function isRestrictive(licence: string): boolean {
  const flat = licence.replace(/[()]/g, ' ').trim();
  return flat.split(/\s+OR\s+/i).every(choice => choice.split(/\s+AND\s+/i).some(part => RESTRICTIVE.test(part.trim())));
}

/** Runtime packages of an npm lock file (version 2 or 3). Tools used only for development are not shipped. */
export function npmLicences(lock: string): Licensed[] {
  return Object.entries(JSON.parse(lock).packages ?? {}).flatMap(([at, p]: [string, any]) => !at || p.dev || p.link ? [] :
    [{name: at.slice(at.lastIndexOf('node_modules/') + 13), version: String(p.version ?? ''), licence: typeof p.license === 'string' ? p.license : ''}]);
}

const CLASSIFIER: [RegExp, string][] = [[/Affero/i, 'AGPL'], [/Lesser|Library or Lesser/i, 'LGPL'], [/General Public License|\bGPL/i, 'GPL']];
/** Installed Python packages: the licence of each `METADATA` file. The whole text of a licence in it is cut to its name. */
export function pythonLicences(dir: string): Licensed[] {
  return fs.readdirSync(dir).filter(d => d.endsWith('.dist-info') && fs.existsSync(path.join(dir, d, 'METADATA'))).sort().map(d => {
    const head = fs.readFileSync(path.join(dir, d, 'METADATA'), 'utf8').split(/\r?\n\r?\n/)[0];
    const field = (name: string) => new RegExp(`^${name}: (.*)$`, 'mi').exec(head)?.[1].trim() ?? '';
    const classifiers = [...head.matchAll(/^Classifier: License :: (?:OSI Approved :: )?(.+)$/gm)].map(m => CLASSIFIER.find(([re]) => re.test(m[1]))?.[1] ?? m[1]);
    const free = field('License');
    return {name: field('Name'), version: field('Version'), licence: field('License-Expression') || classifiers.join(' OR ') || (CLASSIFIER.find(([re]) => re.test(free))?.[1] ?? free.slice(0, 60))};
  });
}

/** What can be read of a repository's licences, and where nothing could be read. */
export function repoLicences(root: string, pythonDirs: string[]): {packages: Licensed[]; sources: string[]} {
  const packages: Licensed[] = [], sources: string[] = [], lock = path.join(root, 'package-lock.json');
  if (fs.existsSync(lock)) { 
    // Some packages have no licence in the lock file; the installed copy names it.
    packages.push(...npmLicences(fs.readFileSync(lock, 'utf8')).map(p => {
      if (p.licence) return p;
      try { return {...p, licence: String(JSON.parse(fs.readFileSync(path.join(root, 'node_modules', p.name, 'package.json'), 'utf8')).license ?? '')}; } catch { return p; }
    }));
    sources.push('package-lock.json'); }
  for (const d of pythonDirs) { const found = pythonLicences(path.join(root, d)); if (found.length) { packages.push(...found); sources.push(d); } }
  return {packages, sources};
}
