import test from 'node:test';
import assert from 'node:assert/strict';
import {fuzzCauses, groupFuzzCauses} from '../../packages/worker/src/engines/api/fuzz-causes.ts';

const schema = (lines: string[], status = 401) => `- ST108 Response violates schema (${lines.length} violations)\n\n` + lines.map(l =>
  `    ${l}\n\n    Validated against the response schema for status code ${status}.\n\n    Schema at /components/schemas/ErrorEnvelope:\n\n        {}\n\n    Value:\n\n        {"detail": "x"}\n`).join('\n');
const status = (n: number) => `- ST103 Undocumented status code\n\n    Received: ${n}\n    Documented: 200, 422\n`;
const crash = '- ST101 Server error\n\n[500] Internal Server Error:\n';
const wrong = ['"status" is a required property', "Additional properties are not allowed ('detail' was unexpected)"];

test('the same cause on many operations is one finding that names them all, whatever the order of its lines', () => {
  const found = groupFuzzCauses([{name: 'GET /a', body: schema(wrong)}, {name: 'GET /b', body: schema([...wrong].reverse())}, {name: 'GET /c', body: schema(wrong)}]);
  assert.equal(found.length, 1);
  assert.deepEqual(found[0].operations, ['GET /a', 'GET /b', 'GET /c']);
  assert.match(found[0].signature, /401 do not match ErrorEnvelope/);
});

test('another cause on one of those operations is not swallowed', () => {
  const found = groupFuzzCauses([{name: 'GET /a', body: schema(wrong) + '\n' + status(404)}, {name: 'GET /b', body: schema(wrong)}, {name: 'GET /c', body: schema(wrong)},
    {name: 'GET /d', body: schema(['"total" is a required property'], 200)}]);
  assert.deepEqual(found.map(f => [f.kind, f.operations.length]), [['response schema violation', 3], ['undocumented status code', 1], ['response schema violation', 1]]);
});

test('below the limit every operation keeps its own finding', () => {
  assert.equal(groupFuzzCauses([{name: 'GET /a', body: status(404)}, {name: 'GET /b', body: status(404)}]).length, 2);
});

test('a server error is left to its own finding, and its 500 is not counted as undocumented', () => {
  assert.deepEqual(fuzzCauses(crash + '\n' + status(500)), []);
  assert.deepEqual(fuzzCauses(crash + '\n' + status(400)).map(c => c.signature), ['undocumented status code 400']);
});
