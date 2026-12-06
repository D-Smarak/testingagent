import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {Readable} from 'node:stream';
import {spawnSync} from 'node:child_process';
import {
  EXPORT_LIMITS, exportRedact, exportRedactDeep, logExcerpt, safeName, scopeAllows, shareStatus,
} from '../../packages/contracts/src/export-bundle.ts';

/**
 * D-42 export and share. Pure parts (redaction, excerpts, scope/expiry) plus the coordinator routes through `app.inject`
 * against an in-memory fake pg pool and a fake S3 (like c1-developer-role.test.ts). The coordinator is imported with
 * TESTINGAGENT_ROOT and TA_SHARE_DIR pointing at throwaway folders, so no real runtime file or shared folder is touched.
 */

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-d42-'));
const ROOT = path.join(TMP, 'root'), SHARE = path.join(TMP, 'share');
fs.mkdirSync(path.join(ROOT, 'docs/fleet/handoffs'), {recursive: true});
fs.mkdirSync(SHARE, {recursive: true});
fs.chmodSync(SHARE, 0o750);
fs.writeFileSync(path.join(ROOT, 'docs/fleet/handoffs/20261206-1200-contabo-to-t3-hello.md'), '# Hello T3\n');
process.env.TESTINGAGENT_ROOT = ROOT;
process.env.TA_SHARE_DIR = SHARE;

const {buildApp} = await import('../../apps/coordinator/src/app.ts');
const {runtime, digest, DEFAULT_ALLOWED_ORIGINS} = await import('../../apps/coordinator/src/config.ts');
const {tarGzStream, assertRelativePath, archiveEntries, buildFindingItem} = await import('../../apps/coordinator/src/services/export-bundle.ts');
const {onHostRequest} = await import('../../apps/coordinator/src/services/shares.ts');

/* ---------- redaction ---------- */

test('exportRedact hides credentials, tokens, IPs, tailnet hosts, emails and phones; keeps dates, loopback and ids', () => {
  const secrets = [
    'Authorization: Bearer abcdefghijklmnop', 'tad_' + 'a'.repeat(64), 'tas_' + 'b'.repeat(64), 'sk-or-v1-abcdefghijklmnop',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlLXZhbHVl', 'password=hunter2xyz', '"api_key": "k-123456789"',
    'postgres://user:pa55word@db.internal:5432/app', '10.20.30.40', '2a01:4f8:c17:abcd::1', 'host.example-tailnet.ts.net', 'jane.doe@example.com', '+977 9812345678',
    'ghp_abcdefghijklmnopqrstuvwxyz0123',
  ];
  const text = secrets.join(' | ');
  const out = exportRedact(text);
  for (const s of ['abcdefghijklmnop', 'a'.repeat(64), 'b'.repeat(64), 'hunter2xyz', 'k-123456789', 'pa55word', '10.20.30.40', '2a01:4f8', 'example-tailnet', 'jane.doe', '9812345678', 'eyJhbGci', 'ghp_abc'])
    assert.ok(!out.includes(s), `leaked ${s} in ${out}`);
  const keep = 'Run 2026-12-06 at 12:30:45 on 127.0.0.1:18401, job 3f2b6c1e-1234-4abc-9def-0123456789ab, v1.2.3, 42 items';
  assert.equal(exportRedact(keep), keep);
  assert.equal(exportRedact(out), out, 'idempotent');
});

test('exportRedactDeep strips secret-bearing keys at any depth and keeps digests', () => {
  const sha = 'f'.repeat(64);
  const v = exportRedactDeep({a: {token: 'x', fence: 'y', headers: {cookie: 'z'}, note: 'mail ops@example.org'}, list: [{password: 'p', ok: 1}], sha256: sha, policy_snapshot: {dataClass: 1}, when: new Date(0)});
  assert.deepEqual(v, {a: {note: 'mail [email]'}, list: [{ok: 1}], sha256: sha, when: '1970-01-01T00:00:00.000Z'});
});

test('logExcerpt keeps interesting lines with context, redacts, and caps size', () => {
  const log = ['boot ok', 'GET /feed 200', 'connecting to 10.1.2.3', 'ERROR timeout calling /api/chat token=abcdef123', 'retry', 'idle', ...Array.from({length: 50}, (_, i) => `noise ${i}`)].join('\n');
  const ex = logExcerpt(log);
  assert.match(ex, /ERROR timeout/);
  assert.match(ex, /\[IP\]/);
  assert.ok(!ex.includes('abcdef123') && !ex.includes('noise 30'));
  const big = Array.from({length: 5000}, (_, i) => `E/App(${i}): crash at frame ${i} ` + 'x'.repeat(40)).join('\n');
  assert.ok(Buffer.byteLength(logExcerpt(big, 4096)) <= 4096 + 80);
  assert.equal(logExcerpt('\n\n'), '');
  assert.match(logExcerpt('a\nb\nc'), /c$/, 'no interesting line: the tail');
});

test('share scope and status: frozen ids only, expiry and revocation', () => {
  const scope = {incidentIds: ['i1'], jobIds: ['j1'], handoffs: false, includeScreenshots: true, includeLogs: true};
  assert.ok(scopeAllows(scope, 'incident', 'i1'));
  assert.ok(!scopeAllows(scope, 'incident', 'j1'));
  assert.ok(scopeAllows(scope, 'job', 'j1'));
  assert.ok(!scopeAllows(scope, 'job', undefined));
  assert.ok(!scopeAllows(scope, 'handoffs'));
  assert.ok(scopeAllows({...scope, handoffs: true}, 'handoffs'));
  assert.equal(shareStatus({expires_at: new Date(Date.now() + 1000)}), 'active');
  assert.equal(shareStatus({expires_at: new Date(Date.now() - 1000)}), 'expired');
  assert.equal(shareStatus({expires_at: new Date(Date.now() + 1000), revoked_at: new Date()}), 'revoked');
  assert.equal(safeName('../../etc/passwd'), 'etc-passwd');
});

test('onHostRequest: loopback socket and Host, no proxy headers', () => {
  const ok = {socket: {remoteAddress: '127.0.0.1'}, headers: {host: '127.0.0.1:18401'}};
  assert.ok(onHostRequest(ok));
  assert.ok(onHostRequest({socket: {remoteAddress: '::1'}, headers: {host: 'localhost:18401'}}));
  assert.ok(!onHostRequest({socket: {remoteAddress: '100.101.102.103'}, headers: {host: '127.0.0.1:18401'}}));
  assert.ok(!onHostRequest({socket: {remoteAddress: '203.0.113.5'}, headers: {host: '127.0.0.1:18401'}}), 'public source');
  assert.ok(onHostRequest({socket: {remoteAddress: '10.89.0.1'}, headers: {host: '127.0.0.1:18401'}}), 'rootless Podman gateway (port published on 127.0.0.1 only)');
  assert.ok(!onHostRequest({...ok, headers: {...ok.headers, 'x-forwarded-for': '100.64.0.1'}}), 'tailscale serve adds X-Forwarded-For');
  assert.ok(!onHostRequest({...ok, headers: {...ok.headers, 'tailscale-user-login': 'someone'}}));
  assert.ok(!onHostRequest({...ok, headers: {host: 'host.example-tailnet.ts.net'}}));
});

/* ---------- tar.gz ---------- */

const collect = async (s: NodeJS.ReadableStream) => { const c: Buffer[] = []; for await (const x of s as any) c.push(Buffer.from(x)); return Buffer.concat(c); };
const hasTar = spawnSync('tar', ['--version']).status === 0;

function untar(gz: Buffer): Record<string, Buffer> {
  const dir = fs.mkdtempSync(path.join(TMP, 'x-'));
  const file = path.join(dir, 'a.tar.gz');
  fs.writeFileSync(file, gz);
  const r = spawnSync('tar', ['-xzf', file, '-C', dir]);
  assert.equal(r.status, 0, String(r.stderr));
  const out: Record<string, Buffer> = {};
  const walk = (d: string) => { for (const n of fs.readdirSync(d)) { const p = path.join(d, n); if (fs.statSync(p).isDirectory()) walk(p); else if (p !== file) out[path.relative(dir, p)] = fs.readFileSync(p); } };
  walk(dir);
  return out;
}

test('tar.gz stream round-trips with system tar, including long paths; refuses traversal', {skip: !hasTar && 'no tar binary'}, async () => {
  const long = 'root/' + 'a'.repeat(90) + '/' + 'b'.repeat(90) + '.txt';
  const entries = [{path: 'root/x.txt', data: Buffer.from('hello')}, {path: long, data: Buffer.alloc(1500, 7)}, {path: 'root/empty', data: Buffer.alloc(0)}];
  const files = untar(await collect(tarGzStream(entries)));
  assert.equal(files['root/x.txt'].toString(), 'hello');
  assert.equal(files[long].length, 1500);
  assert.equal(files['root/empty'].length, 0);
  for (const bad of ['/abs', 'a/../b', '', 'a//b', 'a\\b']) assert.throws(() => assertRelativePath(bad));
});

/* ---------- fake database and evidence ---------- */

const PROJECT = crypto.randomUUID(), J0 = crypto.randomUUID(), J1 = crypto.randomUUID(), I0 = crypto.randomUUID(), I1 = crypto.randomUUID(), I2 = crypto.randomUUID();
const ART: any[] = [];
const OBJ = new Map<string, Buffer>();
const addArt = (job: string, name: string, data: Buffer, mime = 'application/octet-stream') => {
  const id = crypto.randomUUID(), key = `jobs/${job}/${name}`;
  ART.push({id, job_id: job, name, mime, size: data.length, object_key: key, created_at: new Date(Date.now() + ART.length), status: 'available'});
  OBJ.set(key, data);
  return id;
};
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), crypto.randomBytes(200)]);
const CHAT_SHOT = addArt(J1, 'shot-chat-pixel_7.png', PNG, 'image/png');
addArt(J1, 'shot-feed-pixel_7.png', PNG, 'image/png');
addArt(J1, 'explore-trace.json', Buffer.from(JSON.stringify([{step: 1, toRoute: '/chat', note: 'user bob@example.com from 203.0.113.9', token: 'zzz'}])), 'application/json');
addArt(J1, 'correlated-logs.txt', Buffer.from('ok\nERROR 500 from 198.51.100.7 Authorization: Bearer secretsecret123\nok\n'), 'text/plain');
addArt(J1, 'video.mp4', crypto.randomBytes(100), 'video/mp4');
addArt(J0, 'shot-root-ta-pixel.png', PNG, 'image/png');

const JOBS: Record<string, any> = {
  [J0]: {id: J0, project_id: PROJECT, engine: 'web', status: 'passed', data_class: 0, env_kind: 'local', lane: 'light', device_id: null, input: {routes: ['/']}, result: {summary: 'web ok'}, created_at: new Date(), updated_at: new Date(), fence: 'f'},
  [J1]: {id: J1, project_id: PROJECT, engine: 'mobile-explore', status: 'failed', data_class: 1, env_kind: 'staging', lane: 'heavy', device_id: 'emulator-5554', input: {}, result: {summary: 'chat failed for 10.0.0.8'}, created_at: new Date(), updated_at: new Date(), fence: 'f'},
};
const INC: Record<string, any> = {
  [I0]: {id: I0, project_id: PROJECT, job_id: J0, last_job_id: J0, title: 'Root page slow', severity: 'P3', status: 'detected', location: '/', surface: 'web', details: {}, occurrence_count: 1, fingerprint: 'a'.repeat(64)},
  [I1]: {id: I1, project_id: PROJECT, job_id: J1, last_job_id: J1, title: 'Chat send fails for alice@example.com', severity: 'P1', status: 'detected', location: '/chat', device_profile: 'pixel_7', surface: 'android', details: {ip: '172.16.5.4', authorization: 'x'}, occurrence_count: 2, fingerprint: 'b'.repeat(64)},
  [I2]: {id: I2, project_id: PROJECT, job_id: J1, last_job_id: J1, title: 'Not shared', severity: 'P2', status: 'detected', location: '/feed', surface: 'android', details: {}, occurrence_count: 1, fingerprint: 'c'.repeat(64)},
};

type Row = Record<string, any>;
class FakeDb {
  shares: Row[] = [];
  audits: Row[] = [];
  async connect() { return {query: (s: string, p?: any[]) => this.query(s, p), release() {}}; }
  async query(sql: string, p: any[] = []): Promise<{rows: Row[]; rowCount: number}> {
    const out = (rows: Row[]) => ({rows, rowCount: rows.length});
    const s = sql.replace(/\s+/g, ' ').trim();
    if (s.startsWith('SELECT id FROM workers WHERE token_hash') || s.startsWith('SELECT job_id FROM model_tokens') || s.startsWith('SELECT id, name FROM developer_tokens')) return out([]);
    if (s.startsWith('INSERT INTO audit_events')) { this.audits.push({action: p[1], subject: p[2], data: p[3]}); return out([]); }
    // shares
    if (s.startsWith('INSERT INTO export_shares')) {
      const row = {id: p[0], label: p[1], token_hash: p[2], scope: p[3], data_class: p[4], created_by: 'admin', created_at: new Date(), expires_at: new Date(Date.now() + p[5] * 3600_000), revoked_at: null, read_count: 0, last_read_at: null};
      this.shares.push(row);
      return out([{id: row.id, label: row.label, data_class: row.data_class, created_at: row.created_at, expires_at: row.expires_at}]);
    }
    if (s.startsWith('SELECT id,label,scope,data_class,created_at,expires_at,revoked_at FROM export_shares WHERE token_hash')) return out(this.shares.filter(r => r.token_hash === p[0]));
    if (s.startsWith('UPDATE export_shares SET read_count')) { const r = this.shares.find(x => x.id === p[0]); if (r) { r.read_count++; r.last_read_at = new Date(); } return out([]); }
    if (s.startsWith('UPDATE export_shares SET revoked_at')) {
      const r = this.shares.find(x => x.id === p[0] && !x.revoked_at);
      if (!r) return out([]);
      r.revoked_at = new Date();
      return out([{id: r.id, label: r.label, revoked_at: r.revoked_at}]);
    }
    if (s.startsWith('SELECT id,label,scope,data_class,created_by')) return out(this.shares);
    // incidents
    if (s.startsWith('SELECT i.*, p.name AS project_name FROM incidents i')) return out(INC[p[0]] ? [{...INC[p[0]], project_name: 'nepolive'}] : []);
    if (s.startsWith('SELECT 1 FROM incidents WHERE id=$1')) return out(INC[p[0]] ? [{}] : []);
    if (s.startsWith('SELECT 1 FROM jobs WHERE id=$1')) return out(JOBS[p[0]] ? [{}] : []);
    if (s.startsWith('SELECT id FROM incidents WHERE job_id=$1 OR last_job_id=$1')) return out(Object.values(INC).filter(i => i.job_id === p[0]).map(i => ({id: i.id})));
    if (s.startsWith('SELECT id,title,severity,status,location,surface,defect_class FROM incidents WHERE job_id=$1')) return out(Object.values(INC).filter(i => i.job_id === p[0]));
    if (s.startsWith('SELECT COALESCE(last_job_id,job_id) AS job_id FROM incidents WHERE id=ANY')) return out(p[0].map((id: string) => ({job_id: INC[id]?.last_job_id})));
    if (s.startsWith('SELECT id,title,severity,status,location FROM incidents WHERE id=ANY') || s.startsWith('SELECT id,title,severity,status,location,COALESCE')) return out(p[0].map((id: string) => INC[id]).filter(Boolean).map((i: any) => ({...i, job_id: i.last_job_id})));
    if (s.startsWith('SELECT i.id FROM incidents i')) return out(Object.values(INC).filter(i => (!p[3] || p[3].includes(i.severity)) && (p[5] == null || JOBS[i.last_job_id].data_class === p[5])).map(i => ({id: i.id})));
    if (s.includes('FROM incident_diagnoses')) return out(p[0] === I1 ? [{status: 'grounded', confidence: 'high', summary: 'Send fails on 10.9.8.7', root_cause: 'null token', suggested_fix: 'check token', citations: [{repo: 'app', file: 'lib/chat.dart', line: 12}], log_quotes: ['E/Chat: Bearer abcdefghij failed']}] : []);
    if (s.includes('FROM decision_cards')) return out(p[0] === I1 ? [{minimal_steps: ['Open chat', 'Send "hi"']}] : []);
    if (s.includes('FROM incident_occurrences')) return out([]);
    // jobs
    if (s.startsWith("SELECT id,engine,status,device_id,lane,result->>'summary'")) return out(JOBS[p[0]] ? [{...JOBS[p[0]], summary: JOBS[p[0]].result.summary}] : []);
    if (s.startsWith('SELECT j.data_class, e.kind AS env_kind')) return out(JOBS[p[0]] ? [JOBS[p[0]]] : []);
    if (s.startsWith('SELECT bool_or')) return out([{c1: p[0].some((id: string) => JOBS[id]?.data_class === 1)}]);
    if (s.startsWith('SELECT j.*, p.name AS project_name FROM jobs j')) return out(JOBS[p[0]] ? [{...JOBS[p[0]], project_name: 'nepolive'}] : []);
    if (s.startsWith('SELECT id,engine,status,created_at FROM jobs WHERE id=ANY')) return out(p[0].map((id: string) => JOBS[id]).filter(Boolean));
    if (s.startsWith('SELECT kind,data,created_at FROM job_events')) return out([{kind: 'leased', data: {workerId: 'w', fence: 'secret-fence', host: '192.168.1.9'}, created_at: new Date()}]);
    if (s.startsWith('SELECT probe_key,status,details FROM job_assertions')) return out([{probe_key: 'chat:send', status: 'failed', details: {}}]);
    // artifacts
    if (s.startsWith('SELECT id,name,mime,size,object_key,created_at FROM artifacts WHERE job_id=$1')) return out(ART.filter(a => a.job_id === p[0]));
    if (s.startsWith('SELECT id,job_id,name,mime,size,object_key FROM artifacts WHERE id=$1')) return out(ART.filter(a => a.id === p[0]));
    throw Error('FakeDb: unexpected SQL ' + s.slice(0, 140));
  }
}

const fakeS3 = {
  async send(cmd: any) {
    const data = OBJ.get(cmd.input.Key);
    if (!data) throw Error('NoSuchKey');
    const range = /^bytes=-(\d+)$/.exec(cmd.input.Range ?? '');
    const body = range ? data.subarray(-Number(range[1])) : data;
    return {Body: Readable.from([body]), ContentLength: body.length};
  },
};
const reader = async (key: string) => OBJ.get(key) ?? null;

test('finding bundle: summary, redacted JSON, only this screen\'s screenshots, redacted trace and log excerpt, Class 1 banner', async () => {
  const item = await buildFindingItem(new FakeDb(), reader, I1, {includeScreenshots: true, includeLogs: true, budget: {remaining: EXPORT_LIMITS.archiveBytes}});
  const names = item.entries.map(e => e.path.slice(item.folder.length + 1));
  assert.ok(names.includes('summary.md') && names.includes('finding.json'));
  assert.deepEqual(names.filter(n => n.startsWith('screenshots/')), ['screenshots/01-shot-chat-pixel_7.png'], 'only the /chat screen');
  assert.ok(names.includes('trace/explore-trace.json') && names.includes('logs/correlated-logs.txt'));
  assert.equal(item.dataClass, 1);
  const all = item.entries.filter(e => !e.path.endsWith('.png')).map(e => e.data.toString('utf8')).join('\n');
  for (const leak of ['alice@example.com', 'bob@example.com', '203.0.113.9', '198.51.100.7', '172.16.5.4', '10.9.8.7', 'secretsecret123', 'abcdefghij', '"token"', '"authorization"'])
    assert.ok(!all.includes(leak), `bundle leaked ${leak}`);
  const md = item.entries[0].data.toString();
  assert.match(md, /Class 1/);
  assert.match(md, /Steps to reproduce/);
  assert.match(md, /video\.mp4.*binary/);
  assert.ok(item.entries.find(e => e.path.endsWith('.png'))!.data.equals(PNG), 'screenshot bytes are copied as they are');
});

test('archive budget: screenshots past the limit are listed as omitted, not copied', async () => {
  const entries: any[] = [];
  for await (const e of archiveEntries(new FakeDb(), reader, {incidentIds: [I1], jobIds: [], truncated: 0}, {includeScreenshots: true, includeLogs: false, root: 'r'})) entries.push(e);
  assert.ok(entries.some(e => e.path.endsWith('.png')));
  const item = await buildFindingItem(new FakeDb(), reader, I1, {includeScreenshots: true, includeLogs: false, budget: {remaining: 10}});
  assert.ok(!item.entries.some(e => e.path.endsWith('.png')));
  assert.ok(item.omitted.some(o => /size limit/.test(o.reason)));
  assert.ok(item.omitted.some(o => /logs were not selected/.test(o.reason)));
});

/* ---------- routes ---------- */

const db = new FakeDb();
let app: Awaited<ReturnType<typeof buildApp>>;
const fakeEvents = {start: async () => {}, stop: async () => {}, waitFor: async () => undefined, publish: async () => {}} as any;
before(async () => {
  app = await buildApp({db: db as any, s3: fakeS3 as any, bucket: 'b', artifactMaxBytes: 1024, allowedOrigins: DEFAULT_ALLOWED_ORIGINS, events: fakeEvents}, {dashboard: false, logLevel: 'silent'});
});
after(async () => { await app.close(); fs.rmSync(TMP, {recursive: true, force: true}); });

const ADMIN = {authorization: 'Bearer ' + runtime.adminToken};
const LOCAL = {host: '127.0.0.1:18401'};
const req = async (method: string, url: string, headers: Record<string, string> = {}, body?: unknown) => {
  const r = await app.inject({method: method as any, url, headers, ...(body === undefined ? {} : {payload: body as any})});
  let json: any;
  try { json = JSON.parse(r.body); } catch { /* not JSON */ }
  return {status: r.statusCode, json, raw: r.rawPayload, headers: r.headers};
};

test('admin exports: single finding, single run (with its findings) and batch by filter, each with an index', {skip: !hasTar && 'no tar binary'}, async () => {
  const one = await req('GET', `/api/v1/exports/incidents/${I1}`, ADMIN);
  assert.equal(one.status, 200);
  assert.equal(one.headers['content-type'], 'application/gzip');
  const f1 = untar(one.raw);
  const root = Object.keys(f1)[0].split('/')[0];
  assert.ok(f1[`${root}/INDEX.md`] && f1[`${root}/index.json`]);
  assert.ok(Object.keys(f1).some(k => k.endsWith('/summary.md') && k.includes('/findings/')));

  const run = untar((await req('GET', `/api/v1/exports/jobs/${J1}`, ADMIN)).raw);
  const keys = Object.keys(run);
  assert.ok(keys.some(k => k.includes('/runs/') && k.endsWith('trace/steps.json')));
  assert.equal(keys.filter(k => k.includes('/findings/') && k.endsWith('summary.md')).length, 2, 'both findings of the run');
  const steps = keys.find(k => k.endsWith('trace/steps.json'))!;
  assert.ok(!run[steps].toString().includes('secret-fence') && !run[steps].toString().includes('192.168.1.9'));

  const batch = await req('POST', '/api/v1/exports/batch', ADMIN, {filter: {severity: ['P1', 'P3']}, label: 'nightly'});
  assert.equal(batch.status, 200);
  const b = untar(batch.raw);
  const index = JSON.parse(b[Object.keys(b).find(k => k.endsWith('index.json'))!].toString());
  assert.deepEqual(index.items.map((i: any) => i.id).sort(), [I0, I1].sort());
  assert.equal(index.dataClass, 1);

  assert.equal((await req('POST', '/api/v1/exports/batch', ADMIN, {})).status, 400, 'empty selection refused');
  assert.equal((await req('GET', `/api/v1/exports/incidents/${I1}`)).status, 401, 'admin only');
});

test('shared folder drop writes plain files T3 can read, and mirrors handoffs', async () => {
  const r = await req('POST', '/api/v1/exports/drop', ADMIN, {incidentIds: [I0], label: 'for t3'});
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.ok(r.json.folder.startsWith(path.join(SHARE, 'exports')));
  assert.ok(fs.existsSync(path.join(r.json.folder, 'INDEX.md')));
  const md = fs.readdirSync(path.join(r.json.folder, 'findings'));
  assert.equal(md.length, 1);
  assert.equal(fs.statSync(path.join(r.json.folder, 'INDEX.md')).mode & 0o777, 0o644, 'readable inside the closed 2750 top folder');
  assert.equal(fs.statSync(SHARE).mode & 0o777, 0o750, 'the top folder (made by the host script) is never re-moded');
  assert.equal(fs.readFileSync(path.join(SHARE, 'handoffs/20261206-1200-contabo-to-t3-hello.md'), 'utf8'), '# Hello T3\n');
});

test('share token: scoped, loopback only, expiring, revocable; never accepts other credentials', async () => {
  const created = await req('POST', '/api/v1/shares', ADMIN, {selection: {incidentIds: [I1]}, label: 'T3 chat bug', expiresInHours: 2, handoffs: false, writeToSharedFolder: true});
  assert.equal(created.status, 200, JSON.stringify(created.json));
  const {token, id, url} = created.json;
  assert.match(token, /^tas_[0-9a-f]{64}$/);
  assert.ok(url.startsWith('http://127.0.0.1:'));
  assert.equal(db.shares[0].token_hash, digest(token), 'only the hash is stored');
  assert.ok(!JSON.stringify(db.shares[0]).includes(token));
  assert.equal(created.json.data_class, 1);
  assert.match(fs.readFileSync(path.join(SHARE, 'shares', `${id}.txt`), 'utf8'), /Class 1/);
  const listed = await req('GET', '/api/v1/shares', ADMIN);
  assert.ok(!JSON.stringify(listed.json).includes(token), 'list never shows the token');
  assert.equal(listed.json[0].status, 'active');

  const base = `/share/v1/${token}`;
  const index = await req('GET', base, LOCAL);
  assert.equal(index.status, 200);
  assert.deepEqual(index.json.findings.map((f: any) => f.id), [I1]);
  assert.ok(!JSON.stringify(index.json).includes('alice@example.com'));
  assert.equal((await req('GET', `${base}/findings/${I1}/summary.md`, LOCAL)).status, 200);
  assert.equal((await req('GET', `${base}/findings/${I2}/summary.md`, LOCAL)).status, 404, 'a finding outside the scope');
  assert.equal((await req('GET', `${base}/runs/${J1}/summary.md`, LOCAL)).status, 404, 'its run was not shared as a run');
  assert.equal((await req('GET', `${base}/artifacts/${CHAT_SHOT}`, LOCAL)).status, 200, 'a screenshot of the shared finding\'s run');
  assert.equal((await req('GET', `${base}/artifacts/${ART.find(a => a.job_id === J0).id}`, LOCAL)).status, 404, 'another run\'s screenshot');
  assert.equal((await req('GET', `${base}/artifacts/${ART.find(a => a.name === 'correlated-logs.txt').id}`, LOCAL)).status, 404, 'raw logs never served');
  assert.equal((await req('GET', `${base}/handoffs`, LOCAL)).status, 404, 'handoffs not in scope');
  if (hasTar) assert.ok(Object.keys(untar((await req('GET', `${base}/bundle.tar.gz`, LOCAL)).raw)).some(k => k.endsWith('summary.md')));

  // Off-host or proxied callers, other credentials, unknown tokens.
  assert.equal((await req('GET', base, {host: 'host.example-tailnet.ts.net'})).status, 403);
  assert.equal((await req('GET', base, {...LOCAL, 'x-forwarded-for': '100.64.1.2'})).status, 403);
  assert.equal((await req('GET', base, {...LOCAL, ...ADMIN})).status, 403);
  assert.equal((await req('GET', base, {...LOCAL, cookie: 'ta_session=x'})).status, 403);
  assert.equal((await req('GET', `/share/v1/tas_${'0'.repeat(64)}`, LOCAL)).status, 404);
  assert.equal((await req('GET', '/share/v1/not-a-token', LOCAL)).status, 404);

  // Expiry and revocation.
  db.shares[0].expires_at = new Date(Date.now() - 1000);
  assert.equal((await req('GET', base, LOCAL)).status, 410);
  db.shares[0].expires_at = new Date(Date.now() + 3600_000);
  assert.equal((await req('POST', `/api/v1/shares/${id}/revoke`, ADMIN, {})).status, 200);
  assert.equal((await req('GET', base, LOCAL)).status, 410);
  assert.ok(!fs.existsSync(path.join(SHARE, 'shares', `${id}.txt`)), 'revocation removes the link file');
  assert.equal((await req('POST', `/api/v1/shares/${id}/revoke`, ADMIN, {})).status, 404);
  assert.ok(db.audits.some(a => a.action === 'share.created') && db.audits.some(a => a.action === 'share.revoked'));

  // Limits on creation.
  assert.equal((await req('POST', '/api/v1/shares', ADMIN, {selection: {incidentIds: [I1]}, expiresInHours: 169})).status, 400, 'at most 7 days');
  assert.equal((await req('POST', '/api/v1/shares', ADMIN, {})).status, 400, 'empty share refused');
});

test('handoffs share: T3 lists and reads docs/fleet/handoffs, nothing else; names cannot traverse', async () => {
  const {json} = await req('POST', '/api/v1/shares', ADMIN, {handoffs: true, label: 'handoffs', expiresInHours: 168});
  const base = `/share/v1/${json.token}`;
  const list = await req('GET', `${base}/handoffs`, LOCAL);
  assert.deepEqual(list.json.map((h: any) => h.name), ['20261206-1200-contabo-to-t3-hello.md']);
  const one = await req('GET', `${base}/handoffs/20261206-1200-contabo-to-t3-hello.md`, LOCAL);
  assert.equal(one.status, 200);
  assert.equal(one.raw.toString(), '# Hello T3\n');
  for (const bad of ['..%2F..%2FAGENTS.md', '.hidden.md', 'x.txt']) assert.equal((await req('GET', `${base}/handoffs/${bad}`, LOCAL)).status, 404);
  assert.equal((await req('GET', `${base}/bundle.tar.gz`, LOCAL)).status, 404, 'no findings or runs in a handoffs-only share');
  assert.equal(json.data_class, 0);
});

test('gzip output is a real gzip stream', async () => {
  const gz = await collect(tarGzStream([{path: 'a/b.txt', data: Buffer.from('x')}]));
  assert.ok(zlib.gunzipSync(gz).length >= 1536);
});
