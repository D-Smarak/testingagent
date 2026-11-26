import React, {useCallback, useEffect, useState} from 'react';
import {ago} from '../api.ts';
import {Badge, EmptyState, Scroll} from '../components.tsx';
import {IconClock, IconPlay, IconRefresh} from '../icons.tsx';

/** Automated test schedules and health circuit breakers (SSE-driven refresh, zero 10s polling). */
export function Schedules({
  api,
  action,
  lastEventAt,
}: {
  api: (u: string, b?: unknown, m?: string) => Promise<any>;
  action: (fn: () => Promise<any>) => Promise<void> | void;
  lastEventAt?: number | null;
}) {
  const [state, setState] = useState<any>(null);
  const [breakers, setBreakers] = useState<any[]>([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [s, b] = await Promise.all([api('/schedules'), api('/breakers')]);
      setState(s);
      setBreakers(Array.isArray(b) ? b : []);
    } catch (e: any) {
      setError(String(e?.message ?? 'Could not load schedules'));
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    void load();
  }, [load, lastEventAt]);

  const run = (fn: () => Promise<any>) =>
    void action(async () => {
      await fn();
      await load();
    });

  const schedules: any[] = Array.isArray(state?.schedules) ? state.schedules : [];
  const openBreakers = breakers.filter(b => b.state === 'open' && b.next_probe_at && new Date(b.next_probe_at) > new Date());

  return (
    <div className="stack-lg">
      <div className="page-head">
        <div>
          <h1>Schedules</h1>
          <p className="page-subtitle">
            Recurring test runs and automatic health guards that pause runs when an environment or free model hits a limit.
          </p>
        </div>
        <div className="page-actions">
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void load()} disabled={loading}>
            <IconRefresh size={14} /> {loading ? 'Refreshing…' : 'Refresh'}
          </button>
          {state && (
            <button
              type="button"
              className={`btn btn-sm ${state.scheduler.enabled ? 'btn-danger-soft' : 'btn-primary'}`}
              onClick={() => run(() => api('/settings/scheduler', {enabled: !state.scheduler.enabled}, 'PUT'))}
            >
              {state.scheduler.enabled ? 'Pause scheduler' : 'Start scheduler'}
            </button>
          )}
        </div>
      </div>

      {error && <div className="alert alert-error" role="alert">{error}</div>}

      {!state ? (
        <div className="card"><div className="card-body muted">Loading schedules…</div></div>
      ) : (
        <>
          <div className={`alert ${state.scheduler.enabled ? 'alert-ok' : 'alert-info'}`}>
            <IconClock size={16} />
            <div>
              <strong>Scheduler is {state.scheduler.enabled ? 'active' : 'paused'}.</strong>{' '}
              {state.scheduler.enabled
                ? 'Enabled schedules run automatically on their configured intervals.'
                : 'No recurring tests will start automatically until you resume the scheduler (you can still trigger any schedule manually with Run now).'}
            </div>
          </div>

          <div className="card">
            <div className="card-header">
              <h2>Recurring Test Plans ({schedules.length})</h2>
              <Badge value={state.scheduler.enabled ? 'running' : 'stopped'} label={state.scheduler.enabled ? 'Active' : 'Paused'} />
            </div>
            <div className="card-body" style={{padding: 0}}>
              {!schedules.length ? (
                <div style={{padding: 18}}>
                  <EmptyState title="No schedules configured" body="Declare schedules in a project manifest to run smoke, regression, or exploration checks automatically." />
                </div>
              ) : (
                <Scroll>
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Schedule</th>
                        <th>Type</th>
                        <th>Interval</th>
                        <th>Next run</th>
                        <th>Last result</th>
                        <th>History</th>
                        <th>Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {schedules.map((s: any) => {
                        const isBackoff = s.backoff_until && new Date(s.backoff_until) > new Date();
                        const dueNow = s.enabled && new Date(s.next_run_at) <= new Date();
                        return (
                          <tr key={s.id} className={s.enabled ? '' : 'stale'}>
                            <td>
                              <strong>{s.name}</strong>
                              <div className="small-copy muted">
                                {s.project}{s.declared ? '' : ' · removed from manifest'}
                              </div>
                            </td>
                            <td><span className="chip">{s.cadence}</span></td>
                            <td className="tabular">Every {Math.round(s.interval_seconds / 60)} min</td>
                            <td>
                              {!s.enabled
                                ? <span className="muted">Disabled</span>
                                : dueNow
                                  ? (state.scheduler.enabled ? 'Due now' : 'Ready (scheduler paused)')
                                  : ago(s.next_run_at)}
                              {isBackoff && (
                                <div className="small-copy text-warn">
                                  Cooling down until {new Date(s.backoff_until).toLocaleTimeString()}
                                </div>
                              )}
                            </td>
                            <td>
                              {s.last_run ? (
                                <div className="stack-sm" style={{gap: 2}}>
                                  <div className="row-gap">
                                    <Badge value={s.last_run.status} />
                                    <span className="small-copy muted">{ago(s.last_run.slot_at)}</span>
                                  </div>
                                  {s.last_run.reason && <span className="small-copy muted">{s.last_run.reason}</span>}
                                </div>
                              ) : '—'}
                            </td>
                            <td className="small-copy muted tabular">
                              {Object.entries(s.runs ?? {}).map(([k, v]) => `${k}: ${v}`).join(' · ') || '—'}
                            </td>
                            <td>
                              {s.declared && (
                                <div className="row-gap">
                                  <button
                                    type="button"
                                    className="btn btn-secondary btn-xs"
                                    onClick={() => run(() => api(`/schedules/${s.id}/${s.enabled ? 'disable' : 'enable'}`, {}))}
                                  >
                                    {s.enabled ? 'Disable' : 'Enable'}
                                  </button>
                                  <button
                                    type="button"
                                    className="btn btn-primary btn-xs"
                                    onClick={() => run(() => api(`/schedules/${s.id}/run-now`, {}))}
                                  >
                                    <IconPlay size={11} /> Run now
                                  </button>
                                </div>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </Scroll>
              )}
            </div>
          </div>

          <div className="card">
            <div className="card-header">
              <div>
                <h2>Health Guards (Circuit Breakers)</h2>
                <p className="small-copy muted">
                  Automatically pauses tests when a local app is down or a free AI provider hits its rate limit, preventing wasted retries.
                </p>
              </div>
              <Badge value={openBreakers.length ? 'warning' : 'passed'} label={openBreakers.length ? `${openBreakers.length} paused` : 'All healthy'} />
            </div>
            <div className="card-body" style={{padding: 0}}>
              {!breakers.length ? (
                <div style={{padding: 18}} className="small-copy muted">No circuit breaker events recorded.</div>
              ) : (
                <Scroll>
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Resource</th>
                        <th>State</th>
                        <th>Recent Failures</th>
                        <th>Retry Window</th>
                        <th>Last Reason</th>
                      </tr>
                    </thead>
                    <tbody>
                      {breakers.map(b => {
                        const isOpen = b.state === 'open' && b.next_probe_at && new Date(b.next_probe_at) > new Date();
                        return (
                          <tr key={b.key}>
                            <td><code>{b.key}</code></td>
                            <td><Badge value={isOpen ? 'blocked' : 'passed'} label={isOpen ? 'Paused' : 'Healthy'} /></td>
                            <td className="tabular">{b.failures}</td>
                            <td className="tabular">{isOpen ? ago(b.next_probe_at) : '—'}</td>
                            <td className="small-copy muted">{b.last_error ?? '—'}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </Scroll>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
