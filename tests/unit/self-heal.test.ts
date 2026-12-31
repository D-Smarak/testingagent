import test from 'node:test';
import assert from 'node:assert/strict';
import {classifyFailure} from '../../packages/contracts/src/index.ts';

const owner = (status: string, result: any) => { const v = classifyFailure(status, result); return v && `${v.owner}:${v.action}`; };

test('a failure belongs to the app, to TestingAgent, to the environment, or to nobody for sure', () => {
  assert.equal(owner('failed', {assertions: [{status: 'failed'}]}), 'app:none');
  assert.equal(owner('failed', {assertions: [{status: 'failed'}], details: {exception: true}}), 'app:none');
  assert.equal(owner('failed', {details: {exception: true}}), 'unsure:person');
  assert.equal(owner('blocked', {details: {errorClass: 'engine-exception'}}), 'agent:repair');
  assert.equal(owner('blocked', {details: {policyBlocked: true}}), 'agent:person');
  assert.equal(owner('blocked', {details: {targetDown: true}}), 'environment:retry');
  assert.equal(owner('blocked', {details: {fixtureFailed: true}}), 'environment:retry');
  assert.equal(owner('interrupted', null), 'environment:person');
  assert.equal(owner('passed', {}), undefined);
  assert.equal(owner('blocked', {details: {cancelled: true}}), undefined);
});
