import React, {useEffect, useState} from 'react';
import {ago} from '../api.ts';

/**
 * D-42: TestingAgent's own bugs. Every job that ended because of TestingAgent itself (a crash in our code, a tool or
 * device failure, an unreachable target we chose, a model or sandbox error, a lost worker) is filed here, merged by
 * fingerprint and counted. The lead agent on `contabo` moves each one: new → labelled → fixing → fixed (with the commit).
 * App findings are never listed here.
 */
type Api = (url: string, body?: unknown, method?: string) => Promise<any>;
const STATES = ['new', 'labelled', 'fixing', 'fixed'] as const;
const STATE_TONE: Record<string, string> = {new: 'fr-pill-bad', labelled: 'fr-pill-warn', fixing: 'fr-pill-warn', fixed: 'fr-pill-ok'};

export function OwnBugs({api, openRun}: {api: Api; openRun?: (id: string) => void}) {
  const [data, setData] = useState<{issues: any[]; counts: Record<string, number>} | null>(null);
  const [openOnly, setOpenOnly] = useState(true);
  const [error, setError] = useState('');
  const load = () => api(`/own-bugs?limit=200${openOnly ? '&open=true' : ''}`).then(setData).catch(e => setError(e.message));
  useEffect(() => { void load(); }, [openOnly]);
  const move = async (issue: any, state: string) => {
    setError('');
    let commit: string | undefined;
    if (state === 'fixed') {
      commit = window.prompt('Fixing commit (7-40 hex characters)')?.trim();
      if (!commit) return;
    }
    try {
      await api(`/own-bugs/${issue.id}/state`, {state, ...(commit ? {commit} : {})});
      await load();
    } catch (e: any) {
      setError(e.message);
    }
  };
  if (!data) return <div className="card"><div className="card-body muted">{error || 'Loading TestingAgent issues…'}</div></div>;
  return (
    <div className="card">
      <div className="card-header">
        <div>
          <h2>TestingAgent's own bugs</h2>
          <p className="small-copy muted">Runs that ended because of TestingAgent, not the app: filed automatically, merged and counted. Fixed issues reopen if they happen again.</p>
        </div>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={openOnly} onChange={e => setOpenOnly(e.target.checked)} /> Open only
        </label>
      </div>
      <div className="card-body stack-sm">
        <div className="small-copy" role="status">
          {STATES.map(s => <span key={s} className={`fr-pill ${STATE_TONE[s]}`} style={{marginRight: 6}}>{s} {data.counts[s] ?? 0}</span>)}
        </div>
        <table className="data-table">
          <thead><tr><th>State</th><th>Count</th><th>Last seen</th><th>Issue</th><th>Last error</th><th>Move</th></tr></thead>
          <tbody>
            {data.issues.map(i => (
              <tr key={i.id}>
                <td><span className={`fr-pill ${STATE_TONE[i.state] ?? ''}`}>{i.state}</span>{i.reopen_count > 0 && <div className="muted text-sm">reopened {i.reopen_count}×</div>}</td>
                <td className="tabular">{i.occurrence_count}</td>
                <td className="muted text-sm">{ago(i.last_seen_at)}{i.last_job_id && openRun && <><br /><button type="button" className="btn btn-ghost btn-sm" onClick={() => openRun(i.last_job_id)}>Last run</button></>}</td>
                <td style={{maxWidth: 360}}>
                  <strong>{i.kind}</strong> · {i.engine}<div className="muted text-sm" style={{wordBreak: 'break-word'}}>{i.site}</div>
                  {Array.isArray(i.labels) && i.labels.length > 0 && <div className="text-sm">{i.labels.join(', ')}</div>}
                  {i.fixed_commit && <div className="text-sm">fixed in <code>{String(i.fixed_commit).slice(0, 12)}</code></div>}
                </td>
                <td className="muted text-sm" style={{maxWidth: 360, wordBreak: 'break-word'}}>{String(i.last_error ?? '').slice(0, 300)}</td>
                <td>
                  <select aria-label={`Move issue ${i.id}`} value={i.state} onChange={e => void move(i, e.target.value)}>
                    {STATES.map(s => <option key={s} value={s}>{s}</option>)}
                  </select>
                </td>
              </tr>
            ))}
            {!data.issues.length && <tr><td colSpan={6} className="muted">No {openOnly ? 'open ' : ''}TestingAgent issues.</td></tr>}
          </tbody>
        </table>
        {error && <div className="alert alert-error" role="alert">{error}</div>}
      </div>
    </div>
  );
}
