import test from 'node:test';
import assert from 'node:assert/strict';
import {ERROR_CLASSES, classifyEngineError, exceptionOutcome, isErrorClass, markErrorClass, upstreamUnavailable} from '../../packages/worker/src/shared/error-class.ts';
import {initialLiveOperations, liveOperations} from '../../packages/worker/src/engines/api/common.ts';
import {browserStartupFailed} from '../../packages/worker/src/engines/playwright.ts';
import {LeaseExpiredError} from '../../packages/worker/src/lease.ts';
import {PolicyRefusal} from '../../packages/worker/src/shared/http-client.ts';
import {completeJob} from '../../apps/coordinator/src/services/results.ts';
import {infrastructureBlocked} from '../../packages/contracts/src/index.ts';

const spawnError = (code: string) => Object.assign(Error(`spawn /x ${code}`), {code, syscall: 'spawn /x', errno: -2});
const fetchFailed = (code: string) => new TypeError('fetch failed', {cause: Object.assign(Error(code), {code})});

test('classifier table: each infrastructure class is recognised from this codebase\'s own markers', () => {
  const rows: [unknown, string][] = [
    [new TypeError("Cannot read properties of undefined (reading 'map')"), 'engine-exception'],
    [new ReferenceError('x is not defined'), 'engine-exception'],
    [spawnError('ENOENT'), 'tool-crash'],
    [spawnError('EACCES'), 'tool-crash'],
    [markErrorClass(Error('Live schema unavailable (HTTP 502)'), 'upstream-unavailable'), 'upstream-unavailable'],
    [markErrorClass(Error('Worker API 503'), 'coordinator-error'), 'coordinator-error'],
    // An explicit marker wins over the transport TypeError it decorates.
    [markErrorClass(fetchFailed('ECONNREFUSED'), 'upstream-unavailable'), 'upstream-unavailable'],
  ];
  for (const [error, expected] of rows) assert.equal(classifyEngineError(error), expected, String(error));
  assert.deepEqual([...ERROR_CLASSES].sort(), ['coordinator-error', 'engine-exception', 'host-disk-low', 'tool-crash', 'upstream-unavailable']);
});

test('classifier negatives: product signals and ambiguous errors stay unclassified', () => {
  const negatives: unknown[] = [
    Error('assertVisible failed at step 3'), // assertion failure
    Error('Browser acceptance failed: Navigation returned HTTP 500'),
    Object.assign(Error('Live schema unavailable (HTTP 500)'), {httpStatus: 500}), // product 500
    Error('Sign-in for userA failed with HTTP 500'),
    Error('Android Maestro acceptance failed'), // non-zero exit of a test command
    Error('Gitleaks scan did not complete'),
    fetchFailed('ECONNREFUSED'), // unmarked transport error: may be a product crash mid-run
    fetchFailed('ECONNRESET'),
    new TypeError('fetch failed'),
    new TypeError('wrapped', {cause: Error('inner')}),
    new DOMException('The operation was aborted due to timeout', 'TimeoutError'), // SUT timeout
    Error('Session request step timed out'),
    new SyntaxError('Unexpected token < in JSON'), // product returned HTML instead of JSON
    new RangeError('Invalid time value'),
    new PolicyRefusal('Mutating POST refused by environment policy'),
    new LeaseExpiredError(),
    Object.assign(Error('spawn /x ENOTDIR'), {code: 'ENOTDIR', syscall: 'spawn /x'}),
    Object.assign(Error('read ENOENT'), {code: 'ENOENT', syscall: 'open'}),
    Object.assign(Error('forged'), {errorClass: 'product-is-fine'}), // not on the closed list
    'a string', undefined, null, 42,
  ];
  for (const error of negatives) assert.equal(classifyEngineError(error), undefined, String(error));
  assert.equal(isErrorClass('passed'), false);
});

test('upstreamUnavailable: only 502/503 or a refused/unreachable connection', () => {
  for (const status of [502, 503]) assert.equal(upstreamUnavailable({status}), true, String(status));
  for (const status of [200, 400, 401, 404, 429, 500, 501, 504]) assert.equal(upstreamUnavailable({status}), false, String(status));
  for (const code of ['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN']) assert.equal(upstreamUnavailable({error: fetchFailed(code)}), true, code);
  for (const code of ['ECONNRESET', 'UND_ERR_SOCKET', 'UND_ERR_HEADERS_TIMEOUT', 'EPIPE']) assert.equal(upstreamUnavailable({error: fetchFailed(code)}), false, code);
  assert.equal(upstreamUnavailable({error: new DOMException('timeout', 'TimeoutError')}), false);
  // A status, when known, decides alone (a 500 with an unrelated code-bearing cause stays a product error).
  assert.equal(upstreamUnavailable({status: 500, error: fetchFailed('ECONNREFUSED')}), false);
});

test('worker catch path: a throwing engine is blocked + errorClass only when classified; otherwise failed as before', async () => {
  // Stub engines with the same `run(job, signal, ctx)` shape the worker calls (packages/worker/src/index.ts execute).
  const engines: Record<string, {run: () => Promise<unknown>}> = {
    buggy: {run: async () => { const job: any = {}; return job.input.case.trim(); }},
    noTool: {run: async () => { throw spawnError('ENOENT'); }},
    schema502: {run: async () => { throw markErrorClass(Object.assign(Error('Live schema unavailable (HTTP 502)'), {httpStatus: 502}), 'upstream-unavailable'); }},
    product: {run: async () => { throw Error('assertVisible failed at step 2'); }},
    product500: {run: async () => { throw Object.assign(Error('Live schema unavailable (HTTP 500)'), {httpStatus: 500}); }},
  };
  const outcome = async (name: string, alreadyBlocked = false) => {
    try {
      await engines[name].run();
      assert.fail('stub engine must throw');
    } catch (e) {
      return exceptionOutcome(e, alreadyBlocked);
    }
  };
  assert.deepEqual(await outcome('buggy'), {status: 'blocked', errorClass: 'engine-exception'});
  assert.deepEqual(await outcome('noTool'), {status: 'blocked', errorClass: 'tool-crash'});
  assert.deepEqual(await outcome('schema502'), {status: 'blocked', errorClass: 'upstream-unavailable'});
  assert.deepEqual(await outcome('product'), {status: 'failed'});
  assert.deepEqual(await outcome('product500'), {status: 'failed'});
  // Outcomes the worker already blocks (abort, device gone, policy) keep their shape: blocked, no class added.
  assert.deepEqual(await outcome('product', true), {status: 'blocked'});
  assert.deepEqual(await outcome('buggy', true), {status: 'blocked'});
});

test('api-contract/api-authz first schema fetch: 502/503/refused are marked upstream-unavailable; 500/504/timeout are not', async () => {
  const client = (answer: () => Promise<any>) => ({request: answer}) as any;
  const thrown = async (c: any) => initialLiveOperations(c, '/api/schema/').then(() => assert.fail('must throw'), e => e);
  for (const status of [502, 503]) {
    const e = await thrown(client(async () => ({status, text: ''})));
    assert.match(e.message, new RegExp(`HTTP ${status}`));
    assert.equal(classifyEngineError(e), 'upstream-unavailable');
  }
  assert.equal(classifyEngineError(await thrown(client(async () => { throw fetchFailed('ECONNREFUSED'); }))), 'upstream-unavailable');
  for (const status of [500, 504, 404, 401]) assert.equal(classifyEngineError(await thrown(client(async () => ({status, text: ''})))), undefined, String(status));
  assert.equal(classifyEngineError(await thrown(client(async () => { throw new DOMException('timeout', 'TimeoutError'); }))), undefined);
  assert.equal(classifyEngineError(await thrown(client(async () => { throw fetchFailed('ECONNRESET'); }))), undefined);
  assert.equal(classifyEngineError(await thrown(client(async () => ({status: 200, text: '{not json'})))), undefined, 'unparsable schema stays failed');
  // The shared liveOperations used mid-run by other engines is never marked.
  const plain = await liveOperations(client(async () => ({status: 502, text: ''})), '/s').then(() => undefined, e => e);
  assert.equal(classifyEngineError(plain), undefined);
  const ok = await initialLiveOperations(client(async () => ({status: 200, text: JSON.stringify({paths: {'/a/': {get: {}}}})})), '/s');
  assert.deepEqual(ok.ops.map(o => o.method + ' ' + o.path), ['GET /a/']);
});

test('playwright child: only a Chromium startup failure before navigation counts as tool-crash', () => {
  assert.equal(browserStartupFailed("file:///x/playwright-child.mjs:11\nbrowserType.launch: Executable doesn't exist at /ms-playwright/chromium/chrome"), true);
  assert.equal(browserStartupFailed('Error: browser.newContext: Target page, context or browser has been closed'), true);
  assert.equal(browserStartupFailed('browserContext.newPage: Browser closed.'), true);
  assert.equal(browserStartupFailed('page.goto: net::ERR_CONNECTION_REFUSED at https://127.0.0.1/'), false);
  assert.equal(browserStartupFailed('Error: Navigation returned HTTP 500'), false);
  assert.equal(browserStartupFailed('locator.click: Timeout 30000ms exceeded.'), false);
  assert.equal(browserStartupFailed(''), false);
});

/** Records SQL; answers just enough for completeJob (job update owns the fence, a repair-enabled project). */
function fakeClient() {
  const sql: {text: string; params: any[]}[] = [];
  let incident = false;
  return {
    sql,
    query: async (text: string, params: any[] = []) => {
      sql.push({text, params});
      if (text.startsWith('UPDATE jobs SET status=$2')) return {rowCount: 1, rows: [{id: params[0]}]};
      if (text.startsWith('INSERT INTO incidents')) incident = true;
      if (text.startsWith('SELECT config FROM projects')) return {rowCount: 1, rows: [{config: {autoRepair: true, repairPolicy: 'auto', sourcePath: '/src', testCommand: ['npm', 'test']}}]};
      if (text.startsWith('SELECT id FROM incidents')) return {rowCount: incident ? 1 : 0, rows: incident ? [{id: 'inc-1'}] : []};
      if (text.startsWith('SELECT count(*) FROM repair_attempts')) return {rowCount: 1, rows: [{count: '0'}]};
      return {rowCount: 0, rows: []};
    },
  };
}
const job = (engine = 'web') => ({id: '00000000-0000-4000-8000-000000000001', project_id: 'p', engine, input: {}, environment_id: null, device_id: null, attempts: 1, max_attempts: 2});
async function complete(clean: any, engine?: string) {
  const c = fakeClient();
  await completeJob(c as any, job(engine), clean, 'fence');
  const jobStatus = c.sql.find(q => q.text.startsWith('UPDATE jobs SET status=$2'))!.params[1];
  const incidents = c.sql.filter(q => q.text.startsWith('INSERT INTO incidents'));
  const repairs = c.sql.filter(q => q.text.startsWith('INSERT INTO jobs') && q.text.includes("'repair'"));
  return {jobStatus, incidents, repairs};
}

test('coordinator: blocked + known errorClass opens no incident and queues no repair', async () => {
  for (const errorClass of ERROR_CLASSES) {
    const r = await complete({status: 'blocked', summary: 'TypeError: boom', evidence: [], details: {exception: true, errorClass}});
    assert.equal(r.jobStatus, 'blocked', errorClass);
    assert.equal(r.incidents.length, 0, errorClass);
    assert.equal(r.repairs.length, 0, errorClass);
  }
  assert.equal(infrastructureBlocked({status: 'blocked', details: {errorClass: 'tool-crash'}}), true);
  assert.equal(infrastructureBlocked({status: 'failed', details: {errorClass: 'tool-crash'}}), false);
  assert.equal(infrastructureBlocked({status: 'blocked', details: {errorClass: 'invented'}}), false);
  assert.equal(infrastructureBlocked({status: 'blocked'}), false);
});

test('coordinator: product failures and unclassified blocked results behave exactly as before', async () => {
  // failed (with or without the worker's exception flag): detected incident + automatic repair.
  for (const details of [{}, {exception: true}]) {
    const failed = await complete({status: 'failed', summary: 'Browser acceptance failed', evidence: [], details});
    assert.equal(failed.jobStatus, 'failed');
    assert.equal(failed.incidents.length, 1);
    assert.equal(failed.incidents[0].params[5], 'detected');
    assert.equal(failed.repairs.length, 1);
  }
  // An errorClass on a `failed` result is ignored: only `blocked` + class skips the incident.
  const failedWithClass = await complete({status: 'failed', summary: 'x', evidence: [], details: {errorClass: 'engine-exception'}});
  assert.equal(failedWithClass.incidents.length, 1);
  assert.equal(failedWithClass.repairs.length, 1);
  // blocked without a (known) class still opens a `blocked` incident and never a repair, as today.
  for (const details of [{exception: true, interrupted: true}, {errorClass: 'invented'}]) {
    const blocked = await complete({status: 'blocked', summary: 'Authorized Android device is disconnected', evidence: [], details});
    assert.equal(blocked.incidents.length, 1);
    assert.equal(blocked.incidents[0].params[5], 'blocked');
    assert.equal(blocked.repairs.length, 0);
  }
});
