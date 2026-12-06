import React, {useEffect, useState} from 'react';
import {ago} from '../api.ts';
import {CopyButton} from '../components.tsx';

/** Plain label of a stored digest: the morning one, one made by hand, or one prompt run's. */
export function digestLabel(d: {trigger?: string; summary?: any}): string {
  if (d.trigger === 'run') return d.summary?.promptRun?.text ? `Run digest: “${String(d.summary.promptRun.text).slice(0, 60)}”` : 'Run digest';
  return d.trigger === 'schedule' ? 'Daily digest' : 'Digest made by hand';
}

/**
 * W11 Y2.1: the digest on Overview. Shows the newest daily digest (made each day at 10:00 Asia/Kathmandu by default, or
 * from the CLI or here) with its counts and the full Markdown behind a toggle, plus copy and "make one now" (last 24 h).
 * D-43: the recent list mixes daily digests and run digests (one per finished dashboard prompt run); pick one to read it.
 */
export function DigestCard({api, action}: {api: (u: string, b?: unknown, m?: string) => Promise<any>; action: (fn: () => Promise<any>, opts?: {rethrow?: boolean}) => Promise<void>}) {
  const [digest, setDigest] = useState<any>(null);
  const [recent, setRecent] = useState<any[]>([]);
  const [missing, setMissing] = useState(false);
  const [open, setOpen] = useState(false);
  const load = () => api('/digests/latest').then(d => { setDigest(d); setMissing(false); }).catch(() => setMissing(true));
  const loadRecent = () => api('/digests?limit=8').then(r => setRecent(Array.isArray(r) ? r : [])).catch(() => setRecent([]));
  useEffect(() => { load(); loadRecent(); }, []);
  const make = () => action(async () => {
    const r = await api('/digests', {since: '24h', trigger: 'dashboard'}, 'POST');
    setDigest({id: r.id, markdown: r.markdown, summary: {counts: r.digest.counts, runs: r.digest.runs}, created_at: new Date().toISOString(), trigger: 'dashboard'});
    setMissing(false);
    setOpen(true);
    loadRecent();
  });
  const pick = (id: string) => action(async () => {
    setDigest(await api(`/digests/${id}`));
    setMissing(false);
    setOpen(true);
  });
  const c = digest?.summary?.counts;
  const runs = digest?.summary?.runs;
  return (
    <section className="card" aria-label="Digest">
      <div className="card-header">
        <div>
          <h2>Digest</h2>
          <p className="small-copy muted">
            {digest ? `${digestLabel(digest)} · made ${ago(digest.created_at)}` : missing ? 'No digest yet. One is made every day at 10:00 (Kathmandu) and when a prompt run finishes.' : 'Loading…'}
          </p>
        </div>
        <div className="page-actions">
          {digest?.markdown && <CopyButton text={digest.markdown} label="Copy Markdown" />}
          <button type="button" className="btn btn-sm" onClick={make}>Make one now (24 h)</button>
        </div>
      </div>
      {digest && (
        <div className="card-body stack-sm">
          {c && (
            <p>
              <b>{c.newGroups}</b> new and <b>{c.repeatGroups}</b> repeat finding group(s) · <b>{c.backend}</b> on the server side ·{' '}
              <b>{c.selfIssues}</b> TestingAgent issue(s){runs ? <> · {runs.total} run(s) on {runs.devices} device(s)</> : null}
            </p>
          )}
          <button type="button" className="btn btn-sm" aria-expanded={open} onClick={() => setOpen(o => !o)}>{open ? 'Hide the digest' : 'Read the digest'}</button>
          {open && <pre className="digest-markdown" style={{whiteSpace: 'pre-wrap', maxHeight: 560, overflow: 'auto', padding: '10px 12px'}}>{digest.markdown}</pre>}
        </div>
      )}
      {recent.length > 1 && (
        <div className="card-body">
          <h3 className="small-copy">Recent digests</h3>
          <ul className="small-copy">
            {recent.map(d => (
              <li key={d.id}>
                <button type="button" className="btn btn-sm btn-link" onClick={() => pick(d.id)} aria-current={digest?.id === d.id ? 'true' : undefined}>{digestLabel(d)}</button>
                <span className="muted"> · {ago(d.created_at)} · {d.summary?.counts?.groups ?? 0} finding group(s)</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
