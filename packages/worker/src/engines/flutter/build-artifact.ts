import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {hashFile, state, under} from '../../runtime.ts';

/**
 * A local flutter-build output, identified by its build job and exact SHA-256 (never by name or path from input).
 * Returns the APK and its build identity record, or undefined when no file with that digest exists.
 */
/** ABIs for which the APK ships Flutter's engine (lib/<abi>/libflutter.so). */
export function flutterEngineAbis(apk: string) {
  const r = spawnSync('python3', ['-I', '-c', 'import sys,zipfile;print("\\n".join(n.split("/")[1] for n in zipfile.ZipFile(sys.argv[1]).namelist() if n.startswith("lib/") and n.endswith("/libflutter.so")))', apk], {encoding: 'utf8', timeout: 60000});
  return r.status === 0 ? r.stdout.split('\n').map(s => s.trim()).filter(Boolean) : [];
}

export async function locateBuildApk(buildJobId: unknown, digest: unknown) {
  if (typeof buildJobId !== 'string' || !/^[a-f0-9-]{36}$/.test(buildJobId) || typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) return undefined;
  const buildRoot = path.join(state, 'spool', buildJobId);
  const attempts = fs.existsSync(buildRoot) ? fs.readdirSync(buildRoot, {withFileTypes: true})
    .filter(entry => entry.isDirectory() && /^[a-f0-9-]{36}$/.test(entry.name)).map(entry => entry.name) : [];
  for (const attempt of attempts)
    for (const name of fs.readdirSync(path.join(buildRoot, attempt)).filter(n => n.endsWith('.apk'))) {
      const local = under(buildRoot, path.join(buildRoot, attempt, name));
      if ((await hashFile(local)).sha256 !== digest) continue;
      const identityFile = path.join(path.dirname(local), 'build-identity.json');
      const identity = fs.existsSync(identityFile) ? JSON.parse(fs.readFileSync(under(buildRoot, identityFile), 'utf8')) : undefined;
      return {apk: local, identity, buildRoot};
    }
  return undefined;
}
