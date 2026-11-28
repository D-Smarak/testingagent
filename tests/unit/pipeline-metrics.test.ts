import test from 'node:test';
import assert from 'node:assert/strict';
import {PIPELINE_COLLECTORS, collectPipelineMetrics, escapeLabelValue, formatLabels, formatValue, renderMetrics} from '../../apps/coordinator/src/services/metrics.ts';

test('label values escape backslash, double quote and line feed per the Prometheus text format', () => {
  assert.equal(escapeLabelValue('a"b'), 'a\\"b');
  assert.equal(escapeLabelValue('C:\\path'), 'C:\\\\path');
  assert.equal(escapeLabelValue('line1\nline2'), 'line1\\nline2');
  assert.equal(escapeLabelValue('\\"\n'), '\\\\\\"\\n');
  assert.equal(escapeLabelValue(null), '');
  assert.equal(escapeLabelValue(undefined), '');
  assert.equal(escapeLabelValue(42), '42');
  assert.equal(escapeLabelValue('x'.repeat(500)).length, 128);
  // Truncation happens before escaping, so an escape sequence is never cut in half.
  assert.equal(escapeLabelValue('"'.repeat(500)), '\\"'.repeat(128));
});

test('label sets render in order and reject invalid label names', () => {
  assert.equal(formatLabels({}), '');
  assert.equal(formatLabels({worker: 'w"1', site: 'contabo'}), '{worker="w\\"1",site="contabo"}');
  assert.throws(() => formatLabels({'bad-name': 'x'}), /Invalid metric label name/);
});

test('sample values format integers, floats, numeric strings and non-finite values', () => {
  assert.equal(formatValue(3), '3');
  assert.equal(formatValue(0), '0');
  assert.equal(formatValue('17'), '17');
  assert.equal(formatValue('0.125'), '0.125');
  assert.equal(formatValue(1.23456789), '1.234568');
  assert.equal(formatValue(null), 'NaN');
  assert.equal(formatValue(undefined), 'NaN');
  assert.equal(formatValue('not-a-number'), 'NaN');
  assert.equal(formatValue(Infinity), '+Inf');
  assert.equal(formatValue(-Infinity), '-Inf');
});

test('families render HELP and TYPE lines, also when they have no samples', () => {
  assert.deepEqual(renderMetrics([]), []);
  assert.deepEqual(renderMetrics([{name: 'testingagent_x', help: 'Help\nline', type: 'gauge', samples: []}]), ['# HELP testingagent_x Help\\nline', '# TYPE testingagent_x gauge']);
  assert.deepEqual(renderMetrics([{name: 'testingagent_y', help: 'Y', type: 'gauge', samples: [{value: 1}, {labels: {a: 'b'}, value: 2.5}]}]),
    ['# HELP testingagent_y Y', '# TYPE testingagent_y gauge', 'testingagent_y 1', 'testingagent_y{a="b"} 2.5']);
});

/** A stub pool that answers each collector's SQL by a fragment unique to it. */
function stubDb(answers: Record<string, any[] | Error>) {
  const seen: string[] = [];
  return {
    seen,
    query: async (sql: string) => {
      seen.push(sql);
      const hit = Object.entries(answers).find(([fragment]) => sql.includes(fragment));
      if (!hit) return {rows: []};
      if (hit[1] instanceof Error) throw hit[1];
      return {rows: hit[1]};
    },
  };
}

test('empty tables produce well-formed output with every collector up', async () => {
  const db = stubDb({});
  const text = renderMetrics(await collectPipelineMetrics(db)).join('\n');
  assert.equal(db.seen.length, PIPELINE_COLLECTORS.length);
  for (const c of PIPELINE_COLLECTORS) assert.match(text, new RegExp(`testingagent_metrics_collector_up\\{collector="${c.id}"\\} 1`));
  assert.match(text, /# TYPE testingagent_jobs_by_engine gauge/);
  assert.doesNotMatch(text, /^testingagent_running_job_oldest_age_seconds /m, 'no running job means no running age sample');
  for (const line of text.split('\n')) assert.match(line, /^(# (HELP|TYPE) \w+ .+|\w+(\{[^}]*\})? \S+)$/);
});

test('rows become labelled samples, worker names are escaped, and one failing query does not break the others', async () => {
  const db = stubDb({
    'FROM jobs GROUP BY engine, status': [{engine: 'web', status: 'passed', count: 4}],
    "WHERE status='queued'": [{engine: 'web', lane: 'light', count: 2, oldest: 30.5}, {engine: 'mobile-flow', lane: 'heavy', count: 1, oldest: 90}, {engine: 'api-fuzz', lane: 'light', count: 1, oldest: 45}],
    "j.status='running'": [{count: 1, oldest: 12}],
    'percentile_cont': new Error('relation does not exist'),
    'GROUP BY 1, 2, 3': [{site: 'contabo', platform: 'linux', revoked: false, count: 1}],
    'WHERE NOT revoked': [{name: 'evil"worker\nname\\', site: 'contabo', age: 7.25}],
    'FROM model_usage': [{model: 'codex:gpt-6-luna', status: 'succeeded', calls: 3, spend: 0, input_tokens: 10, output_tokens: 20}],
    'FROM incidents': [{status: 'detected', severity: 'P1', count: 2}],
  });
  const text = renderMetrics(await collectPipelineMetrics(db)).join('\n');
  assert.match(text, /^testingagent_jobs_by_engine\{engine="web",status="passed"\} 4$/m);
  assert.match(text, /^testingagent_queued_jobs\{engine="mobile-flow",lane="heavy"\} 1$/m);
  assert.match(text, /^testingagent_queued_job_oldest_age_seconds\{lane="light"\} 45$/m);
  assert.match(text, /^testingagent_queued_job_oldest_age_seconds\{lane="heavy"\} 90$/m);
  assert.match(text, /^testingagent_running_job_oldest_age_seconds 12$/m);
  assert.match(text, /^testingagent_metrics_collector_up\{collector="first_queue_wait"\} 0$/m);
  assert.doesNotMatch(text, /^testingagent_job_first_queue_wait_seconds\{/m);
  assert.match(text, /^testingagent_workers\{site="contabo",platform="linux",revoked="false"\} 1$/m);
  assert.ok(text.includes('testingagent_worker_last_seen_seconds{worker="evil\\"worker\\nname\\\\",site="contabo"} 7.25'));
  assert.match(text, /^testingagent_model_calls\{provider="codex-subscription",model="codex:gpt-6-luna",status="succeeded"\} 3$/m);
  assert.match(text, /^testingagent_model_tokens\{provider="codex-subscription",model="codex:gpt-6-luna",status="succeeded",direction="output"\} 20$/m);
  assert.match(text, /^testingagent_incidents\{status="detected",severity="P1"\} 2$/m);
  // Every sample line stays on one line: an injected newline cannot forge a series.
  for (const line of text.split('\n')) assert.match(line, /^(# (HELP|TYPE) \w+ .+|\w+(\{.*\})? \S+)$/);
});

test('collector SQL stays bounded and never reads secret-bearing columns', () => {
  for (const c of PIPELINE_COLLECTORS) {
    assert.doesNotMatch(c.sql, /token_hash|generation_id|\berror\b|input\b(?!_tokens)|result|policy_snapshot/, c.id);
  }
  // Heartbeats bump jobs.updated_at of running jobs, so only the queued-age query may read updated_at.
  for (const c of PIPELINE_COLLECTORS.filter(c => /updated_at/.test(c.sql))) assert.equal(c.id, 'queue');
  assert.match(PIPELINE_COLLECTORS.find(c => c.id === 'running')!.sql, /e\.kind='leased'/);
  assert.match(PIPELINE_COLLECTORS.find(c => c.id === 'worker_last_seen')!.sql, /LIMIT 50/);
});
