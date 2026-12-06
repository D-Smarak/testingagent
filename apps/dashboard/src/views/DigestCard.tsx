import React, {useEffect, useState} from 'react';
import {ago} from '../api.ts';
import {CopyButton} from '../components.tsx';

/**
 * W11 Y2.1: the nightly digest on Overview. Shows the newest stored digest (scheduled each morning, or made from the CLI
 * or here) with its counts and the full Markdown behind a toggle, plus copy and "make one now" (last 24 h).
 */
export function DigestCard({api, action}: {api: (u: string, b?: unknown, m?: string) => Promise<any>; action: (fn: () => Promise<any>, opts?: {rethrow?: boolean}) => Promise<void>}) {
  const [digest, setDigest] = useState<any>(null);
  const [missing, setMissing] = useState(false);
  const [open, setOpen] = useState(false);
  const load = () => api('/digests/latest').then(d => { setDigest(d); setMissing(false); }).catch(() => setMissing(true));
  useEffect(() => { load(); }, []);
  const make = () => action(async () => {
    const r = await api('/digests', {since: '24h', trigger: 'dashboard'}, 'POST');
    setDigest({id: r.id, markdown: r.markdown, summary: {counts: r.digest.counts, runs: r.digest.runs}, created_at: new Date().toISOString(), trigger: 'dashboard'});
    setMissing(false);
    setOpen(true);
  });
  const c = digest?.summary?.counts;
  const runs = digest?.summary?.runs;
  return (
    <section className="card" aria-label="Nightly digest">
      <div className="card-header">
        <div>
          <h2>Nightly Digest</h2>
          <p className="small-copy muted">
            {digest ? `${digest.trigger === 'schedule' ? 'Morning digest' : 'Digest'} made ${ago(digest.created_at)}` : missing ? 'No digest yet. One is made every morning from the night\'s staging runs.' : 'Loading…'}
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
    </section>
  );
}
