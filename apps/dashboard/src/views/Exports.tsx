import React, {useEffect, useState} from 'react';
import {ago, api} from '../api.ts';
import {Severity} from '../components.tsx';
import {downloadSelection, dropSelection, SharePanel, type Selection} from '../export-share.tsx';
import {EXPORT_LIMITS, type ExportFilter} from '../../../../packages/contracts/src/export-bundle.ts';
import {CLASS_LABEL} from './Classification.tsx';

/**
 * D-42 Export & share: batch export by filter (project, run, classification, severity, data class, dates), the shared
 * folder T3 Code reads, the handoffs mirror, and every share link with its status and a revoke button.
 */
export function Exports({projectName}: {projectName: string}) {
  const [status, setStatus] = useState<any>(null);
  const [shares, setShares] = useState<any[]>([]);
  const [f, setF] = useState<{jobId: string; classification: string; severity: string[]; dataClass: string; since: string; until: string; status: string}>({jobId: '', classification: '', severity: [], dataClass: '', since: '', until: '', status: 'open'});
  const [shots, setShots] = useState(true);
  const [logs, setLogs] = useState(true);
  const [preview, setPreview] = useState<any>(null);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const [sharing, setSharing] = useState(false);

  const reload = () => {
    api('/exports/status').then(setStatus).catch(() => setStatus(null));
    api('/shares').then(setShares).catch(() => setShares([]));
  };
  useEffect(reload, []);

  const filter = (): ExportFilter => ({
    ...(projectName ? {project: projectName} : {}),
    ...(f.jobId.trim() ? {jobId: f.jobId.trim()} : {}),
    ...(f.classification ? {classification: f.classification} : {}),
    ...(f.severity.length ? {severity: f.severity as any} : {}),
    ...(f.dataClass !== '' ? {dataClass: Number(f.dataClass) as 0 | 1} : {}),
    ...(f.since ? {since: new Date(f.since + 'T00:00:00').toISOString()} : {}),
    ...(f.until ? {until: new Date(f.until + 'T23:59:59').toISOString()} : {}),
    ...(f.status === 'open' ? {status: ['detected', 'verified', 'open']} : f.status === 'all' ? {} : {status: [f.status]}),
  });
  const selection = (): Selection => ({filter: filter(), includeScreenshots: shots, includeLogs: logs, label: projectName || 'export'});
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setMsg('');
    try { await fn(); } catch (e: any) { setMsg(e.message); } finally { setBusy(false); }
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <h1 className="m-0 mr-auto text-xl font-semibold">Export &amp; share</h1>
      </div>
      <p className="muted small-copy" style={{margin: 0}}>
        Bundles hold a summary, the data as JSON, screenshots, the steps/trace and short log excerpts. Credentials, tokens, IP addresses, emails and phone numbers are removed from text.
        Screenshots are copied as they are: staging (Class 1) bundles stay on this server and never go into git, a PR, a handoff or a public link.
      </p>

      <section className="card" style={{padding: 16, display: 'flex', flexDirection: 'column', gap: 10}}>
        <h2 className="m-0 text-base font-semibold">Batch export{projectName ? ` · ${projectName}` : ''}</h2>
        <div className="flex flex-wrap items-center gap-2">
          <label className="filter-chip">Run id <input value={f.jobId} onChange={e => setF({...f, jobId: e.target.value})} placeholder="any" aria-label="Run id" style={{width: 160}} /></label>
          <label className="filter-chip">Classification
            <select value={f.classification} onChange={e => setF({...f, classification: e.target.value})} aria-label="Classification">
              <option value="">Any</option>{Object.entries(CLASS_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </label>
          <span className="filter-chip" role="group" aria-label="Severity">Severity
            {(['P0', 'P1', 'P2', 'P3'] as const).map(s => (
              <label key={s} style={{marginLeft: 6}}><input type="checkbox" checked={f.severity.includes(s)} onChange={e => setF({...f, severity: e.target.checked ? [...f.severity, s] : f.severity.filter(x => x !== s)})} /> {s}</label>
            ))}
          </span>
          <label className="filter-chip">Status
            <select value={f.status} onChange={e => setF({...f, status: e.target.value})} aria-label="Status">
              <option value="open">Open</option><option value="all">Any</option><option value="resolved">Resolved</option><option value="dismissed">Dismissed</option>
            </select>
          </label>
          <label className="filter-chip">Data
            <select value={f.dataClass} onChange={e => setF({...f, dataClass: e.target.value})} aria-label="Data class">
              <option value="">Any</option><option value="0">Class 0 (synthetic)</option><option value="1">Class 1 (staging)</option>
            </select>
          </label>
          <label className="filter-chip">From <input type="date" value={f.since} onChange={e => setF({...f, since: e.target.value})} aria-label="From date" /></label>
          <label className="filter-chip">To <input type="date" value={f.until} onChange={e => setF({...f, until: e.target.value})} aria-label="To date" /></label>
          <label className="filter-chip"><input type="checkbox" checked={shots} onChange={e => setShots(e.target.checked)} /> Screenshots</label>
          <label className="filter-chip"><input type="checkbox" checked={logs} onChange={e => setLogs(e.target.checked)} /> Log excerpts</label>
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => run(async () => setPreview(await api('/exports/preview', selection())))}>Preview</button>
          <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => run(() => downloadSelection(selection()))}>Download archive</button>
          <button type="button" className="btn btn-secondary btn-sm" disabled={busy || !status?.ready} title={status?.ready ? '' : status?.problem}
            onClick={() => run(async () => { const r = await dropSelection(selection()); setMsg(`Saved ${r.files} files to ${r.folder}${r.truncated ? ` (${r.truncated} more matched; narrow the filter)` : ''}`); })}>Save to shared folder</button>
          <button type="button" className="btn btn-secondary btn-sm" aria-expanded={sharing} onClick={() => setSharing(s => !s)}>Share with T3 Code</button>
        </div>
        {msg && <div className="muted small-copy" role="status">{msg}</div>}
        {sharing && <SharePanel selection={selection()} onDone={reload} />}
        {preview && (
          <div className="small-copy">
            <b>{preview.incidents.length} finding(s){preview.jobs.length ? `, ${preview.jobs.length} run(s)` : ''}</b>
            {preview.dataClass === 1 && <span className="pill warn" style={{marginLeft: 8}}>Class 1</span>}
            {preview.truncated > 0 && <span className="muted"> · {preview.truncated} more matched (limit {EXPORT_LIMITS.maxItems})</span>}
            <ul style={{margin: '6px 0 0', paddingLeft: 18}}>
              {preview.incidents.slice(0, 15).map((i: any) => <li key={i.id}><Severity value={i.severity} /> {i.title}</li>)}
              {preview.incidents.length > 15 && <li className="muted">… and {preview.incidents.length - 15} more</li>}
            </ul>
          </div>
        )}
      </section>

      <section className="card" style={{padding: 16, display: 'flex', flexDirection: 'column', gap: 8}}>
        <h2 className="m-0 text-base font-semibold">For T3 Code (same server)</h2>
        {status ? (
          <>
            <div className="small-copy">Shared folder: <code>{status.shareDir}</code> {status.ready ? <span className="pill ok">ready</span> : <span className="pill warn">not set up</span>}</div>
            {!status.ready && <div className="muted small-copy">{status.problem}</div>}
            <ul className="small-copy" style={{margin: 0, paddingLeft: 18}}>
              <li>Exports: <code>{status.shareDir}/exports/&lt;time&gt;-&lt;name&gt;/INDEX.md</code></li>
              <li>Share links written for T3: <code>{status.shareDir}/shares/&lt;id&gt;.txt</code></li>
              <li>Fleet handoffs ({status.handoffs}): <code>{status.shareDir}/handoffs/</code>, or through a share link with “Also the fleet handoffs”</li>
              <li>Share links: <code>{status.shareBaseUrl}</code> (only from this server)</li>
            </ul>
            <div><button type="button" className="btn btn-secondary btn-sm" disabled={busy || !status.ready}
              onClick={() => run(async () => { const r = await api('/exports/handoffs-sync', {}); setMsg(`Copied ${r.files} handoffs to ${r.folder}`); })}>Copy handoffs to shared folder</button></div>
          </>
        ) : <div className="muted small-copy">Loading…</div>}
      </section>

      <section className="card" style={{padding: 0, overflowX: 'auto'}}>
        <h2 className="m-0 text-base font-semibold" style={{padding: '14px 16px 6px'}}>Share links</h2>
        <table className="data-table">
          <thead><tr><th>Name</th><th>Contents</th><th>Data</th><th>Status</th><th>Expires</th><th>Reads</th><th /></tr></thead>
          <tbody>
            {shares.map(s => (
              <tr key={s.id}>
                <td>{s.label}</td>
                <td className="small-copy">{[s.findings && `${s.findings} finding(s)`, s.runs && `${s.runs} run(s)`, s.handoffs && 'handoffs'].filter(Boolean).join(', ') || '—'}</td>
                <td>{s.dataClass === 1 ? <span className="pill warn">Class 1</span> : <span className="pill">Class 0</span>}</td>
                <td><span className={`pill ${s.status === 'active' ? 'ok' : ''}`}>{s.status}</span></td>
                <td className="muted tnum text-sm">{ago(s.expiresAt)}</td>
                <td className="tnum">{s.reads}{s.lastReadAt ? <span className="muted text-sm"> · {ago(s.lastReadAt)}</span> : null}</td>
                <td>{s.status === 'active' && <button type="button" className="btn btn-ghost btn-xs" onClick={() => run(async () => { await api(`/shares/${s.id}/revoke`, {}); reload(); })}>Revoke</button>}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {!shares.length && <div className="empty-state" style={{padding: 24}}>No share links yet.</div>}
      </section>
    </div>
  );
}
