import test from 'node:test';
import assert from 'node:assert/strict';
import {apiScenarioSchema} from '../../packages/contracts/src/index.ts';

const scenario = (suite: string, derive: any, extra: any = {}) => apiScenarioSchema.parse({id: 'D-1', suite, requirement: 'A made-up rule', source: 'rules.md:1', about: 'POST /pay', ...(derive ? {derive} : {}), ...extra});

test('a chain needs a value that is passed on, and a job scenario needs a way for the job to run', () => {
  const get = {path: '/a'}, checks = [{name: 'c', means: 'yes yes', rule: 'a.x == 1'}];
  assert.throws(() => scenario('api-integration', undefined, {when: [get, get]}), /using a value/);
  assert.throws(() => scenario('api-integration', undefined, {when: [{path: '/a/{{id}}'}, {...get, keep: {id: 'id'}}]}), /using a value/);
  assert.ok(scenario('api-integration', undefined, {when: [{...get, keep: {id: 'id'}}, {path: '/a/{{id}}'}]}));
  assert.throws(() => scenario('background-job', undefined, {when: [get], checks}), /lets it run/);
  assert.ok(scenario('background-job', undefined, {when: [{advance: {hours: 1}}], checks}));
});
