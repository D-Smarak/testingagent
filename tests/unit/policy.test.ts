import test from 'node:test';
import assert from 'node:assert/strict';
import {decide, effectivePolicy, environmentSchema, safetyPolicySchema, type Engine} from '../../packages/contracts/src/index.ts';

const permissive = safetyPolicySchema.parse({allowMutatingHttp: true, allowFuzz: true, allowRace: true, allowLoad: true, allowFaultInjection: true, allowClearState: true, allowedRepairPolicies: ['report', 'branch', 'integrate']});
const on = {productionEnabled: true}, off = {productionEnabled: false};

test('production execution is disabled in Phase A regardless of engine', () => {
  for (const engine of ['playwright', 'web', 'api-contract', 'maestro'] as Engine[]) {
    const d = decide('production', permissive, {engine}, off);
    assert.equal(d.allowed, false);
    assert.equal((d as any).code, 'production-execution-disabled');
  }
});

test('production ceiling blocks destructive engines, mutation, clearState and integrate even if a stored policy permits them', () => {
  for (const engine of ['api-fuzz', 'api-race', 'load', 'fault-injection'] as Engine[]) assert.equal(decide('production', permissive, {engine}, on).allowed, false, engine);
  assert.equal(decide('production', permissive, {engine: 'api-authz'}, on).allowed, false);
  assert.equal(decide('production', permissive, {engine: 'web', mutatingHttp: true}, on).allowed, false);
  assert.equal(decide('production', permissive, {engine: 'maestro', clearState: true}, on).allowed, false);
  assert.equal(decide('production', permissive, {engine: 'repair', repairPolicy: 'integrate'}, on).allowed, false);
  assert.equal(decide('production', permissive, {engine: 'repair', repairPolicy: 'branch'}, on).allowed, true);
  assert.equal(decide('production', permissive, {engine: 'web'}, on).allowed, true);
  const eff = effectivePolicy('production', permissive);
  assert.equal(eff.maxRequestsPerMinute, 60);
  assert.equal(eff.requireCanaryAccounts, true);
});

test('local and staging follow the declared policy', () => {
  const strict = safetyPolicySchema.parse({});
  assert.equal(decide('local', strict, {engine: 'api-fuzz'}, off).allowed, false);
  assert.equal(decide('local', permissive, {engine: 'api-fuzz'}, off).allowed, true);
  // C3 (CONTRACTS.md §4): destructive engines are "never" on staging-live whatever its flags say. The declared flag
  // still decides on the synthetic lanes (local, qa).
  assert.equal(decide('staging', permissive, {engine: 'api-race'}, off).allowed, false);
  assert.equal(decide('qa', permissive, {engine: 'api-race'}, off).allowed, true);
  assert.equal(decide('qa', strict, {engine: 'api-race'}, off).allowed, false);
  assert.equal(decide('local', strict, {engine: 'maestro', clearState: true}, off).allowed, false);
});

test('environment schema: local must be loopback, production must be https without self-signed TLS or permissive flags', () => {
  const base = {name: 'local', kind: 'local', origin: 'https://localhost:8443', tls: {allowSelfSigned: true}};
  assert.doesNotThrow(() => environmentSchema.parse(base));
  assert.doesNotThrow(() => environmentSchema.parse({...base, origin: 'http://127.0.0.1:18088'}));
  assert.throws(() => environmentSchema.parse({...base, origin: 'https://dev.nepolive.com'}), /loopback/);
  assert.throws(() => environmentSchema.parse({...base, origin: 'https://192.168.1.20:8443'}), /loopback/);
  const prod = {name: 'production', kind: 'production', origin: 'https://app.example.com', safety: {requireCanaryAccounts: true, maxRequestsPerMinute: 60}};
  assert.doesNotThrow(() => environmentSchema.parse(prod));
  assert.throws(() => environmentSchema.parse({...prod, origin: 'http://app.example.com'}), /https/);
  assert.throws(() => environmentSchema.parse({...prod, tls: {allowSelfSigned: true}}), /self-signed/);
  assert.throws(() => environmentSchema.parse({...prod, safety: {requireCanaryAccounts: true, maxRequestsPerMinute: 60, allowFuzz: true}}), /allowFuzz/);
  assert.throws(() => environmentSchema.parse({...prod, safety: {requireCanaryAccounts: true, maxRequestsPerMinute: 60, allowedRepairPolicies: ['integrate']}}), /integrate/);
  assert.throws(() => environmentSchema.parse({...prod, safety: {maxRequestsPerMinute: 60}}), /canary/);
  assert.throws(() => environmentSchema.parse({...prod, safety: {requireCanaryAccounts: true}}), /rate exceeds/);
});
