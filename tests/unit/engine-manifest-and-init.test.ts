import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {ENGINE_POLICY, ENGINE_TARGET_KINDS, engineManifestSchema, targetMismatch, projectV2Schema} from '../../packages/contracts/src/index.ts';
import {registerEngines, admitJob} from '../../packages/worker/src/engines/registry.ts';
import {ENGINES} from '../../packages/worker/src/engines/index.ts';
import {scaffoldManifest} from '../../packages/cli/src/commands/init.ts';

const base = {targetKinds: ['api'], defaults: {timeoutMinutes: 5, memoryMiB: 256}, summary: 'a test engine manifest'};
const noop = async () => ({status: 'passed', summary: 'x', evidence: []}) as any;

test('job creation knows the same target kinds as the worker and says what to choose instead', () => {
  for (const [name, engine] of ENGINES) assert.deepEqual(ENGINE_TARGET_KINDS[name as keyof typeof ENGINE_TARGET_KINDS], engine.manifest.targetKinds, name);
  assert.match(targetMismatch('ux-review', {id: 'shop-api', kind: 'api'})!, /shop-api.*without a target/);
  assert.match(targetMismatch('api-authz', {id: 'shop-web', kind: 'web'})!, /kind api\./);
  assert.equal(targetMismatch('web', {id: 'shop-web', kind: 'web'}), undefined);
  assert.equal(targetMismatch('ux-review', undefined), undefined);
});

test('engine manifests are fail-closed: closed policy classes, known names, no device without device class', () => {
  assert.doesNotThrow(() => engineManifestSchema.parse({name: 'api-contract', policyClass: 'observe', ...base}));
  assert.throws(() => engineManifestSchema.parse({name: 'api-race', policyClass: 'observe', ...base}), /cannot register as observe/);
  assert.throws(() => engineManifestSchema.parse({name: 'not-an-engine', policyClass: 'observe', ...base}));
  assert.throws(() => engineManifestSchema.parse({name: 'api-contract', policyClass: 'superuser', ...base}));
  assert.throws(() => engineManifestSchema.parse({name: 'mobile-flow', policyClass: 'device', ...base}), /must require a device/);
  assert.throws(() => engineManifestSchema.parse({name: 'web', policyClass: 'observe', ...base, requires: {device: true}}), /Only device-class/);
  assert.throws(() => engineManifestSchema.parse({name: 'web', policyClass: 'observe', ...base, extra: true}), 'unknown keys refused');
  assert.throws(() => registerEngines([[{name: 'web', policyClass: 'observe', ...base}, noop], [{name: 'web', policyClass: 'observe', ...base}, noop]]), /registered twice/);
});

test('every registered worker engine matches ENGINE_POLICY and admission enforces device and target kinds', () => {
  for (const [name, e] of ENGINES) assert.equal(e.manifest.policyClass, (ENGINE_POLICY as any)[name], name);
  assert.ok(ENGINES.has('static-analysis'));
  assert.throws(() => admitJob(ENGINES, {engine: 'mobile-flow', project: {}}), (e: any) => e.policyBlocked && /requires a granted device/.test(e.message));
  assert.throws(() => admitJob(ENGINES, {engine: 'web', target_id: 'm', project: {targets: [{id: 'm', kind: 'flutter'}]}}), /does not accept flutter targets/);
  assert.throws(() => admitJob(ENGINES, {engine: 'no-such-engine', project: {}}), /Unsupported engine/);
  assert.equal(admitJob(ENGINES, {engine: 'web', target_id: 'w', project: {targets: [{id: 'w', kind: 'web'}]}}).manifest.name, 'web');
});

test('testingagent init scaffolds a valid, safe manifest from marker files only', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-init-'));
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({dependencies: {react: '19', 'react-router-dom': '7'}, devDependencies: {vite: '7', typescript: '5'}}));
  fs.writeFileSync(path.join(repo, 'requirements.txt'), 'Django==5.1\ndjangorestframework==3.15\ndrf-spectacular==0.28\n');
  fs.writeFileSync(path.join(repo, 'manage.py'), '');
  fs.writeFileSync(path.join(repo, '.env'), 'SECRET=never-read');
  fs.mkdirSync(path.join(repo, 'android/app'), {recursive: true});
  fs.mkdirSync(path.join(repo, 'lib'));
  fs.writeFileSync(path.join(repo, 'pubspec.yaml'), 'name: app\ndependencies:\n  flutter:\n    sdk: flutter\n');
  fs.writeFileSync(path.join(repo, 'lib/main_dev.dart'), 'void main() {}');
  fs.writeFileSync(path.join(repo, 'android/app/build.gradle'), 'defaultConfig { applicationId "com.example.shop" }\nproductFlavors { dev { applicationIdSuffix ".dev" } }');
  const {manifest, notes} = scaffoldManifest(repo, {name: 'Shop App', workspace: 'ws'});
  const parsed = projectV2Schema.parse(manifest);
  assert.equal(parsed.name, 'shop-app');
  assert.deepEqual(parsed.stackTags, ['dart', 'django-drf', 'flutter', 'node', 'python', 'react-spa', 'typescript']);
  assert.deepEqual(parsed.targets.map(t => t.kind).sort(), ['api', 'web']);
  assert.ok(notes.some(n => /com\.example\.shop\.dev.*not on the device allowlist/.test(n)), notes.join('\n'));
  const env = parsed.environments[0];
  assert.equal(env.kind, 'local');
  assert.deepEqual([env.safety.allowMutatingHttp, env.safety.allowFuzz, env.safety.allowRace, parsed.repairPolicy], [false, false, false, 'report']);
  assert.deepEqual(parsed.suppressions, []);
  assert.ok(!JSON.stringify(manifest).includes('never-read'));
  assert.throws(() => scaffoldManifest(repo, {origin: 'https://prod.example.com'}), /failed validation/);
  fs.rmSync(repo, {recursive: true, force: true});
});
