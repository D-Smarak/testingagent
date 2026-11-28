import React, {useMemo, useState} from 'react';
import {Film, Square} from 'lucide-react';
import {ago, fmtDuration, humanEngine, humanStatus} from '../api.ts';

/** Sessions: every run for the project, newest first — what it tested, where, its live step, result and findings. */
type Api = (url: string, body?: unknown, method?: string) => Promise<any>;
const PLATFORM: Record<string, string> = {'mobile-explore': 'Android', 'mobile-flow': 'Android', 'android-profile': 'Android', 'flutter-build': 'Android build',
  'flutter-test': 'Flutter', 'session-mobile': 'Android', web: 'Web', 'session-web': 'Web', 'repro-gate': 'Web/API', 'repro-gate-mobile': 'Android'};
const REPLAYABLE = new Set(['mobile-explore', 'mobile-flow']);

export function describeSession(j: any): string {
  const i = j.input ?? {};
  if (typeof i.goal === 'string' && i.goal) return i.goal;
  if (Array.isArray(i.goals) && i.goals.length) return i.goals[0];
  if (i.scenario) return `Scenario: ${i.scenario}`;
  if (j.engine === 'web') return i.mode === 'explore' ? 'Explore the web app' : `Check ${i.routes?.length ?? 'all'} web page(s)`;
  if (j.engine === 'flutter-build') return `Build the ${i.flavor ?? 'dev'} app (${i.mode ?? 'debug'})`;
  return humanEngine(j.engine);
}

export function Sessions({data, projectName, live, api, action, openRun, openReplay}: {data: any; projectName: string; live: any; api: Api;
  action: (fn: () => Promise<any>) => void; openRun: (id: string) => void; openReplay: (id: string) => void}) {
  const project = (data.projects ?? []).find((p: any) => p.name === projectName);
  const [status, setStatus] = useState('');
  const jobs = useMemo(() => (data.jobs ?? []).filter((j: any) => (!project || j.project_id === project.id) && (!status || (status === 'active' ? ['queued', 'running'].includes(j.status) : j.status === status))), [data.jobs, project?.id, status]);
  const findingsFor = (id: string) => (data.incidents ?? []).filter((i: any) => i.last_job_id === id || i.job_id === id).length;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <h1 className="m-0 mr-auto text-xl font-semibold">Sessions</h1>
        <label className="filter-chip">Status
          <select aria-label="Status" value={status} onChange={e => setStatus(e.target.value)}>
            <option value="">Any</option><option value="active">Running or queued</option><option value="passed">Passed</option><option value="failed">Found issues</option><option value="blocked">Blocked</option><option value="cancelled">Cancelled</option>
          </select>
        </label>
      </div>
      <div className="card" style={{padding: 0, overflowX: 'auto'}}>
        <table className="data-table">
          <thead><tr><th>What was tested</th><th>Platform</th><th>Status</th><th>Findings</th><th>Duration</th><th>Started</th><th /></tr></thead>
          <tbody>
            {jobs.map((j: any) => {
              const step = (live?.steps?.[j.id] ?? []).at(-1)?.data?.data;
              const active = ['queued', 'running'].includes(j.status);
              const n = findingsFor(j.id);
              return (
                <tr key={j.id} className="clickable" tabIndex={0} onClick={() => openRun(j.id)} onKeyDown={e => { if (e.key === 'Enter') openRun(j.id); }}>
                  <td style={{maxWidth: 460}}>
                    <div>{describeSession(j)}</div>
                    {active && step && <div className="muted text-xs">Step {step.index + 1}: {step.action ?? ''} {step.route ? `on ${step.route}` : ''}</div>}
                    {!active && j.result?.summary && <div className="muted text-xs truncate" style={{maxWidth: 440}}>{j.result.summary}</div>}
                  </td>
                  <td>{PLATFORM[j.engine] ?? 'API/Web'}</td>
                  <td><span className={`pill ${j.status === 'passed' ? 'ok' : j.status === 'failed' ? 'bad' : active ? 'info' : 'warn'}`}>{j.status === 'failed' ? 'Found issues' : humanStatus(j.status)}</span></td>
                  <td className="tnum">{n || <span className="muted">—</span>}</td>
                  <td className="tnum muted">{active ? '…' : fmtDuration(new Date(j.updated_at).getTime() - new Date(j.created_at).getTime())}</td>
                  <td className="muted tnum text-sm">{ago(j.created_at)}</td>
                  <td onClick={e => e.stopPropagation()}>
                    <div className="flex gap-1">
                      {REPLAYABLE.has(j.engine) && !active && <button type="button" className="btn btn-ghost btn-xs" onClick={() => openReplay(j.id)}><Film size={13} /> Replay</button>}
                      {active && <button type="button" className="btn btn-ghost btn-xs" onClick={() => action(() => api(`/jobs/${j.id}/cancel`, {}))}><Square size={12} /> Stop</button>}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {!jobs.length && <div className="empty-state" style={{padding: 32}}>No sessions yet. Start one from New session.</div>}
      </div>
    </div>
  );
}
