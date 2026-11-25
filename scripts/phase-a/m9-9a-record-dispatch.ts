// Record the measured 9A dispatch + dashboard-lag A/B (baseline-m8 vs candidate-m9 reports) in experiment_runs.
import fs from 'node:fs';
import path from 'node:path';
import {state} from '../../apps/coordinator/src/config.ts';
import {recordExperiment} from './m9-experiments.ts';

const dir = path.join(state, 'reports/phase-a/M9');
const a = JSON.parse(fs.readFileSync(path.join(dir, '9a-dispatch-baseline-m8.json'), 'utf8'));
const b = JSON.parse(fs.readFileSync(path.join(dir, '9a-dispatch-candidate-m9.json'), 'utf8'));
const errors = (r: any) => (r.probe.jobs - (r.probe.statuses.passed ?? 0)) / r.probe.jobs;
const dispatch = await recordExperiment({
  key: 'm9.9a.dispatch.listen-notify-longpoll', component: 'protocol', projectName: 'pilot-web',
  hypothesis: 'Postgres LISTEN/NOTIFY + 25 s lease long-poll + background device tracker + keep-alive agent cuts enqueue→leased from ~1.5 s (2 s poll + synchronous adb devices) to p50 < 80 ms / p95 < 200 ms without job failures.',
  baseline: {p50: a.dispatch.enqueueToLeasedMs.p50, p95: a.dispatch.enqueueToLeasedMs.p95, startedP50: a.dispatch.enqueueToStartedMs.p50, probeFailureRate: errors(a), n: a.probe.jobs},
  candidate: {p50: b.dispatch.enqueueToLeasedMs.p50, p95: b.dispatch.enqueueToLeasedMs.p95, startedP50: b.dispatch.enqueueToStartedMs.p50, probeFailureRate: errors(b), n: b.probe.jobs},
  bars: [{metric: 'p50', better: 'lower', max: 80}, {metric: 'p95', better: 'lower', max: 200}, {metric: 'probeFailureRate', better: 'lower', max: 0}],
});
await recordExperiment({
  key: 'm9.9a.dashboard.sse-push', component: 'protocol', projectName: 'pilot-web',
  hypothesis: 'SSE push (/api/v1/events/stream) replaces the 10 s /overview poll: final job status reaches the dashboard in < 150 ms.',
  baseline: {p50: a.dashboardLag.poll10s.p50, p95: a.dashboardLag.poll10s.p95, observed: a.dashboardLag.poll10s.observed},
  candidate: {p50: b.dashboardLag.sse.p50, p95: b.dashboardLag.sse.p95, observed: b.dashboardLag.sse.observed},
  bars: [{metric: 'p50', better: 'lower', max: 150}, {metric: 'p95', better: 'lower', max: 150}, {metric: 'observed', better: 'higher', min: 30}],
  parentExperimentId: dispatch.row.id,
});
