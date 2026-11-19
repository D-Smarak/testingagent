import test from 'node:test';
import assert from 'node:assert/strict';
import {parseProject, projectSchema, DEVICE_PROFILES, normalizeSignature} from '../../packages/contracts/src/index.ts';

const v2 = {
  schemaVersion: 2, name: 'nepolive',
  repos: [{id: 'nepolive-flutter', workspace: 'NepoLive', path: 'Nepolive-Flutter'}],
  environments: [{name: 'local', kind: 'local', origin: 'https://localhost:8443', tls: {allowSelfSigned: true}}],
  targets: [{kind: 'flutter', id: 'mobile', environment: 'local', repo: 'nepolive-flutter', flavors: {dev: {packageName: 'com.nepolive.nepo_live.dev', entrypoint: 'lib/main_dev.dart'}}}],
};

test('Phase 1 manifests still parse as v1 unchanged', () => {
  const pilot = {name: 'pilot-web', baseUrl: 'http://127.0.0.1:18500', writablePaths: ['src'], repairPolicy: 'integrate'};
  const parsed = parseProject(pilot);
  assert.equal(parsed.version, 1);
  assert.deepEqual(parsed.value, projectSchema.parse(pilot));
});

test('v2 manifest validates environments, targets and flutter packages', () => {
  assert.equal(parseProject(v2).version, 2);
  assert.throws(() => parseProject({...v2, targets: [{...v2.targets[0], flavors: {dev: {packageName: 'com.nepolive.nepo_live', entrypoint: 'lib/main_prod.dart'}}}]}), /not allowlisted/);
  assert.throws(() => parseProject({...v2, targets: [{...v2.targets[0], environment: 'missing'}]}), /Unknown environment/);
  assert.throws(() => parseProject({...v2, repos: [{id: 'x', workspace: 'NepoLive', path: '/home/user/abs'}]}), /relative/);
  assert.throws(() => parseProject({...v2, repos: [{id: 'x', workspace: 'NepoLive', path: '../escape'}]}), /relative/);
  assert.throws(() => parseProject({...v2, autoRepair: true}));
});

test('device profiles cover the Tier 1 matrix including the Duo hinge', () => {
  const ids = DEVICE_PROFILES.map(p => p.id);
  for (const id of ['small-phone-360', 'small-phone-375', 'large-phone-430', 'duo-unfolded', 'ipad-11-portrait', 'ipad-13-landscape']) assert(ids.includes(id), id);
  assert.equal(DEVICE_PROFILES.find(p => p.id === 'duo-unfolded')!.displayFeatures[0].type, 'hinge');
});

test('signature normalization removes volatile parts', () => {
  assert.equal(normalizeSignature('GET /api/v1/users/42 500 at 2026-11-19T10:00:00Z id=0b4a56a4-128d-4e96-8952-3c5938037663'), normalizeSignature('GET /api/v1/users/7 500 at 2026-11-20T11:30:01Z id=11111111-2222-4333-8444-555555555555'));
  assert.notEqual(normalizeSignature('GET /users 500'), normalizeSignature('GET /users 404'));
});

test('status codes and overflow pixel counts normalize correctly', () => {
  assert.notEqual(normalizeSignature('POST /api/v1/gifts/ 500'), normalizeSignature('POST /api/v1/gifts/ 400'));
  assert.equal(normalizeSignature('A RenderFlex overflowed by 23 pixels on the bottom.'), normalizeSignature('A RenderFlex overflowed by 117.5 pixels on the bottom.'));
  assert.equal(normalizeSignature('/chat/rooms/9918/messages?page=2'), normalizeSignature('/chat/rooms/12/messages?page=2'));
});
