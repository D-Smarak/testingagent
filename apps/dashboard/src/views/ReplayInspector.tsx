import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {
  alignReplaySteps,
  projectTapToImagePercent,
  type AlignedDefect,
  type AlignedReplayStep,
  type MatchedShot,
  type ScreenDimensions,
  type TapMarker,
} from '../../../../packages/contracts/src/replay-align.ts';
import {buildRunAgentPrompt, buildStepAgentPrompt, downloadText} from '../agent-export.ts';
import {ago, humanEngine, humanStatus} from '../api.ts';
import {Badge, CopyButton, EmptyState, Evidence, Lightbox, Scroll, Severity} from '../components.tsx';
import {
  IconAlert,
  IconChevronLeft,
  IconChevronRight,
  IconCode,
  IconDownload,
  IconExternal,
  IconFilm,
  IconMap,
  IconPause,
  IconPhone,
  IconPlay,
  IconRefresh,
  IconTarget,
} from '../icons.tsx';
import {StatechartPanel} from './StatechartPanel.tsx';

const REPLAY_ENGINES = new Set(['mobile-explore', 'mobile-flow', 'ux-review', 'web']);
type StageView = 'screens' | 'map';
type ScreenLayout = 'split' | 'before' | 'after';
type InspectorTab = 'step' | 'checks' | 'export';

function ShotFrame({
  heading,
  route,
  shot,
  tapMarker,
  screenDims,
  uxFindings,
  onZoom,
}: {
  heading: string;
  route: string;
  shot: MatchedShot | null;
  tapMarker?: TapMarker | null;
  screenDims: ScreenDimensions | null;
  uxFindings?: any[];
  onZoom: (src: string, title: string) => void;
}) {
  const [imgDims, setImgDims] = useState<{w: number; h: number} | null>(null);

  useEffect(() => {
    setImgDims(null);
  }, [shot?.artifact?.url]);

  const pin = useMemo(() => {
    if (!tapMarker) return null;
    const dims = screenDims ?? {width: 1080, height: 2400};
    return projectTapToImagePercent(
      [tapMarker.x, tapMarker.y],
      dims,
      imgDims?.w,
      imgDims?.h,
    );
  }, [tapMarker, screenDims, imgDims]);

  const qualityBadge = shot
    ? shot.quality === 'exact-step' || shot.quality === 'exact-state'
      ? {cls: 'chip chip-ok', text: 'Exact screen'}
      : {cls: 'chip chip-warn', text: 'Route capture'}
    : null;

  return (
    <div className="device-stage-card">
      <div className="device-stage-label">
        <div className="row-gap" style={{minWidth: 0}}>
          <span>{heading}</span>
          <code className="truncate" style={{maxWidth: '180px'}} title={route}>{route || '/'}</code>
        </div>
        {qualityBadge && <span className={qualityBadge.cls}>{qualityBadge.text}</span>}
      </div>
      <div className="device-bezel">
        {shot ? (
          <div className="shot-overlay-wrap">
            <img
              src={shot.artifact.url}
              alt={`${heading} for ${route || '/'}`}
              onLoad={e => {
                const img = e.currentTarget;
                if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                  setImgDims({w: img.naturalWidth, h: img.naturalHeight});
                }
              }}
              onClick={() => onZoom(shot.artifact.url, `${heading} · ${route || '/'} · ${shot.artifact.name}`)}
            />
            {pin && tapMarker && (
              <div
                className="tap-pin"
                style={{left: `${pin.xPct}%`, top: `${pin.yPct}%`}}
                title={`${tapMarker.kind}${tapMarker.label ? `: ${tapMarker.label}` : ''} (${tapMarker.x}, ${tapMarker.y})`}
              >
                <div className="tap-pin-ring" />
                <div className="tap-pin-dot" />
                {tapMarker.label && (
                  <div
                    className="tap-pin-tag"
                    style={pin.xPct > 68 ? {left: 'auto', right: '12px'} : undefined}
                  >
                    {tapMarker.kind}: {tapMarker.label}
                  </div>
                )}
              </div>
            )}
            {Array.isArray(uxFindings) &&
              uxFindings.map((f: any, idx: number) => {
                const box = f?.box;
                if (!box || box.w == null || box.h == null) return null;
                return (
                  <div
                    key={idx}
                    className="ux-box-overlay"
                    style={{
                      left: `${Number(box.x) / 10}%`,
                      top: `${Number(box.y) / 10}%`,
                      width: `${Number(box.w) / 10}%`,
                      height: `${Number(box.h) / 10}%`,
                    }}
                    title={`${f.severity ?? 'P2'} ${f.defectClass ?? 'ux'}: ${f.observed ?? ''}`}
                  >
                    <span className="ux-box-label">
                      {f.severity ?? 'P2'} · {String(f.defectClass ?? 'ux').replace(/-/g, ' ')}
                    </span>
                  </div>
                );
              })}
          </div>
        ) : (
          <div className="no-shot-box">
            <IconPhone size={24} />
            <strong>No screenshot was captured for {route || '/'} on this step</strong>
            <span className="small-copy">TestingAgent only shows verified captures for each route or state.</span>
          </div>
        )}
      </div>
    </div>
  );
}

function DefectCard({
  defect,
  openIncident,
}: {
  defect: AlignedDefect;
  openIncident: (id: string) => void;
}) {
  const isCritical = defect.severity === 'P0' || defect.severity === 'P1';
  return (
    <div className={`alert ${isCritical ? 'alert-error' : 'alert-warn'}`} style={{justifyContent: 'space-between', flexWrap: 'wrap'}}>
      <div className="min-w-0 stack-sm" style={{flex: '1 1 200px', gap: '4px'}}>
        <div className="row-gap">
          <Severity value={defect.severity} />
          <strong>{defect.title}</strong>
          <span className="chip">{defect.scope === 'step' ? 'This step' : defect.scope === 'screen' ? 'Screen' : 'Backend / Run'}</span>
        </div>
        {defect.detail && <div className="small-copy">{defect.detail}</div>}
      </div>
      {defect.incidentId && (
        <button
          type="button"
          className="btn btn-xs btn-secondary"
          onClick={() => openIncident(defect.incidentId!)}
        >
          <span>Open Issue →</span>
        </button>
      )}
    </div>
  );
}

export function ReplayInspector({
  data,
  projectName,
  api,
  openRun,
  openIncident,
  initialJobId,
}: {
  data: any;
  projectName: string;
  api: (u: string, b?: unknown, m?: string) => Promise<any>;
  openRun: (id: string) => void;
  openIncident: (id: string) => void;
  initialJobId?: string | null;
}) {
  const activeProjectId = useMemo(
    () => (data?.projects ?? []).find((p: any) => p.name === projectName)?.id ?? null,
    [data?.projects, projectName],
  );

  const allReplayJobs = useMemo(
    () => (Array.isArray(data?.jobs) ? data.jobs : []).filter((j: any) => REPLAY_ENGINES.has(j.engine)),
    [data?.jobs],
  );

  const replayJobs = useMemo(() => {
    if (!activeProjectId) return allReplayJobs;
    const scoped = allReplayJobs.filter((j: any) => j.project_id === activeProjectId);
    return scoped.length ? scoped : allReplayJobs;
  }, [activeProjectId, allReplayJobs]);

  const [jobId, setJobId] = useState<string>(initialJobId || replayJobs[0]?.id || '');
  const [replay, setReplay] = useState<any>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const [stepIdx, setStepIdx] = useState(0);
  const [stepFilter, setStepFilter] = useState<'all' | 'issues'>('all');
  const [stageView, setStageView] = useState<StageView>('screens');
  const [screenLayout, setScreenLayout] = useState<ScreenLayout>('split');
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('step');

  const [isPlaying, setIsPlaying] = useState(false);
  const [playSpeed, setPlaySpeed] = useState<0.5 | 1 | 2>(1);
  const [zoomShot, setZoomShot] = useState<{src: string; title: string} | null>(null);

  const activeStepBtnRef = useRef<HTMLButtonElement | null>(null);
  const prevProjectRef = useRef(projectName);

  useEffect(() => {
    if (initialJobId) {
      setJobId(initialJobId);
      setIsPlaying(false);
    }
  }, [initialJobId]);

  useEffect(() => {
    if (prevProjectRef.current !== projectName) {
      prevProjectRef.current = projectName;
      if (replayJobs.length && !replayJobs.some((j: any) => j.id === jobId)) {
        setIsPlaying(false);
        setJobId(replayJobs[0].id);
      }
    }
  }, [projectName, replayJobs, jobId]);

  useEffect(() => {
    if (!jobId && replayJobs[0]?.id) {
      setJobId(replayJobs[0].id);
    }
  }, [jobId, replayJobs]);

  const load = useCallback(async () => {
    if (!jobId) return;
    setLoading(true);
    setError('');
    setIsPlaying(false);
    try {
      const res = await api('/jobs/' + encodeURIComponent(jobId) + '/replay');
      setReplay(res);
      setStepIdx(0);
    } catch (e: any) {
      setError(String(e?.message ?? 'Could not load replay trace for this run'));
      setReplay(null);
    } finally {
      setLoading(false);
    }
  }, [api, jobId]);

  useEffect(() => {
    void load();
  }, [load]);

  const alignment = useMemo(() => {
    if (!replay) return null;
    if (Array.isArray(replay.alignedSteps)) {
      const steps = replay.alignedSteps as AlignedReplayStep[];
      const runDefects: AlignedDefect[] = Array.isArray(replay.runDefects) ? replay.runDefects : [];
      const screen: ScreenDimensions | null =
        replay.screenDimensions ??
        (replay.exploreReport?.screen?.width > 0 && replay.exploreReport?.screen?.height > 0
          ? {width: Number(replay.exploreReport.screen.width), height: Number(replay.exploreReport.screen.height)}
          : null);
      const uniqueIds = new Set<string>([
        ...runDefects.map(d => d.id),
        ...steps.flatMap(s => s.defects.map(d => d.id)),
      ]);
      const stats = replay.alignmentStats ?? {
        totalSteps: steps.length,
        stepsWithBeforeShot: steps.filter(s => Boolean(s.beforeShot)).length,
        stepsWithAfterShot: steps.filter(s => Boolean(s.afterShot)).length,
        stepsWithDirectDefects: steps.filter(s => s.hasDirectDefect).length,
        stepsWithAnyDefects: steps.filter(s => s.defects.length > 0).length,
        totalUniqueDefects: uniqueIds.size,
      };
      return {steps, runDefects, screen, stats};
    }
    return alignReplaySteps({
      trace: replay.trace,
      screenshots: replay.screenshots,
      artifacts: replay.artifacts,
      exploreReport: replay.exploreReport ?? replay.report,
      assertions: replay.assertions,
      temporalInvariants: replay.temporalInvariants,
    });
  }, [replay]);

  const steps = alignment?.steps ?? [];
  const runDefects = alignment?.runDefects ?? [];
  const totalUniqueDefects = alignment?.stats?.totalUniqueDefects ?? 0;

  const clampedIdx = steps.length ? Math.min(Math.max(0, stepIdx), steps.length - 1) : 0;
  const current: AlignedReplayStep | null = steps[clampedIdx] ?? null;

  const issueIndices = useMemo(
    () => steps.filter(s => s.defects.length > 0).map(s => s.index),
    [steps],
  );

  const visibleSteps = useMemo(
    () => (stepFilter === 'issues' ? steps.filter(s => s.defects.length > 0) : steps),
    [stepFilter, steps],
  );

  const uniqueScreensCount = useMemo(() => {
    const set = new Set<string>();
    for (const s of steps) {
      if (s.fromRoute) set.add(s.fromRoute);
      if (s.toRoute) set.add(s.toRoute);
    }
    return set.size;
  }, [steps]);

  const replayStatus = replay?.status ?? replay?.job?.status ?? 'unknown';
  const replayEngine = replay?.engine ?? replay?.job?.engine ?? 'mobile-explore';
  const replaySummary = replay?.summary ?? replay?.job?.result?.summary ?? '';
  const isUxReview = replayEngine === 'ux-review';

  const yamlContent: string | null =
    replay?.yamlContent ??
    replay?.replayYaml ??
    (Array.isArray(replay?.quarantinedTests)
      ? replay.quarantinedTests.find((t: any) => t.format === 'maestro-yaml')?.content ?? null
      : null);
  const dartContent: string | null =
    replay?.dartContent ??
    replay?.replayDart ??
    (Array.isArray(replay?.quarantinedTests)
      ? replay.quarantinedTests.find((t: any) => t.format === 'flutter-dart')?.content ?? null
      : null);

  const normalizedArtifacts = useMemo(
    () => (Array.isArray(replay?.artifacts) ? replay.artifacts.map((a: any) => ({...a, status: a.status ?? 'available'})) : []),
    [replay?.artifacts],
  );

  const report = replay?.exploreReport ?? replay?.report ?? null;
  const oracles: any[] = Array.isArray(report?.oracles) ? report.oracles : [];
  const uiHealthTotals = report?.uiHealth?.totals ?? replay?.job?.result?.details?.uiHealthTotals ?? null;
  const silentApiFailures: any[] = Array.isArray(report?.silentApiFailures)
    ? report.silentApiFailures
    : Array.isArray(replay?.job?.result?.details?.silentApiFailures)
      ? replay.job.result.details.silentApiFailures
      : [];
  const missions: any[] = Array.isArray(report?.missions)
    ? report.missions
    : Array.isArray(replay?.job?.result?.details?.missions)
      ? replay.job.result.details.missions
      : [];
  const temporalInvariants: any =
    replay?.temporalInvariants ??
    report?.temporalInvariants ??
    replay?.job?.result?.details?.temporalInvariants ??
    null;
  const temporalViolations: any[] = Array.isArray(temporalInvariants?.violations)
    ? temporalInvariants.violations
    : [];
  const decisionCards: any[] = Array.isArray(replay?.decisionCards) ? replay.decisionCards : [];
  const linkedUxJobs = useMemo(
    () =>
      (Array.isArray(data?.jobs) ? data.jobs : []).filter(
        (j: any) => j.engine === 'ux-review' && Array.isArray(j.input?.sourceJobIds) && j.input.sourceJobIds.includes(jobId),
      ),
    [data?.jobs, jobId],
  );

  const jumpToNextIssue = useCallback(() => {
    if (!issueIndices.length) return;
    const next = issueIndices.find(i => i > clampedIdx) ?? issueIndices[0];
    setStepIdx(next);
  }, [clampedIdx, issueIndices]);

  // Playback timer
  useEffect(() => {
    if (!isPlaying || steps.length <= 1) return;
    if (clampedIdx >= steps.length - 1) {
      setIsPlaying(false);
      return;
    }
    const intervalMs = playSpeed === 2 ? 700 : playSpeed === 0.5 ? 2600 : 1400;
    const timer = setInterval(() => {
      setStepIdx(prev => {
        if (prev >= steps.length - 1) {
          setIsPlaying(false);
          return prev;
        }
        return prev + 1;
      });
    }, intervalMs);
    return () => clearInterval(timer);
  }, [isPlaying, playSpeed, steps.length, clampedIdx]);

  // Auto-scroll active step into view cleanly
  useEffect(() => {
    activeStepBtnRef.current?.scrollIntoView({block: 'nearest', behavior: 'smooth'});
  }, [clampedIdx, stepFilter]);

  // Keyboard shortcuts when focus is not inside form controls
  useEffect(() => {
    if (!steps.length) return;
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName?.toUpperCase() ?? '';
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) {
        return;
      }
      if (zoomShot) return;
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setIsPlaying(false);
        setStepIdx(i => Math.max(0, i - 1));
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        setIsPlaying(false);
        setStepIdx(i => Math.min(steps.length - 1, i + 1));
      } else if (e.key === ' ') {
        e.preventDefault();
        setIsPlaying(p => {
          if (!p && clampedIdx >= steps.length - 1) setStepIdx(0);
          return !p;
        });
      } else if ((e.key === 'd' || e.key === 'D') && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        setIsPlaying(false);
        jumpToNextIssue();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [steps.length, clampedIdx, jumpToNextIssue, zoomShot]);

  const sameBeforeAfter = Boolean(
    current?.beforeShot?.artifact?.id &&
      current?.afterShot?.artifact?.id &&
      current.beforeShot.artifact.id === current.afterShot.artifact.id,
  );
  const autoSingleFrame = isUxReview || sameBeforeAfter;
  const effectiveLayout: ScreenLayout =
    screenLayout === 'split' && autoSingleFrame ? 'before' : screenLayout;

  const fullRunBrief = useMemo(
    () => (replay ? buildRunAgentPrompt(replay, steps, runDefects) : ''),
    [replay, steps, runDefects],
  );

  const selectedJobMissingFromList = Boolean(jobId && !replayJobs.some((j: any) => j.id === jobId));
  const archivedJobObj = useMemo(
    () => (selectedJobMissingFromList ? allReplayJobs.find((j: any) => j.id === jobId) ?? null : null),
    [allReplayJobs, jobId, selectedJobMissingFromList],
  );

  return (
    <div className="stack">
      <div className="page-head">
        <div>
          <h1>Replays</h1>
          <p className="page-subtitle">
            Step through what TestingAgent saw and tapped — screenshots, tap pins, app map, and backend rule checks aligned in one studio.
          </p>
        </div>
        <div className="page-actions">
          <select
            aria-label="Select replay run"
            value={jobId}
            onChange={e => {
              setIsPlaying(false);
              setJobId(e.target.value);
            }}
            disabled={!replayJobs.length && !jobId}
            style={{maxWidth: '340px'}}
          >
            {selectedJobMissingFromList && (
              <option value={jobId}>
                {archivedJobObj
                  ? `${humanEngine(archivedJobObj.engine, true)} · ${humanStatus(archivedJobObj.status)} · ${ago(archivedJobObj.created_at)}`
                  : `${jobId.slice(0, 8)} · Archived run`}
              </option>
            )}
            {replayJobs.map((j: any) => (
              <option key={j.id} value={j.id}>
                {humanEngine(j.engine, true)} · {humanStatus(j.status)} · {ago(j.created_at)}
              </option>
            ))}
          </select>
          <button type="button" className="btn btn-sm btn-secondary" onClick={() => void load()} disabled={loading || !jobId}>
            <IconRefresh size={14} />
            <span>{loading ? 'Loading…' : 'Reload'}</span>
          </button>
        </div>
      </div>

      {error && (
        <div className="alert alert-error" role="alert">
          <IconAlert size={16} />
          <span>{error}</span>
        </div>
      )}

      {!jobId ? (
        <EmptyState
          icon={<IconFilm size={26} />}
          title="No replayable test runs yet"
          body="Run a Mobile Explore, Mobile Flow, Web Check, or Visual UX Review from the Runs tab to inspect step-by-step replays here."
        />
      ) : loading && !replay ? (
        <div className="card">
          <div className="card-body">
            <p className="muted">Loading step trace, screenshots, and rule checks…</p>
          </div>
        </div>
      ) : replay ? (
        <>
          {/* Summary strip */}
          <div className="card">
            <div className="card-body stack-sm">
              <div className="row-between">
                <div className="row-gap">
                  <Badge value={String(replayStatus)} />
                  <span className="chip">{humanEngine(replayEngine)}</span>
                  <span className="chip">{steps.length} step{steps.length === 1 ? '' : 's'}</span>
                  <span className="chip">{uniqueScreensCount} screen{uniqueScreensCount === 1 ? '' : 's'}</span>
                  <span className={`chip ${totalUniqueDefects > 0 ? 'chip-bad' : 'chip-ok'}`}>
                    {totalUniqueDefects} issue{totalUniqueDefects === 1 ? '' : 's'}
                  </span>
                  {decisionCards.length > 0 && (
                    <span className="chip chip-warn">
                      {decisionCards.length} decision{decisionCards.length === 1 ? '' : 's'}
                    </span>
                  )}
                </div>
                <div className="row-gap">
                  <CopyButton
                    label="Copy Run for Agent"
                    size="sm"
                    variant="primary"
                    text={fullRunBrief}
                  />
                  <button type="button" className="btn btn-sm btn-secondary" onClick={() => openRun(jobId)}>
                    <IconExternal size={14} />
                    <span>Full Run Drawer</span>
                  </button>
                </div>
              </div>
              {replaySummary && <p className="small-copy">{replaySummary}</p>}
            </div>
          </div>

          {steps.length > 0 ? (
            <>
              {/* Playback & Scrubber Bar */}
              <div className="replay-controls">
                <div className="row-between">
                  <div className="row-gap">
                    <button
                      type="button"
                      className={`btn btn-sm ${isPlaying ? 'btn-primary' : 'btn-secondary'}`}
                      disabled={steps.length <= 1}
                      onClick={() => {
                        setIsPlaying(p => {
                          if (!p && clampedIdx >= steps.length - 1) setStepIdx(0);
                          return !p;
                        });
                      }}
                    >
                      {isPlaying ? <IconPause size={14} /> : <IconPlay size={14} />}
                      <span>{isPlaying ? 'Pause' : 'Play'}</span>
                    </button>
                    <select
                      aria-label="Playback speed"
                      value={playSpeed}
                      onChange={e => setPlaySpeed(Number(e.target.value) as 0.5 | 1 | 2)}
                      style={{padding: '4px 8px', fontSize: '12.5px'}}
                    >
                      <option value={0.5}>0.5x</option>
                      <option value={1}>1x</option>
                      <option value={2}>2x</option>
                    </select>
                    <button
                      type="button"
                      className="btn btn-sm btn-secondary"
                      disabled={clampedIdx <= 0}
                      onClick={() => {
                        setIsPlaying(false);
                        setStepIdx(0);
                      }}
                      title="First step"
                    >
                      First
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-secondary"
                      disabled={clampedIdx <= 0}
                      onClick={() => {
                        setIsPlaying(false);
                        setStepIdx(i => Math.max(0, i - 1));
                      }}
                      title="Previous step (Left arrow)"
                    >
                      <IconChevronLeft size={14} />
                      <span>Prev</span>
                    </button>
                    <strong className="tabular" style={{padding: '0 6px'}}>
                      Step {clampedIdx + 1} / {steps.length}
                    </strong>
                    <button
                      type="button"
                      className="btn btn-sm btn-secondary"
                      disabled={clampedIdx >= steps.length - 1}
                      onClick={() => {
                        setIsPlaying(false);
                        setStepIdx(i => Math.min(steps.length - 1, i + 1));
                      }}
                      title="Next step (Right arrow)"
                    >
                      <span>Next</span>
                      <IconChevronRight size={14} />
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-secondary"
                      disabled={clampedIdx >= steps.length - 1}
                      onClick={() => {
                        setIsPlaying(false);
                        setStepIdx(steps.length - 1);
                      }}
                      title="Last step"
                    >
                      Last
                    </button>
                  </div>

                  <div className="row-gap">
                    {issueIndices.length > 0 && (
                      <button
                        type="button"
                        className="btn btn-sm btn-danger-soft"
                        onClick={() => {
                          setIsPlaying(false);
                          jumpToNextIssue();
                        }}
                        title="Jump to next issue (key: d)"
                      >
                        <IconAlert size={14} />
                        <span>Next Issue ({issueIndices.length})</span>
                      </button>
                    )}
                    <span className="small-copy muted hide-sm">
                      <span className="kbd-hint">←</span> <span className="kbd-hint">→</span> step ·{' '}
                      <span className="kbd-hint">Space</span> play · <span className="kbd-hint">d</span> next issue
                    </span>
                  </div>
                </div>
                <input
                  type="range"
                  className="scrubber-range"
                  min={0}
                  max={Math.max(0, steps.length - 1)}
                  value={clampedIdx}
                  onChange={e => {
                    setIsPlaying(false);
                    setStepIdx(Number(e.target.value));
                  }}
                  aria-label="Replay step timeline scrubber"
                />
              </div>

              {/* 3-Column Synchronized Studio */}
              <div className="replay-3col">
                {/* Left: Step List */}
                <aside className="replay-steps-pane" aria-label="Replay steps">
                  <div className="replay-steps-head">
                    <div className="row-gap" style={{gap: '4px'}}>
                      <button
                        type="button"
                        className={`btn btn-xs ${stepFilter === 'all' ? 'btn-primary' : 'btn-secondary'}`}
                        onClick={() => setStepFilter('all')}
                      >
                        All steps ({steps.length})
                      </button>
                      <button
                        type="button"
                        className={`btn btn-xs ${stepFilter === 'issues' ? 'btn-primary' : 'btn-secondary'}`}
                        onClick={() => setStepFilter('issues')}
                      >
                        Issues only ({issueIndices.length})
                      </button>
                    </div>
                  </div>
                  <div className="replay-steps-list">
                    {visibleSteps.length === 0 ? (
                      <div className="card-subtle" style={{margin: '4px'}}>
                        <p className="small-copy muted">No step-level issues recorded on individual steps.</p>
                      </div>
                    ) : (
                      visibleSteps.map(s => {
                        const isActive = s.index === clampedIdx;
                        const hasIssue = s.defects.length > 0;
                        return (
                          <button
                            key={s.index}
                            ref={isActive ? activeStepBtnRef : null}
                            type="button"
                            className={`step-row ${isActive ? 'active' : ''} ${hasIssue ? 'has-issue' : ''}`}
                            onClick={() => {
                              setIsPlaying(false);
                              setStepIdx(s.index);
                            }}
                          >
                            <div className="row-between" style={{width: '100%'}}>
                              <span className="small-copy tabular" style={{fontWeight: 700}}>
                                #{s.stepNumber}
                              </span>
                              <div className="row-gap" style={{gap: '4px'}}>
                                {s.cacheHit && (
                                  <span className="badge badge-passed" style={{fontSize: '10px', padding: '1px 5px'}}>
                                    CACHE
                                  </span>
                                )}
                                {s.healed && (
                                  <span className="badge badge-running" style={{fontSize: '10px', padding: '1px 5px'}}>
                                    HEALED
                                  </span>
                                )}
                                {hasIssue && (
                                  <span className="badge badge-failed" style={{fontSize: '10px', padding: '1px 6px'}}>
                                    {s.defects.length} issue{s.defects.length === 1 ? '' : 's'}
                                  </span>
                                )}
                              </div>
                            </div>
                            <span className="step-title">{s.plainTitle}</span>
                            <span className="step-route">{s.toRoute || s.fromRoute}</span>
                          </button>
                        );
                      })
                    )}
                  </div>
                </aside>

                {/* Center: Screens & App Map Stage */}
                <div className="replay-stage-pane">
                  <div className="stage-toolbar">
                    <div className="row-gap">
                      <button
                        type="button"
                        className={`btn btn-xs ${stageView === 'screens' ? 'btn-primary' : 'btn-secondary'}`}
                        onClick={() => setStageView('screens')}
                      >
                        <IconPhone size={13} />
                        <span>Screens</span>
                      </button>
                      <button
                        type="button"
                        className={`btn btn-xs ${stageView === 'map' ? 'btn-primary' : 'btn-secondary'}`}
                        onClick={() => setStageView('map')}
                      >
                        <IconMap size={13} />
                        <span>App Map (Statechart)</span>
                      </button>
                    </div>

                    {stageView === 'screens' ? (
                      <div className="row-gap">
                        {!autoSingleFrame && (
                          <button
                            type="button"
                            className={`btn btn-xs ${screenLayout === 'split' ? 'btn-primary' : 'btn-secondary'}`}
                            onClick={() => setScreenLayout('split')}
                          >
                            Split (Before → After)
                          </button>
                        )}
                        <button
                          type="button"
                          className={`btn btn-xs ${effectiveLayout === 'before' ? 'btn-primary' : 'btn-secondary'}`}
                          onClick={() => setScreenLayout('before')}
                        >
                          <IconTarget size={13} />
                          <span>{isUxReview ? 'Annotated Screen' : 'Before + Tap'}</span>
                        </button>
                        {!isUxReview && (
                          <button
                            type="button"
                            className={`btn btn-xs ${effectiveLayout === 'after' ? 'btn-primary' : 'btn-secondary'}`}
                            onClick={() => setScreenLayout('after')}
                          >
                            After
                          </button>
                        )}
                      </div>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-xs btn-secondary"
                        onClick={() => setStageView('screens')}
                      >
                        <IconPhone size={13} />
                        <span>View Screens for Step #{current?.stepNumber ?? clampedIdx + 1}</span>
                      </button>
                    )}
                  </div>

                  {stageView === 'screens' && current ? (
                    <div className={`screen-compare ${effectiveLayout === 'split' ? '' : 'single'}`}>
                      {(effectiveLayout === 'split' || effectiveLayout === 'before') && (
                        <ShotFrame
                          heading={
                            isUxReview
                              ? 'Reviewed Screen'
                              : sameBeforeAfter
                                ? 'Screen Capture (No Visual Change)'
                                : 'Before (Action Screen)'
                          }
                          route={current.fromRoute}
                          shot={current.beforeShot ?? (isUxReview ? current.afterShot : null)}
                          tapMarker={current.tapMarker}
                          screenDims={alignment?.screen ?? null}
                          uxFindings={isUxReview ? current.raw?.uxFindings : undefined}
                          onZoom={(src, title) => setZoomShot({src, title})}
                        />
                      )}
                      {(effectiveLayout === 'split' || effectiveLayout === 'after') && !isUxReview && (
                        <ShotFrame
                          heading="After (Result Screen)"
                          route={current.toRoute}
                          shot={current.afterShot}
                          screenDims={alignment?.screen ?? null}
                          onZoom={(src, title) => setZoomShot({src, title})}
                        />
                      )}
                    </div>
                  ) : (
                    <div className="card-body">
                      <StatechartPanel
                        replay={replay}
                        activeRoute={current?.toRoute || current?.fromRoute}
                        activeStateId={current?.toState || current?.fromState}
                        onJumpStep={idx => {
                          setIsPlaying(false);
                          setStepIdx(Math.min(Math.max(0, idx), Math.max(0, steps.length - 1)));
                        }}
                        onDownload={text => downloadText(text, `statechart-${jobId.slice(0, 8)}.mmd`, 'text/plain;charset=utf-8')}
                      />
                    </div>
                  )}
                </div>

                {/* Right: Step / Checks / Export Inspector */}
                <aside className="replay-inspector-pane">
                  <div className="tab-bar" role="tablist" aria-label="Replay step inspector">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={inspectorTab === 'step'}
                      className={`tab-btn ${inspectorTab === 'step' ? 'active' : ''}`}
                      onClick={() => setInspectorTab('step')}
                    >
                      Step
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={inspectorTab === 'checks'}
                      className={`tab-btn ${inspectorTab === 'checks' ? 'active' : ''}`}
                      onClick={() => setInspectorTab('checks')}
                    >
                      Checks ({oracles.length + silentApiFailures.length + temporalViolations.length + missions.length + decisionCards.length})
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={inspectorTab === 'export'}
                      className={`tab-btn ${inspectorTab === 'export' ? 'active' : ''}`}
                      onClick={() => setInspectorTab('export')}
                    >
                      Export
                    </button>
                  </div>

                  <div className="card-body stack">
                    {inspectorTab === 'step' && current && (
                      <>
                        <div className="row-between">
                          <div className="row-gap">
                            <strong>Step #{current.stepNumber}</strong>
                            <span className="chip">{current.source}</span>
                            {current.at && (
                              <span className="small-copy muted">{new Date(current.at).toLocaleTimeString()}</span>
                            )}
                          </div>
                          <CopyButton
                            label="Copy Step for Agent"
                            size="xs"
                            variant="secondary"
                            text={buildStepAgentPrompt(current, replay)}
                          />
                        </div>

                        <p style={{fontWeight: 550, color: 'var(--ink)'}}>{current.plainSummary}</p>

                        <div className="row-gap">
                          <code>{current.fromRoute || '/'}</code>
                          <span className="muted">→</span>
                          <code>{current.toRoute || '/'}</code>
                          {!current.routeChanged && <span className="small-copy muted">(same screen)</span>}
                        </div>

                        {/* Step & Screen Defects */}
                        {current.defects.length > 0 && (
                          <div className="stack-sm">
                            <div className="eyebrow">Issues on this step / screen ({current.defects.length})</div>
                            {current.defects.map(d => (
                              <DefectCard key={d.id} defect={d} openIncident={openIncident} />
                            ))}
                          </div>
                        )}

                        {/* UX Review extra rationale if available */}
                        {Array.isArray(current.raw?.uxFindings) && current.raw.uxFindings.length > 0 && (
                          <div className="stack-sm">
                            <div className="eyebrow">Visual UX Details</div>
                            {current.raw.uxFindings.map((f: any, idx: number) => (
                              <div key={idx} className="card-subtle stack-sm" style={{gap: '4px'}}>
                                <div className="row-gap">
                                  <Severity value={f.severity ?? 'P2'} />
                                  <strong>{String(f.defectClass ?? 'ux').replace(/-/g, ' ')}</strong>
                                  {f.confidence && <span className="chip">{f.confidence} confidence</span>}
                                </div>
                                {f.observed && <div className="small-copy">{f.observed}</div>}
                                {f.whyBroken && (
                                  <div className="small-copy muted">
                                    <strong>Why it matters:</strong> {f.whyBroken}
                                  </div>
                                )}
                              </div>
                            ))}
                          </div>
                        )}

                        {/* Key-value summary chips */}
                        <div className="row-gap">
                          <span className={`chip ${current.changed ? 'chip-ok' : ''}`}>
                            {current.changed ? 'Screen changed' : 'No visible change'}
                          </span>
                          {current.keyboardShown !== undefined && (
                            <span className={`chip ${current.keyboardShown ? 'chip-info' : ''}`}>
                              {current.keyboardShown ? 'Keyboard Open' : 'Keyboard Hidden'}
                            </span>
                          )}
                          <span className={`chip ${current.foregroundLost ? 'chip-bad' : 'chip-ok'}`}>
                            {current.foregroundLost ? 'Left App' : 'App in Foreground'}
                          </span>
                          {current.apiRequestsDelta != null && (
                            <span className="chip">
                              {current.apiRequestsDelta} API call{current.apiRequestsDelta === 1 ? '' : 's'} triggered
                            </span>
                          )}
                          {current.cacheHit && <span className="chip chip-ok">Cache Hit</span>}
                          {current.healed && <span className="chip chip-info">Selector Healed</span>}
                          {current.inputAccepted !== undefined && (
                            <span className={`chip ${current.inputAccepted ? 'chip-ok' : 'chip-warn'}`}>
                              {current.inputAccepted ? 'Input accepted' : 'Input ignored'}
                            </span>
                          )}
                        </div>

                        {current.reason && (
                          <div className="card-subtle">
                            <div className="eyebrow" style={{marginBottom: '4px'}}>Why this action ran</div>
                            <p className="small-copy">{current.reason}</p>
                          </div>
                        )}

                        {/* Run-level & backend defects always visible */}
                        {runDefects.length > 0 && (
                          <details open={current.defects.length === 0 || runDefects.length <= 4}>
                            <summary style={{cursor: 'pointer', fontWeight: 650, fontSize: '13px'}}>
                              Run-Level &amp; Backend Issues ({runDefects.length})
                            </summary>
                            <div className="stack-sm" style={{marginTop: '8px'}}>
                              {runDefects.map(d => (
                                <DefectCard key={d.id} defect={d} openIncident={openIncident} />
                              ))}
                            </div>
                          </details>
                        )}

                        {(current.fromState || current.toState || current.tapMarker || current.durationMs != null) && (
                          <details>
                            <summary className="small-copy muted" style={{cursor: 'pointer'}}>
                              Technical trace metadata
                            </summary>
                            <div className="card-subtle stack-sm" style={{marginTop: '8px', gap: '4px'}}>
                              {current.durationMs != null && (
                                <div className="small-copy">Step duration: {current.durationMs} ms</div>
                              )}
                              {current.inputVia && (
                                <div className="small-copy">Input method: <code>{current.inputVia}</code></div>
                              )}
                              {current.tapMarker && (
                                <div className="small-copy">
                                  Tap coordinates: <code>({current.tapMarker.x}, {current.tapMarker.y})</code>
                                </div>
                              )}
                              {current.fromState && (
                                <div className="small-copy">From state: <code>{current.fromState}</code></div>
                              )}
                              {current.toState && (
                                <div className="small-copy">To state: <code>{current.toState}</code></div>
                              )}
                            </div>
                          </details>
                        )}
                      </>
                    )}

                    {inspectorTab === 'checks' && (
                      <div className="stack">
                        {/* Backend / Business Rule Oracles */}
                        <div>
                          <div className="eyebrow">Business Rule Oracles ({oracles.length})</div>
                          {oracles.length > 0 ? (
                            <div className="stack-sm">
                              {oracles.map((o: any, idx: number) => {
                                const cases: any[] = Array.isArray(o.detail?.cases) ? o.detail.cases : [];
                                return (
                                  <div key={o.id ?? idx} className="card-subtle stack-sm">
                                    <div className="row-between">
                                      <div className="row-gap">
                                        <Badge value={String(o.status ?? 'unknown')} />
                                        <strong>{o.id ?? `Oracle ${idx + 1}`}</strong>
                                      </div>
                                      {o.kind && <span className="chip">{o.kind}</span>}
                                    </div>
                                    {o.summary && <p className="small-copy">{o.summary}</p>}
                                    {cases.length > 0 && (
                                      <Scroll>
                                        <table className="data-table">
                                          <thead>
                                            <tr>
                                              <th>Case</th>
                                              <th>Result</th>
                                              <th>Expected</th>
                                              <th>Observed</th>
                                            </tr>
                                          </thead>
                                          <tbody>
                                            {cases.map((c: any, ci: number) => {
                                              const caseStatus = c.status ?? (c.pass === true ? 'passed' : c.pass === false ? 'failed' : 'blocked');
                                              const expectedVal = c.expectedVat ?? c.expected ?? '—';
                                              const observedVal = c.observedVat ?? c.observed ?? c.reason ?? '—';
                                              return (
                                                <tr key={ci}>
                                                  <td><strong>{c.label ?? `Case ${ci + 1}`}</strong></td>
                                                  <td><Badge value={String(caseStatus)} /></td>
                                                  <td className="mono">{String(expectedVal)}</td>
                                                  <td className="mono">{String(observedVal)}</td>
                                                </tr>
                                              );
                                            })}
                                          </tbody>
                                        </table>
                                      </Scroll>
                                    )}
                                  </div>
                                );
                              })}
                            </div>
                          ) : (
                            <p className="small-copy muted">No business-rule oracle checks were attached to this run.</p>
                          )}
                        </div>

                        {/* In-App UI Health */}
                        <div>
                          <div className="eyebrow">In-App UI Health</div>
                          {uiHealthTotals ? (
                            <div className="row-gap">
                              <span className={`chip ${uiHealthTotals.rawErrorTexts > 0 ? 'chip-bad' : 'chip-ok'}`}>
                                Raw Errors: {uiHealthTotals.rawErrorTexts ?? 0}
                              </span>
                              <span className={`chip ${uiHealthTotals.stuckLoaders > 0 ? 'chip-bad' : 'chip-ok'}`}>
                                Stuck Loaders: {uiHealthTotals.stuckLoaders ?? 0}
                              </span>
                              <span className={`chip ${uiHealthTotals.brokenImages > 0 ? 'chip-bad' : 'chip-ok'}`}>
                                Broken Images: {uiHealthTotals.brokenImages ?? 0}
                              </span>
                              <span className={`chip ${uiHealthTotals.clippedTexts > 0 ? 'chip-warn' : 'chip-ok'}`}>
                                Clipped Text: {uiHealthTotals.clippedTexts ?? 0}
                              </span>
                              <span className="chip">
                                Ellipsized: {uiHealthTotals.ellipsizedTexts ?? 0}
                              </span>
                            </div>
                          ) : (
                            <p className="small-copy muted">No in-app UI health telemetry recorded for this run.</p>
                          )}
                        </div>

                        {/* Chained Vision UX Reviews */}
                        {linkedUxJobs.length > 0 && (
                          <div>
                            <div className="eyebrow">Chained Visual UX Reviews</div>
                            <div className="row-gap">
                              {linkedUxJobs.map((ux: any) => (
                                <button
                                  key={ux.id}
                                  type="button"
                                  className="btn btn-xs btn-secondary"
                                  onClick={() => openRun(ux.id)}
                                >
                                  {humanEngine(ux.engine, true)} · {humanStatus(ux.status)} ({ux.id.slice(0, 8)})
                                </button>
                              ))}
                            </div>
                          </div>
                        )}

                        {/* Silent API Failures */}
                        {silentApiFailures.length > 0 && (
                          <div>
                            <div className="eyebrow">Silent API Failures ({silentApiFailures.length})</div>
                            <Scroll>
                              <table className="data-table">
                                <thead>
                                  <tr>
                                    <th>Screen</th>
                                    <th>Control</th>
                                    <th>Request</th>
                                    <th>HTTP</th>
                                    <th>Step</th>
                                  </tr>
                                </thead>
                                <tbody>
                                  {silentApiFailures.map((sf: any, idx: number) => (
                                    <tr key={idx}>
                                      <td><code>{sf.route}</code></td>
                                      <td>{sf.actionLabel || '—'}</td>
                                      <td><code>{sf.method} {sf.path}</code></td>
                                      <td><Badge value="failed" label={`HTTP ${sf.status}`} /></td>
                                      <td>
                                        {typeof sf.stepIndex === 'number' ? (
                                          <button
                                            type="button"
                                            className="btn btn-xs btn-secondary"
                                            onClick={() => {
                                              setIsPlaying(false);
                                              setStepIdx(Math.max(0, sf.stepIndex));
                                            }}
                                          >
                                            #{sf.stepIndex + 1}
                                          </button>
                                        ) : '—'}
                                      </td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            </Scroll>
                          </div>
                        )}

                        {/* Temporal Invariants */}
                        {temporalInvariants && (
                          <div>
                            <div className="eyebrow">Temporal Invariants</div>
                            <div className="row-gap" style={{marginBottom: '8px'}}>
                              <span className="chip">{temporalInvariants.checkedProperties ?? 0} checked</span>
                              <span className={`chip ${temporalViolations.length > 0 ? 'chip-bad' : 'chip-ok'}`}>
                                {temporalViolations.length} violation{temporalViolations.length === 1 ? '' : 's'}
                              </span>
                            </div>
                            {temporalViolations.length > 0 && (
                              <Scroll>
                                <table className="data-table">
                                  <thead>
                                    <tr>
                                      <th>Property</th>
                                      <th>Screen</th>
                                      <th>Step</th>
                                      <th>Detail</th>
                                    </tr>
                                  </thead>
                                  <tbody>
                                    {temporalViolations.map((v: any, idx: number) => (
                                      <tr key={idx}>
                                        <td>
                                          <Badge value="failed" label={v.propertyId} />
                                        </td>
                                        <td><code>{v.route ?? '—'}</code></td>
                                        <td>
                                          <button
                                            type="button"
                                            className="btn btn-xs btn-secondary"
                                            onClick={() => {
                                              setIsPlaying(false);
                                              setStepIdx(Math.max(0, Number(v.violatingStepIndex ?? 0)));
                                            }}
                                          >
                                            Step #{Number(v.violatingStepIndex ?? 0) + 1}
                                          </button>
                                        </td>
                                        <td>{v.evidence || v.formula || '—'}</td>
                                      </tr>
                                    ))}
                                  </tbody>
                                </table>
                              </Scroll>
                            )}
                          </div>
                        )}

                        {/* Check-and-Balance Missions */}
                        <div>
                          <div className="eyebrow">Check-and-Balance Missions ({missions.length})</div>
                          {missions.length > 0 ? (
                            <Scroll>
                              <table className="data-table">
                                <thead>
                                  <tr>
                                    <th>Mission</th>
                                    <th>Status</th>
                                    <th>Final Screen</th>
                                    <th>UI ↔ Backend Check</th>
                                    <th>Persistence</th>
                                  </tr>
                                </thead>
                                <tbody>
                                  {missions.map((m: any, idx: number) => (
                                    <tr key={m.id ?? idx}>
                                      <td>
                                        <strong>{m.name}</strong>
                                        <div className="small-copy muted">
                                          {m.stepsExecuted ?? 0} steps{m.role ? ` · ${m.role}` : ''}
                                        </div>
                                      </td>
                                      <td><Badge value={String(m.status)} /></td>
                                      <td><code>{m.finalRoute ?? '—'}</code></td>
                                      <td>
                                        {Array.isArray(m.reconcileResults) && m.reconcileResults.length > 0 ? (
                                          <div className="stack-sm" style={{gap: '4px'}}>
                                            {m.reconcileResults.map((r: any, ri: number) => (
                                              <div key={ri} className="small-copy">
                                                <Badge value={String(r.status)} /> {r.title}: UI{' '}
                                                <code>{String(r.uiValue ?? '—')}</code> vs API{' '}
                                                <code>{String(r.apiValue ?? '—')}</code>
                                              </div>
                                            ))}
                                          </div>
                                        ) : (
                                          <span className="muted">No API rules</span>
                                        )}
                                      </td>
                                      <td>
                                        {m.persistenceResult?.mode && m.persistenceResult.mode !== 'none' ? (
                                          <div className="row-gap">
                                            <Badge value={String(m.persistenceResult.status)} />
                                            <span className="small-copy">{m.persistenceResult.mode}</span>
                                          </div>
                                        ) : (
                                          <span className="muted">—</span>
                                        )}
                                      </td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            </Scroll>
                          ) : (
                            <p className="small-copy muted">No check-and-balance missions ran in this session.</p>
                          )}
                        </div>

                        {/* Decision Cards */}
                        <div>
                          <div className="eyebrow">Decision Cards ({decisionCards.length})</div>
                          {decisionCards.length > 0 ? (
                            <div className="stack-sm">
                              {decisionCards.map((c: any, idx: number) => (
                                <div key={c.id ?? idx} className="k-card k-card-decision">
                                  <div className="row-between">
                                    <Badge value={String(c.status ?? 'needs_decision')} label="Decision Card" />
                                    {(c.route ?? c.screen?.route) && (
                                      <code>{c.route ?? c.screen?.route}</code>
                                    )}
                                  </div>
                                  <div className="k-card-title">{c.title}</div>
                                  {c.summary && <p className="small-copy">{c.summary}</p>}
                                  {(c.brd_citation ?? c.brdCitation) && (
                                    <div className="small-copy muted">
                                      <strong>Rule reference:</strong> {c.brd_citation ?? c.brdCitation}
                                    </div>
                                  )}
                                </div>
                              ))}
                            </div>
                          ) : (
                            <p className="small-copy muted">No decision cards were emitted during this run.</p>
                          )}
                        </div>
                      </div>
                    )}

                    {inspectorTab === 'export' && (
                      <div className="stack">
                        <div className="card-subtle stack-sm">
                          <div className="row-between">
                            <div className="row-gap">
                              <IconCode size={15} />
                              <strong>Coding-Agent Run Brief</strong>
                            </div>
                            <CopyButton
                              label="Copy Full Run for Agent"
                              size="xs"
                              variant="primary"
                              text={fullRunBrief}
                            />
                          </div>
                          <pre style={{maxHeight: '190px'}}>{fullRunBrief}</pre>
                        </div>

                        <div className="card-subtle stack-sm">
                          <div className="row-between">
                            <strong>Maestro YAML</strong>
                            {yamlContent && (
                              <div className="row-gap">
                                <CopyButton label="Copy YAML" size="xs" variant="secondary" text={yamlContent} />
                                <button
                                  type="button"
                                  className="btn btn-xs btn-primary"
                                  onClick={() => downloadText(yamlContent, `replay-${jobId.slice(0, 8)}.yaml`, 'text/yaml;charset=utf-8')}
                                >
                                  <IconDownload size={13} />
                                  <span>.yaml</span>
                                </button>
                              </div>
                            )}
                          </div>
                          {yamlContent ? (
                            <pre style={{maxHeight: '200px'}}>{yamlContent}</pre>
                          ) : (
                            <p className="small-copy muted">No quarantined Maestro YAML was exported for this run.</p>
                          )}
                        </div>

                        <div className="card-subtle stack-sm">
                          <div className="row-between">
                            <strong>Flutter integration_test Dart</strong>
                            {dartContent && (
                              <div className="row-gap">
                                <CopyButton label="Copy Dart" size="xs" variant="secondary" text={dartContent} />
                                <button
                                  type="button"
                                  className="btn btn-xs btn-primary"
                                  onClick={() => downloadText(dartContent, `replay_${jobId.slice(0, 8)}_test.dart`)}
                                >
                                  <IconDownload size={13} />
                                  <span>.dart</span>
                                </button>
                              </div>
                            )}
                          </div>
                          {dartContent ? (
                            <pre style={{maxHeight: '200px'}}>{dartContent}</pre>
                          ) : (
                            <p className="small-copy muted">No Flutter integration_test Dart code was exported for this run.</p>
                          )}
                        </div>

                        <div>
                          <div className="eyebrow">Evidence Files ({normalizedArtifacts.length})</div>
                          <Evidence artifacts={normalizedArtifacts} />
                        </div>
                      </div>
                    )}
                  </div>
                </aside>
              </div>
            </>
          ) : (
            <div className="stack">
              {runDefects.length > 0 && (
                <div className="card">
                  <div className="card-header">
                    <h2>Run-Level &amp; Backend Issues ({runDefects.length})</h2>
                  </div>
                  <div className="card-body stack-sm">
                    {runDefects.map(d => (
                      <DefectCard key={d.id} defect={d} openIncident={openIncident} />
                    ))}
                  </div>
                </div>
              )}
              <EmptyState
                icon={<IconFilm size={24} />}
                title="No step-by-step UI trace recorded"
                body="This run completed without individual UI steps. Inspect its evidence files or copy the run brief for a coding agent."
                action={<CopyButton label="Copy Run for Agent" variant="primary" text={fullRunBrief} />}
              />
              <div className="card">
                <div className="card-header">
                  <h2>Evidence Files ({normalizedArtifacts.length})</h2>
                </div>
                <div className="card-body">
                  <Evidence artifacts={normalizedArtifacts} />
                </div>
              </div>
            </div>
          )}
        </>
      ) : null}

      <Lightbox src={zoomShot?.src ?? null} title={zoomShot?.title} onClose={() => setZoomShot(null)} />
    </div>
  );
}
