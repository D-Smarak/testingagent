import React, {useEffect, useState} from 'react';
import {ago} from '../api.ts';
import {Badge, Scroll} from '../components.tsx';

/** 24/7 cadences, their last slot, and the breakers that hold them back. */
export function Schedules({api, action}: {api: (u: string, b?: unknown, m?: string) => Promise<any>; action: (fn: () => Promise<any>) => void}) {
  const [state, setState] = useState<any>(null);
  const [breakers, setBreakers] = useState<any[]>([]);
  const load = () => Promise.all([api('/schedules'), api('/breakers')]).then(([s, b]) => {
    setState(s);
    setBreakers(b);
  });
  useEffect(() => {
    load();
    const t = setInterval(load, 10000);
    return () => clearInterval(t);
  }, []);
  if (!state) return <section><h1>Schedules</h1><p>Loading…</p></section>;
  const run = (fn: () => Promise<any>) => action(async () => {
    await fn();
    await load();
  });
  return (
    <section>
      <h1>Schedules</h1>
      <p className="row">
        <span>Scheduler: <Badge value={state.scheduler.enabled ? 'running' : 'stopped'} /></span>
        <button onClick={() => run(() => api('/settings/scheduler', {enabled: !state.scheduler.enabled}, 'PUT'))}>{state.scheduler.enabled ? 'Stop scheduler' : 'Start scheduler'}</button>
      </p>
      <Scroll>
        <table>
          <thead><tr><th>Schedule</th><th>Cadence</th><th>Every</th><th>Next</th><th>Last slot</th><th>Runs</th><th /></tr></thead>
          <tbody>{state.schedules.map((s: any) => (
            <tr key={s.id} className={s.enabled ? '' : 'stale'}>
              <td><strong>{s.name}</strong><br /><small>{s.project}{s.declared ? '' : ' · no longer declared'}</small></td>
              <td>{s.cadence}</td>
              <td>{Math.round(s.interval_seconds / 60)} min</td>
              <td>{!s.enabled ? 'disabled' : new Date(s.next_run_at) <= new Date() ? (state.scheduler.enabled ? 'due now' : 'due (scheduler stopped)') : ago(s.next_run_at)}{s.backoff_until && new Date(s.backoff_until) > new Date() ? <><br /><small>backoff until {new Date(s.backoff_until).toLocaleTimeString()}</small></> : null}</td>
              <td>{s.last_run ? <><Badge value={s.last_run.status} /> {ago(s.last_run.slot_at)}<br /><small>{s.last_run.reason ?? ''}</small></> : '—'}</td>
              <td><small>{Object.entries(s.runs ?? {}).map(([k, v]) => `${k} ${v}`).join(' · ')}</small></td>
              <td>
                {s.declared && <button onClick={() => run(() => api(`/schedules/${s.id}/${s.enabled ? 'disable' : 'enable'}`, {}))}>{s.enabled ? 'Disable' : 'Enable'}</button>}
                {s.declared && <button onClick={() => run(() => api(`/schedules/${s.id}/run-now`, {}))}>Run now</button>}
              </td>
            </tr>
          ))}</tbody>
        </table>
      </Scroll>
      <h2>Circuit breakers</h2>
      <p>Open breakers skip work instead of spinning: a down target skips its environment, an unavailable model pool defers model jobs, cooled-down models and exhausted provider quotas are skipped by the gateway.</p>
      <Scroll>
        <table>
          <thead><tr><th>Key</th><th>State</th><th>Failures</th><th>Until</th><th>Last error</th></tr></thead>
          <tbody>{breakers.map(b => {
            const live = b.state === 'open' && b.next_probe_at && new Date(b.next_probe_at) > new Date();
            return <tr key={b.key}><td><code>{b.key}</code></td><td><Badge value={live ? 'open' : 'closed'} /></td><td>{b.failures}</td><td>{live ? ago(b.next_probe_at) : '—'}</td><td><small>{b.last_error ?? ''}</small></td></tr>;
          })}</tbody>
        </table>
      </Scroll>
    </section>
  );
}
