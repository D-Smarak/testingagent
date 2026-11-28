import fs from 'node:fs';
import path from 'node:path';
import type {Command} from 'commander';
import {isAllowlistedPackage, projectV2Schema} from '../../../contracts/src/index.ts';
import {root} from '../paths.ts';
import {adminApi, show} from '../api.ts';

/**
 * Scaffold a starter Manifest v2 + Spec Sheet for a repository. Read-only: only well-known marker files are
 * read (never .env*, keys or secrets). Defaults are safe: local loopback environment, no mutating HTTP, no
 * fuzz/race/load, report-only repairs, no accounts (they are added to OpenBao by the owner), no suppressions.
 */
const SECRETISH = /(^|\/)(\.env[^/]*|\.secrets|.*\.(pem|key|jks|keystore|p12|p8)|key\.properties|local\.properties|google-services\.json|GoogleService-Info\.plist)$/i;
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'project';

function read(repo: string, rel: string) {
  if (SECRETISH.test(rel)) return undefined;
  const file = path.join(repo, rel);
  try {
    return fs.statSync(file).isFile() && fs.statSync(file).size < 512 * 1024 ? fs.readFileSync(file, 'utf8') : undefined;
  } catch {
    return undefined;
  }
}

export function detectStack(repo: string) {
  const tags = new Set<string>();
  const notes: string[] = [];
  const pkg = read(repo, 'package.json');
  let deps: Record<string, string> = {};
  if (pkg) {
    try {
      const j = JSON.parse(pkg);
      deps = {...j.dependencies, ...j.devDependencies};
    } catch {}
    tags.add('node');
    if (deps.typescript || read(repo, 'tsconfig.json')) tags.add('typescript');
    if (deps.react && (deps.vite || deps['react-router'] || deps['react-router-dom'] || deps['react-scripts'])) tags.add('react-spa');
  }
  const pubspec = read(repo, 'pubspec.yaml');
  if (pubspec) {
    tags.add('dart');
    if (/^\s+flutter:\s*$/m.test(pubspec) || /sdk:\s*flutter/.test(pubspec)) tags.add('flutter');
  }
  const pyReqs = ['requirements.txt', 'pyproject.toml', 'setup.cfg'].map(f => read(repo, f) ?? '').join('\n');
  if (read(repo, 'manage.py') || /django/i.test(pyReqs)) tags.add('python');
  if (/djangorestframework/i.test(pyReqs)) tags.add('django-drf');
  else if (/django/i.test(pyReqs) || read(repo, 'manage.py')) tags.add('django');
  if (/drf-spectacular/i.test(pyReqs)) notes.push('drf-spectacular detected: the live schema is usually served at /api/schema/. If the project uses a custom authentication class, set undeclaredSecurity: "protected" after confirming protected views omit `security`.');
  // Android flavors: application ids are only kept when they are on the exact allowlist.
  const gradle = read(repo, 'android/app/build.gradle') ?? read(repo, 'android/app/build.gradle.kts') ?? '';
  const flavors: Record<string, {packageName: string; entrypoint: string}> = {};
  const baseId = gradle.match(/applicationId\s*=?\s*["']([\w.]+)["']/)?.[1];
  for (const flavor of ['dev', 'stg'] as const) {
    // Groovy `dev { ... }` and Kotlin DSL `create("dev") { ... }`; a flavor may set a suffix or a full applicationId.
    const block = gradle.match(new RegExp(`(?:create\\(\\s*["']${flavor}["']\\s*\\)|\\b${flavor})\\s*\\{([^}]*)\\}`))?.[1] ?? '';
    const full = block.match(/applicationId\s*=?\s*["']([\w.]+)["']/)?.[1];
    const suffix = block.match(/applicationIdSuffix\s*=?\s*["']([\w.]*)["']/)?.[1];
    const pkgName = full ?? (baseId && suffix !== undefined ? baseId + suffix : undefined);
    const entry = ['lib/main_' + flavor + '.dart', 'lib/main.dart'].find(e => read(repo, e) !== undefined);
    if (pkgName && entry) {
      if (isAllowlistedPackage(pkgName)) flavors[flavor] = {packageName: pkgName, entrypoint: entry};
      else notes.push(`Android flavor ${flavor} (${pkgName}) is not on the device allowlist; it was left out. Extending the allowlist is an owner decision.`);
    }
  }
  const specs = ['openapi.yaml', 'openapi.json', 'openapi.yml', 'docs/openapi.yaml', 'api.yaml'].filter(f => read(repo, f) !== undefined);
  return {tags: [...tags].sort(), flavors, specs, notes};
}

export function scaffoldManifest(repoPath: string, opts: {name?: string; workspace?: string; origin?: string} = {}) {
  const repo = path.resolve(repoPath);
  if (!fs.existsSync(repo) || !fs.statSync(repo).isDirectory()) throw Error('Repository path does not exist');
  const name = slug(opts.name ?? path.basename(repo));
  const workspace = opts.workspace ?? 'workspace';
  const {tags, flavors, specs, notes} = detectStack(repo);
  const repoId = slug(path.basename(repo));
  const origin = opts.origin ?? 'http://127.0.0.1:8000';
  const targets: any[] = [];
  if (tags.includes('react-spa')) targets.push({kind: 'web', id: 'web', environment: 'local', basePath: '/', routeSeeds: ['/'], viewports: ['web-desktop', 'web-mobile']});
  if (tags.includes('django-drf') || tags.includes('django')) targets.push({kind: 'api', id: 'api', environment: 'local', schemaPath: '/api/schema/', committedSpecs: specs.filter(s => s.endsWith('.json')).map(p => ({repo: repoId, path: p})), idor: [], raceProbes: [], clients: [], wsAuthEndpoints: []});
  if (tags.includes('flutter') && Object.keys(flavors).length) targets.push({kind: 'flutter', id: 'mobile', environment: 'local', repo: repoId, flavors, deepLinks: {schemes: [], hosts: []}});
  else if (tags.includes('flutter')) notes.push('Flutter app detected without an allowlisted dev/stg flavor; no Flutter target was generated.');
  const manifest = {
    schemaVersion: 2, name,
    repos: [{id: repoId, workspace, path: '.'}],
    environments: [{name: 'local', kind: 'local', origin, tls: {allowSelfSigned: false}, forbiddenExternalHosts: [], accounts: {},
      safety: {allowMutatingHttp: false, allowFuzz: false, allowRace: false, allowLoad: false, allowFaultInjection: false, allowClearState: false, allowedRepairPolicies: ['report'], maxRequestsPerMinute: 60, requireCanaryAccounts: false}}],
    targets, suites: {}, repairPolicy: 'report', stackTags: tags,
    invariants: [{id: 'no-cross-user-access', statement: "A signed-in user must never read or modify another user's private data.", surfaces: ['api'], severity: 'P1'}],
    suppressions: [],
  };
  const parsed = projectV2Schema.safeParse(manifest);
  if (!parsed.success) throw Error('Scaffolded manifest failed validation: ' + parsed.error.message.slice(0, 300));
  return {manifest, notes, workspaceHint: `testingagent worker configure --workspace ${workspace}=${path.dirname(repo)}`};
}

export function register(program: Command) {
  program
    .command('init')
    .description('Scaffold a starter Manifest v2 + Spec Sheet for a repository (read-only inspection, safe loopback defaults)')
    .argument('[repo-path]')
    .option('--quick', 'M9: scaffold from a RUNNING local app (--url), register it and print the MCP/skills one-liners')
    .option('--url <url>', 'With --quick: loopback URL of the running app, e.g. http://127.0.0.1:3000')
    .option('--openapi <path-or-url>', 'With --quick: OpenAPI document path/URL on the same origin')
    .option('--no-register', 'With --quick: write the manifest without registering it')
    .option('--name <name>', 'Project name (default: repository directory name)')
    .option('--workspace <name>', 'Worker workspace name for the repository', 'workspace')
    .option('--origin <url>', 'Local loopback origin of the running app', 'http://127.0.0.1:8000')
    .option('--out <file>', 'Where to write the manifest (default targets/<name>/project.json)')
    .option('--force', 'Overwrite an existing manifest')
    .action(async (repoPath, opts) => {
      if (opts.quick) {
        if (!opts.url) throw Error('init --quick needs --url <loopback url of the running app>');
        const {quickScaffold, writeManifest} = await import('../quick-scaffold.ts');
        const r = await quickScaffold({url: opts.url, name: opts.name, repo: repoPath, openapi: opts.openapi});
        const out = writeManifest(root, r.manifest, !!opts.force);
        const registered = opts.register !== false ? await adminApi('/projects', r.manifest).then(p => p.id as string) : null;
        show({written: out, registered, elapsedMs: r.elapsedMs, routes: r.routes.length, healthPath: r.healthPath, schemaPath: r.schemaPath, apiOperations: r.apiOperations,
          features: r.features, notes: r.notes, next: [
            `claude mcp add testingagent -- ${path.join(root, 'bin/testingagent')} mcp --project ${r.manifest.name}`,
            `testingagent skills --target claude-code --dir <your repo>`,
            `testingagent test ${r.manifest.name} --engine web --target web --wait`]});
        return;
      }
      if (!repoPath) throw Error('Pass a repository path (or use --quick --url <loopback url>)');
      const {manifest, notes, workspaceHint} = scaffoldManifest(repoPath, opts);
      const out = path.resolve(opts.out ?? path.join(root, 'targets', manifest.name, 'project.json'));
      if (fs.existsSync(out) && !opts.force) throw Error(`${out} exists; pass --force to overwrite`);
      fs.mkdirSync(path.dirname(out), {recursive: true});
      fs.writeFileSync(out, JSON.stringify(manifest, null, 2) + '\n');
      show({written: out, stackTags: manifest.stackTags, targets: manifest.targets.map((t: any) => `${t.kind}:${t.id}`), next: [workspaceHint, 'Add synthetic accounts to OpenBao and reference them under environments[].accounts', `testingagent project add --file ${out}`], notes});
    });
}
