import React, {useEffect, useMemo, useState} from 'react';
import {buildIncidentAgentPrompt} from '../agent-export.ts';
import {ago, humanEngine, humanStatus, humanSurface} from '../api.ts';
import {Badge, CopyButton, EmptyState, Lightbox, Severity, StatCard} from '../components.tsx';
import {DigestCard} from './DigestCard.tsx';
import {
  IconAlert,
  IconBoard,
  IconCode,
  IconExternal,
  IconFilm,
  IconPhone,
  IconPlay,
  IconX,
} from '../icons.tsx';

const REPLAYABLE_ENGINES = new Set(['mobile-explore', 'mobile-flow', 'web', 'ux-review']);
const SEV_ORDER: Record<string, number> = {P0: 0, P1: 1, P2: 2, P3: 3};

function unpackLiveStep(rawEvent: any): Record<string, any> | null {
  if (!rawEvent || typeof rawEvent !== 'object') return null;
  if (rawEvent.data?.data && typeof rawEvent.data.data === 'object') return rawEvent.data.data;
  if (rawEvent.data && typeof rawEvent.data === 'object') return rawEvent.data;
  return rawEvent;
}

export function Overview({
  data,
  projectName,
  live,
  api,
  action,
  onNavigate,
  openRun,
  openIncident,
  openReplay,
}: {
  data: any;
  projectName: string;
  live: {connected: boolean; lastEventAt: number | null; steps: Record<string, any[]>};
  api: (u: string, b?: unknown, m?: string) => Promise<any>;
  action: (fn: () => Promise<any>, opts?: {rethrow?: boolean}) => Promise<void>;
  onNavigate: (tab: string) => void;
  openRun: (id: string) => void;
  openIncident: (id: string) => void;
  openReplay: (id: string) => void;
}) {
  const [analytics, setAnalytics] = useState<any>(null);
  const [kanban, setKanban] = useState<any>(null);
  const [zoomShot, setZoomShot] = useState<{url: string; title: string} | null>(null);

  useEffect(() => {
    if (!projectName) {
      setAnalytics(null);
      setKanban(null);
      return;
    }
    let cancelled = false;
    const enc = encodeURIComponent(projectName);
    Promise.allSettled([
      api(`/projects/${enc}/analytics`),
      api(`/projects/${enc}/kanban`),
    ]).then(([aRes, kRes]) => {
      if (cancelled) return;
      setAnalytics(aRes.status === 'fulfilled' ? aRes.value : null);
      setKanban(kRes.status === 'fulfilled' ? kRes.value : null);
    });
    return () => {
      cancelled = true;
    };
  }, [api, projectName]);

  const activeProject = useMemo(
    () => (data?.projects ?? []).find((p: any) => p.name === projectName) ?? null,
    [data?.projects, projectName],
  );
  const projectId = activeProject?.id ?? null;

  const projectJobs = useMemo(() => {
    const all: any[] = Array.isArray(data?.jobs) ? data.jobs : [];
    if (!projectId) return all;
    return all.filter(j => !j.project_id || j.project_id === projectId);
  }, [data?.jobs, projectId]);

  const projectIncidents = useMemo(() => {
    const all: any[] = Array.isArray(data?.incidents) ? data.incidents : [];
    if (!projectId) return all;
    return all.filter(i => !i.project_id || i.project_id === projectId);
  }, [data?.incidents, projectId]);

  const activeRuns = useMemo(() => {
    const scoped = projectJobs.filter(j => j.status === 'running' || j.status === 'queued');
    if (scoped.length) return scoped;
    // Fallback to any live jobs in data.jobs so running work on another project stays visible.
    return (Array.isArray(data?.jobs) ? data.jobs : []).filter(
      (j: any) => j.status === 'running' || j.status === 'queued',
    );
  }, [data?.jobs, projectJobs]);

  const openIncidents = useMemo(() => {
    return projectIncidents
      .filter(i => i.status !== 'resolved' && i.status !== 'dismissed')
      .sort((a, b) => {
        const sa = SEV_ORDER[String(a.severity ?? 'P2').toUpperCase()] ?? 2;
        const sb = SEV_ORDER[String(b.severity ?? 'P2').toUpperCase()] ?? 2;
        if (sa !== sb) return sa - sb;
        const oa = Number(a.occurrence_count ?? 1);
        const ob = Number(b.occurrence_count ?? 1);
        if (oa !== ob) return ob - oa;
        return new Date(b.updated_at ?? 0).getTime() - new Date(a.updated_at ?? 0).getTime();
      });
  }, [projectIncidents]);

  const thumbByIncidentId = useMemo(() => {
    const map = new Map<string, string>();
    const cols = kanban?.columns;
    if (!cols || typeof cols !== 'object') return map;
    for (const col of Object.values(cols)) {
      const items = Array.isArray(col)
        ? col
        : Array.isArray((col as any)?.incidents)
          ? (col as any).incidents
          : [];
      for (const item of items) {
        const id = item?.id ?? item?.data?.id;
        const url = item?.screenshotUrl ?? item?.data?.screenshotUrl;
        if (id && url) map.set(String(id), String(url));
      }
    }
    return map;
  }, [kanban]);

  const openDecisionCardsCount = useMemo(() => {
    const fromAnalytics = analytics?.workflow?.decisionCards?.open;
    if (typeof fromAnalytics === 'number') return fromAnalytics;
    const col = kanban?.columns?.needs_decision;
    if (Array.isArray(col)) {
      return col.filter(c => c.itemType === 'decision_card' && (c.status === 'open' || c.status === 'needs_decision')).length;
    }
    if (Array.isArray(col?.decisionCards)) {
      return col.decisionCards.filter((c: any) => c.status === 'open' || c.status === 'needs_decision').length;
    }
    return 0;
  }, [analytics, kanban]);

  const openIssuesCount = typeof analytics?.defects?.open === 'number'
    ? analytics.defects.open
    : openIncidents.length;

  const sevCounts = useMemo(() => {
    const fromAnalytics = analytics?.defects?.openBySeverity;
    if (fromAnalytics && typeof fromAnalytics === 'object') {
      return {
        P0: Number(fromAnalytics.P0 ?? 0),
        P1: Number(fromAnalytics.P1 ?? 0),
      };
    }
    return {
      P0: openIncidents.filter(i => String(i.severity).toUpperCase() === 'P0').length,
      P1: openIncidents.filter(i => String(i.severity).toUpperCase() === 'P1').length,
    };
  }, [analytics, openIncidents]);

  const coverageStats = useMemo(() => {
    const s = analytics?.coverage?.ledger?.summary;
    if (!s) return null;
    const fl = s.flutterRoutes ?? {total: 0, covered: 0, pct: 0};
    const apiCov = s.apiOps ?? {total: 0, covered: 0, pct: 0};
    const web = s.webRoutes ?? {total: 0, covered: 0, pct: 0};
    const total = Number(fl.total ?? 0) + Number(apiCov.total ?? 0) + Number(web.total ?? 0);
    const covered = Number(fl.covered ?? 0) + Number(apiCov.covered ?? 0) + Number(web.covered ?? 0);
    const overallPct = total > 0 ? Math.round((covered / total) * 100) : null;
    return {
      overallPct,
      covered,
      total,
      flPct: Math.round(Number(fl.pct ?? 0)),
      apiPct: Math.round(Number(apiCov.pct ?? 0)),
      webPct: Math.round(Number(web.pct ?? 0)),
    };
  }, [analytics]);

  const runStats = useMemo(() => {
    const finished = projectJobs.filter(j => ['passed', 'failed', 'blocked'].includes(j.status));
    const passed = finished.filter(j => j.status === 'passed').length;
    const passRate = finished.length ? Math.round((passed / finished.length) * 100) : null;
    return {
      total: projectJobs.length,
      finished: finished.length,
      passed,
      passRate,
      active: projectJobs.filter(j => j.status === 'running' || j.status === 'queued').length,
    };
  }, [projectJobs]);

  const latestReplayJob = useMemo(
    () => projectJobs.find(j => REPLAYABLE_ENGINES.has(j.engine)) ?? (data?.jobs ?? []).find((j: any) => REPLAYABLE_ENGINES.has(j.engine)) ?? null,
    [data?.jobs, projectJobs],
  );

  const recentRuns = useMemo(() => projectJobs.slice(0, 8), [projectJobs]);
  const topIssues = useMemo(() => openIncidents.slice(0, 6), [openIncidents]);

  const statusHeadline = useMemo(() => {
    const parts: string[] = [];
    if (projectName) parts.push(`Project ${projectName}`);
    if (activeRuns.length > 0) parts.push(`${activeRuns.length} live run${activeRuns.length === 1 ? '' : 's'} in progress`);
    if (openIssuesCount === 0) parts.push('no open bugs reported');
    else parts.push(`${openIssuesCount} open issue${openIssuesCount === 1 ? '' : 's'}${sevCounts.P0 > 0 ? ` (${sevCounts.P0} critical P0)` : ''}`);
    if (openDecisionCardsCount > 0) parts.push(`${openDecisionCardsCount} decision${openDecisionCardsCount === 1 ? '' : 's'} waiting`);
    return parts.join(' · ') || 'Local QA control center — run checks, inspect step replays, and hand off fixes.';
  }, [activeRuns.length, openDecisionCardsCount, openIssuesCount, projectName, sevCounts.P0]);

  return (
    <div className="stack-lg">
      <div className="page-head">
        <div>
          <h1>Overview</h1>
          <p className="page-subtitle">{statusHeadline}</p>
        </div>
        <div className="page-actions">
          <span className={`live-pill ${live.connected ? 'on' : 'off'}`}>
            <span className="live-dot" />
            {live.connected ? 'Live updates connected' : 'Reconnecting'}
          </span>
          <button type="button" className="btn btn-primary btn-sm" onClick={() => onNavigate('Runs')}>
            <IconPlay size={14} />
            <span>New Test Run</span>
          </button>
        </div>
      </div>

      {/* Top 4 KPI StatCards */}
      <div className="stat-grid">
        <StatCard
          label="Open Issues"
          value={openIssuesCount}
          tone={sevCounts.P0 > 0 ? 'bad' : openIssuesCount > 0 ? 'warn' : 'ok'}
          meta={
            openIssuesCount === 0
              ? 'All clear'
              : `${sevCounts.P0} P0 · ${sevCounts.P1} P1`
          }
          onClick={() => onNavigate('Incidents')}
        />
        <StatCard
          label="Needs Decision"
          value={openDecisionCardsCount}
          tone={openDecisionCardsCount > 0 ? 'warn' : 'ok'}
          meta={
            openDecisionCardsCount > 0
              ? 'Questions waiting for review'
              : 'No pending decisions'
          }
          onClick={() => onNavigate('Kanban')}
        />
        <StatCard
          label="Screens & APIs Tested"
          value={coverageStats?.overallPct != null ? `${coverageStats.overallPct}%` : '—'}
          tone={
            coverageStats?.overallPct == null
              ? 'default'
              : coverageStats.overallPct >= 80
                ? 'ok'
                : coverageStats.overallPct >= 45
                  ? 'info'
                  : 'warn'
          }
          meta={
            coverageStats
              ? `App ${coverageStats.flPct}% · API ${coverageStats.apiPct}% · Web ${coverageStats.webPct}%`
              : 'Open Coverage to sweep targets'
          }
          onClick={() => onNavigate('Coverage')}
        />
        <StatCard
          label="Recent Pass Rate"
          value={runStats.passRate != null ? `${runStats.passRate}%` : runStats.total}
          tone={
            runStats.active > 0
              ? 'info'
              : runStats.passRate == null
                ? 'default'
                : runStats.passRate >= 80
                  ? 'ok'
                  : 'warn'
          }
          meta={
            runStats.finished > 0
              ? `${runStats.passed}/${runStats.finished} passed · ${runStats.active > 0 ? `${runStats.active} active` : `${runStats.total} runs`}`
              : `${runStats.total} recent run${runStats.total === 1 ? '' : 's'}`
          }
          onClick={() => onNavigate('Runs')}
        />
      </div>

      {/* Live Active Runs Banner */}
      {activeRuns.length > 0 && (
        <section className="card" aria-label="Live active runs">
          <div className="card-header">
            <div className="row-gap">
              <span className="live-dot text-ok" />
              <h2>Live Active Runs ({activeRuns.length})</h2>
            </div>
            <span className="small-copy muted">Streaming step progress in real time</span>
          </div>
          <div className="card-body stack-sm">
            {activeRuns.map((job: any) => {
              const rawSteps = Array.isArray(live?.steps?.[job.id]) ? live.steps[job.id] : [];
              const latest = unpackLiveStep(rawSteps[rawSteps.length - 1]);
              const stepCount = typeof latest?.index === 'number'
                ? Math.max(rawSteps.length, latest.index + 1)
                : rawSteps.length;
              return (
                <div key={job.id} className="list-row" style={{flexWrap: 'wrap'}}>
                  <div className="min-w-0 stack-sm" style={{flex: '1 1 260px', gap: '4px'}}>
                    <div className="row-gap">
                      <Badge value={job.status} />
                      <strong>{humanEngine(job.engine, true)}</strong>
                      <span className="chip">{stepCount} step{stepCount === 1 ? '' : 's'}</span>
                      {latest?.cacheHit && <span className="chip chip-ok">Cache Hit</span>}
                      {latest?.healed && <span className="chip chip-info">Auto-Healed</span>}
                      <span className="small-copy muted">{ago(job.created_at)}</span>
                    </div>
                    <div className="small-copy muted">
                      {latest?.route || latest?.action ? (
                        <>
                          {latest.route && <code>{latest.route}</code>}
                          {latest.route && latest.action && ' · '}
                          {latest.action && <span>{latest.action}</span>}
                        </>
                      ) : (
                        <span>
                          {job.status === 'queued'
                            ? 'Waiting for an available local device or worker…'
                            : 'Starting test execution…'}
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="row-gap">
                    <button
                      type="button"
                      className="btn btn-xs btn-danger-soft"
                      onClick={() => void action(() => api(`/jobs/${encodeURIComponent(job.id)}/cancel`, {}, 'POST'))}
                    >
                      <IconX size={13} />
                      <span>Stop</span>
                    </button>
                    <button
                      type="button"
                      className="btn btn-xs btn-secondary"
                      onClick={() => openRun(job.id)}
                    >
                      <IconExternal size={13} />
                      <span>Inspect</span>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      <DigestCard api={api} action={action} />

      {/* Quick Start a Test */}
      <section className="card">
        <div className="card-header">
          <div>
            <h2>Quick Start a Test</h2>
            <p className="small-copy muted">Pick a workflow to test the app, review screenshots, or hand off bugs.</p>
          </div>
        </div>
        <div className="card-body">
          <div className="grid-4">
            <button type="button" className="preset-card" onClick={() => onNavigate('Runs')}>
              <div className="row-gap">
                <IconPhone size={16} />
                <strong>Explore Mobile App</strong>
              </div>
              <span className="small-copy muted">
                Launch autonomous mobile exploration or API checks from a preset.
              </span>
            </button>

            <button
              type="button"
              className="preset-card"
              onClick={() => (latestReplayJob ? openReplay(latestReplayJob.id) : onNavigate('Replays'))}
            >
              <div className="row-gap">
                <IconFilm size={16} />
                <strong>Inspect Latest Replay</strong>
              </div>
              <span className="small-copy muted">
                {latestReplayJob
                  ? `${humanEngine(latestReplayJob.engine, true)} · ${ago(latestReplayJob.created_at)}`
                  : 'Walk step-by-step through screenshots and tap pins.'}
              </span>
            </button>

            <button type="button" className="preset-card" onClick={() => onNavigate('Dossier')}>
              <div className="row-gap">
                <IconCode size={16} />
                <strong>Export Bugs for Coding Agent</strong>
              </div>
              <span className="small-copy muted">
                Copy grounded bug briefs with verified file citations and logs.
              </span>
            </button>

            <button type="button" className="preset-card" onClick={() => onNavigate('Kanban')}>
              <div className="row-gap">
                <IconBoard size={16} />
                <strong>Review Decisions</strong>
              </div>
              <span className="small-copy muted">
                {openDecisionCardsCount > 0
                  ? `${openDecisionCardsCount} question${openDecisionCardsCount === 1 ? '' : 's'} waiting on the Kanban board.`
                  : 'Check ambiguous behaviors and test promotion status.'}
              </span>
            </button>
          </div>
        </div>
      </section>

      {/* Two-Column Open Issues + Recent Runs */}
      <div className="grid-2">
        <section className="card">
          <div className="card-header">
            <div>
              <h2>Top Open Issues</h2>
              <p className="small-copy muted">Highest-priority bugs awaiting a fix or decision</p>
            </div>
            <button type="button" className="btn btn-xs btn-ghost" onClick={() => onNavigate('Incidents')}>
              View all ({openIncidents.length}) →
            </button>
          </div>
          <div className="card-body">
            {topIssues.length === 0 ? (
              <EmptyState
                icon={<IconAlert size={22} />}
                title="No open issues"
                body="When tests uncover crashes, UI issues, or backend rule mismatches, they appear here ranked by severity."
              />
            ) : (
              <div className="list-stack">
                {topIssues.map((inc: any) => {
                  const thumb = thumbByIncidentId.get(String(inc.id)) ?? null;
                  const title = String(inc.title ?? `Issue ${String(inc.id ?? '').slice(0, 8)}`);
                  return (
                    <div key={inc.id} className="list-row" style={{flexWrap: 'wrap', alignItems: 'flex-start'}}>
                      {thumb && (
                        <button
                          type="button"
                          onClick={() => setZoomShot({url: thumb, title})}
                          style={{
                            border: '1px solid var(--border)',
                            borderRadius: '6px',
                            padding: 0,
                            overflow: 'hidden',
                            width: '44px',
                            height: '58px',
                            flexShrink: 0,
                            background: 'var(--bg-stage)',
                            cursor: 'zoom-in',
                          }}
                          title="Preview screenshot"
                        >
                          <img
                            src={thumb}
                            alt={title}
                            loading="lazy"
                            style={{width: '100%', height: '100%', objectFit: 'cover', objectPosition: 'top', display: 'block'}}
                          />
                        </button>
                      )}
                      <div className="min-w-0 stack-sm" style={{flex: '1 1 200px', gap: '4px'}}>
                        <div className="row-gap">
                          <Severity value={inc.severity} />
                          <button
                            type="button"
                            className="link-btn k-card-title"
                            style={{WebkitLineClamp: 2}}
                            onClick={() => openIncident(inc.id)}
                          >
                            {title}
                          </button>
                        </div>
                        <div className="small-copy muted row-gap">
                          <span>{humanSurface(inc.surface)}</span>
                          {inc.location && <code>{inc.location}</code>}
                          <span>×{inc.occurrence_count ?? 1}</span>
                          <span>{ago(inc.updated_at)}</span>
                        </div>
                      </div>
                      <div className="row-gap" style={{flexShrink: 0}}>
                        <CopyButton
                          label="Copy for Agent"
                          size="xs"
                          variant="secondary"
                          text={buildIncidentAgentPrompt(inc, projectName)}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </section>

        <section className="card">
          <div className="card-header">
            <div>
              <h2>Recent Runs</h2>
              <p className="small-copy muted">Latest test runs and visual replays for this project</p>
            </div>
            <button type="button" className="btn btn-xs btn-ghost" onClick={() => onNavigate('Runs')}>
              All runs →
            </button>
          </div>
          <div className="card-body">
            {recentRuns.length === 0 ? (
              <EmptyState
                icon={<IconPlay size={22} />}
                title="No test runs yet"
                body="Start a mobile exploration, API coverage check, or web check from the Runs tab."
                action={
                  <button type="button" className="btn btn-sm btn-primary" onClick={() => onNavigate('Runs')}>
                    Launch first run
                  </button>
                }
              />
            ) : (
              <div className="list-stack">
                {recentRuns.map((j: any) => {
                  const summary = String(j.result?.summary ?? '').trim();
                  const canReplay = REPLAYABLE_ENGINES.has(j.engine);
                  return (
                    <div key={j.id} className="list-row" style={{flexWrap: 'wrap'}}>
                      <div className="min-w-0 stack-sm" style={{flex: '1 1 210px', gap: '4px'}}>
                        <div className="row-gap">
                          <strong>{humanEngine(j.engine, true)}</strong>
                          <Badge value={j.status} />
                          <span className="small-copy muted">{ago(j.created_at)}</span>
                        </div>
                        <div
                          className="small-copy muted"
                          style={{
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                          title={summary || humanStatus(j.status)}
                        >
                          {summary || (j.device_id ? `Device ${j.device_id}` : humanStatus(j.status))}
                        </div>
                      </div>
                      <div className="row-gap" style={{flexShrink: 0}}>
                        {canReplay && (
                          <button
                            type="button"
                            className="btn btn-xs btn-primary"
                            onClick={() => openReplay(j.id)}
                          >
                            <IconFilm size={13} />
                            <span>Replay</span>
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn btn-xs btn-secondary"
                          onClick={() => openRun(j.id)}
                        >
                          <span>Inspect</span>
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </section>
      </div>

      <Lightbox src={zoomShot?.url ?? null} title={zoomShot?.title} onClose={() => setZoomShot(null)} />
    </div>
  );
}
