import React, {useCallback, useEffect, useState} from 'react';
import {ago} from '../api.ts';
import {Badge, EmptyState, Modal, Scroll} from '../components.tsx';
import {IconClock, IconPlay, IconRefresh} from '../icons.tsx';

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const FREQ: Record<string, string> = {hourly: 'Hourly', daily: 'Daily', weekdays: 'Weekdays', weekly: 'Weekly'};
const localTz = (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; } })();
const TIMEZONES = [...new Set([localTz, 'UTC', 'Asia/Kathmandu', 'Asia/Kolkata', 'Europe/London', 'America/New_York', 'America/Los_Angeles'])];
function whenText(s: any) {
  const c = s.calendar;
  if (!c) return `Every ${Math.round(s.interval_seconds / 60)} min`;
  if (c.frequency === 'hourly') return `Hourly at :${c.time.slice(3)}`;
  return `${c.frequency === 'weekly' ? DAYS[c.weekday ?? 1] + 's' : FREQ[c.frequency]} at ${c.time} · ${c.timezone}`;
}

/** Momentic-style "New schedule": a plain-language goal run on a calendar, with platform, environment and effort. */
function NewScheduleModal({api, project, environments, onClose, onCreated}: {api: (u: string, b?: unknown, m?: string) => Promise<any>; project: string; environments: string[];
  onClose: () => void; onCreated: (r: any) => void}) {
  const [f, setF] = useState({name: '', frequency: 'weekdays', time: '09:00', timezone: localTz, weekday: 1, goal: '', platform: 'web', environment: environments[0] ?? 'local', effort: 'medium', device: 'any'});
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const set = (k: string, v: any) => setF(x => ({...x, [k]: v}));
  const create = async () => {
    setBusy(true);
    setError('');
    try {
      const r = await api(`/projects/${project}/schedules`, {name: f.name, goal: f.goal, platform: f.platform, environment: f.environment, effort: f.effort,
        ...(f.platform === 'android' ? {device: f.device} : {}),
        calendar: {frequency: f.frequency, time: f.time, timezone: f.timezone, ...(f.frequency === 'weekly' ? {weekday: Number(f.weekday)} : {})}});
      onCreated(r);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open title="New schedule" subtitle={`Project ${project}`} onClose={onClose} width={620}
      footer={<><button type="button" className="btn" onClick={onClose}>Cancel</button>
        <button type="button" className="btn btn-primary" disabled={busy || !f.name.trim() || f.goal.trim().length < 3} onClick={create}>{busy ? 'Creating…' : 'Create schedule'}</button></>}>
      <div className="grid gap-3">
        <label className="grid gap-1 text-sm">Name<input value={f.name} maxLength={60} placeholder="Weekday smoke test" onChange={e => set('name', e.target.value)} /></label>
        <div className="text-sm font-semibold">When to run</div>
        <div className="grid gap-3 sm:grid-cols-3">
          <label className="grid gap-1 text-sm">Frequency
            <select value={f.frequency} onChange={e => set('frequency', e.target.value)}>{Object.entries(FREQ).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
          </label>
          <label className="grid gap-1 text-sm">{f.frequency === 'hourly' ? 'Minute past the hour' : 'Time'}<input type="time" value={f.time} onChange={e => set('time', e.target.value)} /></label>
          <label className="grid gap-1 text-sm">Timezone
            <select value={f.timezone} onChange={e => set('timezone', e.target.value)}>{TIMEZONES.map(t => <option key={t}>{t}</option>)}</select>
          </label>
        </div>
        {f.frequency === 'weekly' && (
          <label className="grid gap-1 text-sm">Day<select value={f.weekday} onChange={e => set('weekday', e.target.value)}>{DAYS.map((d, n) => <option key={d} value={n}>{d}</option>)}</select></label>
        )}
        <label className="grid gap-1 text-sm">What to test
          <textarea rows={3} maxLength={300} value={f.goal} placeholder="Describe what TestingAgent should test on each run." onChange={e => set('goal', e.target.value)} />
        </label>
        <div className="grid gap-3 sm:grid-cols-3">
          <label className="grid gap-1 text-sm">Platform
            <select value={f.platform} onChange={e => set('platform', e.target.value)}><option value="web">Web</option><option value="android">Android</option></select>
          </label>
          <label className="grid gap-1 text-sm">Environment
            <select value={f.environment} onChange={e => set('environment', e.target.value)}>{environments.map(n => <option key={n}>{n}</option>)}</select>
          </label>
          <label className="grid gap-1 text-sm">Effort
            <select value={f.effort} onChange={e => set('effort', e.target.value)}><option value="low">Low</option><option value="medium">Medium</option><option value="high">High</option></select>
          </label>
        </div>
        {f.platform === 'android' && (
          <label className="grid gap-1 text-sm">Device
            <select value={f.device} onChange={e => set('device', e.target.value)}>
              <option value="any">Any allowed device (phone first)</option><option value="physical">Physical phone only</option><option value="emulator">TestingAgent emulator only</option>
            </select>
            <span className="muted text-xs">Uses the newest passed build. If no allowed device is connected, that run is skipped and noted — never failed.</span>
          </label>
        )}
        {error && <div className="alert alert-error" role="alert">{error}</div>}
      </div>
    </Modal>
  );
}

/** Automated test schedules and health circuit breakers (SSE-driven refresh, zero 10s polling). */
export function Schedules({
  api,
  action,
  lastEventAt,
  project,
  environments = [],
}: {
  api: (u: string, b?: unknown, m?: string) => Promise<any>;
  action: (fn: () => Promise<any>) => Promise<void> | void;
  lastEventAt?: number | null;
  project?: string;
  environments?: string[];
}) {
  const [creating, setCreating] = useState(false);
  const [notice, setNotice] = useState('');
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
          {project && <button type="button" className="btn btn-primary btn-sm" onClick={() => setCreating(true)}>+ New schedule</button>}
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
      {notice && <div className="alert alert-ok" role="status">{notice}</div>}
      {creating && project && (
        <NewScheduleModal api={api} project={project} environments={environments} onClose={() => setCreating(false)}
          onCreated={r => { setCreating(false); setNotice(`Created. ${r.when}${r.schedulerEnabled ? '' : ' — the scheduler is paused, so it will only run once you start it (or with Run now).'}`); void load(); }} />
      )}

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
                  <EmptyState title="No schedules yet" body="Create one with New schedule: describe what to test, pick when, and TestingAgent runs it for you." />
                </div>
              ) : (
                <Scroll>
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Schedule</th>
                        <th>Type</th>
                        <th>When</th>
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
                              <strong>{s.meta?.title ?? s.name}</strong>
                              <div className="small-copy muted">
                                {s.meta?.goal ? s.meta.goal : s.project}{s.source === 'dashboard' || s.declared ? '' : ' · removed from manifest'}
                              </div>
                            </td>
                            <td><span className="chip">{s.source === 'dashboard' ? `${s.meta?.platform === 'android' ? 'Android' : 'Web'} · ${s.meta?.effort ?? 'medium'}` : s.cadence}</span></td>
                            <td className="tabular">{whenText(s)}</td>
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
                              {(s.declared || s.source === 'dashboard') && (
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
                                  {s.source === 'dashboard' && (
                                    <button type="button" className="btn btn-ghost btn-xs" onClick={() => { if (confirm(`Delete schedule "${s.meta?.title ?? s.name}"? Its run history is deleted too.`)) run(() => api(`/schedules/${s.id}`, undefined, 'DELETE')); }}>
                                      Delete
                                    </button>
                                  )}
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
