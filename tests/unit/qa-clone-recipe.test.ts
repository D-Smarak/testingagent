import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {parse} from 'yaml';

// Static checks of the qa-clone recipe (task K3.1, docs/fleet/CONTRACTS.md sections 2-3, DECISIONS.md D-9).
// Nothing here starts a container: the compose file is parsed, and gen-config.py runs into a temporary directory.

const dir = resolve(import.meta.dirname, '../../targets/nepolive/qa-clone');
const composeText = readFileSync(join(dir, 'compose.yaml'), 'utf8');
// The file without comment lines: what compose actually reads.
const composeCode = composeText.split('\n').filter(l => !l.trim().startsWith('#')).join('\n');
type Service = {
  image?: string; build?: unknown; ports?: string[]; env_file?: string[]; volumes?: string[]; healthcheck?: unknown;
  mem_limit?: string; cpus?: number; restart?: string; environment?: Record<string, string>; networks?: unknown;
  profiles?: string[];
};
const compose = parse(composeText, {merge: true}) as {
  name: string; services: Record<string, Service>; volumes: Record<string, {name: string}>;
  networks: Record<string, {name: string; internal?: unknown}>;
};
const services = Object.entries(compose.services);
const ONE_SHOT = new Set(['nepolive_messaging_migrate']);

function genConfig(args: string[], env: Record<string, string>) {
  const r = spawnSync('python3', ['-I', join(dir, 'gen-config.py'), ...args], {env: {PATH: process.env.PATH ?? '', ...env}, encoding: 'utf8'});
  return {status: r.status, out: r.stdout, err: r.stderr};
}
function parseEnv(text: string) {
  const out = new Map<string, string>();
  for (const line of text.split('\n')) {
    if (!line) continue;
    const i = line.indexOf('=');
    out.set(line.slice(0, i), line.slice(i + 1));
  }
  return out;
}
function inertTable() {
  const r = genConfig(['inert-list'], {});
  assert.equal(r.status, 0, r.err);
  return r.out.trim().split('\n').map(line => {
    const [kind, name, value] = line.split('\t');
    return {kind: kind!, name: name!, value: value!};
  });
}

test('project name is nepolive-qa and nginx TLS binds 127.0.0.1:9443 only', () => {
  assert.equal(compose.name, 'nepolive-qa');
  assert.deepEqual(compose.services.nginx!.ports, ['127.0.0.1:9443:443']);
  assert.deepEqual(compose.services.mailpit!.ports, ['127.0.0.1:19825:8025']);
  const publishing = services.filter(([, s]) => s.ports?.length).map(([n]) => n).sort();
  assert.deepEqual(publishing, ['mailpit', 'nginx'], 'only nginx and the Mailpit UI are published');
});

test('every published port binds 127.0.0.1', () => {
  for (const [name, s] of services) {
    for (const p of s.ports ?? []) {
      assert.equal(typeof p, 'string', `${name}: use the short "127.0.0.1:host:container" form`);
      assert.match(p, /^127\.0\.0\.1:\d+:\d+$/, `${name} publishes ${p}`);
    }
  }
  // No long-form port mapping and no host networking anywhere in the file.
  assert.doesNotMatch(composeCode, /host_ip:|published:|network_mode:/);
});

test('app containers have no egress: qa_internal is internal by default, only nginx and Mailpit join qa_edge', () => {
  assert.equal(compose.networks.qa_internal!.name, 'nepolive-qa_internal');
  assert.equal(compose.networks.qa_internal!.internal, '${QA_INTERNAL_NETWORK:-true}');
  for (const [name, s] of services) {
    const nets = Array.isArray(s.networks) ? s.networks : Object.keys((s.networks ?? {}) as object);
    assert.ok(nets.includes('qa_internal'), `${name} must be on qa_internal`);
    if (nets.includes('qa_edge')) assert.ok(['nginx', 'mailpit'].includes(name), `${name} must not join qa_edge`);
  }
});

test('no NepoLive .env file or staging secret file is ever referenced as a source', () => {
  for (const [name, s] of services) {
    for (const f of s.env_file ?? []) {
      assert.match(f, /^\$\{QA_CONFIG_DIR:\?[^}]*\}\/[a-z]+\.env$/, `${name}: env_file ${f} must come from $QA_CONFIG_DIR`);
    }
    for (const v of s.volumes ?? []) {
      const source = v.split(':')[0]!;
      assert.doesNotMatch(source, /(^|\/)\.env/, `${name}: mounts ${source}`);
    }
  }
  // Staging's env file, its secret directory (push keys, Apple key, htpasswd) and host certificates are absent.
  assert.doesNotMatch(composeCode, /\.env\.dev|OPS_SECRETS_DIR|apple-signin|firebase-service-account|AuthKey_|\/etc\/letsencrypt/);
  // Scripts never read, source or copy a .env file; up.sh only tests for its presence (by name) to refuse a build.
  for (const file of readdirSync(dir).filter(f => f.endsWith('.sh') || f.endsWith('.py'))) {
    const text = readFileSync(join(dir, file), 'utf8');
    assert.doesNotMatch(text, /(source|cat|cp|<|open\()\s*[^\n]*\/\.env\b/, `${file} reads a .env file`);
  }
  assert.match(readFileSync(join(dir, 'up.sh'), 'utf8'), /\[\[ -e "\$QA_SRC\/\$repo\/\.env" \]\]/);
});

test('built images are named nepolive-qa-* and never pulled; volumes are fresh nepolive-qa_* volumes', () => {
  for (const [name, s] of services) {
    if (s.build || s.image?.startsWith('nepolive-qa-')) {
      assert.match(s.image ?? '', /^nepolive-qa-[a-z]+:/, `${name} image`);
      assert.equal((s as {pull_policy?: string}).pull_policy, 'never', `${name} pull_policy`);
    } else {
      assert.match(s.image ?? '', /^docker\.io\//, `${name}: third-party images are fully qualified for Podman`);
    }
  }
  for (const [key, v] of Object.entries(compose.volumes)) {
    assert.equal(v.name, `nepolive-qa_${key}`);
    assert.ok(!('external' in v), `${key} must not be external`);
  }
});

test('every service has CPU and memory limits; every long-running service has a healthcheck', () => {
  for (const [name, s] of services) {
    assert.ok(s.mem_limit, `${name} mem_limit`);
    assert.ok(typeof s.cpus === 'number' && s.cpus > 0, `${name} cpus`);
    if (!ONE_SHOT.has(name)) assert.ok(s.healthcheck, `${name} healthcheck`);
  }
  assert.deepEqual(compose.services.nepolive_admin!.profiles, ['admin']);
});

test('nginx never reaches T3 or real hosts: closed loopback gateway and localhost names', () => {
  const env = compose.services.nginx!.environment!;
  assert.equal(env.T3_GATEWAY, '127.0.0.1');
  assert.equal(env.PUBLIC_HOST, 'localhost');
  assert.match(env.CODE_HOST!, /\.invalid$/);
  assert.match(env.NGINX_TLS_CERTIFICATE!, /^\/etc\/nginx\/qa-tls\//);
});

test('lifecycle scripts refuse any user but ta-svc', () => {
  const common = readFileSync(join(dir, 'common.sh'), 'utf8');
  assert.match(common, /if \[\[ "\$\(id -un\)" != "ta-svc" \]\]; then/);
  for (const s of ['up.sh', 'down.sh', 'status.sh', 'reset.sh']) {
    assert.match(readFileSync(join(dir, s), 'utf8'), /^source "\$\(cd "\$\(dirname "\$\{BASH_SOURCE\[0\]\}"\)" && pwd\)\/common\.sh"$/m, s);
  }
  assert.match(readFileSync(join(dir, 'reset.sh'), 'utf8'), /re-run with --yes/);
});

test('gen-config writes 0600 files with random internal credentials, Mailpit email and every provider inert', () => {
  const a = mkdtempSync(join(tmpdir(), 'qa-cfg-a-'));
  const b = mkdtempSync(join(tmpdir(), 'qa-cfg-b-'));
  try {
    const ra = genConfig([], {QA_CONFIG_DIR: a, HOME: a});
    const rb = genConfig([], {QA_CONFIG_DIR: b, HOME: b});
    assert.equal(ra.status, 0, ra.err);
    assert.equal(rb.status, 0, rb.err);
    assert.equal(statSync(a).mode & 0o777, 0o700);
    const files = ['postgres.env', 'rabbitmq.env', 'minio.env', 'server.env', 'messaging.env', 'chat.env', 'admin.credentials'];
    const envA = new Map(files.map(f => [f, parseEnv(readFileSync(join(a, f), 'utf8'))]));
    const envB = new Map(files.map(f => [f, parseEnv(readFileSync(join(b, f), 'utf8'))]));
    for (const f of files) assert.equal(statSync(join(a, f)).mode & 0o777, 0o600, `${f} mode`);

    // Random, different per generation, long enough, and never printed.
    const secrets = [['postgres.env', 'POSTGRES_PASSWORD'], ['rabbitmq.env', 'RABBITMQ_DEFAULT_PASS'], ['minio.env', 'MINIO_ROOT_PASSWORD'],
      ['server.env', 'SECRET_KEY'], ['admin.credentials', 'ADMIN_PASSWORD']] as const;
    for (const [f, k] of secrets) {
      const va = envA.get(f)!.get(k)!;
      assert.ok(va.length >= 24, `${f} ${k} length`);
      assert.notEqual(va, envB.get(f)!.get(k), `${f} ${k} must be random`);
      assert.ok(!ra.out.includes(va) && !ra.err.includes(va), `${k} printed`);
    }
    // One SECRET_KEY across API, messaging and chat (it signs and verifies the HS256 JWTs).
    const key = envA.get('server.env')!.get('SECRET_KEY');
    assert.equal(envA.get('messaging.env')!.get('SECRET_KEY'), key);
    assert.equal(envA.get('chat.env')!.get('SECRET_KEY'), key);
    // Internal credentials line up across files.
    assert.equal(envA.get('server.env')!.get('DB_PASSWORD'), envA.get('postgres.env')!.get('POSTGRES_PASSWORD'));
    assert.equal(envA.get('server.env')!.get('AWS_SECRET_ACCESS_KEY'), envA.get('minio.env')!.get('MINIO_ROOT_PASSWORD'));
    // Second run keeps values (idempotent).
    assert.equal(genConfig([], {QA_CONFIG_DIR: a, HOME: a}).status, 0);
    assert.equal(parseEnv(readFileSync(join(a, 'server.env'), 'utf8')).get('SECRET_KEY'), key);

    // Email: Mailpit over plain SMTP inside the stack, Resend off, synthetic sender.
    for (const f of ['server.env', 'messaging.env']) {
      const e = envA.get(f)!;
      assert.equal(e.get('EMAIL_BACKEND'), 'django.core.mail.backends.smtp.EmailBackend');
      assert.equal(e.get('EMAIL_HOST'), 'mailpit');
      assert.equal(e.get('EMAIL_PORT'), '1025');
      assert.match(e.get('DEFAULT_FROM_EMAIL')!, /@qa-clone\.invalid>$/);
    }
    // Every inert provider name is present and inert in each app env file.
    const table = inertTable();
    assert.ok(table.length >= 60);
    for (const f of ['server.env', 'messaging.env', 'chat.env']) {
      const e = envA.get(f)!;
      for (const {name, value} of table) {
        assert.ok(e.has(name), `${f} lacks ${name}`);
        const v = e.get(name)!;
        if (value === 'empty') assert.equal(v, '', `${f} ${name} must be empty`);
        else if (value === 'closed-loopback-url') assert.match(v, /^http:\/\/127\.0\.0\.1:9\//, `${f} ${name}`);
        else assert.equal(v, value, `${f} ${name}`);
      }
    }
    // The categories the contract names are all covered.
    const kinds = new Set(table.map(t => t.kind));
    for (const k of ['sms', 'push', 'payments', 'streaming', 'oauth', 'storage', 'telemetry', 'email-api']) assert.ok(kinds.has(k), k);
    // Every generated value is either internal topology, the origin, or inert: no real NepoLive host anywhere.
    for (const f of files) {
      for (const [k, v] of envA.get(f)!) assert.doesNotMatch(v, /nepolive\.com|r2\.cloudflarestorage|amazonaws|khalti\.com|esewa|paypal\.com|stripe\.com/i, `${f} ${k}`);
    }
  } finally {
    rmSync(a, {recursive: true, force: true});
    rmSync(b, {recursive: true, force: true});
  }
});

test('README lists every inert provider variable', () => {
  const readme = readFileSync(join(dir, 'README.md'), 'utf8');
  for (const {name} of inertTable()) assert.ok(readme.includes(`\`${name}\``), `README misses ${name}`);
});

test('gen-config --check finds new names in settings code, skips .env files and never creates secrets', () => {
  const src = mkdtempSync(join(tmpdir(), 'qa-src-'));
  const cfg = join(src, 'cfg-not-created');
  try {
    const files: Record<string, string> = {
      'server/Nepolive/settings.py': 'import os\nA = os.getenv("SECRET_KEY")\nB = os.getenv("QA_FIXTURE_NEW_PROVIDER_TOKEN")\n# C = os.getenv("QA_FIXTURE_COMMENTED")\n',
      'server/Nepolive/.env.settings.py': 'X = os.getenv("QA_FIXTURE_FROM_ENV_FILE")\n',
      'server/apps/x.py': 'import os\nos.environ.get("STRIPE_SECRET_KEY")\n',
      'chat/livechat/settings.py': 'import os\nos.getenv("REDIS_HOST")\n',
      'chat/livechat_app/x.py': '',
      'messaging/config/settings.py': 'import os\nos.getenv("PRIVATE_DB_NAME")\n',
      'messaging/chat/x.py': '',
      'admin/src/x.ts': 'import.meta.env.VITE_API_URL\n',
      'infra/docker-compose.dev.yaml': 'services:\n  api:\n    environment:\n      DB_HOST: postgres\n      QA_FIXTURE_COMPOSE_NAME: x\n    restart: no\n',
    };
    for (const [p, body] of Object.entries(files)) {
      mkdirSync(join(src, p, '..'), {recursive: true});
      writeFileSync(join(src, p), body);
    }
    const r = genConfig(['--check'], {QA_SRC: src, QA_CONFIG_DIR: cfg, HOME: src});
    assert.equal(r.status, 1, r.out + r.err);
    assert.match(r.out, /UNRESOLVED QA_FIXTURE_NEW_PROVIDER_TOKEN \(server\)/);
    assert.match(r.out, /UNRESOLVED QA_FIXTURE_COMPOSE_NAME \(infra-compose\)/);
    assert.doesNotMatch(r.out, /QA_FIXTURE_FROM_ENV_FILE|QA_FIXTURE_COMMENTED|UNRESOLVED (SECRET_KEY|STRIPE_SECRET_KEY|REDIS_HOST|VITE_API_URL)/);
    assert.throws(() => statSync(cfg), '--check must not write configuration');
  } finally {
    rmSync(src, {recursive: true, force: true});
  }
});
