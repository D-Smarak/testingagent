import React, {useCallback, useEffect, useMemo, useState} from 'react';
import {ago} from '../api.ts';
import {Badge, Evidence} from '../components.tsx';
import {StatechartPanel} from './StatechartPanel.tsx';

type CodeTab = 'statechart' | 'yaml' | 'dart' | 'health' | 'cards' | 'artifacts';

function slugify(raw?: string) {
  return String(raw ?? '')
    .replace(/^\/+/, '')
    .replace(/[^a-z0-9]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();
}

function describeAction(action: any): string {
  if (!action) return '—';
  if (typeof action === 'string') return action;
  const kind = action.kind ?? 'action';
  if (kind === 'tap' || kind === 'double-tap') {
    const target = action.label || action.actionId || (action.center ? `@(${action.center.join(',')})` : '');
    return `${kind} "${target}"`;
  }
  if (kind === 'type') {
    const val = action.redactedText ?? (action.isSecret ? '***' : action.text ?? '');
    return `type "${val}" into "${action.label || action.actionId || 'field'}"`;
  }
  if (kind === 'scroll') return `scroll ${action.direction ?? 'DOWN'}`;
  if (kind === 'back') return action.count && action.count > 1 ? `back ×${action.count}` : 'press back';
  if (kind === 'hide-keyboard') return 'hide keyboard';
  if (kind === 'open-link') return `open link ${action.url ?? ''}`;
  if (kind === 'relaunch') return 'relaunch app';
  return `${kind}${action.label ? ' ' + action.label : ''}`;
}

function findStepScreenshot(
  step: any,
  stepIdx: number,
  totalSteps: number,
  replay: any,
): {artifact: {id: string; name: string; url: string}; exact: boolean} | null {
  const rawArtifacts: any[] = Array.isArray(replay?.artifacts) ? replay.artifacts : [];
  const rawScreenshots: any[] = Array.isArray(replay?.screenshots) ? replay.screenshots : [];

  const images: {id: string; name: string; url: string}[] = [];
  const seen = new Set<string>();
  for (const s of rawScreenshots) {
    if (!s?.id || seen.has(s.id)) continue;
    seen.add(s.id);
    images.push({id: s.id, name: String(s.name ?? s.id), url: s.url || '/api/v1/artifacts/' + s.id});
  }
  for (const a of rawArtifacts) {
    if (!a?.id || seen.has(a.id)) continue;
    const isImage = a.mime?.startsWith('image/') || /\.(png|jpe?g|webp)$/i.test(String(a.name ?? ''));
    const available = !a.status || a.status === 'available';
    if (!isImage || !available) continue;
    seen.add(a.id);
    images.push({id: a.id, name: String(a.name ?? a.id), url: a.url || '/api/v1/artifacts/' + a.id});
  }
  if (!images.length) return null;

  if (step?.screenshotId) {
    const byId = images.find(a => a.id === step.screenshotId);
    if (byId) return {artifact: byId, exact: true};
  }
  if (step?.screenshotRef) {
    const byRef = images.find(a => a.name === step.screenshotRef);
    if (byRef) return {artifact: byRef, exact: true};
  }

  // Look up state/route screenshotRef from exploration report graph or visitedRoutes
  const report = replay?.report ?? replay?.exploreReport;
  const candidateRefs: string[] = [];
  if (report) {
    const nodes: any[] = Array.isArray(report.graph?.nodes)
      ? report.graph.nodes
      : Array.isArray(report.nodes)
        ? report.nodes
        : [];
    for (const n of nodes) {
      if (!n?.screenshotRef) continue;
      if (n.stateId && (n.stateId === step?.toState || n.stateId === step?.fromState)) {
        candidateRefs.unshift(n.screenshotRef);
      } else if (n.route && (n.route === step?.toRoute || n.route === step?.fromRoute)) {
        candidateRefs.push(n.screenshotRef);
      }
    }
    const visited = report.visitedRoutes;
    if (Array.isArray(visited)) {
      for (const v of visited) {
        if (v?.screenshotRef && (v.route === step?.toRoute || v.stateId === step?.toState)) {
          candidateRefs.push(v.screenshotRef);
        }
      }
    } else if (visited && typeof visited === 'object') {
      const hit = visited[step?.toRoute] ?? visited[step?.fromRoute];
      if (hit?.screenshotRef) candidateRefs.unshift(hit.screenshotRef);
    }
  }

  for (const ref of candidateRefs) {
    const hit = images.find(a => a.name === ref);
    if (hit) return {artifact: hit, exact: true};
  }

  const toSlug = slugify(step?.toRoute);
  if (toSlug.length >= 2) {
    const bySlug = images.find(a => a.name.toLowerCase().includes(toSlug));
    if (bySlug) return {artifact: bySlug, exact: true};
  }
  const fromSlug = slugify(step?.fromRoute);
  if (fromSlug.length >= 2) {
    const bySlug = images.find(a => a.name.toLowerCase().includes(fromSlug));
    if (bySlug) return {artifact: bySlug, exact: false};
  }

  const fallbackIdx = Math.min(images.length - 1, Math.floor((stepIdx / Math.max(1, totalSteps)) * images.length));
  return {artifact: images[fallbackIdx], exact: false};
}

async function copySnippet(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // ignore
  }
  return false;
}

function downloadSnippet(content: string, filename: string, mime = 'text/plain;charset=utf-8') {
  const blob = new Blob([content], {type: mime});
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export function ReplayInspector({
  data,
  api,
  open,
  initialJobId,
}: {
  data: any;
  api: (u: string, b?: unknown, m?: string) => Promise<any>;
  open: (id: string) => void;
  initialJobId?: string | null;
}) {
  const mobileJobs = useMemo(
    () => (data.jobs ?? []).filter((j: any) => j.engine === 'mobile-explore' || j.engine === 'mobile-flow'),
    [data.jobs],
  );

  const [jobId, setJobId] = useState<string>(initialJobId || mobileJobs[0]?.id || '');
  const [replay, setReplay] = useState<any>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [stepIdx, setStepIdx] = useState(0);
  const [codeTab, setCodeTab] = useState<CodeTab>('statechart');
  const [copiedKey, setCopiedKey] = useState('');

  useEffect(() => {
    if (initialJobId) setJobId(initialJobId);
  }, [initialJobId]);

  useEffect(() => {
    if (!jobId && mobileJobs[0]?.id) setJobId(mobileJobs[0].id);
  }, [mobileJobs.length]);

  const load = useCallback(async () => {
    if (!jobId) return;
    setLoading(true);
    setError('');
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
    load();
  }, [load]);

  const trace: any[] = Array.isArray(replay?.trace) ? replay.trace : [];
  const clampedIdx = trace.length ? Math.min(Math.max(0, stepIdx), trace.length - 1) : 0;
  const current = trace[clampedIdx] ?? null;

  const replayStatus = replay?.status ?? replay?.job?.status ?? 'unknown';
  const replayEngine = replay?.engine ?? replay?.job?.engine ?? 'mobile-explore';
  const replaySummary = replay?.summary ?? replay?.job?.result?.summary ?? '';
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

  const defectIndices = useMemo(
    () => trace.map((s, i) => (Array.isArray(s?.defects) && s.defects.length > 0 ? i : -1)).filter(i => i >= 0),
    [trace],
  );

  const uniqueRoutes = useMemo(() => {
    const set = new Set<string>();
    for (const s of trace) {
      if (s?.fromRoute) set.add(s.fromRoute);
      if (s?.toRoute) set.add(s.toRoute);
    }
    return set.size;
  }, [trace]);

  const matchedShot = useMemo(
    () => (current ? findStepScreenshot(current, clampedIdx, trace.length, replay) : null),
    [current, clampedIdx, trace.length, replay],
  );

  const uiHealth = replay?.exploreReport?.uiHealth ?? null;
  const uiHealthTotals = uiHealth?.totals ?? replay?.job?.result?.details?.uiHealthTotals ?? null;
  const silentApiFailures: any[] = Array.isArray(replay?.exploreReport?.silentApiFailures)
    ? replay.exploreReport.silentApiFailures
    : Array.isArray(replay?.job?.result?.details?.silentApiFailures)
      ? replay.job.result.details.silentApiFailures
      : [];
  const missions: any[] = Array.isArray(replay?.exploreReport?.missions)
    ? replay.exploreReport.missions
    : Array.isArray(replay?.job?.result?.details?.missions)
      ? replay.job.result.details.missions
      : [];
  const temporalInvariants: any = replay?.temporalInvariants ?? replay?.exploreReport?.temporalInvariants ?? replay?.job?.result?.details?.temporalInvariants ?? null;
  const temporalViolations: any[] = Array.isArray(temporalInvariants?.violations) ? temporalInvariants.violations : [];
  const linkedUxJobs = useMemo(
    () => (data.jobs ?? []).filter((j: any) => j.engine === 'ux-review' && Array.isArray(j.input?.sourceJobIds) && j.input.sourceJobIds.includes(jobId)),
    [data.jobs, jobId],
  );

  const jumpToNextDefect = () => {
    if (!defectIndices.length) return;
    const next = defectIndices.find(i => i > clampedIdx) ?? defectIndices[0];
    setStepIdx(next);
  };

  const handleCopy = async (key: string, text?: string | null) => {
    if (!text) return;
    if (await copySnippet(text)) {
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(''), 2000);
    }
  };

  return (
    <section>
      <div className="section-head">
        <div>
          <h1>Mobile Replay Inspector</h1>
          <p className="muted">
            Scrub step-by-step through autonomous exploration and mobile flows, inspect routes, screenshots, and export quarantined YAML or Flutter Dart tests.
          </p>
        </div>
        <div className="filters">
          <label>
            Mobile Run
            <select value={jobId} onChange={e => setJobId(e.target.value)} disabled={!mobileJobs.length && !jobId}>
              {jobId && !mobileJobs.some((j: any) => j.id === jobId) && <option value={jobId}>{jobId.slice(0, 8)} (archived)</option>}
              {mobileJobs.map((j: any) => (
                <option key={j.id} value={j.id}>
                  {j.id.slice(0, 8)} · {j.engine} · {j.status} · {ago(j.created_at)}
                </option>
              ))}
            </select>
          </label>
          {jobId && (
            <button type="button" onClick={() => open(jobId)}>
              Full Run Detail
            </button>
          )}
          <button type="button" onClick={load} disabled={loading || !jobId}>
            {loading ? 'Loading…' : 'Reload'}
          </button>
        </div>
      </div>

      {error && <p className="error" role="alert">{error}</p>}

      {!jobId ? (
        <p className="muted">
          No <code>mobile-explore</code> or <code>mobile-flow</code> runs found yet. Launch one from the Runs tab to inspect step-by-step replays.
        </p>
      ) : loading && !replay ? (
        <p className="muted">Loading replay trace…</p>
      ) : replay ? (
        <>
          <article className="replay-summary">
            <div className="card-meta">
              <Badge value={String(replayStatus)} />
              <span className="chip">{replayEngine}</span>
              <span className="chip">{trace.length} steps</span>
              <span className="chip">{uniqueRoutes} routes</span>
              <span className={'chip ' + (defectIndices.length > 0 ? 'chip-bad' : 'chip-ok')}>
                {defectIndices.length} defect step(s)
              </span>
              {(replay.decisionCards?.length ?? 0) > 0 && (
                <span className="chip chip-warn">{replay.decisionCards.length} decision card(s)</span>
              )}
            </div>
            {replaySummary && <p style={{margin: '8px 0 0'}}>{replaySummary}</p>}
          </article>

          {trace.length > 0 ? (
            <>
              <div className="scrubber-bar">
                <div className="scrubber-controls">
                  <button type="button" className="btn-sm" disabled={clampedIdx <= 0} onClick={() => setStepIdx(0)}>
                    ⏮ First
                  </button>
                  <button type="button" className="btn-sm" disabled={clampedIdx <= 0} onClick={() => setStepIdx(i => Math.max(0, i - 1))}>
                    ← Prev
                  </button>
                  <strong className="scrubber-pos">
                    Step {clampedIdx + 1} / {trace.length}
                  </strong>
                  <button type="button" className="btn-sm" disabled={clampedIdx >= trace.length - 1} onClick={() => setStepIdx(i => Math.min(trace.length - 1, i + 1))}>
                    Next →
                  </button>
                  <button type="button" className="btn-sm" disabled={clampedIdx >= trace.length - 1} onClick={() => setStepIdx(trace.length - 1)}>
                    Last ⏭
                  </button>
                  {defectIndices.length > 0 && (
                    <button type="button" className="btn-sm btn-danger" onClick={jumpToNextDefect}>
                      Next Defect ({defectIndices.length})
                    </button>
                  )}
                </div>
                <input
                  type="range"
                  className="scrubber-range"
                  min={0}
                  max={Math.max(0, trace.length - 1)}
                  value={clampedIdx}
                  onChange={e => setStepIdx(Number(e.target.value))}
                  aria-label="Step timeline scrubber"
                />
              </div>

              <div className="replay-layout">
                <aside className="step-list" aria-label="Exploration steps">
                  {trace.map((s: any, idx: number) => {
                    const hasDefect = Array.isArray(s?.defects) && s.defects.length > 0;
                    const src = String(s?.source ?? 'rule');
                    return (
                      <button
                        key={idx}
                        type="button"
                        className={'step-item ' + (idx === clampedIdx ? 'active ' : '') + (hasDefect ? 'has-defect' : '')}
                        onClick={() => setStepIdx(idx)}
                      >
                        <div className="step-item-top">
                          <span className="step-num">#{s?.step ?? idx + 1}</span>
                          <span className={'src-pill src-' + src}>{src}</span>
                          {hasDefect && <span className="defect-dot" title={s.defects.join(', ')}>!</span>}
                        </div>
                        <div className="step-item-act">{describeAction(s?.action)}</div>
                        <small className="step-item-route">{s?.toRoute || s?.fromRoute || '—'}</small>
                      </button>
                    );
                  })}
                </aside>

                <div className="step-detail">
                  {current && (
                    <article className="step-card">
                      <div className="card-meta">
                        <strong>Step #{current.step ?? clampedIdx + 1}</strong>
                        <span className={'src-pill src-' + String(current.source ?? 'rule')}>{current.source ?? 'rule'}</span>
                        <span className={'chip ' + (current.changed ? 'chip-ok' : '')}>
                          {current.changed === false ? 'No UI change' : 'State changed'}
                        </span>
                        {current.at && <small className="muted">{new Date(current.at).toLocaleTimeString()}</small>}
                      </div>

                      <div className="route-flow">
                        <code>{current.fromRoute || '/'}</code>
                        <span className="route-arrow">→</span>
                        <code>{current.toRoute || '/'}</code>
                      </div>

                      <div className="step-kv">
                        <div>
                          <span className="kv-label">Action</span>
                          <strong>{describeAction(current.action)}</strong>
                        </div>
                        {current.reason && (
                          <div>
                            <span className="kv-label">Planner / Rule Reason</span>
                            <span>{current.reason}</span>
                          </div>
                        )}
                      </div>

                      <div className="chip-row" style={{margin: '10px 0'}}>
                        <span className={'chip ' + (current.keyboardShown ? 'chip-info' : '')}>
                          Keyboard: {current.keyboardShown ? 'Shown' : 'Hidden'}
                        </span>
                        <span className={'chip ' + (current.foregroundLost ? 'chip-bad' : 'chip-ok')}>
                          Foreground: {current.foregroundLost ? 'Lost!' : 'In App'}
                        </span>
                        {current.inputVia && <span className="chip">Input via: {current.inputVia}</span>}
                        {current.inputAccepted !== undefined && (
                          <span className={'chip ' + (current.inputAccepted ? 'chip-ok' : 'chip-warn')}>
                            Input accepted: {current.inputAccepted ? 'Yes' : 'No'}
                          </span>
                        )}
                        {current.apiRequestsDelta != null && (
                          <span className="chip">API Δ: {current.apiRequestsDelta} req(s)</span>
                        )}
                      </div>

                      {Array.isArray(current.defects) && current.defects.length > 0 && (
                        <div className="defect-box" role="alert">
                          <strong>Defects observed on this step:</strong>
                          <div className="chip-row" style={{marginTop: '6px'}}>
                            {current.defects.map((d: string, i: number) => (
                              <span key={i} className="badge failed">{d}</span>
                            ))}
                          </div>
                        </div>
                      )}

                      <div className="shot-section">
                        <div className="shot-header">
                          <strong>Screen Capture</strong>
                          {matchedShot && (
                            <small className="muted">
                              {matchedShot.artifact.name}
                              {!matchedShot.exact ? ' (closest run screenshot)' : ''}
                            </small>
                          )}
                        </div>
                        {matchedShot ? (
                          <div className="shot-frame">
                            <a href={matchedShot.artifact.url} target="_blank" rel="noreferrer">
                              <img
                                src={matchedShot.artifact.url}
                                alt={`Step ${current.step ?? clampedIdx + 1} screenshot (${current.toRoute ?? ''})`}
                              />
                            </a>
                          </div>
                        ) : (
                          <p className="muted">No screenshot artifact available for this step.</p>
                        )}
                      </div>

                      {(current.fromState || current.toState) && (
                        <small className="muted state-ids">
                          State: <code>{current.fromState ?? '—'}</code> → <code>{current.toState ?? '—'}</code>
                        </small>
                      )}
                    </article>
                  )}
                </div>
              </div>
            </>
          ) : (
            <p className="muted">This run did not record a structured step trace. Check the exported replay code or raw artifacts below.</p>
          )}

          <article className="code-tabs-panel">
            <div className="pill-tabs" role="tablist" aria-label="Replay exports and evidence">
              <button
                type="button"
                role="tab"
                aria-selected={codeTab === 'statechart'}
                className={codeTab === 'statechart' ? 'active' : ''}
                onClick={() => setCodeTab('statechart')}
              >
                Statechart ({replay?.statechart?.stats?.totalNodes ?? uniqueRoutes})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={codeTab === 'yaml'}
                className={codeTab === 'yaml' ? 'active' : ''}
                onClick={() => setCodeTab('yaml')}
              >
                Quarantined YAML {yamlContent ? '✓' : ''}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={codeTab === 'dart'}
                className={codeTab === 'dart' ? 'active' : ''}
                onClick={() => setCodeTab('dart')}
              >
                Flutter integration_test Dart {dartContent ? '✓' : ''}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={codeTab === 'health'}
                className={codeTab === 'health' ? 'active' : ''}
                onClick={() => setCodeTab('health')}
              >
                UI Health &amp; Invariants ({missions.length + silentApiFailures.length + temporalViolations.length})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={codeTab === 'cards'}
                className={codeTab === 'cards' ? 'active' : ''}
                onClick={() => setCodeTab('cards')}
              >
                Decision Cards ({replay.decisionCards?.length ?? 0})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={codeTab === 'artifacts'}
                className={codeTab === 'artifacts' ? 'active' : ''}
                onClick={() => setCodeTab('artifacts')}
              >
                Artifacts ({normalizedArtifacts.length})
              </button>
            </div>

            {codeTab === 'statechart' && (
              <StatechartPanel
                replay={replay}
                activeRoute={current?.toRoute || current?.fromRoute}
                activeStateId={current?.toState || current?.fromState}
                onJumpStep={idx => setStepIdx(Math.min(Math.max(0, idx), Math.max(0, trace.length - 1)))}
                onCopy={text => void handleCopy('mermaid', text)}
                onDownload={text => downloadSnippet(text, `statechart-${jobId.slice(0, 8)}.mmd`, 'text/plain;charset=utf-8')}
                copied={copiedKey === 'mermaid'}
              />
            )}

            {codeTab === 'yaml' && (
              <div>
                {yamlContent ? (
                  <>
                    <div className="code-toolbar">
                      <small className="muted">Quarantined Maestro YAML replay (requires 3/3 replay pass &amp; owner promotion)</small>
                      <div>
                        <button type="button" className="btn-sm" onClick={() => handleCopy('yaml', yamlContent)}>
                          {copiedKey === 'yaml' ? 'Copied!' : 'Copy YAML'}
                        </button>
                        <button
                          type="button"
                          className="btn-sm btn-primary"
                          onClick={() => downloadSnippet(yamlContent, `replay-${jobId.slice(0, 8)}.yaml`, 'text/yaml;charset=utf-8')}
                        >
                          Download .yaml
                        </button>
                      </div>
                    </div>
                    <pre className="code-preview code-preview-lg">{yamlContent}</pre>
                  </>
                ) : (
                  <p className="muted">No quarantined Maestro YAML was exported for this run.</p>
                )}
              </div>
            )}

            {codeTab === 'dart' && (
              <div>
                {dartContent ? (
                  <>
                    <div className="code-toolbar">
                      <small className="muted">Quarantined Flutter integration_test Dart code with accessibility &amp; frame checks</small>
                      <div>
                        <button type="button" className="btn-sm" onClick={() => handleCopy('dart', dartContent)}>
                          {copiedKey === 'dart' ? 'Copied!' : 'Copy Dart'}
                        </button>
                        <button
                          type="button"
                          className="btn-sm btn-primary"
                          onClick={() => downloadSnippet(dartContent, `replay_${jobId.slice(0, 8)}_test.dart`)}
                        >
                          Download .dart
                        </button>
                      </div>
                    </div>
                    <pre className="code-preview code-preview-lg">{dartContent}</pre>
                  </>
                ) : (
                  <p className="muted">No Flutter integration_test Dart replay was exported for this run.</p>
                )}
              </div>
            )}

            {codeTab === 'health' && (
              <div style={{display: 'flex', flexDirection: 'column', gap: '14px'}}>
                <div>
                  <h3 style={{margin: '0 0 8px'}}>In-App Flutter UI Health</h3>
                  {uiHealthTotals ? (
                    <div className="chip-row">
                      <span className={'chip ' + (uiHealthTotals.rawErrorTexts > 0 ? 'chip-bad' : 'chip-ok')}>
                        Raw Error Strings: {uiHealthTotals.rawErrorTexts ?? 0}
                      </span>
                      <span className={'chip ' + (uiHealthTotals.stuckLoaders > 0 ? 'chip-bad' : 'chip-ok')}>
                        Stuck Loaders (≥5s): {uiHealthTotals.stuckLoaders ?? 0}
                      </span>
                      <span className={'chip ' + (uiHealthTotals.brokenImages > 0 ? 'chip-bad' : 'chip-ok')}>
                        Broken Images: {uiHealthTotals.brokenImages ?? 0}
                      </span>
                      <span className={'chip ' + (uiHealthTotals.clippedTexts > 0 ? 'chip-warn' : 'chip-ok')}>
                        Hard-Clipped Texts: {uiHealthTotals.clippedTexts ?? 0}
                      </span>
                      <span className="chip">
                        Ellipsized Texts: {uiHealthTotals.ellipsizedTexts ?? 0}
                      </span>
                      <span className={'chip ' + (silentApiFailures.length > 0 ? 'chip-bad' : 'chip-ok')}>
                        Silent API Failures: {silentApiFailures.length}
                      </span>
                    </div>
                  ) : (
                    <p className="muted">No in-app <code>uiHealth</code> telemetry recorded for this run (requires M6 bridge APK).</p>
                  )}
                </div>

                {linkedUxJobs.length > 0 && (
                  <div>
                    <h3 style={{margin: '0 0 6px'}}>Chained Vision UX Reviews</h3>
                    <div className="chip-row">
                      {linkedUxJobs.map((ux: any) => (
                        <button key={ux.id} type="button" className="btn-sm" onClick={() => open(ux.id)}>
                          ux-review {ux.id.slice(0, 8)} · {ux.status}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {silentApiFailures.length > 0 && (
                  <div>
                    <h3 style={{margin: '0 0 6px'}}>Silent API Failures (Tap + 4xx/5xx + Zero UI Feedback)</h3>
                    <table>
                      <thead><tr><th>Route</th><th>Tapped Control</th><th>Failing Request</th><th>Status</th></tr></thead>
                      <tbody>
                        {silentApiFailures.map((sf: any, idx: number) => (
                          <tr key={idx}>
                            <td><code>{sf.route}</code></td>
                            <td>{sf.actionLabel}</td>
                            <td><code>{sf.method} {sf.path}</code></td>
                            <td><span className="badge failed">HTTP {sf.status}</span></td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}

                {temporalInvariants && (
                  <div>
                    <h3 style={{margin: '0 0 6px'}}>Temporal UI Invariants (Bombadil-Style Trace Properties)</h3>
                    <div className="chip-row" style={{marginBottom: '6px'}}>
                      <span className="chip">{temporalInvariants.checkedProperties ?? 0} properties checked</span>
                      <span className={'chip ' + (temporalViolations.length > 0 ? 'chip-bad' : 'chip-ok')}>
                        {temporalViolations.length} violation(s)
                      </span>
                    </div>
                    {temporalViolations.length > 0 && (
                      <table>
                        <thead><tr><th>Property</th><th>Formula</th><th>Route</th><th>Step</th><th>Evidence</th></tr></thead>
                        <tbody>
                          {temporalViolations.map((v: any, idx: number) => (
                            <tr key={idx}>
                              <td><Badge value="failed" /> <strong>{v.propertyId}</strong></td>
                              <td><code>{v.formula}</code></td>
                              <td><code>{v.route}</code></td>
                              <td>
                                <button type="button" className="btn-xs" onClick={() => setStepIdx(Math.max(0, Number(v.violatingStepIndex ?? 0)))}>
                                  Step #{Number(v.violatingStepIndex ?? 0) + 1}
                                </button>
                              </td>
                              <td>{v.evidence}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
                  </div>
                )}

                <div>
                  <h3 style={{margin: '0 0 6px'}}>Check-and-Balance Missions ({missions.length})</h3>
                  {missions.length ? (
                    <table>
                      <thead><tr><th>Mission</th><th>Status</th><th>Final Route</th><th>UI ↔ Backend Reconciliation</th><th>Persistence</th></tr></thead>
                      <tbody>
                        {missions.map((m: any) => (
                          <tr key={m.id}>
                            <td>
                              <strong>{m.name}</strong>
                              <br />
                              <small className="muted">{m.stepsExecuted} step(s) · {m.role}</small>
                            </td>
                            <td><Badge value={String(m.status)} /></td>
                            <td><code>{m.finalRoute}</code></td>
                            <td>
                              {Array.isArray(m.reconcileResults) && m.reconcileResults.length ? (
                                m.reconcileResults.map((r: any, idx: number) => (
                                  <div key={idx} style={{marginBottom: '4px'}}>
                                    <Badge value={String(r.status)} />{' '}
                                    <span>{r.title}: UI=<code>{String(r.uiValue ?? '—')}</code> vs API=<code>{String(r.apiValue ?? '—')}</code></span>
                                  </div>
                                ))
                              ) : (
                                <span className="muted">No API rules</span>
                              )}
                            </td>
                            <td>
                              {m.persistenceResult?.mode && m.persistenceResult.mode !== 'none'
                                ? <><Badge value={String(m.persistenceResult.status)} /> <small>{m.persistenceResult.mode}</small></>
                                : <span className="muted">—</span>}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  ) : (
                    <p className="muted">No goal-driven missions were selected for this run.</p>
                  )}
                </div>
              </div>
            )}

            {codeTab === 'cards' && (
              <div>
                {replay.decisionCards?.length ? (
                  <div className="cards-grid">
                    {replay.decisionCards.map((c: any, idx: number) => (
                      <article key={c.id ?? idx} className="kanban-card decision-card">
                        <div className="card-meta">
                          <span className="badge badge-decision">Decision Card</span>
                          {(c.route ?? c.screen?.route) && <code className="route-chip">{c.route ?? c.screen?.route}</code>}
                        </div>
                        <h3>{c.title}</h3>
                        <p className="card-summary">{c.summary}</p>
                        {(c.brd_citation ?? c.brdCitation) && (
                          <p className="card-citation"><strong>BRD:</strong> {c.brd_citation ?? c.brdCitation}</p>
                        )}
                      </article>
                    ))}
                  </div>
                ) : (
                  <p className="muted">No owner decision cards were emitted during this run.</p>
                )}
              </div>
            )}

            {codeTab === 'artifacts' && <Evidence artifacts={normalizedArtifacts} />}
          </article>
        </>
      ) : null}
    </section>
  );
}
