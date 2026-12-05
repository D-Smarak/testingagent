import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import {GetObjectCommand, PutObjectCommand} from '@aws-sdk/client-s3';
import {emptyRouteMemory, type ExplorationContribution} from '../../packages/contracts/src/exploration-memory.ts';
import {explorationMemoryRoutes} from '../../apps/coordinator/src/routes/exploration-memory.ts';
import type {Deps} from '../../apps/coordinator/src/routes/types.ts';

const FIRST = '00000000-0000-4000-8000-000000000001';
const SECOND = '00000000-0000-4000-8000-000000000002';
const FENCE = '00000000-0000-4000-8000-000000000003';
const PKG = 'internal.testingagent.pilot';

function contribution(route: string): ExplorationContribution {
  return {steps: 1, startRoute: route, routes: {[route]: emptyRouteMemory()}};
}

test('coordinator shares one private artifact across workers and isolates app and lane identities', async t => {
  const input = {buildJobId: FIRST, buildSha256: 'a'.repeat(64), explorerProfile: 'w10'};
  const jobs = new Map([FIRST, SECOND].map((id, i) => [id, {
    id, worker_id: 'worker-' + i, fence: FENCE, status: 'running', engine: 'mobile-explore',
    project_id: 'synthetic-project', environment_id: 'synthetic-lane', target_id: 'synthetic-target',
    data_class: 0, lease_until: new Date(Date.now() + 120_000), input: {...input},
    policy_snapshot: {packageName: PKG},
  }]));
  const keys = new Map<string, string>();
  const scope = {name: 'local', kind: 'local', config: {targets: [{
    kind: 'flutter', environment: 'local', id: 'synthetic-target',
    flavors: {dev: {packageName: PKG}, stg: {packageName: 'com.nepolive.nepo_live.stg'}}, explorer: {profile: 'w10'},
  }]}};
  let lock = Promise.resolve();
  const query = async (sql: string, params: string[]) => {
    if (sql.includes('FROM jobs')) return {rows: [jobs.get(params[0])], rowCount: 1};
    if (sql.includes('FROM projects')) return {rows: [scope]};
    throw Error('Unexpected query');
  };
  const deps = {
    db: {query, connect: async () => {
      let unlock: (() => void) | undefined;
      return {
        query: async (sql: string, params: string[]) => {
          if (sql === 'BEGIN' || sql.startsWith('SET LOCAL')) return {};
          if (sql === 'COMMIT' || sql === 'ROLLBACK') { unlock?.(); return {}; }
          if (sql.includes('pg_advisory_xact_lock')) {
            const prior = lock;
            lock = new Promise<void>(resolve => { unlock = resolve; });
            await prior;
            return {};
          }
          return query(sql, params);
        },
        release: () => {},
      };
    }},
    s3: {send: async (command: GetObjectCommand | PutObjectCommand) => {
      const key = command.input.Key!;
      if (command instanceof PutObjectCommand) {
        keys.set(key, String(command.input.Body));
        return {};
      }
      const body = keys.get(key);
      if (!body) throw Object.assign(Error('Missing object'), {name: 'NoSuchKey'});
      return {ContentLength: Buffer.byteLength(body), Body: {transformToString: async () => body}};
    }},
    bucket: 'synthetic', artifactMaxBytes: 1024 * 1024,
  } as unknown as Deps;
  const app = Fastify();
  t.after(() => app.close());
  app.addHook('preHandler', async (req: any) => {
    req.identity = {role: 'worker', workerId: req.headers['x-synthetic-worker']};
  });
  await explorationMemoryRoutes(app, deps);
  const request = (id: string, workerId: string, payload?: ExplorationContribution, fence = FENCE) => app.inject({
    method: payload ? 'POST' : 'GET', url: '/api/v1/worker/jobs/' + id + '/exploration-memory',
    headers: {'x-job-fence': fence, 'x-synthetic-worker': workerId}, ...(payload ? {payload} : {}),
  });
  assert.deepEqual((await request(FIRST, 'worker-0')).json().runs, []);
  const writes = await Promise.all([
    request(FIRST, 'worker-0', contribution('/one')),
    request(SECOND, 'worker-1', contribution('/two')),
  ]);
  assert.deepEqual(writes.map(response => response.statusCode), [200, 200]);
  assert.equal(keys.size, 1);
  const snapshot = (await request(SECOND, 'worker-1')).json();
  assert.deepEqual(Object.keys(snapshot.routes).sort(), ['/one', '/two']);
  assert.deepEqual(snapshot.runs.map((run: {runIndex: number}) => run.runIndex), [1, 2]);
  assert.deepEqual((await request(FIRST, 'worker-0', contribution('/retry'))).json(), snapshot);
  assert.equal((await request(FIRST, 'worker-1')).statusCode, 403);
  assert.equal((await request(FIRST, 'worker-0', undefined, FIRST)).statusCode, 403);

  const other = jobs.get(SECOND)!;
  for (const change of [
    {input: {...input, buildSha256: 'a'.repeat(63) + 'b'}},
    {environment_id: 'other-lane'},
    {data_class: 1},
    {policy_snapshot: {packageName: 'com.nepolive.nepo_live.stg'}},
  ]) {
    const prior = {...other};
    Object.assign(other, change);
    assert.deepEqual((await request(SECOND, 'worker-1')).json().runs, []);
    Object.assign(other, prior);
  }
  other.input.explorerProfile = 'm9-baseline';
  assert.equal((await request(SECOND, 'worker-1')).statusCode, 403);
  other.input.explorerProfile = 'w10';
  other.lease_until = new Date(0);
  assert.equal((await request(SECOND, 'worker-1')).statusCode, 403);
});
