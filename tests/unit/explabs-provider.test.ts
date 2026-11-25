import test from 'node:test';
import assert from 'node:assert/strict';
import {
  modelProvidersSchema,
  modelTiersSchema,
  providerModelName,
  providerOf,
} from '../../packages/contracts/src/models.ts';
import {redact} from '../../apps/coordinator/src/config.ts';
import {redactText} from '../../packages/worker/src/shared/redact.ts';
import {catalogEntry, decisionRequest, explabsRateLimit, gateway} from '../../apps/coordinator/src/models.ts';

test('explabs provider prefix, schema defaults, and xpl_ key redaction', () => {
  assert.equal(providerOf('explabs/gpt-6-luna'), 'explabs');
  assert.equal(providerModelName('explabs/gpt-6-luna'), 'gpt-6-luna');
  assert.equal(providerOf('explabs/deepseek/deepseek-v4.1-flash'), 'explabs');
  assert.equal(providerModelName('explabs/deepseek/deepseek-v4.1-flash'), 'deepseek/deepseek-v4.1-flash');

  // Tier schema accepts both flat and slash-namespaced explabs model IDs.
  const tiers = modelTiersSchema.parse({
    tiers: {
      light: ['explabs/clef'],
      standard: ['explabs/deepseek-v4.1-flash'],
      deep: ['explabs/gpt-6-luna'],
      vision: ['explabs/openai/gpt-6-luna'],
    },
  });
  assert.equal(tiers.tiers.deep[0], 'explabs/gpt-6-luna');

  // Defaults are fail-closed (disabled, billing unknown).
  const defaults = modelProvidersSchema.parse({});
  assert.equal(defaults.explabs.enabled, false);
  assert.equal(defaults.explabs.billing, 'unknown');
  assert.equal(defaults.explabs.baseUrl, 'https://api.experientiallabs.ai/v1');

  // Coordinator and worker redactors both mask xpl_ keys (including dots/hyphens) completely.
  const fakeKey = 'xpl_' + '50abcdef.1234567890-ABCD';
  assert.equal(redact(`err with ${fakeKey} leaked`), 'err with [REDACTED-EXPLABS-KEY] leaked');
  assert.equal(redactText(`err with ${fakeKey} leaked`), 'err with [REDACTED-EXPLABS-KEY] leaked');
});

test('explabs rate-limit classification distinguishes 00:00 UTC daily quota, HTTP 402, and per-minute limits', () => {
  const now = Date.UTC(2026, 10, 24, 5, 10, 0); // 2026-11-24T05:10:00Z
  const expectedMidnight = Date.UTC(2026, 10, 25, 0, 0, 0);

  const daily = explabsRateLimit({error: {message: 'Daily included usage (1M tokens/day) exhausted'}}, now);
  assert.ok(daily.accountQuota);
  assert.equal(daily.accountQuota?.until, expectedMidnight);
  assert.equal(daily.accountQuota?.reason, 'explabs:daily-quota');

  const http402 = explabsRateLimit({error: {message: 'Payment required'}}, now, 402);
  assert.ok(http402.accountQuota, 'HTTP 402 must trip accountQuota fail-closed');
  assert.equal(http402.accountQuota?.until, expectedMidnight);

  const rpm = explabsRateLimit({error: {message: 'class_rate_limit: This core model has a Free allowance of 10 requests/minute. Enable Keep going on credits to continue.'}}, now);
  assert.equal(rpm.accountQuota, undefined);
  assert.ok(rpm.cooldown);
  assert.equal(rpm.cooldown?.until, now + 65_000);
  assert.equal(rpm.cooldown?.reason, 'explabs:rate-limit');
});

test('explabs catalogEntry fails closed when disabled/unapproved/empty allowlist and admits approved free-tier models', async () => {
  const origExplabsModels = gateway.explabsModels;
  gateway.explabsModels = async () => new Set(['gpt-6-luna', 'deepseek-v4.1-flash', 'clef', 'paid-only-model']);
  const fakePool = (settings: Record<string, any>) => ({
    query: async (_sql: string, params?: any[]) => ({rows: params?.[0] && settings[params[0]] ? [{value: settings[params[0]]}] : []}),
  }) as any;

  try {
    // Disabled -> refused
    const disabled = await catalogEntry('explabs/gpt-6-luna', {
      pool: fakePool({modelProviders: {explabs: {enabled: false, billing: 'free-tier'}}}),
      freeOnly: true,
    });
    assert.equal(disabled.reason, 'provider-disabled');

    // Billing unknown under freeOnly -> refused
    const unknown = await catalogEntry('explabs/gpt-6-luna', {
      pool: fakePool({modelProviders: {explabs: {enabled: true, billing: 'unknown'}}}),
      freeOnly: true,
    });
    assert.equal(unknown.reason, 'free-tier-unverified');

    // Empty allowedFreeModels -> refused fail-closed (even when freeOnly=false!)
    const emptyAllowlist = await catalogEntry('explabs/gpt-6-luna', {
      pool: fakePool({
        modelProviders: {
          explabs: {
            enabled: true,
            billing: 'free-tier',
            allowedFreeModels: [],
            models: {'gpt-6-luna': {tools: true, toolChoice: true, image: true}},
          },
        },
      }),
      freeOnly: false,
    });
    assert.equal(emptyAllowlist.reason, 'not-in-allowed-free-models');

    // Not in allowedFreeModels -> refused
    const notAllowed = await catalogEntry('explabs/paid-only-model', {
      pool: fakePool({
        modelProviders: {
          explabs: {
            enabled: true,
            billing: 'free-tier',
            allowedFreeModels: ['gpt-6-luna', 'deepseek-v4.1-flash', 'clef'],
            models: {'paid-only-model': {tools: true, toolChoice: true, image: false}},
          },
        },
      }),
      freeOnly: true,
    });
    assert.equal(notAllowed.reason, 'not-in-allowed-free-models');

    // Approved free-tier + pinned capabilities -> admitted at $0 pricing
    const admitted = await catalogEntry('explabs/gpt-6-luna', {
      pool: fakePool({
        modelProviders: {
          explabs: {
            enabled: true,
            billing: 'free-tier',
            allowedFreeModels: ['gpt-6-luna', 'deepseek-v4.1-flash', 'clef'],
            models: {'gpt-6-luna': {tools: true, toolChoice: true, image: true}},
          },
        },
      }),
      freeOnly: true,
    });
    assert.ok(admitted.entry);
    assert.equal(admitted.entry.provider, 'explabs');
    assert.equal(admitted.entry.pricing.prompt, '0');
    assert.deepEqual(admitted.entry.supported_parameters, ['tools', 'tool_choice']);
    assert.deepEqual(admitted.entry.architecture.input_modalities, ['text', 'image']);
  } finally {
    gateway.explabsModels = origExplabsModels;
  }
});

test('decisionRequest (/v1/systemone) fails closed on unapproved models and meters explabs/clef at $0', async () => {
  const origExplabsModels = gateway.explabsModels;
  const origKey = gateway.key;
  const origSend = gateway.send;
  const queries: {sql: string; params?: any[]}[] = [];

  const settingsMap: Record<string, any> = {
    budget: {maxParallel: 2, requestTimeoutSeconds: 30, freeOnly: true},
    modelProviders: {
      explabs: {
        enabled: true,
        billing: 'free-tier',
        baseUrl: 'https://api.experientiallabs.ai/v1',
        allowedFreeModels: ['clef', 'deepseek-v4.1-flash', 'gpt-6-luna'],
        models: {},
      },
    },
  };
  const fakeClient = {
    query: async (sql: string, params?: any[]) => {
      queries.push({sql, params});
      if (/COUNT\(\*\)/i.test(sql)) return {rows: [{n: 0}]};
      return {rows: []};
    },
    release: () => {},
  };
  const fakePool = {
    connect: async () => fakeClient,
    query: async (sql: string, params?: any[]) => {
      queries.push({sql, params});
      if (/FROM settings/i.test(sql)) return {rows: params?.[0] && settingsMap[params[0]] ? [{value: settingsMap[params[0]]}] : []};
      return {rows: []};
    },
  } as any;

  gateway.explabsModels = async () => new Set(['clef', 'jev-latest', 'gpt-6-luna']);
  gateway.key = async () => 'xpl_testkey0000000000000000';
  let capturedUrl = '';
  let capturedBody: any = null;
  gateway.send = async (url, init) => {
    capturedUrl = String(url);
    capturedBody = JSON.parse(String(init?.body ?? '{}'));
    return new Response(
      JSON.stringify({
        model: 'clef',
        answers: {
          is_bug: {type: 'noul', noul: 0.94},
          bucket: {type: 'choice', choice: 'billing', confidence: 0.97, probabilities: {billing: 0.97, other: 0.03}},
          impact: {type: 'score', score: 2, confidence: 0.88, legend: ['Low', 'Med', 'High'], probabilities: [0.05, 0.15, 0.8]},
        },
        usage: {prompt_tokens: 84, completion_tokens: 0, total_tokens: 84},
      }),
      {status: 200, headers: {'content-type': 'application/json'}},
    );
  };

  try {
    // Unapproved paid model (jev-latest not in allowedFreeModels) is refused fail-closed.
    await assert.rejects(
      () => decisionRequest(null, {model: 'explabs/jev-latest', state: 'x', questions: {q: {type: 'noul'}}}, {pool: fakePool}),
      /not in explabs allowedFreeModels/,
    );
    // Invalid question type is rejected before any upstream call.
    await assert.rejects(
      () => decisionRequest(null, {model: 'explabs/clef', state: 'x', questions: {q: {type: 'freeform'}}}, {pool: fakePool}),
      /noul, choice, or score/,
    );

    // Approved explabs/clef calls /v1/systemone and settles at $0 with 0 output tokens.
    const res = await decisionRequest(
      null,
      {
        model: 'explabs/clef',
        state: 'VAT charged on original price instead of discounted price.',
        questions: {
          is_bug: {type: 'noul', instructions: 'Real defect?'},
          bucket: {type: 'choice', criteria: {billing: 'Tax/price error', other: 'Other'}},
          impact: {type: 'score', criteria: ['Low', 'Med', 'High']},
        },
      },
      {pool: fakePool},
    );
    assert.equal(capturedUrl, 'https://api.experientiallabs.ai/v1/systemone');
    assert.equal(capturedBody.model, 'clef');
    assert.equal(res.answers.is_bug.noul, 0.94);
    assert.equal(res.answers.bucket.choice, 'billing');
    assert.equal(res.usage.completion_tokens, 0);
    assert.equal(res.testingagent.servedBy, 'explabs/clef');
    assert.ok(queries.some(q => /INSERT INTO model_usage.*'decision'/.test(q.sql)));
    assert.ok(queries.some(q => /UPDATE model_usage SET status='settled',actual_usd=0/.test(q.sql)));
  } finally {
    gateway.explabsModels = origExplabsModels;
    gateway.key = origKey;
    gateway.send = origSend;
  }
});
