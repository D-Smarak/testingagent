import React, {useState} from 'react';
import {api} from './api.ts';
import {CopyButton} from './components.tsx';
import {SHARE_DEFAULT_HOURS, type ExportFilter} from '../../../packages/contracts/src/export-bundle.ts';

/**
 * D-42 export and share controls, used by the bug page, the run page, the detail drawer, Findings and the Export page.
 * Download: a .tar.gz bundle (summary.md, JSON, screenshots, trace, redacted log excerpt) for one item or a selection.
 * Shared folder: the same bundle as plain files under the coordinator's TA_SHARE_DIR, readable by T3 Code.
 * Share link: a read-only, expiring, revocable token that works only on this server (T3 Code runs there too).
 */

export type Selection = {incidentIds?: string[]; jobIds?: string[]; filter?: ExportFilter; includeScreenshots?: boolean; includeLogs?: boolean; label?: string};
type Tone = 'friendly' | 'legacy';
const btn = (tone: Tone, primary = false) => (tone === 'friendly' ? `fr-btn${primary ? ' fr-btn-primary' : ''}` : `btn ${primary ? 'btn-primary' : 'btn-secondary'} btn-sm`);

/** POST a selection and save the archive the coordinator streams back. */
export async function downloadSelection(sel: Selection) {
  const r = await fetch('/api/v1/exports/batch', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(sel)});
  if (!r.ok) throw Error((await r.json().catch(() => ({}))).error || 'Export failed');
  const name = /filename="([^"]+)"/.exec(r.headers.get('Content-Disposition') ?? '')?.[1] ?? 'testingagent-export.tar.gz';
  const url = URL.createObjectURL(await r.blob());
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

export const dropSelection = (sel: Selection) => api('/exports/drop', sel);

/** The share-link form and, once created, the link shown exactly once. */
export function SharePanel({selection, tone = 'legacy', onDone, allowHandoffs = true}: {selection: Selection; tone?: Tone; onDone?: () => void; allowHandoffs?: boolean}) {
  const [hours, setHours] = useState(SHARE_DEFAULT_HOURS);
  const [shots, setShots] = useState(selection.includeScreenshots ?? true);
  const [logs, setLogs] = useState(selection.includeLogs ?? true);
  const [handoffs, setHandoffs] = useState(false);
  const [file, setFile] = useState(true);
  const [label, setLabel] = useState(selection.label ?? 'T3 Code');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [made, setMade] = useState<any>(null);
  const items = (selection.incidentIds?.length ?? 0) + (selection.jobIds?.length ?? 0);
  const create = async () => {
    setBusy(true);
    setErr('');
    try {
      setMade(await api('/shares', {
        selection: {incidentIds: selection.incidentIds ?? [], jobIds: selection.jobIds ?? [], ...(selection.filter ? {filter: selection.filter} : {}), includeScreenshots: shots, includeLogs: logs},
        label: label.trim() || 'T3 Code', expiresInHours: hours, handoffs, writeToSharedFolder: file,
      }));
      onDone?.();
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  };
  if (made) {
    const curl = `curl -s '${made.url}?format=md'`;
    return (
      <div className={tone === 'friendly' ? 'fr-note' : 'alert alert-info small-copy'} role="status" style={{display: 'flex', flexDirection: 'column', gap: 8}}>
        <b>Share link ready{made.data_class === 1 ? ' (Class 1: staging data, stays on this server)' : ''}.</b>
        <span>Shown once. It works only on this server, for {made.scope.findings} finding(s), {made.scope.runs} run(s){made.scope.handoffs ? ' and the handoffs' : ''}, until {new Date(made.expires_at).toLocaleString()}.</span>
        {made.linkFile && <span>T3 Code can also read it from <code>{made.linkFile}</code>.</span>}
        <code style={{overflowWrap: 'anywhere'}}>{curl}</code>
        <div className="row-gap" style={{display: 'flex', gap: 8, flexWrap: 'wrap'}}>
          <CopyButton text={curl} label="Copy command for T3" />
          <CopyButton text={made.url} label="Copy link" />
        </div>
      </div>
    );
  }
  return (
    <div className={tone === 'friendly' ? 'fr-note' : 'card'} style={{display: 'flex', flexDirection: 'column', gap: 8, padding: tone === 'friendly' ? undefined : 12}}>
      <b>Share with T3 Code{items ? ` (${items} item${items === 1 ? '' : 's'})` : selection.filter ? ' (by filter)' : ''}</b>
      <span className="muted small-copy">Read-only link for programs on this server. It never works from the internet or the tailnet, expires, and can be revoked on the Export page.</span>
      <div style={{display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'center'}}>
        <label>Name <input className={tone === 'friendly' ? 'fr-input' : ''} value={label} maxLength={80} onChange={e => setLabel(e.target.value)} aria-label="Share name" /></label>
        <label>Expires after{' '}
          <select value={hours} onChange={e => setHours(Number(e.target.value))} aria-label="Expires after">
            <option value={1}>1 hour</option><option value={24}>1 day</option><option value={72}>3 days</option><option value={168}>7 days</option>
          </select>
        </label>
        <label><input type="checkbox" checked={shots} onChange={e => setShots(e.target.checked)} /> Screenshots</label>
        <label><input type="checkbox" checked={logs} onChange={e => setLogs(e.target.checked)} /> Log excerpts</label>
        {allowHandoffs && <label><input type="checkbox" checked={handoffs} onChange={e => setHandoffs(e.target.checked)} /> Also the fleet handoffs</label>}
        <label><input type="checkbox" checked={file} onChange={e => setFile(e.target.checked)} /> Put the link in the shared folder</label>
      </div>
      {err && <span className="alert alert-error small-copy" role="alert">{err}</span>}
      <div><button type="button" className={btn(tone, true)} disabled={busy} onClick={() => void create()}>{busy ? 'Creating…' : 'Create share link'}</button></div>
    </div>
  );
}

/** One finding or one run: download, save to the shared folder, share with T3 Code. */
export function ExportShareBar({kind, id, tone = 'legacy'}: {kind: 'incident' | 'job'; id: string; tone?: Tone}) {
  const [open, setOpen] = useState(false);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const sel: Selection = kind === 'incident' ? {incidentIds: [id]} : {jobIds: [id]};
  const href = `/api/v1/exports/${kind === 'incident' ? 'incidents' : 'jobs'}/${id}`;
  const drop = async () => {
    setBusy(true);
    setMsg('');
    try {
      const r = await dropSelection({...sel, label: kind === 'incident' ? 'finding' : 'run'});
      setMsg(`Saved ${r.files} files to ${r.folder}`);
    } catch (e: any) {
      setMsg(e.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div style={{display: 'flex', flexDirection: 'column', gap: 8}}>
      <div style={{display: 'flex', flexWrap: 'wrap', gap: 8}} role="group" aria-label="Export and share">
        <a className={btn(tone)} href={href} download title={kind === 'job' ? 'Run, its findings, screenshots, steps and log excerpts' : 'Summary, data, screenshots, steps and log excerpts'}>Download bundle</a>
        <button type="button" className={btn(tone)} disabled={busy} onClick={() => void drop()}>Save to shared folder</button>
        <button type="button" className={btn(tone)} aria-expanded={open} onClick={() => setOpen(o => !o)}>Share with T3 Code</button>
        <CopyButton label="Copy summary (Markdown)" onClick={async () => { const r = await fetch(`${href}?format=md`); return r.ok ? r.text() : ''; }} />
      </div>
      {msg && <span className={tone === 'friendly' ? 'fr-muted' : 'muted small-copy'} role="status">{msg}</span>}
      {open && <SharePanel selection={sel} tone={tone} allowHandoffs={false} />}
    </div>
  );
}
