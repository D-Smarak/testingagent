import React, {useCallback, useEffect, useState} from 'react';
import {ago, v2Projects} from '../api.ts';
import {Badge, Scroll} from '../components.tsx';
import {PersonaMatrix} from './Knowledge.tsx';

function formatMiB(kib?: number | null) {
  if (kib == null || !Number.isFinite(Number(kib))) return '—';
  const n = Number(kib);
  return `${(n / 1024).toFixed(1)} MiB (${Math.round(n).toLocaleString()} KiB)`;
}

function frameTone(ms?: number | null) {
  if (ms == null) return 'info';
  if (ms <= 16.67) return 'ok';
  if (ms <= 33.3) return 'warn';
  return 'bad';
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below
  }
  try {
    const el = document.createElement('textarea');
    el.value = text;
    el.setAttribute('readonly', '');
    el.style.position = 'fixed';
    el.style.opacity = '0';
    document.body.appendChild(el);
    el.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(el);
    return ok;
  } catch {
    return false;
  }
}

export function Analytics({
  data,
  api,
  open,
}: {
  data: any;
  api: (u: string, b?: unknown, m?: string) => Promise<any>;
  open: (id: string) => void;
}) {
  const v2 = v2Projects(data.projects ?? []);
  const projectList = v2.length ? v2 : (data.projects ?? []);
  const [project, setProject] = useState<string>(projectList[0]?.name ?? '');
  const [analytics, setAnalytics] = useState<any>(null);
  const [handoff, setHandoff] = useState<any>(null);
  const [loading, setLoading] = useState(false);
  const [handoffLoading, setHandoffLoading] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!project && projectList[0]?.name) setProject(projectList[0].name);
  }, [projectList.length]);

  const loadAnalytics = useCallback(async () => {
    if (!project) return;
    setLoading(true);
    setError('');
    try {
      const res = await api('/projects/' + encodeURIComponent(project) + '/analytics');
      setAnalytics(res);
    } catch (e: any) {
      setError(String(e?.message ?? 'Could not load project analytics'));
      setAnalytics(null);
    } finally {
      setLoading(false);
    }
  }, [api, project]);

  const loadHandoff = useCallback(async () => {
    if (!project) return;
    setHandoffLoading(true);
    try {
      const res = await api('/projects/' + encodeURIComponent(project) + '/handoff-report');
      setHandoff(res);
    } catch {
      setHandoff(null);
    } finally {
      setHandoffLoading(false);
    }
  }, [api, project]);

  useEffect(() => {
    loadAnalytics();
    loadHandoff();
  }, [loadAnalytics, loadHandoff]);

  const dp = analytics?.defects ?? analytics?.defectPrecision ?? {total: 0, confirmed: 0, dismissed: 0, resolved: 0, precisionPct: null};
  const perf: any[] = Array.isArray(analytics?.performanceTimeline)
    ? analytics.performanceTimeline
    : Array.isArray(analytics?.performance)
      ? analytics.performance
      : [];
  const modelsInfo = analytics?.models ?? null;
  const spend = analytics?.spend ?? {
    totalUsd: Number(modelsInfo?.actualUsd ?? modelsInfo?.spendUsd ?? data.actualUsd ?? data.spendUsd ?? 0),
    freeOnly: Boolean(modelsInfo?.budget?.freeOnly ?? data.budget?.freeOnly ?? true),
    calls: Number(modelsInfo?.totalCalls ?? 0),
    succeededCalls: modelsInfo?.succeededCalls != null ? Number(modelsInfo.succeededCalls) : null,
    inFlightCalls: modelsInfo?.inFlightCalls != null ? Number(modelsInfo.inFlightCalls) : null,
  };

  const precisionVal =
    dp.precisionPct != null && Number.isFinite(Number(dp.precisionPct))
      ? Number(dp.precisionPct)
      : dp.total > 0
        ? ((dp.confirmed ?? 0) / dp.total) * 100
        : null;

  const maxFrameMs = Math.max(
    33.4,
    ...perf.map(p => Math.max(Number(p.totalP95Ms ?? 0), Number(p.buildP95Ms ?? 0), Number(p.rasterP95Ms ?? 0))),
  );

  const handleCopy = async () => {
    if (!handoff?.markdown) return;
    const ok = await copyText(handoff.markdown);
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    }
  };

  const handleDownload = () => {
    if (!handoff?.markdown) return;
    const blob = new Blob([handoff.markdown], {type: 'text/markdown;charset=utf-8'});
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const dateTag = new Date().toISOString().slice(0, 10);
    a.href = url;
    a.download = `handoff-${project || 'project'}-${dateTag}.md`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const handoffGeneratedAt = handoff?.generatedAt ?? handoff?.report?.generatedAt ?? null;
  const handoffChips: [string, string][] = [];
  if (handoff?.counts && typeof handoff.counts === 'object') {
    for (const [k, v] of Object.entries(handoff.counts)) {
      handoffChips.push([k, typeof v === 'object' ? JSON.stringify(v) : String(v)]);
    }
  } else if (handoff?.report) {
    const rep = handoff.report;
    if (rep.openIncidentsCount != null) handoffChips.push(['open incidents', String(rep.openIncidentsCount)]);
    if (rep.openDecisionCardsCount != null) handoffChips.push(['open decisions', String(rep.openDecisionCardsCount)]);
    if (rep.coverage?.flutterRoutes) handoffChips.push(['flutter cov', `${rep.coverage.flutterRoutes.pct}%`]);
    if (rep.coverage?.apiOps) handoffChips.push(['api cov', `${rep.coverage.apiOps.pct}%`]);
    if (rep.coverage?.webRoutes) handoffChips.push(['web cov', `${rep.coverage.webRoutes.pct}%`]);
  }

  return (
    <section>
      <div className="section-head">
        <div>
          <h1>Analytics &amp; Coding-Agent Handoff</h1>
          <p className="muted">
            Defect precision, local model budget guard, Android frame/memory performance timeline, and one-click Markdown handoff export.
          </p>
        </div>
        <div className="filters">
          <label>
            Project
            <select value={project} onChange={e => setProject(e.target.value)}>
              {projectList.map((p: any) => (
                <option key={p.id} value={p.name}>{p.name}</option>
              ))}
            </select>
          </label>
          <button type="button" onClick={() => { loadAnalytics(); loadHandoff(); }} disabled={loading}>
            {loading ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>
      </div>

      {error && <p className="error" role="alert">{error}</p>}

      <h2>Defect Precision &amp; Budget</h2>
      <div className="kpi-grid">
        <article className="kpi-card">
          <span className="kpi-label">Defect Precision</span>
          <strong className="kpi-value">
            {precisionVal == null ? '—' : `${precisionVal.toFixed(1)}%`}
          </strong>
          <div className="meter" aria-label="Defect precision">
            <div
              className={'meter-fill ' + (precisionVal == null ? 'info' : precisionVal >= 80 ? 'ok' : precisionVal >= 50 ? 'warn' : 'bad')}
              style={{width: `${precisionVal == null ? 0 : Math.min(100, Math.max(0, precisionVal))}%`}}
            />
          </div>
          <small className="muted">{dp.total ?? 0} total triaged incidents</small>
        </article>

        <article className="kpi-card">
          <span className="kpi-label">Confirmed</span>
          <strong className="kpi-value text-warn">{dp.confirmed ?? 0}</strong>
          <small className="muted">{dp.open != null ? `${dp.open} currently open` : 'Actionable bugs'}</small>
        </article>

        <article className="kpi-card">
          <span className="kpi-label">Resolved</span>
          <strong className="kpi-value text-ok">{dp.resolved ?? 0}</strong>
          <small className="muted">Verified fixed &amp; closed</small>
        </article>

        <article className="kpi-card">
          <span className="kpi-label">Dismissed</span>
          <strong className="kpi-value">{dp.dismissed ?? 0}</strong>
          <small className="muted">False positives / accepted risks</small>
        </article>

        <article className="kpi-card">
          <span className="kpi-label">Model Spend &amp; Calls</span>
          <strong className="kpi-value">${Number(spend.totalUsd ?? 0).toFixed(4)}</strong>
          <div className="chip-row">
            {spend.freeOnly && <span className="chip chip-ok">$0 Free-Only Routing</span>}
            <span className="chip">{Number(spend.calls ?? 0).toLocaleString()} calls</span>
            {spend.succeededCalls != null && <span className="chip chip-ok">{spend.succeededCalls} ok</span>}
            {spend.inFlightCalls ? <span className="chip chip-info">{spend.inFlightCalls} in-flight</span> : null}
          </div>
        </article>
      </div>

      <h2>Android Performance Timeline</h2>
      <p className="muted">
        Package-scoped Flutter frame P95 latency (60 fps budget = 16.67 ms), PSS memory, and CPU usage per device profile.
      </p>
      {!perf.length ? (
        <p className="muted">No Android profile runs recorded for this project yet. Launch an <code>android-profile</code> job from the Runs tab.</p>
      ) : (
        <Scroll>
          <table>
            <thead>
              <tr>
                <th>Run</th>
                <th>Profile</th>
                <th>Frames</th>
                <th>Build P95</th>
                <th>Raster P95</th>
                <th>Total Frame P95 (vs 16.67 ms)</th>
                <th>Memory (PSS)</th>
                <th>CPU</th>
                <th>Captured</th>
              </tr>
            </thead>
            <tbody>
              {perf.map((p: any, idx: number) => {
                const totalMs = p.totalP95Ms != null ? Number(p.totalP95Ms) : null;
                const buildMs = p.buildP95Ms != null ? Number(p.buildP95Ms) : null;
                const rasterMs = p.rasterP95Ms != null ? Number(p.rasterP95Ms) : null;
                const widthPct = totalMs != null ? Math.min(100, Math.max(4, (totalMs / maxFrameMs) * 100)) : 0;
                const budgetLeftPct = Math.min(100, (16.67 / maxFrameMs) * 100);
                return (
                  <tr key={(p.jobId ?? 'perf') + '-' + idx}>
                    <td>
                      {p.jobId ? (
                        <button type="button" className="link" onClick={() => open(p.jobId)}>
                          {String(p.jobId).slice(0, 8)}
                        </button>
                      ) : (
                        '—'
                      )}
                    </td>
                    <td><code>{p.profile ?? '—'}</code></td>
                    <td>{p.frames ?? 0}</td>
                    <td>{buildMs != null ? `${buildMs.toFixed(2)} ms` : '—'}</td>
                    <td>{rasterMs != null ? `${rasterMs.toFixed(2)} ms` : '—'}</td>
                    <td className="perf-bar-cell">
                      <div className="perf-bar-row">
                        <span className="perf-val">{totalMs != null ? `${totalMs.toFixed(2)} ms` : '—'}</span>
                        <div className="meter perf-meter" title="Marker indicates 16.67 ms (60 fps) frame budget">
                          <div className={'meter-fill ' + frameTone(totalMs)} style={{width: `${widthPct}%`}} />
                          <span className="budget-marker" style={{left: `${budgetLeftPct}%`}} />
                        </div>
                      </div>
                    </td>
                    <td><small>{formatMiB(p.pssKiB)}</small></td>
                    <td>{p.cpuPercent != null ? `${Number(p.cpuPercent).toFixed(1)}%` : '—'}</td>
                    <td><small>{ago(p.at)}</small></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </Scroll>
      )}

      <article className="handoff-panel">
        <div className="section-head">
          <div>
            <h2>Coding-Agent Handoff Report Exporter</h2>
            <p className="muted">
              Self-contained Markdown dossier ready to paste into your coding agent or engineering ticket with open defects, BRD gaps, coverage deltas, and repro commands.
            </p>
          </div>
          <div className="sweep-actions">
            <button type="button" onClick={loadHandoff} disabled={handoffLoading}>
              {handoffLoading ? 'Generating…' : 'Regenerate'}
            </button>
            <button
              type="button"
              className="btn-primary"
              disabled={!handoff?.markdown}
              onClick={handleCopy}
            >
              {copied ? 'Copied!' : 'Copy Markdown'}
            </button>
            <button
              type="button"
              className="btn-success"
              disabled={!handoff?.markdown}
              onClick={handleDownload}
            >
              Download .md
            </button>
          </div>
        </div>

        {(handoffGeneratedAt || handoffChips.length > 0) && (
          <div className="chip-row" style={{marginBottom: '12px'}}>
            <Badge value="ready" />
            {handoffGeneratedAt && (
              <small className="muted">Generated {ago(handoffGeneratedAt)} ({new Date(handoffGeneratedAt).toLocaleString()})</small>
            )}
            {handoffChips.map(([k, v]) => (
              <span key={k} className="chip">{k}: {v}</span>
            ))}
          </div>
        )}

        {handoffLoading && !handoff ? (
          <p className="muted">Building handoff report…</p>
        ) : handoff?.markdown ? (
          <pre className="handoff-preview">{handoff.markdown}</pre>
        ) : (
          <p className="muted">No handoff report available yet for this project.</p>
        )}
      </article>
      {project && <PersonaMatrix project={project} api={api} open={open} />}
    </section>
  );
}
