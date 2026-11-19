import fs from 'node:fs';
import path from 'node:path';
import {workerConfig} from '../../config.ts';
import {under} from '../../runtime.ts';

/** Resolve a declared repository (read-only use) via the worker's named workspace roots. */
export function resolveRepo(job: any, repoId: string) {
  const ref = (job.project.repos ?? []).find((r: any) => r.id === repoId);
  if (!ref) throw Error('Unknown repository ' + repoId);
  const base = workerConfig.workspaceRoots[ref.workspace];
  if (!base) throw Error(`Workspace ${ref.workspace} is not configured (testingagent worker configure --workspace ${ref.workspace}=/path)`);
  return under(base, path.join(base, ref.path));
}

/** Files that TestingAgent never reads from target repositories. */
export const FORBIDDEN_REPO_PATH = /(^|\/)(\.env[^/]*|\.secrets|.*\.(pem|key|jks|keystore|p12|p8)|keystore\.properties|local\.properties|google-services\.json|GoogleService-Info\.plist)$|(^|\/)(\.git|node_modules|build|\.venv[^/]*|__pycache__)(\/|$)/;

export function readRepoFile(root: string, relative: string) {
  if (FORBIDDEN_REPO_PATH.test(relative)) throw Error('Refusing to read a protected file: ' + relative);
  return fs.readFileSync(under(root, path.join(root, relative)), 'utf8');
}

/** Admin API call sites (same extraction as NepoLive-Admin scripts/spec-diff.mjs, performed read-only). */
export function adminCallsites(adminRoot: string) {
  const dir = path.join(adminRoot, 'src/services/api');
  const out: {path: string; file: string}[] = [];
  for (const f of fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.endsWith('.ts')) : []) {
    const src = readRepoFile(adminRoot, path.join('src/services/api', f));
    for (const m of src.matchAll(/['"`](\/api\/v1\/[^'"`\s)]+)['"`]/g)) out.push({path: m[1], file: f});
  }
  return out;
}

/**
 * Flutter REST call sites from `const kUrlX = '/path'` constants. Paths under a configured service prefix
 * (e.g. /msg, /chat) are origin-relative; all others are appended to the main /api/v1 base.
 */
export function flutterCallsites(flutterRoot: string, servicePrefixes: string[] = []) {
  const src = readRepoFile(flutterRoot, 'lib/api/endpoints.dart');
  return [...src.matchAll(/const\s+(kUrl\w+)\s*=\s*['"](\/[^'"]*)['"]/g)].map(m => ({
    name: m[1],
    path: servicePrefixes.some(p => m[2].startsWith(p + '/')) ? m[2] : '/api/v1' + m[2],
  }));
}
