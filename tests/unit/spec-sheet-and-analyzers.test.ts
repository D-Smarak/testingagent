import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {matchSuppression, normalizeClient, parseProject} from '../../packages/contracts/src/index.ts';
import {dartHttpCallsites, tsHttpCallsites} from '../../packages/worker/src/engines/api/repos.ts';
import {renderTemplate} from '../../packages/worker/src/engines/api/auth.ts';

test('suppressions match exact or * locations, honour surface/defect class and expire', () => {
  const list: any = [{id: 'a', match: {surface: 'api', defectClass: 'authz-admin-exposed', location: 'GET /api/v1/catalog/*'}, reason: 'x'.repeat(20), approvedBy: 'owner', approvedAt: '2026-11-01', expiresAt: '2026-12-01'}];
  const probe = {surface: 'api', location: 'GET /api/v1/catalog/active/', deviceProfile: 'userA', defectClass: 'authz-admin-exposed'};
  assert.equal(matchSuppression(list, probe, '2026-11-21')?.id, 'a');
  assert.equal(matchSuppression(list, probe, '2026-12-02'), undefined, 'expired');
  assert.equal(matchSuppression(list, {...probe, defectClass: 'http-5xx'}, '2026-11-21'), undefined);
  assert.equal(matchSuppression(list, {...probe, surface: 'web'}, '2026-11-21'), undefined);
  assert.equal(matchSuppression(list, {...probe, location: 'GET /api/v1/catalogue/'}, '2026-11-21'), undefined);
});

test('the NepoLive manifest validates with Spec Sheet fields; legacy client kinds normalize with stable labels', () => {
  const parsed: any = parseProject(JSON.parse(fs.readFileSync('targets/nepolive/project.json', 'utf8')));
  assert.equal(parsed.version, 2);
  assert.ok(parsed.value.stackTags.includes('flutter'));
  assert.ok(parsed.value.invariants.length >= 3);
  assert.deepEqual(normalizeClient({repo: 'r', kind: 'admin'}), {repo: 'r', kind: 'ts-http', label: 'admin', dirs: ['src/services/api'], pathPrefix: '/api/v1/'});
  assert.equal(normalizeClient({repo: 'r', kind: 'flutter'}).kind, 'dart-http');
});

test('generic analyzers find TS string-literal call sites recursively and Dart path constants', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-analyzer-'));
  fs.mkdirSync(path.join(root, 'src/api/nested'), {recursive: true});
  fs.writeFileSync(path.join(root, 'src/api/users.ts'), "get('/api/v2/users/'); const x = `/api/v2/orders/${id}/`; fetch('/other/');");
  fs.writeFileSync(path.join(root, 'src/api/nested/a.tsx'), "post(\"/api/v2/login/\")");
  fs.writeFileSync(path.join(root, 'src/api/.env'), "URL='/api/v2/secret/'");
  fs.mkdirSync(path.join(root, 'lib'));
  fs.writeFileSync(path.join(root, 'lib/routes.dart'), "const kPathFeed = '/feed/';\nconst kPathChat = '/chat/rooms/';\nconst other = '/x/';");
  assert.deepEqual(tsHttpCallsites(root, ['src'], '/api/v2/').map(s => s.path).sort(), ['/api/v2/login/', '/api/v2/orders/${id}/', '/api/v2/users/']);
  assert.deepEqual(dartHttpCallsites(root, ['lib/routes.dart'], {constantPrefix: 'kPath', basePath: '/api', servicePrefixes: ['/chat']}).map(s => s.path), ['/api/feed/', '/chat/rooms/']);
  fs.rmSync(root, {recursive: true, force: true});
});

test('auth recipe templates fill only known placeholders', () => {
  assert.deepEqual(renderTemplate({user: '{{email}}', pw: '{{password}}', kind: 'email'}, {email: 'a@x.test', password: 'p'}), {user: 'a@x.test', pw: 'p', kind: 'email'});
  assert.throws(() => renderTemplate({x: '{{token}}'}, {token: 'nope'}), /not available/);
});

test('stage-flutter writes the synthetic dotenv for the requested allowlisted package only', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-flutter-repo-'));
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-flutter-out-'));
  const git = (...args: string[]) => spawnSync('git', ['-C', repo, ...args], {encoding: 'utf8'});
  git('init', '-q');
  fs.writeFileSync(path.join(repo, 'pubspec.yaml'), 'name: x\n');
  fs.writeFileSync(path.join(repo, '.env'), 'SECRET=1\n');
  git('add', 'pubspec.yaml');
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'x');
  const ok = spawnSync('python3', ['scripts/phase-a/stage-flutter.py', repo, out, 'internal.testingagent.pilot'], {encoding: 'utf8'});
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(fs.readFileSync(path.join(out, '.env'), 'utf8'), 'BUNDLE_ID=internal.testingagent.pilot\n');
  const bad = spawnSync('python3', ['scripts/phase-a/stage-flutter.py', repo, fs.mkdtempSync(path.join(os.tmpdir(), 'ta-o-')), 'not a package'], {encoding: 'utf8'});
  assert.notEqual(bad.status, 0);
  fs.rmSync(repo, {recursive: true, force: true});
  fs.rmSync(out, {recursive: true, force: true});
});
