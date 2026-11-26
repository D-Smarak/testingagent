import React, {useCallback, useEffect, useMemo, useState} from 'react';
import {ago, v2Projects} from '../api.ts';
import {Badge, EmptyState, Scroll, StatCard} from '../components.tsx';
import {
  IconAlert,
  IconBarChart,
  IconCheck,
  IconExternal,
  IconRefresh,
  IconSparkles,
  IconX,
} from '../icons.tsx';

type InsightsTab = 'quality' | 'experiments' | 'personas';

function formatMetricVal(v: unknown): string {
  if (v === null || v === undefined) return '—';
  if (typeof v === 'boolean') return v ? 'Yes' : 'No';
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : v.toFixed(2);
  return String(v);
}

function humanVerdict(v: string): string {
  switch (v) {
    case 'candidate_ready':
      return 'Ready for Review';
    case 'adopted':
      return 'Adopted';
    case 'rejected':
      return 'Rejected';
    case 'pivoted':
      return 'Pivoted';
    case 'running':
      return 'Running';
    default:
      return v;
  }
}

function humanFlakeClass(c: string): string {
  switch (c) {
    case 'unreproducible':
      return 'Unreproducible';
    case 'env-flake':
      return 'Env Glitch';
    case 'test-drift-healable':
      return 'Healed UI Drift';
    case 'transient-blocker':
      return 'Transient Blocker';
    default:
      return c;
  }
}

export function Analytics({
  data,
  projectName,
  api,
  action,
  openRun,
  open,
  onNavigate,
}: {
  data: any;
  projectName?: string;
  api: (u: string, b?: unknown, m?: string) => Promise<any>;
  action?: (fn: () => Promise<any>, opts?: {rethrow?: boolean}) => Promise<void> | void;
  openRun?: (id: string) => void;
  open?: (id: string) => void;
  onNavigate?: (tab: string) => void;
}) {
  const handleOpenRun = openRun ?? open ?? (() => {});
  const v2 = v2Projects(data.projects ?? []);
  const projectList: any[] = v2.length ? v2 : (data.projects ?? []);

  const [project, setProject] = useState<string>(() => projectName || projectList[0]?.name || '');
  useEffect(() => {
    if (projectName && projectName !== project) {
      setProject(projectName);
    } else if (!project && projectList[0]?.name) {
      setProject(projectList[0].name);
    }
  }, [projectName, projectList, project]);

  const [tab, setTab] = useState<InsightsTab>('quality');
  const [analytics, setAnalytics] = useState<any>(null);
  const [personaRows, setPersonaRows] = useState<any[]>([]);
  const [experiments, setExperiments] = useState<any[]>([]);
  const [locatorCache, setLocatorCache] = useState<{entries: any[]; totals: any} | null>(null);
  const [flakes, setFlakes] = useState<any[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [verdictBusyId, setVerdictBusyId] = useState<string | null>(null);
  const [showEmptyPersonaRows, setShowEmptyPersonaRows] = useState(false);

  const loadAll = useCallback(async () => {
    if (!project) return;
    setLoading(true);
    setError('');
    const enc = encodeURIComponent(project);
    const [anaRes, perRes, expRes, locRes, flkRes] = await Promise.allSettled([
      api(`/projects/${enc}/analytics`),
      api(`/projects/${enc}/persona-matrix`),
      api('/experiments?limit=40'),
      api(`/projects/${enc}/locator-cache?limit=50`),
      api(`/projects/${enc}/flake-telemetry?limit=40`),
    ]);

    if (anaRes.status === 'fulfilled') setAnalytics(anaRes.value);
    else {
      setAnalytics(null);
      setError(String((anaRes.reason as Error)?.message ?? 'Analytics data unavailable'));
    }

    setPersonaRows(perRes.status === 'fulfilled' && Array.isArray(perRes.value) ? perRes.value : []);
    setExperiments(expRes.status === 'fulfilled' && Array.isArray(expRes.value) ? expRes.value : []);
    setLocatorCache(locRes.status === 'fulfilled' && locRes.value ? locRes.value : null);
    setFlakes(flkRes.status === 'fulfilled' && Array.isArray(flkRes.value) ? flkRes.value : []);
    setLoading(false);
  }, [api, project]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const decideExp = async (id: string, verdict: 'adopted' | 'rejected') => {
    setVerdictBusyId(id);
    setError('');
    const exec = async () => {
      await api(`/experiments/${encodeURIComponent(id)}/verdict`, {verdict});
      await loadAll();
    };
    try {
      if (action) await action(exec, {rethrow: true});
      else await exec();
    } catch (e: any) {
      setError(String(e?.message ?? 'Could not update experiment verdict'));
    } finally {
      setVerdictBusyId(null);
    }
  };

  // Analytics derived metrics
  const dp = analytics?.defects ?? {total: 0, open: 0, confirmed: 0, resolved: 0, dismissed: 0, precisionPct: null, openBySeverity: {}};
  const precisionVal =
    dp.precisionPct != null && Number.isFinite(Number(dp.precisionPct))
      ? Number(dp.precisionPct)
      : dp.total > 0
        ? ((dp.confirmed ?? 0) / dp.total) * 100
        : null;

  const modelsInfo = analytics?.models ?? null;
  const spend = {
    totalUsd: Number(modelsInfo?.actualUsd ?? modelsInfo?.spendUsd ?? data.actualUsd ?? data.spendUsd ?? 0),
    freeOnly: Boolean(modelsInfo?.budget?.freeOnly ?? data.budget?.freeOnly ?? true),
    calls: Number(modelsInfo?.totalCalls ?? 0),
    byModel: Array.isArray(modelsInfo?.byModel) ? modelsInfo.byModel : [],
  };

  const cacheEntries: any[] = Array.isArray(locatorCache?.entries) ? locatorCache.entries : [];
  const cacheTotals = locatorCache?.totals ?? {hits: 0, misses: 0, heals: 0, hitRate: null};
  const hitRatePct = cacheTotals.hitRate != null ? Number(cacheTotals.hitRate) * 100 : null;
  const avgCacheLatency = useMemo(() => {
    const nums = cacheEntries.map(e => Number(e.last_latency_ms)).filter(n => Number.isFinite(n) && n >= 0);
    if (!nums.length) return null;
    return Math.round(nums.reduce((a, b) => a + b, 0) / nums.length);
  }, [cacheEntries]);

  const perf: any[] = Array.isArray(analytics?.performanceTimeline) ? analytics.performanceTimeline : [];

  // Bug severity counts
  const sevCounts = useMemo(() => {
    const raw = dp.openBySeverity ?? {};
    return [
      {key: 'P0', label: 'P0 Critical', count: Number(raw.P0 ?? 0), color: 'var(--bad)'},
      {key: 'P1', label: 'P1 High', count: Number(raw.P1 ?? 0), color: 'var(--warn)'},
      {key: 'P2', label: 'P2 Medium', count: Number(raw.P2 ?? 0), color: 'var(--accent)'},
      {key: 'P3', label: 'P3 Low', count: Number(raw.P3 ?? 0), color: 'var(--ink-muted)'},
    ];
  }, [dp.openBySeverity]);

  const statusDist = useMemo(() => {
    const openN = Number(dp.open ?? 0);
    const resN = Number(dp.resolved ?? 0);
    const disN = Number(dp.dismissed ?? 0);
    const total = Math.max(1, openN + resN + disN);
    return {
      open: openN,
      resolved: resN,
      dismissed: disN,
      total: openN + resN + disN,
      segments: [
        {label: 'Open', count: openN, pct: (openN / total) * 100, color: 'var(--warn)'},
        {label: 'Resolved', count: resN, pct: (resN / total) * 100, color: 'var(--ok)'},
        {label: 'Dismissed', count: disN, pct: (disN / total) * 100, color: 'var(--ink-muted)'},
      ],
    };
  }, [dp.open, dp.resolved, dp.dismissed]);

  // SVG Frame Time chart coordinates
  const frameChart = useMemo(() => {
    const W = 560;
    const H = 220;
    const padL = 44;
    const padR = 16;
    const padT = 22;
    const padB = 34;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const maxMs = Math.max(24, ...perf.map(p => Number(p.totalP95Ms ?? 0) * 1.15));
    const budgetY = padT + plotH * (1 - 16.67 / maxMs);
    const stepW = perf.length ? plotW / perf.length : plotW;
    const barW = Math.min(28, Math.max(8, stepW * 0.62));
    const bars = perf.map((p, idx) => {
      const val = p.totalP95Ms != null ? Number(p.totalP95Ms) : 0;
      const clamped = Math.max(0, val);
      const barH = Math.max(3, (clamped / maxMs) * plotH);
      const x = padL + idx * stepW + (stepW - barW) / 2;
      const y = padT + plotH - barH;
      const color = val <= 16.67 ? 'var(--ok)' : val <= 33.3 ? 'var(--warn)' : 'var(--bad)';
      return {p, idx, val, x, y, barW, barH, cx: x + barW / 2, color};
    });
    const polyPoints = bars.map(b => `${b.cx.toFixed(1)},${b.y.toFixed(1)}`).join(' ');
    return {W, H, padL, padR, padT, padB, plotW, plotH, maxMs, budgetY, bars, polyPoints};
  }, [perf]);

  // Filter experiments relevant to this project (or global)
  const visibleExperiments = useMemo(
    () => experiments.filter(e => !e.project || !project || e.project === project),
    [experiments, project],
  );

  // Persona rows filtering
  const emptyPersonaCount = useMemo(
    () => personaRows.filter(r => Number(r.meanRoutes ?? 0) === 0 && Number(r.meanStates ?? 0) === 0 && Number(r.defects ?? 0) === 0).length,
    [personaRows],
  );
  const visiblePersonaRows = useMemo(() => {
    if (showEmptyPersonaRows) return personaRows;
    const nonEmpty = personaRows.filter(
      r => Number(r.meanRoutes ?? 0) > 0 || Number(r.meanStates ?? 0) > 0 || Number(r.defects ?? 0) > 0,
    );
    return nonEmpty.length ? nonEmpty : personaRows;
  }, [personaRows, showEmptyPersonaRows]);

  return (
    <div className="stack-lg">
      <div className="page-head">
        <div>
          <h1>Insights</h1>
          <p className="page-subtitle">
            Quality trends, Android frame speed, user personas, locator cache speedups, and self-improvement experiments.
          </p>
        </div>
        <div className="page-actions">
          {!projectName && projectList.length > 1 && (
            <select aria-label="Project" value={project} onChange={e => setProject(e.target.value)}>
              {projectList.map((p: any) => (
                <option key={p.id} value={p.name}>{p.name}</option>
              ))}
            </select>
          )}
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void loadAll()} disabled={loading}>
            <IconRefresh size={14} /> {loading ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>
      </div>

      {error && (
        <div className="alert alert-error" role="alert">
          <IconAlert size={16} />
          <span>{error}</span>
        </div>
      )}

      <div className="tab-bar" role="tablist" aria-label="Insights views">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'quality'}
          className={'tab-btn' + (tab === 'quality' ? ' active' : '')}
          onClick={() => setTab('quality')}
        >
          Quality &amp; Performance
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'experiments'}
          className={'tab-btn' + (tab === 'experiments' ? ' active' : '')}
          onClick={() => setTab('experiments')}
        >
          Experiments &amp; Cache
          {visibleExperiments.some(e => e.verdict === 'candidate_ready') && (
            <span className="chip chip-info" style={{padding: '0 6px', fontSize: '11px'}}>
              {visibleExperiments.filter(e => e.verdict === 'candidate_ready').length} ready
            </span>
          )}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'personas'}
          className={'tab-btn' + (tab === 'personas' ? ' active' : '')}
          onClick={() => setTab('personas')}
        >
          User Personas
        </button>
      </div>

      {tab === 'quality' && (
        <div className="stack-lg">
          {/* Top KPI Grid */}
          <div className="stat-grid">
            <StatCard
              label="Bug Accuracy"
              value={precisionVal == null ? '—' : `${precisionVal.toFixed(1)}%`}
              meta={`${dp.confirmed ?? 0} real of ${dp.total ?? 0} reported`}
              tone={precisionVal == null ? 'default' : precisionVal >= 80 ? 'ok' : precisionVal >= 50 ? 'warn' : 'bad'}
            />
            <StatCard
              label="Open vs Resolved"
              value={`${dp.open ?? 0} open`}
              meta={`${dp.resolved ?? 0} resolved · ${dp.dismissed ?? 0} dismissed`}
              tone={(dp.open ?? 0) > 0 ? 'warn' : 'ok'}
            />
            <StatCard
              label="Model Spend"
              value={`$${spend.totalUsd.toFixed(4)}`}
              meta={
                <span className="row-gap">
                  {spend.freeOnly && <span className="chip chip-ok">Free-only</span>}
                  <span>{spend.calls.toLocaleString()} calls</span>
                </span>
              }
            />
            <StatCard
              label="Locator Cache Hit Rate"
              value={hitRatePct == null ? '—' : `${hitRatePct.toFixed(1)}%`}
              meta={`${cacheTotals.hits ?? 0} hits · ${cacheTotals.heals ?? 0} auto-heals`}
              tone={hitRatePct == null ? 'default' : hitRatePct >= 75 ? 'ok' : 'warn'}
            />
          </div>

          {/* 2 Inline SVG Charts */}
          <div className="grid-2">
            {/* SVG Chart 1: Bug Status & Severity Distribution */}
            <section className="card">
              <div className="card-header">
                <div>
                  <h2>Bug Status &amp; Severity Distribution</h2>
                  <p className="muted small-copy">Breakdown of all reported bugs and open severity priorities.</p>
                </div>
              </div>
              <div className="card-body">
                {statusDist.total === 0 ? (
                  <EmptyState
                    icon={<IconBarChart size={22} />}
                    title="No bugs recorded yet"
                    body="Distribution charts appear once test runs detect and triage issues."
                  />
                ) : (
                  <svg className="svg-chart" viewBox="0 0 520 220" role="img" aria-label="Bug status and severity chart">
                    <text x="8" y="18" fill="var(--ink-muted)" fontSize="11" fontWeight="700">
                      STATUS BREAKDOWN ({statusDist.total} TOTAL)
                    </text>
                    {(() => {
                      let curX = 8;
                      const fullW = 504;
                      return statusDist.segments.map(seg => {
                        const w = (seg.pct / 100) * fullW;
                        const x = curX;
                        curX += w;
                        if (w <= 0) return null;
                        return (
                          <g key={seg.label}>
                            <rect x={x} y="28" width={Math.max(2, w)} height="22" rx="4" fill={seg.color}>
                              <title>{`${seg.label}: ${seg.count} (${seg.pct.toFixed(1)}%)`}</title>
                            </rect>
                          </g>
                        );
                      });
                    })()}
                    {statusDist.segments.map((seg, i) => (
                      <g key={seg.label} transform={`translate(${8 + i * 165}, 62)`}>
                        <rect x="0" y="0" width="10" height="10" rx="2" fill={seg.color} />
                        <text x="15" y="9" fill="var(--ink-secondary)" fontSize="11.5" fontWeight="600">
                          {seg.label}: {seg.count}
                        </text>
                      </g>
                    ))}

                    <line x1="8" y1="88" x2="512" y2="88" stroke="var(--border)" strokeWidth="1" />
                    <text x="8" y="108" fill="var(--ink-muted)" fontSize="11" fontWeight="700">
                      OPEN BUGS BY SEVERITY
                    </text>
                    {(() => {
                      const maxSev = Math.max(1, ...sevCounts.map(s => s.count));
                      return sevCounts.map((s, idx) => {
                        const y = 122 + idx * 24;
                        const w = s.count > 0 ? Math.max(6, (s.count / maxSev) * 350) : 0;
                        return (
                          <g key={s.key}>
                            <text x="8" y={y + 12} fill="var(--ink-secondary)" fontSize="12" fontWeight="600">
                              {s.label}
                            </text>
                            <rect x="110" y={y} width="350" height="15" rx="4" fill="var(--bg-subtle)" />
                            {w > 0 && (
                              <rect x="110" y={y} width={w} height="15" rx="4" fill={s.color}>
                                <title>{`${s.label}: ${s.count} open bug(s)`}</title>
                              </rect>
                            )}
                            <text x="470" y={y + 12} fill="var(--ink)" fontSize="12" fontWeight="700">
                              {s.count}
                            </text>
                          </g>
                        );
                      });
                    })()}
                  </svg>
                )}
              </div>
            </section>

            {/* SVG Chart 2: Android Frame Time P95 Timeline */}
            <section className="card">
              <div className="card-header">
                <div>
                  <h2>Android Frame Time P95 Timeline</h2>
                  <p className="muted small-copy">
                    Lower is smoother. Click any bar to inspect that profiling run.
                  </p>
                </div>
              </div>
              <div className="card-body">
                {!perf.length ? (
                  <EmptyState
                    icon={<IconBarChart size={22} />}
                    title="No frame timing runs yet"
                    body="Run a Performance Profile check from Runs to track 60 fps frame latency."
                  />
                ) : (
                  <svg className="svg-chart" viewBox={`0 0 ${frameChart.W} ${frameChart.H}`} role="img" aria-label="Android frame time P95 chart">
                    <line
                      x1={frameChart.padL}
                      y1={frameChart.padT + frameChart.plotH}
                      x2={frameChart.W - frameChart.padR}
                      y2={frameChart.padT + frameChart.plotH}
                      stroke="var(--border-strong)"
                      strokeWidth="1"
                    />
                    <text x="6" y={frameChart.padT + 8} fill="var(--ink-muted)" fontSize="10.5">
                      {Math.round(frameChart.maxMs)} ms
                    </text>
                    <text x="6" y={frameChart.padT + frameChart.plotH} fill="var(--ink-muted)" fontSize="10.5">
                      0 ms
                    </text>

                    {/* Explicit dashed 16.67 ms (60 fps target) reference line */}
                    <line
                      x1={frameChart.padL}
                      y1={frameChart.budgetY}
                      x2={frameChart.W - frameChart.padR}
                      y2={frameChart.budgetY}
                      stroke="var(--ok)"
                      strokeWidth="1.5"
                      strokeDasharray="5 4"
                    />
                    <text
                      x={frameChart.W - frameChart.padR}
                      y={Math.max(12, frameChart.budgetY - 5)}
                      textAnchor="end"
                      fill="var(--ok)"
                      fontSize="11"
                      fontWeight="700"
                    >
                      16.67 ms (60 fps target)
                    </text>

                    {frameChart.bars.map(b => (
                      <g
                        key={(b.p.jobId ?? 'run') + '-' + b.idx}
                        onClick={() => b.p.jobId && handleOpenRun(b.p.jobId)}
                        style={{cursor: b.p.jobId ? 'pointer' : 'default'}}
                      >
                        <rect
                          x={b.x}
                          y={b.y}
                          width={b.barW}
                          height={b.barH}
                          rx="4"
                          fill={b.color}
                          opacity="0.88"
                        >
                          <title>
                            {`Run ${String(b.p.jobId ?? '').slice(0, 8)} · ${b.p.profile ?? 'device'}\n` +
                              `Total P95: ${b.val.toFixed(2)} ms` +
                              (b.p.buildP95Ms != null ? ` (Build ${Number(b.p.buildP95Ms).toFixed(2)} ms` : '') +
                              (b.p.rasterP95Ms != null ? `, Raster ${Number(b.p.rasterP95Ms).toFixed(2)} ms)` : b.p.buildP95Ms != null ? ')' : '') +
                              (b.p.pssKiB != null ? `\nMemory: ${(Number(b.p.pssKiB) / 1024).toFixed(1)} MiB` : '') +
                              (b.p.cpuPercent != null ? ` · CPU: ${Number(b.p.cpuPercent).toFixed(1)}%` : '')}
                          </title>
                        </rect>
                        <text
                          x={b.cx}
                          y={frameChart.H - 12}
                          textAnchor="middle"
                          fill="var(--ink-muted)"
                          fontSize="10"
                        >
                          {b.p.jobId ? String(b.p.jobId).slice(0, 4) : `#${b.idx + 1}`}
                        </text>
                      </g>
                    ))}

                    {frameChart.bars.length > 1 && (
                      <polyline
                        fill="none"
                        stroke="var(--ink)"
                        strokeWidth="1.5"
                        strokeOpacity="0.45"
                        points={frameChart.polyPoints}
                        style={{pointerEvents: 'none'}}
                      />
                    )}
                  </svg>
                )}
              </div>
            </section>
          </div>

          {/* Model Usage Breakdown */}
          <section className="card">
            <div className="card-header">
              <div>
                <h2>Model Usage Breakdown</h2>
                <p className="muted small-copy">Call counts, reliability, token volume, and spend per model.</p>
              </div>
            </div>
            <div className="card-body">
              {!spend.byModel.length ? (
                <EmptyState title="No model usage recorded yet" body="Model telemetry appears here after AI-assisted runs execute." />
              ) : (
                <Scroll>
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Model</th>
                        <th>Calls</th>
                        <th>Success Rate</th>
                        <th>Tokens (In / Out)</th>
                        <th>Cost</th>
                      </tr>
                    </thead>
                    <tbody>
                      {spend.byModel.map((m: any) => {
                        const rate = m.calls > 0 ? Math.round((Number(m.succeeded ?? 0) / Number(m.calls)) * 100) : 0;
                        return (
                          <tr key={m.model}>
                            <td><code>{m.model}</code></td>
                            <td className="tabular">{Number(m.calls ?? 0).toLocaleString()}</td>
                            <td>
                              <span className={'chip ' + (rate >= 85 ? 'chip-ok' : rate >= 50 ? 'chip-warn' : 'chip-bad')}>
                                {rate}% ({m.succeeded ?? 0}/{m.calls ?? 0})
                              </span>
                            </td>
                            <td className="tabular">
                              {Number(m.inputTokens ?? 0).toLocaleString()} / {Number(m.outputTokens ?? 0).toLocaleString()}
                            </td>
                            <td className="tabular">${Number(m.spendUsd ?? 0).toFixed(4)}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </Scroll>
              )}
            </div>
          </section>

          {/* Coding-Agent Dossier CTA */}
          <section className="card-subtle row-between">
            <div className="stack-sm">
              <strong>Share verified bugs &amp; gaps with your coding agent</strong>
              <span className="muted small-copy">
                Generate a ready-to-paste Markdown dossier with grounded root causes, source citations, and reproduction commands.
              </span>
            </div>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => onNavigate?.('Dossier')}
            >
              Export Report for Coding Agent → <IconExternal size={14} />
            </button>
          </section>
        </div>
      )}

      {tab === 'experiments' && (
        <div className="stack-lg">
          {/* Locator Cache & Speed */}
          <section className="card">
            <div className="card-header">
              <div>
                <h2>Locator Cache &amp; Speed</h2>
                <p className="muted small-copy">
                  Cached UI element fingerprints let replays match buttons deterministically without extra model calls.
                </p>
              </div>
            </div>
            <div className="card-body stack">
              <div className="stat-grid">
                <StatCard
                  label="Hit Rate"
                  value={hitRatePct == null ? '—' : `${hitRatePct.toFixed(1)}%`}
                  meta={`${cacheTotals.misses ?? 0} cache misses`}
                  tone={hitRatePct == null ? 'default' : hitRatePct >= 75 ? 'ok' : 'warn'}
                />
                <StatCard label="Total Hits" value={Number(cacheTotals.hits ?? 0).toLocaleString()} meta="Zero-model-call matches" tone="ok" />
                <StatCard label="Auto-Heals" value={Number(cacheTotals.heals ?? 0).toLocaleString()} meta="Minor UI label drift healed" tone="info" />
                <StatCard
                  label="Avg Latency"
                  value={avgCacheLatency == null ? '—' : `${avgCacheLatency} ms`}
                  meta="Mean lookup time"
                />
              </div>

              {!cacheEntries.length ? (
                <EmptyState title="Locator cache is empty" body="Run mobile or web flows to populate cached element locators." />
              ) : (
                <Scroll>
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Surface</th>
                        <th>Flow &amp; Intent</th>
                        <th>Route</th>
                        <th>Hits / Misses</th>
                        <th>Auto-Heals</th>
                        <th>Latency</th>
                        <th>Last Used</th>
                      </tr>
                    </thead>
                    <tbody>
                      {cacheEntries.map((c: any) => (
                        <tr key={c.id}>
                          <td><span className="chip">{c.surface}</span></td>
                          <td style={{minWidth: '200px'}}>
                            <div style={{fontWeight: 600}}>{c.intent}</div>
                            <small className="muted mono">{c.flow_key} ({c.branch_name})</small>
                          </td>
                          <td><code>{c.route_pattern}</code></td>
                          <td className="tabular">
                            <span className="text-ok">{c.hit_count}</span> / <span className="muted">{c.miss_count}</span>
                          </td>
                          <td className="tabular">{c.heal_count}</td>
                          <td className="tabular">{c.last_latency_ms != null ? `${c.last_latency_ms} ms` : '—'}</td>
                          <td style={{whiteSpace: 'nowrap'}} className="muted small-copy">{ago(c.last_used_at)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </Scroll>
              )}
            </div>
          </section>

          {/* Self-Improvement Experiments */}
          <section className="card">
            <div className="card-header">
              <div>
                <h2>Self-Improvement Experiments</h2>
                <p className="muted small-copy">
                  Measured A/B evaluations of prompt, locator, and harness changes. Candidate improvements wait for your approval.
                </p>
              </div>
              <span className="chip">{visibleExperiments.length} recorded</span>
            </div>
            <div className="card-body stack-sm">
              {!visibleExperiments.length ? (
                <EmptyState
                  icon={<IconSparkles size={22} />}
                  title="No optimization experiments yet"
                  body="Automated A/B experiments will appear here with measured baseline vs candidate deltas."
                />
              ) : (
                visibleExperiments.map((exp: any) => {
                  const isReady = exp.verdict === 'candidate_ready';
                  const busy = verdictBusyId === exp.id;
                  const deltaEntries = exp.delta_summary && typeof exp.delta_summary === 'object'
                    ? Object.entries(exp.delta_summary).slice(0, 6)
                    : [];
                  const baseEntries = exp.baseline_metrics && typeof exp.baseline_metrics === 'object'
                    ? Object.entries(exp.baseline_metrics).slice(0, 5)
                    : [];
                  const candEntries = exp.candidate_metrics && typeof exp.candidate_metrics === 'object'
                    ? Object.entries(exp.candidate_metrics).slice(0, 5)
                    : [];
                  return (
                    <article key={exp.id} className="card-subtle stack-sm">
                      <div className="row-between">
                        <div className="row-gap min-w-0">
                          <Badge value={exp.verdict} label={humanVerdict(exp.verdict)} />
                          <span className="chip chip-purple">{exp.component}</span>
                          <code className="muted">{exp.experiment_key}</code>
                        </div>
                        <span className="muted small-copy">{ago(exp.created_at)}</span>
                      </div>

                      <p style={{color: 'var(--ink)'}}>{exp.hypothesis}</p>

                      {deltaEntries.length > 0 && (
                        <div className="row-gap">
                          {deltaEntries.map(([k, v]) => (
                            <span key={k} className="chip chip-info">
                              {k}: {typeof v === 'object' && v !== null ? formatMetricVal((v as any).relativeGain ?? (v as any).candidate ?? JSON.stringify(v)) : formatMetricVal(v)}
                            </span>
                          ))}
                        </div>
                      )}

                      {(baseEntries.length > 0 || candEntries.length > 0) && (
                        <div className="grid-2 small-copy">
                          {baseEntries.length > 0 && (
                            <div>
                              <span className="muted">Baseline: </span>
                              {baseEntries.map(([k, v], i) => (
                                <span key={k}>
                                  {i > 0 ? ' · ' : ''}
                                  <strong>{k}</strong>={formatMetricVal(v)}
                                </span>
                              ))}
                            </div>
                          )}
                          {candEntries.length > 0 && (
                            <div>
                              <span className="muted">Candidate: </span>
                              {candEntries.map(([k, v], i) => (
                                <span key={k}>
                                  {i > 0 ? ' · ' : ''}
                                  <strong>{k}</strong>={formatMetricVal(v)}
                                </span>
                              ))}
                            </div>
                          )}
                        </div>
                      )}

                      {exp.reason && <div className="small-copy muted">Note: {exp.reason}</div>}

                      <div className="row-between">
                        {exp.candidate_diff ? (
                          <details className="min-w-0" style={{flex: 1}}>
                            <summary className="small-copy" style={{cursor: 'pointer', fontWeight: 600}}>
                              Review proposed diff
                            </summary>
                            <pre style={{marginTop: '8px', maxHeight: '260px'}}>{exp.candidate_diff}</pre>
                          </details>
                        ) : (
                          <span />
                        )}

                        {isReady && (
                          <div className="row-gap">
                            <button
                              type="button"
                              className="btn btn-success btn-sm"
                              disabled={busy}
                              onClick={() => void decideExp(exp.id, 'adopted')}
                            >
                              <IconCheck size={14} /> {busy ? 'Saving…' : 'Adopt'}
                            </button>
                            <button
                              type="button"
                              className="btn btn-danger-soft btn-sm"
                              disabled={busy}
                              onClick={() => void decideExp(exp.id, 'rejected')}
                            >
                              <IconX size={14} /> Reject
                            </button>
                          </div>
                        )}
                      </div>
                    </article>
                  );
                })
              )}
            </div>
          </section>

          {/* Flake & Noise Filter */}
          <section className="card">
            <div className="card-header">
              <div>
                <h2>Flake &amp; Noise Filter</h2>
                <p className="muted small-copy">
                  {flakes.length} transient or unreproducible event{flakes.length === 1 ? '' : 's'} filtered out so your bug board stays clean.
                </p>
              </div>
            </div>
            <div className="card-body">
              {!flakes.length ? (
                <EmptyState
                  title="No filtered noise recorded"
                  body="When transient glitches or unreproducible hiccups are caught before filing a bug, they appear here."
                />
              ) : (
                <Scroll>
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Category</th>
                        <th>Surface</th>
                        <th>Screen / Route</th>
                        <th>Summary</th>
                        <th>Run</th>
                        <th>Recorded</th>
                      </tr>
                    </thead>
                    <tbody>
                      {flakes.map((f: any) => (
                        <tr key={f.id}>
                          <td><Badge value="quarantined" label={humanFlakeClass(f.classification)} /></td>
                          <td><span className="chip">{f.surface}</span></td>
                          <td>{f.route ? <code>{f.route}</code> : <span className="muted">—</span>}</td>
                          <td style={{minWidth: '220px'}}>{f.summary}</td>
                          <td>
                            {f.job_id ? (
                              <button type="button" className="link-btn mono" onClick={() => handleOpenRun(f.job_id)}>
                                {String(f.job_id).slice(0, 8)}
                              </button>
                            ) : (
                              '—'
                            )}
                          </td>
                          <td className="muted small-copy" style={{whiteSpace: 'nowrap'}}>{ago(f.created_at)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </Scroll>
              )}
            </div>
          </section>
        </div>
      )}

      {tab === 'personas' && (
        <section className="card">
          <div className="card-header">
            <div>
              <h2>User Personas × Display Modes</h2>
              <p className="muted small-copy">
                How different user styles and accessibility display settings perform during mobile exploration.
              </p>
            </div>
            {emptyPersonaCount > 0 && (
              <label className="checkbox-row small-copy">
                <input
                  type="checkbox"
                  checked={showEmptyPersonaRows}
                  onChange={e => setShowEmptyPersonaRows(e.target.checked)}
                />
                <span>Show {emptyPersonaCount} empty/crashed row{emptyPersonaCount === 1 ? '' : 's'}</span>
              </label>
            )}
          </div>
          <div className="card-body stack">
            {!visiblePersonaRows.length ? (
              <EmptyState
                title="No completed mobile explorations yet"
                body="Run Explore Mobile App with different personas or font/dark display overrides to compare coverage here."
              />
            ) : (
              <Scroll>
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Persona</th>
                      <th>Display Mode</th>
                      <th>Runs</th>
                      <th>Screens (avg)</th>
                      <th>States (avg)</th>
                      <th>APIs (avg)</th>
                      <th>Bugs</th>
                      <th>Reviews</th>
                      <th>&lt;48dp Targets</th>
                      <th>Unlabeled</th>
                      <th>Tokens (avg)</th>
                      <th>Last Run</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visiblePersonaRows.map((r: any) => {
                      const isEmptyCrashed =
                        Number(r.meanRoutes ?? 0) === 0 &&
                        Number(r.meanStates ?? 0) === 0 &&
                        Number(r.defects ?? 0) === 0;
                      return (
                        <tr key={`${r.persona}:${r.display}`} className={isEmptyCrashed ? 'stale' : ''}>
                          <td>
                            <div className="row-gap">
                              <strong>{r.persona}</strong>
                              {isEmptyCrashed && <span className="chip chip-warn">Empty / crashed</span>}
                            </div>
                          </td>
                          <td><code>{r.display}</code></td>
                          <td className="tabular">{r.runs}</td>
                          <td className="tabular">{r.meanRoutes}</td>
                          <td className="tabular">{r.meanStates}</td>
                          <td className="tabular">{r.meanApiOps}</td>
                          <td className="tabular">{r.defects}</td>
                          <td className="tabular">{r.decisionCards}</td>
                          <td className="tabular">{r.smallTargets}</td>
                          <td className="tabular">{r.unlabeled}</td>
                          <td className="tabular">{r.meanTokens}</td>
                          <td>
                            {r.lastJobId ? (
                              <button
                                type="button"
                                className="link-btn mono"
                                onClick={() => handleOpenRun(r.lastJobId)}
                              >
                                {String(r.lastJobId).slice(0, 8)}
                              </button>
                            ) : (
                              '—'
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </Scroll>
            )}
            <p className="muted small-copy">
              Display overrides only apply to TestingAgent-owned <code>ta-*</code> emulators and are restored after each run; physical phones remain untouched.
            </p>
          </div>
        </section>
      )}
    </div>
  );
}
