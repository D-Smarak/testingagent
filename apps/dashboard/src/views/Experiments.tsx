import React, {useEffect, useMemo, useState} from 'react';
import {Beaker, CheckCircle2, CircleSlash, FlaskConical, Gauge, GitBranch, RefreshCw, Trash2, XCircle} from 'lucide-react';
import {Modal} from '../components.tsx';

/**
 * M9 Benchmarks & Experiments: the Overengineer → Measure → Keep-or-Pivot ledger (`experiment_runs`), locator-cache
 * hit rate, flake telemetry and the 30-day execution memory. Owner approval is the only way a `candidate_ready`
 * Harness² winner is promoted, and promotion only records the decision (it never edits code).
 */
type Api = (url: string, body?: unknown, method?: string) => Promise<any>;
const VERDICT_TONE: Record<string, string> = {adopted: 'ok', candidate_ready: 'info', rejected: 'bad', pivoted: 'warn', running: 'info'};
const fmt = (v: unknown) => (typeof v === 'number' ? (Math.abs(v) < 1 && v !== 0 ? v.toFixed(3) : Number(v.toFixed(2)).toLocaleString()) : v === null || v === undefined ? '—' : String(v));

function MetricDiff({e}: {e: any}) {
  const deltas = Object.entries(e.delta_summary?.deltas ?? {}) as [string, any][];
  if (!deltas.length) return <span className="muted">—</span>;
  return (
    <ul className="m-0 grid gap-0.5 p-0 text-xs tnum" style={{listStyle: 'none'}}>
      {deltas.slice(0, 4).map(([k, d]) => (
        <li key={k}><span className="muted">{k}</span> {fmt(d.baseline)} → <strong>{fmt(d.candidate)}</strong>
          {d.relativeGain !== null && d.relativeGain !== undefined && <span className={d.relativeGain >= 0 ? 'text-green-700' : 'text-rose-700'}> ({d.relativeGain >= 0 ? '+' : ''}{(d.relativeGain * 100).toFixed(1)}%)</span>}</li>
      ))}
    </ul>
  );
}

export function Experiments({api, projectName}: {api: Api; projectName?: string}) {
  const [rows, setRows] = useState<any[]>([]);
  const [component, setComponent] = useState('');
  const [verdict, setVerdict] = useState('');
  const [cache, setCache] = useState<any>(null);
  const [flakes, setFlakes] = useState<any[]>([]);
  const [memory, setMemory] = useState<any[]>([]);
  const [review, setReview] = useState<{row: any; verdict: 'adopted' | 'rejected'} | null>(null);
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const load = () => {
    const q = new URLSearchParams({limit: '200', ...(component ? {component} : {}), ...(verdict ? {verdict} : {})});
    api('/experiments?' + q).then(setRows).catch(e => setError(e.message));
    if (projectName) {
      api(`/projects/${projectName}/locator-cache?limit=200`).then(setCache).catch(() => setCache(null));
      api(`/projects/${projectName}/flake-telemetry?limit=50`).then(setFlakes).catch(() => setFlakes([]));
      api(`/projects/${projectName}/execution-memory?limit=200`).then(setMemory).catch(() => setMemory([]));
    }
  };
  useEffect(load, [component, verdict, projectName]);
  const counts = useMemo(() => rows.reduce((m: Record<string, number>, r) => ((m[r.verdict] = (m[r.verdict] ?? 0) + 1), m), {}), [rows]);
  const components = useMemo(() => [...new Set(rows.map(r => r.component))].sort(), [rows]);
  const submit = async () => {
    if (!review) return;
    try {
      await api(`/experiments/${review.row.id}/verdict`, {verdict: review.verdict, reason: note || undefined});
      setReview(null);
      setNote('');
      load();
    } catch (e: any) {
      setError(e.message);
    }
  };
  const prune = async (id: string) => {
    if (!projectName) return;
    await api(`/projects/${projectName}/execution-memory/${id}`, undefined, 'DELETE').catch(e => setError(e.message));
    load();
  };

  return (
    <div className="stack-lg">
      <div className="page-head flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="m-0 flex items-center gap-2"><FlaskConical size={22} aria-hidden /> Benchmarks &amp; Experiments</h1>
          <p className="muted m-0">Every M9 optimization is measured against a baseline and kept only if it wins. Rejections and pivots stay visible.</p>
        </div>
        <button className="btn" onClick={load}><RefreshCw size={14} aria-hidden /> Refresh</button>
      </div>
      {error && <p role="alert" className="error">{error}</p>}

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
        {(['adopted', 'candidate_ready', 'pivoted', 'rejected'] as const).map(v => (
          <button key={v} className="card text-left" onClick={() => setVerdict(verdict === v ? '' : v)} aria-pressed={verdict === v}>
            <div className="muted text-xs uppercase tracking-wide">{v.replace('_', ' ')}</div>
            <div className="text-2xl font-semibold tnum">{counts[v] ?? 0}</div>
          </button>
        ))}
        <div className="card">
          <div className="muted text-xs uppercase tracking-wide flex items-center gap-1"><Gauge size={12} aria-hidden /> Locator cache</div>
          <div className="text-2xl font-semibold tnum">{cache?.totals?.hitRate === null || cache?.totals?.hitRate === undefined ? '—' : (cache.totals.hitRate * 100).toFixed(1) + '%'}</div>
          <div className="muted text-xs tnum">{cache ? `${cache.totals.hits} hits · ${cache.totals.misses} misses · ${cache.totals.heals} heals` : 'select a project'}</div>
        </div>
      </div>

      <section className="card">
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <h2 className="m-0 flex items-center gap-2 text-lg"><Beaker size={18} aria-hidden /> Experiment ledger</h2>
          <label className="ml-auto flex items-center gap-2 text-sm">Component
            <select value={component} onChange={e => setComponent(e.target.value)}>
              <option value="">all</option>
              {components.map(c => <option key={c} value={c}>{c}</option>)}
            </select>
          </label>
        </div>
        <div style={{overflowX: 'auto'}}>
          <table className="data-table">
            <thead><tr><th>Experiment</th><th>Verdict</th><th>Hypothesis</th><th>Measured</th><th>When</th><th /></tr></thead>
            <tbody>
              {rows.map(r => (
                <tr key={r.id}>
                  <td className="text-xs" style={{maxWidth: 260}}>
                    <code>{r.experiment_key}</code>
                    {r.parent_experiment_id && <div className="muted flex items-center gap-1"><GitBranch size={11} aria-hidden /> follows {r.parent_experiment_id.slice(0, 8)}</div>}
                  </td>
                  <td><span className={`pill ${VERDICT_TONE[r.verdict] ?? ''}`}>{r.verdict.replace('_', ' ')}</span></td>
                  <td className="text-sm" style={{maxWidth: 380}}>{r.hypothesis}<div className="muted text-xs">{r.reason}</div></td>
                  <td><MetricDiff e={r} /></td>
                  <td className="muted text-xs tnum">{new Date(r.created_at).toLocaleString()}</td>
                  <td>
                    {r.verdict === 'candidate_ready' && (
                      <div className="flex gap-1">
                        <button className="btn btn-primary" onClick={() => setReview({row: r, verdict: 'adopted'})}><CheckCircle2 size={14} aria-hidden /> Approve</button>
                        <button className="btn" onClick={() => setReview({row: r, verdict: 'rejected'})}><XCircle size={14} aria-hidden /> Reject</button>
                      </div>
                    )}
                  </td>
                </tr>
              ))}
              {!rows.length && <tr><td colSpan={6} className="muted">No experiments recorded yet.</td></tr>}
            </tbody>
          </table>
        </div>
      </section>

      <div className="grid gap-4 lg:grid-cols-2">
        <section className="card">
          <h2 className="m-0 mb-2 flex items-center gap-2 text-lg"><CircleSlash size={18} aria-hidden /> Flake telemetry</h2>
          <p className="muted mt-0 text-sm">Unreproducible candidates, healed drift and dismissed blockers. Kept for pattern mining; never counted as confirmed bugs.</p>
          <ul className="m-0 grid gap-2 p-0" style={{listStyle: 'none'}}>
            {flakes.slice(0, 20).map(f => (
              <li key={f.id} className="text-sm"><span className="pill warn">{f.classification}</span> {f.summary} <span className="muted text-xs">{f.route ?? ''}</span></li>
            ))}
            {!flakes.length && <li className="muted text-sm">Nothing recorded for this project.</li>}
          </ul>
        </section>
        <section className="card">
          <h2 className="m-0 mb-2 text-lg">Execution memory (30-day)</h2>
          <p className="muted mt-0 text-sm">Structured lessons (dismissed overlays, anti-patterns from rejected mutations). Redacted and hygiene-audited; prune anything wrong.</p>
          <ul className="m-0 grid gap-2 p-0" style={{listStyle: 'none'}}>
            {memory.slice(0, 30).map(m => (
              <li key={m.id} className="flex items-start gap-2 text-sm">
                <span className="pill info">{m.kind}</span>
                <span className="flex-1"><code className="text-xs">{m.fingerprint}</code> <span className="muted text-xs">×{m.hit_count} · expires {new Date(m.expires_at).toLocaleDateString()}</span></span>
                <button className="btn" aria-label={`Prune memory ${m.fingerprint}`} onClick={() => prune(m.id)}><Trash2 size={14} aria-hidden /></button>
              </li>
            ))}
            {!memory.length && <li className="muted text-sm">No live memories for this project.</li>}
          </ul>
        </section>
      </div>

      {review && (
        <Modal open title={`${review.verdict === 'adopted' ? 'Approve' : 'Reject'} candidate`} subtitle={review.row.experiment_key} onClose={() => setReview(null)} width={640}
          footer={<><button className="btn" onClick={() => setReview(null)}>Cancel</button><button className="btn btn-primary" onClick={submit}>{review.verdict === 'adopted' ? 'Approve' : 'Reject'}</button></>}>
          <p className="text-sm">{review.row.hypothesis}</p>
          <MetricDiff e={review.row} />
          {review.row.candidate_diff && <pre className="text-xs" style={{maxHeight: 220, overflow: 'auto'}}>{review.row.candidate_diff}</pre>}
          <p className="muted text-xs">Approval records the owner decision only. Land the change through normal code review; locked guardrails are never edited by Harness².</p>
          <label className="grid gap-1 text-sm">Note (optional)<textarea value={note} onChange={e => setNote(e.target.value)} rows={3} /></label>
        </Modal>
      )}
    </div>
  );
}
