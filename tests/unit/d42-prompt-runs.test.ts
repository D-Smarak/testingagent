import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {chooseDevices, countsFromText, matchAreas, mobileExploreInputSchema, mobileScenarioInputSchema, peerDenyPattern, peerOnScreen, peerStepDecision, planPrompt,
  planScenarioJob, testAccountUsername, topLevelAlternatives, type PromptDeviceRow} from '../../packages/contracts/src/index.ts';
import {promptRunJobBodies, repoScenarios, scenariosForPlan, startPromptRun} from '../../apps/coordinator/src/services/prompt-runs.ts';
import {stagingExploreRefusal} from '../../packages/worker/src/engines/flutter/explore-android-setup.ts';
import {flutterTarget} from '../../packages/worker/src/engines/flutter/matrix.ts';
import {explainBlocked, promptRunIdOf} from '../../apps/dashboard/src/plain.ts';

/**
 * D-42 items 2, 4 and 7: the dashboard prompt bar turns a plain request into a real run. The owner's own sentence must
 * plan to the mobile app on staging-live, two emulators, two different test accounts (user1, user2) and the messaging and
 * calling areas; devices fall back to the Mac's emulators when no physical phone is ready; each account messages and
 * calls only the other.
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'targets/nepolive/project.json'), 'utf8'));
const project = {id: '00000000-0000-4000-8000-0000000000aa', name: 'nepolive', config: manifest};
const OWNER = 'Test the calling feature, messaging feature between two users using mac-mini 2 emulators';
const DEV = 'com.nepolive.nepo_live.dev';
const NOW = Date.parse('2026-12-06T12:00:00Z');
const fresh = new Date(NOW - 10_000).toISOString();

const emu = (id: string, avd: string, over: Partial<PromptDeviceRow> = {}): PromptDeviceRow =>
  ({id, platform: 'android', kind: 'emulator', avd_name: avd, info: {status: 'connected'}, last_seen: fresh, grants: [DEV], worker_name: 'mac-lab', ...over});
const phone = (id: string, over: Partial<PromptDeviceRow> = {}): PromptDeviceRow =>
  ({id, platform: 'android', kind: 'physical', avd_name: null, info: {status: 'connected', description: 'model:Pixel_8'}, last_seen: fresh, grants: [DEV], worker_name: 'mac-lab', ...over});
const MAC_EMULATORS = [emu('emulator-5554', 'ta-small-phone'), emu('emulator-5556', 'ta-large-phone')];

test("planner: the owner's sentence plans a mobile run on staging-live, 2 emulators on the Mac, user1 + user2, messaging and calling", () => {
  const plan = planPrompt(OWNER, project, {platformHint: 'web'});
  assert.equal(plan.platform, 'android', 'app/feature/emulator words win over the web tab');
  assert.equal(plan.engine, 'mobile-explore');
  assert.equal(plan.environment, 'staging-live');
  assert.equal(plan.environmentKind, 'staging');
  assert.equal(plan.targetId, 'nepolive-android-stg');
  assert.equal(plan.flavor, 'prod_phase1', 'D-38: staging is tested with the prod_phase1 build');
  assert.equal(plan.packageName, DEV);
  assert.equal(plan.deviceCount, 2);
  assert.equal(plan.devicePreference, 'emulator');
  assert.equal(plan.host, 'mac');
  assert.deepEqual(plan.roles, ['user1', 'user2']);
  assert.deepEqual(plan.usernames, {user1: 'ta_w11_user1', user2: 'ta_w11_user2'});
  assert.equal(plan.peerMessaging, true);
  const areas = plan.areas.map(a => a.id);
  assert.ok(areas.includes('private-messaging'), `messaging area planned: ${areas}`);
  assert.ok(areas.includes('live-reels-games'), `calling area (audio/video call routes) planned: ${areas}`);
  assert.ok(!areas.includes('admin-portal') && !areas.includes('profile-wallet-settings'), `no unrelated area: ${areas}`);
  assert.equal(plan.strategy, 'rule', 'the staging lane runs the rule walker only');
  assert.ok(plan.maxMinutes >= 2 && plan.maxMinutes <= 30);
  assert.deepEqual(plan.warnings, []);
});

test('planner: a project with only a website never plans a phone or emulator run', () => {
  const site = {name: 'shop', config: {environments: [{name: 'local', kind: 'local'}], targets: [{kind: 'web', id: 'shop-web', environment: 'local'}]}};
  for (const text of ['Test checkout on a phone', 'Explore the cart on iOS', 'Try sign-up on two emulators', 'Test the wallet feature']) {
    const plan = planPrompt(text, site, {platformHint: 'android'});
    assert.deepEqual([plan.platform, plan.engine, plan.targetId, plan.warnings], ['web', 'web', 'shop-web', []], text);
  }
  assert.match(planPrompt('Test checkout on a phone', site).reasons[0]!, /no mobile app.*phone width/);
  const withApp = {...site, config: {...site.config, targets: [...site.config.targets, {kind: 'flutter', id: 'app', environment: 'local', flavors: {}}]}};
  assert.equal(planPrompt('Test checkout on a phone', withApp).platform, 'android');
});

test('planner: counts, platforms, environments and areas from plain words', () => {
  assert.deepEqual(countsFromText(OWNER), {devices: 2, users: 2});
  assert.deepEqual(countsFromText('chat between user1 and user2'), {devices: 0, users: 2});
  assert.deepEqual(countsFromText('check the wallet'), {devices: 0, users: 0});
  assert.equal(countsFromText('users message each other').users, 2);
  assert.equal(planPrompt('Check the admin portal web page loads', project).platform, 'web');
  assert.equal(planPrompt('Check the admin portal web page loads', project).engine, 'web');
  assert.equal(planPrompt('Explore the cart on iOS', project).platform, 'ios');
  assert.equal(planPrompt('Explore checkout on the qa-clone', project).environment, 'qa-clone');
  const one = planPrompt('test the wallet in the app for 10 minutes', project);
  assert.equal(one.deviceCount, 1);
  assert.deepEqual(one.roles, ['user1']);
  assert.equal(one.peerMessaging, false);
  assert.equal(one.maxMinutes, 10);
  assert.equal(planPrompt('test the app for 3 hours', project).maxMinutes, 30, 'one slot at most');
  assert.ok(one.areas.some(a => a.id === 'profile-wallet-settings'));
  assert.deepEqual(matchAreas('test the feature', manifest.featureMap, 'android'), [], 'plumbing words name no area');
  assert.equal(planPrompt('Test chat between 6 users on emulators', project).deviceCount, 4, 'capped at 4 devices');
});

test('devices (D-42 item 4): no physical phone -> the Mac\'s own emulators; never fails for that alone', () => {
  const r = chooseDevices(MAC_EMULATORS, {count: 2, platform: 'android', packageName: DEV, prefer: 'any', host: 'mac', nowMs: NOW});
  assert.equal(r.ok, true);
  assert.deepEqual(r.devices.map(d => d.id).sort(), ['emulator-5554', 'emulator-5556']);
  assert.equal(r.ok && r.source, 'emulator');
  assert.ok(r.notes.some(n => /No physical Android phone/.test(n) && /emulators/.test(n)));
});

test('devices: a connected, granted physical phone comes first; emulators fill the rest', () => {
  const rows = [...MAC_EMULATORS, phone('R5CT1')];
  const any = chooseDevices(rows, {count: 2, platform: 'android', packageName: DEV, prefer: 'any', nowMs: NOW});
  assert.equal(any.devices[0]!.id, 'R5CT1');
  assert.equal(any.ok && any.source, 'mixed');
  const one = chooseDevices(rows, {count: 1, platform: 'android', packageName: DEV, prefer: 'any', nowMs: NOW});
  assert.deepEqual(one.devices.map(d => d.id), ['R5CT1']);
  // The prompt asked for emulators: emulators first, the phone only fills in.
  const em = chooseDevices(rows, {count: 2, platform: 'android', packageName: DEV, prefer: 'emulator', nowMs: NOW});
  assert.deepEqual(em.devices.map(d => d.kind), ['emulator', 'emulator']);
  const fill = chooseDevices([emu('emulator-5554', 'ta-small-phone'), phone('R5CT1')], {count: 2, platform: 'android', packageName: DEV, prefer: 'emulator', nowMs: NOW});
  assert.equal(fill.ok, true);
  assert.ok(fill.notes.some(n => /physical device fills in/.test(n)));
});

test('devices: stale, ungranted, foreign AVDs and other platforms are not used; the refusal names the fix', () => {
  const rows = [
    emu('emulator-5554', 'ta-small-phone', {grants: []}),
    emu('emulator-5556', 'ta-large-phone', {last_seen: new Date(NOW - 10 * 60_000).toISOString()}),
    emu('emulator-5558', 'Pixel_API_34'),
    phone('ios:simulator:ABC', {platform: 'ios'}),
  ];
  const r = chooseDevices(rows, {count: 2, platform: 'android', packageName: DEV, prefer: 'emulator', host: 'mac', nowMs: NOW});
  assert.equal(r.ok, false);
  assert.ok(!r.ok && /needs 2 Android devices allowed for com\.nepolive\.nepo_live\.dev; none is ready/.test(r.reason), !r.ok ? r.reason : '');
  assert.ok(!r.ok && /Allow TestingAgent on ta-small-phone/.test(r.fix), !r.ok ? r.fix : '');
  assert.ok(!r.ok && /Start or reconnect ta-large-phone/.test(r.fix), !r.ok ? r.fix : '');
  assert.ok(!r.ok && !/Pixel_API_34/.test(r.fix), 'a non-ta AVD is never suggested');
  const none = chooseDevices([], {count: 2, platform: 'android', packageName: DEV, nowMs: NOW});
  assert.ok(!none.ok && /testingagent device avd start ta-small-phone/.test(none.fix));
});

test('peer guard (D-42 item 7): contact actions only towards the peer; composer only on a screen that shows the peer alone', () => {
  const peer = {role: 'user2', username: 'ta_w11_user2', self: 'ta_w11_user1', tag: 'abcd1234'};
  const tap = (label: string, screen: string[]) => peerStepDecision(peer, {kind: 'tap', targetTexts: [label], screenLabels: screen});
  assert.deepEqual(tap('Video call', ['ta_w11_user2', 'Online']), {verdict: 'pass'});
  assert.deepEqual(tap('Send message', ['@ta_w11_user2', '@ta_w11_user1']), {verdict: 'pass'}, 'own handle is not another person');
  assert.equal(tap('Call', ['@someone_real', 'Online']).verdict, 'refuse');
  assert.equal(tap('Call', ['@ta_w11_user2', '@someone_real']).verdict, 'refuse', 'peer plus a stranger is not the peer alone');
  assert.deepEqual(tap('Message ta_w11_user2', ['@someone_real']), {verdict: 'pass'}, 'the control names the peer');
  assert.deepEqual(tap('Settings', ['@someone_real']), {verdict: 'pass'}, 'not a contact action');
  const type = (label: string, screen: string[]) => peerStepDecision(peer, {kind: 'type', targetTexts: [label], screenLabels: screen});
  assert.deepEqual(type('Message', ['ta_w11_user2']), {verdict: 'allow-composer', text: 'TA-abcd1234 hello from TestingAgent'});
  assert.equal(type('Message', ['@someone_real']).verdict, 'refuse');
  assert.deepEqual(type('Search people', []), {verdict: 'rewrite', text: 'ta_w11_user2'});
  assert.deepEqual(type('Phone number', ['ta_w11_user2']), {verdict: 'pass'}, 'phone fields stay under the staging rule');
  assert.deepEqual(peerOnScreen(['Chat with @ta_w11_user2.', '@x_y'], peer), {visible: true, others: ['x_y']});
  assert.equal(testAccountUsername('user2'), 'ta_w11_user2');
  assert.equal(testAccountUsername('User 2'), undefined);
});

test('peer deny pattern: call/send/message/chat go to the peer gate; every other denied word stays denied', () => {
  const pattern = manifest.targets.find((t: any) => t.id === 'nepolive-android-stg').explorer.denyActionPattern;
  const peerRe = new RegExp(peerDenyPattern(pattern), 'i');
  const full = new RegExp(pattern, 'i');
  for (const w of ['Call', 'Send', 'Message']) { assert.ok(full.test(w), w); assert.ok(!peerRe.test(w), w); }
  for (const w of ['Send gift', 'Pay now', 'Follow', 'Block', 'Report', 'Go live', 'Delete', 'Share', 'Top up', 'Log out']) assert.ok(peerRe.test(w), w);
  assert.deepEqual(topLevelAlternatives('a|b(c|d)|[x|y]|\\|'), ['a', 'b(c|d)', '[x|y]', '\\|']);
});

test('run bodies: one explore job per account, each told its peer; the reviewed chat scenario drives both devices', () => {
  const plan = planPrompt(OWNER, project);
  const scenarios = scenariosForPlan(plan, repoScenarios('nepolive', 'staging-live'));
  assert.deepEqual(scenarios.map(s => s.id), ['w11-chat-delivery-read'], 'only scenarios with exactly user1+user2 in a planned area');
  const devices = [{id: 'emulator-5554', kind: 'emulator' as const, worker: 'mac-lab', label: 'ta-small-phone'}, {id: 'emulator-5556', kind: 'emulator' as const, worker: 'mac-lab', label: 'ta-large-phone'}];
  const runId = '11111111-2222-4333-8444-555555555555';
  const bodies = promptRunJobBodies(plan, {projectId: project.id, runId, devices, build: {jobId: '00000000-0000-4000-8000-00000000b011', sha256: 'a'.repeat(64), packageName: DEV, createdAt: null}, scenarios, seed: 7});
  assert.equal(bodies.length, 3);
  const [a, b, s] = bodies.map(x => x.body);
  for (const [body, role, peerRole, device] of [[a, 'user1', 'user2', 'emulator-5554'], [b, 'user2', 'user1', 'emulator-5556']] as const) {
    assert.equal(body!.engine, 'mobile-explore');
    assert.equal(body!.environment, 'staging-live');
    assert.equal(body!.deviceId, device);
    assert.equal(body!.packageName, DEV);
    const input = mobileExploreInputSchema.parse(body!.input);
    assert.equal(input.clearState, false);
    assert.equal(input.strategy, 'rule');
    assert.equal(input.authRole, role);
    assert.deepEqual(input.peer, {role: peerRole, username: `ta_w11_${peerRole}`});
    assert.equal(input.promptRun?.id, runId);
    assert.match(body!.idempotencyKey, new RegExp(`^prompt-run:${runId}:`));
    assert.ok(input.goals!.some(g => /only the other test account @ta_w11_/.test(g)));
  }
  assert.equal(s!.engine, 'mobile-scenario');
  assert.equal(mobileScenarioInputSchema.parse(s!.input).clearState, false);
  const sp = planScenarioJob(s!.input, s!.deviceId, 'staging-live');
  assert.deepEqual(sp.deviceIds, ['emulator-5554', 'emulator-5556']);
  assert.deepEqual(sp.accountLeases.map(l => l.name), ['account:staging-live.user1', 'account:staging-live.user2']);
  assert.equal(promptRunIdOf({input: a!.input}), runId);
  assert.equal(promptRunIdOf({input: s!.input, idempotency_key: s!.idempotencyKey}), runId, 'the scenario job is linked by its key');
});

test('worker refuses a peer that is not the other staging test account', () => {
  const stagingEnv = (() => { const e = manifest.environments.find((x: any) => x.name === 'staging-live'); return {name: e.name, kind: 'staging', config: {origin: e.origin, accounts: e.accounts}, safety: e.safety}; })();
  const job = {id: 'j', engine: 'mobile-explore', project: manifest, target_id: 'nepolive-android-stg', device_id: 'emulator-5556', environment: stagingEnv, input: {}};
  const target = flutterTarget(job);
  const ok = {clearState: false, faultProfile: 'none' as const};
  assert.equal(stagingExploreRefusal(job, {...ok, peer: {role: 'user2', username: 'ta_w11_user2'}}, target, DEV, 'user1'), undefined);
  assert.match(stagingExploreRefusal(job, {...ok, peer: {role: 'user1', username: 'ta_w11_user1'}}, target, DEV, 'user1')!, /different test account/);
  assert.match(stagingExploreRefusal(job, {...ok, peer: {role: 'stranger', username: 'ta_w11_stranger'}}, target, DEV, 'user1')!, /not a test account/);
  assert.match(stagingExploreRefusal(job, {...ok, peer: {role: 'user2', username: 'real_person'}}, target, DEV, 'user1')!, /does not match/);
});

/** A coordinator db stand-in: the build query, the devices query, cancels and the audit insert. */
function fakeDb(devices: PromptDeviceRow[], builds: any[]) {
  const sql: string[] = [];
  return {sql, query: async (q: string, _p?: unknown[]) => {
    sql.push(q);
    if (/FROM jobs j JOIN environments/.test(q)) return {rows: builds, rowCount: builds.length};
    if (/FROM devices d/.test(q)) return {rows: devices, rowCount: devices.length};
    return {rows: [], rowCount: 0};
  }} as any;
}
const BUILD = {id: '00000000-0000-4000-8000-00000000b011', created_at: '2026-12-06T08:00:00Z', d: {packageName: DEV, sha256: 'b'.repeat(64)}};

test('startPromptRun: the owner\'s sentence starts 3 linked jobs on the Mac emulators with the prod_phase1 build', async () => {
  const created: any[] = [];
  const createJob = (async (_db: any, body: any) => { created.push(body); return {job: {id: `00000000-0000-4000-8000-0000000000${String(created.length).padStart(2, '0')}`}}; }) as any;
  const r = await startPromptRun(fakeDb(MAC_EMULATORS, [BUILD]), project, {text: OWNER}, 'admin', {now: () => NOW, createJob, loadScenarios: repoScenarios});
  assert.equal(r.status, 'started', JSON.stringify(r).slice(0, 400));
  if (r.status !== 'started') return;
  assert.deepEqual(r.jobs.map(j => [j.engine, j.role]), [['mobile-explore', 'user1'], ['mobile-explore', 'user2'], ['mobile-scenario', null]]);
  assert.equal(r.build.sha256, 'b'.repeat(64));
  assert.deepEqual(created.map(b => b.deviceId).slice(0, 2).sort(), ['emulator-5554', 'emulator-5556']);
  assert.ok(r.notes.some(n => /No physical Android phone/.test(n)));
});

test('startPromptRun: a run that cannot start says why and what fixes it, and creates nothing', async () => {
  let calls = 0;
  const createJob = (async () => { calls++; return {job: {id: 'x'}}; }) as any;
  const noBuild = await startPromptRun(fakeDb(MAC_EMULATORS, []), project, {text: OWNER}, 'admin', {now: () => NOW, createJob});
  assert.equal(noBuild.status, 'refused');
  assert.ok(noBuild.status === 'refused' && /No ready build of com\.nepolive\.nepo_live\.dev for staging-live/.test(noBuild.reason));
  assert.ok(noBuild.status === 'refused' && /prod_phase1/.test(noBuild.fix));
  const noDevices = await startPromptRun(fakeDb([], [BUILD]), project, {text: OWNER}, 'admin', {now: () => NOW, createJob});
  assert.ok(noDevices.status === 'refused' && /ta-small-phone/.test(noDevices.fix));
  // A policy denial of the second job cancels the first (all or nothing).
  let n = 0;
  const db = fakeDb(MAC_EMULATORS, [BUILD]);
  const deny = (async () => (++n === 2 ? {denied: {error: 'Device emulator-5556 has no grant', code: 'device-grant-missing'}} : {job: {id: '00000000-0000-4000-8000-000000000001'}})) as any;
  const denied = await startPromptRun(db, project, {text: OWNER}, 'admin', {now: () => NOW, createJob: deny, loadScenarios: () => []});
  assert.ok(denied.status === 'refused' && /Allow TestingAgent on emulator-5556/.test(denied.fix));
  assert.ok(db.sql.some((q: string) => /UPDATE jobs SET status='cancelled'/.test(q)));
  assert.equal(calls, 0);
  const web = await startPromptRun(fakeDb([], []), project, {text: 'Check the admin portal web page'}, 'admin', {createJob});
  assert.equal(web.status, 'web');
});

test('dashboard: a blocked web run explains the refused connection and the fix', () => {
  const help = explainBlocked('Target unavailable; job not run: health /nginx-health unreachable: ECONNREFUSED');
  assert.ok(help && /not running/.test(help.why) && /emulators/.test(help.fix));
  assert.equal(explainBlocked('Finished'), undefined);
});

// D-42: an iOS prompt creates one ios-explore job on the granted ta-iphone simulator (D-28 build, staging-live).
const D28 = 'com.nepolive.nepoLive';
const SIM = 'ios:simulator:0D6C1F2A-1111-4222-8333-444455558307';
const sim = (over: Partial<PromptDeviceRow> = {}): PromptDeviceRow =>
  ({id: SIM, platform: 'ios', kind: 'simulator', avd_name: null, info: {status: 'connected', name: 'ta-iphone'}, last_seen: fresh, grants: [D28], worker_name: 'mac-lab', ...over});

test('startPromptRun iOS: "iPhone"/"iOS"/"simulator" prompts start one ios-explore job on ta-iphone', async () => {
  for (const text of ['Test the reels feed on the iPhone', 'Explore messaging on iOS', 'check login on the simulator']) {
    const created: any[] = [];
    const createJob = (async (_db: any, body: any) => { created.push(body); return {job: {id: '00000000-0000-4000-8000-0000000000c1'}}; }) as any;
    const r = await startPromptRun(fakeDb([...MAC_EMULATORS, sim()], []), project, {text, effort: 'low'}, 'admin', {now: () => NOW, createJob});
    assert.equal(r.status, 'started', `${text}: ${JSON.stringify(r).slice(0, 300)}`);
    if (r.status !== 'started') continue;
    assert.deepEqual(r.jobs.map(j => [j.engine, j.deviceId]), [['ios-explore', SIM]]);
    assert.equal(created.length, 1);
    assert.equal(created[0].engine, 'ios-explore');
    assert.equal(created[0].environment, 'staging-live');
    assert.equal(created[0].packageName, D28);
    assert.equal(created[0].deviceId, SIM);
    assert.equal(created[0].input.clearState, false);
    assert.equal(created[0].input.strategy, 'rule');
    assert.deepEqual(created[0].input.goals, [text]);
  }
});

test('startPromptRun iOS: refused with the fix only when no granted, connected ta-* simulator is there', async () => {
  let calls = 0;
  const createJob = (async () => { calls++; return {job: {id: 'x'}}; }) as any;
  for (const rows of [[], [sim({grants: []})], [sim({info: {status: 'disconnected', name: 'ta-iphone'}})], [sim({info: {status: 'connected'}})], [sim({last_seen: new Date(NOW - 10 * 60_000).toISOString()})]]) {
    const r = await startPromptRun(fakeDb(rows, []), project, {text: 'Test reels on iOS'}, 'admin', {now: () => NOW, createJob});
    assert.equal(r.status, 'refused');
    assert.ok(r.status === 'refused' && /ta-iphone/.test(r.fix) && /No connected ta-\* iOS simulator/.test(r.reason));
  }
  assert.equal(calls, 0);
  // A coordinator denial (e.g. the grant moved) is returned with its fix, not thrown.
  const deny = (async () => ({denied: {error: 'Device has no grant', code: 'device-grant-missing'}})) as any;
  const denied = await startPromptRun(fakeDb([sim()], []), project, {text: 'Test reels on iOS'}, 'admin', {now: () => NOW, createJob: deny});
  assert.ok(denied.status === 'refused' && /Allow TestingAgent on ios:simulator:/.test(denied.fix));
});
