import {useEffect, useMemo, useState} from 'react';
import {ExportShareBar} from '../export-share.tsx';
import {
  buildIncidentAgentPrompt,
  buildRunAgentPrompt,
} from '../agent-export.ts';
import {
  ago,
  fmtBytes,
  fmtDuration,
  humanEngine,
  humanStage,
  humanSurface,
} from '../api.ts';
import {
  Badge,
  CopyButton,
  EmptyState,
  Evidence,
  Lightbox,
  Modal,
  Scroll,
  Severity,
} from '../components.tsx';
import {
  IconAlert,
  IconCheck,
  IconCode,
  IconFilm,
  IconPlay,
  IconRefresh,
  IconShield,
  IconX,
} from '../icons.tsx';

type IncidentTab = 'overview' | 'evidence' | 'history' | 'raw';
type JobTab = 'summary' | 'findings' | 'evidence' | 'raw';
type StageKey = 'needs_decision' | 'triage' | 'in_fix' | 'resolved';

const STAGES: {key: StageKey; label: string}[] = [
  {key: 'needs_decision', label: 'Needs Decision'},
  {key: 'triage', label: 'Confirmed Bugs'},
  {key: 'in_fix', label: 'Being Fixed'},
  {key: 'resolved', label: 'Done & Verified'},
];

const REPLAYABLE_ENGINES = new Set(['mobile-explore', 'mobile-flow', 'web', 'ux-review']);

function isImageArtifact(a: any): boolean {
  if (!a) return false;
  if (a.status && a.status !== 'available') return false;
  return Boolean(a.mime?.startsWith('image/') || /\.(png|jpe?g|webp)$/i.test(String(a.name ?? '')));
}

function inferSurfaceFromEngine(engine?: string | null): string {
  const e = String(engine ?? '');
  if (e.startsWith('mobile-') || e.startsWith('flutter-') || e === 'android-profile' || e === 'maestro' || e === 'artemis') return 'android';
  if (e === 'web' || e === 'playwright') return 'web';
  if (e.startsWith('api-') || e.startsWith('ws-')) return 'api';
  if (e === 'ux-review') return 'ux';
  if (e === 'apk-audit' || e === 'static-analysis' || e === 'repo-secrets' || e === 'image-scan' || e === 'infra-security') return 'security';
  return 'general';
}

function matchUxScreenshot(rev: any, revWithConfirmedIdx: number, revIdx: number, imageArtifacts: any[]): any | null {
  if (!imageArtifacts.length) return null;
  if (rev?.sha256) {
    const bySha = imageArtifacts.find(a => a.sha256 && a.sha256 === rev.sha256);
    if (bySha) return bySha;
  }
  const refName = rev?.image?.name ?? rev?.name;
  if (refName) {
    const byName = imageArtifacts.find(a => a.name === refName);
    if (byName) return byName;
  }
  const uxPngs = imageArtifacts.filter(a => /^ux-/i.test(String(a.name ?? '')));
  if (uxPngs.length) {
    const loc = String(rev?.image?.location ?? rev?.location ?? '').trim();
    if (loc) {
      const slug = loc.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '').toLowerCase();
      if (slug) {
        const bySlug = uxPngs.find(a => String(a.name ?? '').toLowerCase().includes(slug));
        if (bySlug) return bySlug;
      }
    }
    return uxPngs[revWithConfirmedIdx] ?? uxPngs[0];
  }
  return imageArtifacts[revIdx] ?? imageArtifacts[0] ?? null;
}

export function DetailDrawer({
  detail,
  kind,
  projectName,
  api,
  action,
  onClose,
  openRun,
  openIncident,
  openReplay,
}: {
  detail: any;
  kind: 'job' | 'incident' | null;
  projectName?: string;
  api: (u: string, b?: unknown, m?: string) => Promise<any>;
  action: (fn: () => Promise<any>, opts?: {rethrow?: boolean}) => Promise<void>;
  onClose: () => void;
  openRun: (id: string) => void;
  openIncident: (id: string) => void;
  openReplay: (id: string) => void;
}) {
  const [liveDetail, setLiveDetail] = useState<any>(detail);
  const [incTab, setIncTab] = useState<IncidentTab>('overview');
  const [jobTab, setJobTab] = useState<JobTab>('summary');
  const [zoom, setZoom] = useState<{src: string; title: string} | null>(null);
  const [dismissOpen, setDismissOpen] = useState(false);
  const [dismissReason, setDismissReason] = useState('');
  const [dismissError, setDismissError] = useState('');
  const [drawerError, setDrawerError] = useState('');
  const [drawerNotice, setDrawerNotice] = useState<{text: string; runId?: string} | null>(null);
  const [showAllAssertions, setShowAllAssertions] = useState(false);
  const [assertionFilter, setAssertionFilter] = useState<'all' | 'failed' | 'passed'>('all');

  useEffect(() => {
    setLiveDetail(detail);
  }, [detail]);

  useEffect(() => {
    setIncTab('overview');
    setJobTab('summary');
    setZoom(null);
    setDismissOpen(false);
    setDismissReason('');
    setDismissError('');
    setDrawerError('');
    setDrawerNotice(null);
    setShowAllAssertions(false);
    setAssertionFilter('all');
  }, [detail?.id, kind]);

  useEffect(() => {
    if (!detail || !kind) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !zoom && !dismissOpen) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [detail, kind, zoom, dismissOpen, onClose]);

  const d = liveDetail ?? detail;
  const rawJson = useMemo(() => (d ? JSON.stringify(d, null, 2) : ''), [d]);

  if (!d || !kind) return null;

  const artifacts: any[] = Array.isArray(d.artifacts) ? d.artifacts : [];

  const runDrawerMutation = async (fn: () => Promise<void>) => {
    setDrawerError('');
    setDrawerNotice(null);
    try {
      await action(fn, {rethrow: true});
    } catch (e: any) {
      setDrawerError(String(e?.message ?? 'Action failed'));
    }
  };

  if (kind === 'incident') {
    const occurrences: any[] = Array.isArray(d.occurrences) ? d.occurrences : [];
    const attempts: any[] = Array.isArray(d.attempts) ? d.attempts : [];
    const diagnoses: any[] = Array.isArray(d.diagnoses) ? d.diagnoses : [];
    const diag = diagnoses[0] ?? null;
    const decisionCards: any[] = Array.isArray(d.decisionCards) ? d.decisionCards : [];
    const sourceJob = d.sourceJob ?? null;
    const sourceJobId: string | null = sourceJob?.id ?? d.last_job_id ?? d.job_id ?? null;
    const sourceEngine: string | null = sourceJob?.engine ?? d.engine ?? null;
    const isReplayable = Boolean(sourceJobId && REPLAYABLE_ENGINES.has(String(sourceEngine ?? '')));
    const isClosed = ['resolved', 'dismissed'].includes(String(d.status ?? ''));
    const currentStage: StageKey = (['needs_decision', 'triage', 'in_fix', 'resolved'].includes(d.kanban_stage)
      ? d.kanban_stage
      : isClosed
        ? 'resolved'
        : 'triage') as StageKey;

    const refreshIncident = async () => {
      const fresh = await api('/incidents/' + encodeURIComponent(d.id));
      setLiveDetail(fresh);
    };

    const handleMoveStage = (nextStage: StageKey) =>
      void runDrawerMutation(async () => {
        await api('/incidents/' + encodeURIComponent(d.id) + '/kanban', {stage: nextStage}, 'PATCH');
        await refreshIncident();
        setDrawerNotice({text: `Moved issue to ${humanStage(nextStage)}.`});
      });

    const handleReproduce = () =>
      void runDrawerMutation(async () => {
        let res: any;
        try {
          res = await api('/incidents/' + encodeURIComponent(d.id) + '/reproduce', {});
        } catch (err: any) {
          if (sourceJobId && /404|not found|unknown/i.test(String(err?.message ?? ''))) {
            res = await api('/jobs/' + encodeURIComponent(sourceJobId) + '/reproduce', {});
          } else {
            throw err;
          }
        }
        const newJobId = res?.jobId ?? res?.id;
        setDrawerNotice({
          text: newJobId ? `Queued verification run ${String(newJobId).slice(0, 8)}.` : 'Queued verification run.',
          runId: newJobId,
        });
      });

    const trimmedReason = dismissReason.trim();
    const handleConfirmDismiss = () => {
      if (trimmedReason.length < 10) {
        setDismissError('Please enter at least 10 characters explaining why this is dismissed.');
        return;
      }
      setDismissError('');
      void runDrawerMutation(async () => {
        await api('/incidents/' + encodeURIComponent(d.id) + '/dismiss', {reason: trimmedReason});
        setDismissOpen(false);
        setDismissReason('');
        await refreshIncident();
        setDrawerNotice({text: 'Issue dismissed and recorded in the audit log.'});
      });
    };

    return (
      <div className="drawer-backdrop" role="dialog" aria-modal="true" aria-label={d.title || 'Issue details'} onClick={onClose}>
        <aside className="drawer" onClick={e => e.stopPropagation()}>
          <div className="drawer-head">
            <div className="min-w-0" style={{flex: '1 1 220px'}}>
              <div className="row-gap">
                <Severity value={d.severity} />
                <Badge value={d.status} />
                <span className="chip">{humanSurface(d.surface)}</span>
                <span className="chip chip-info">{humanStage(currentStage)}</span>
              </div>
              <h2 style={{marginTop: 8, overflowWrap: 'anywhere'}}>{d.title || `Issue ${String(d.id ?? '').slice(0, 8)}`}</h2>
              <p className="muted small-copy" style={{marginTop: 4}}>
                ID <span className="mono">{String(d.id ?? '').slice(0, 8)}</span> · Updated {ago(d.updated_at)}
              </p>
            </div>
            <div className="row-gap" style={{flexShrink: 0}}>
              <CopyButton
                label="Copy for Agent"
                variant="primary"
                size="sm"
                text={buildIncidentAgentPrompt(d, projectName)}
              />
              <button type="button" className="btn btn-ghost btn-icon" aria-label="Close detail drawer" onClick={onClose}>
                <IconX size={18} />
              </button>
            </div>
          </div>

          <div className="drawer-body">
            {d.id && <div style={{marginBottom: 12}}><ExportShareBar kind="incident" id={d.id} /></div>}
            <div className="tab-bar" role="tablist" aria-label="Issue sections">
              <button type="button" role="tab" aria-selected={incTab === 'overview'} className={'tab-btn' + (incTab === 'overview' ? ' active' : '')} onClick={() => setIncTab('overview')}>
                Overview
              </button>
              <button type="button" role="tab" aria-selected={incTab === 'evidence'} className={'tab-btn' + (incTab === 'evidence' ? ' active' : '')} onClick={() => setIncTab('evidence')}>
                Evidence ({artifacts.length})
              </button>
              <button type="button" role="tab" aria-selected={incTab === 'history'} className={'tab-btn' + (incTab === 'history' ? ' active' : '')} onClick={() => setIncTab('history')}>
                History
              </button>
              <button type="button" role="tab" aria-selected={incTab === 'raw'} className={'tab-btn' + (incTab === 'raw' ? ' active' : '')} onClick={() => setIncTab('raw')}>
                Raw JSON
              </button>
            </div>

            {drawerError && (
              <div className="alert alert-error" role="alert" style={{marginBottom: 14}}>
                <IconAlert size={16} />
                <span>{drawerError}</span>
              </div>
            )}
            {drawerNotice && (
              <div className="alert alert-ok" role="status" style={{marginBottom: 14}}>
                <IconCheck size={16} />
                <div className="row-between" style={{flex: 1}}>
                  <span>{drawerNotice.text}</span>
                  {drawerNotice.runId && (
                    <button type="button" className="btn btn-secondary btn-xs" onClick={() => openRun(drawerNotice.runId!)}>
                      Open Run →
                    </button>
                  )}
                </div>
              </div>
            )}

            {incTab === 'overview' && (
              <div className="stack">
                {d.primaryScreenshot?.url && (
                  <div className="card">
                    <div className="card-header">
                      <span className="eyebrow" style={{marginBottom: 0}}>Primary Screenshot</span>
                      <span className="mono small-copy muted truncate" style={{maxWidth: '60%'}}>
                        {d.primaryScreenshot.name || 'capture.png'}
                      </span>
                    </div>
                    <div className="card-body" style={{padding: 12, background: 'var(--bg-stage)'}}>
                      <button
                        type="button"
                        onClick={() => setZoom({src: d.primaryScreenshot.url, title: d.primaryScreenshot.name || d.title})}
                        style={{
                          border: 0,
                          padding: 0,
                          background: 'transparent',
                          width: '100%',
                          cursor: 'zoom-in',
                          display: 'flex',
                          justifyContent: 'center',
                        }}
                        aria-label="Zoom primary screenshot"
                      >
                        <img
                          src={d.primaryScreenshot.url}
                          alt={d.primaryScreenshot.name || 'Primary incident screenshot'}
                          style={{maxWidth: '100%', maxHeight: 320, objectFit: 'contain', borderRadius: 6}}
                        />
                      </button>
                    </div>
                  </div>
                )}

                <div className="card">
                  <div className="card-body">
                    <div className="grid-2">
                      <div className="min-w-0">
                        <div className="eyebrow">Screen / Endpoint</div>
                        <code style={{display: 'inline-block', maxWidth: '100%'}}>{d.location || '—'}</code>
                      </div>
                      <div className="min-w-0">
                        <div className="eyebrow">Device</div>
                        <span className="small-copy">{d.device_profile || d.deviceProfile || 'any'}</span>
                      </div>
                      <div className="min-w-0">
                        <div className="eyebrow">Defect Type</div>
                        <code>{d.defect_class || d.defectClass || '—'}</code>
                      </div>
                      <div className="min-w-0">
                        <div className="eyebrow">Seen Count</div>
                        <span className="tabular small-copy">
                          <strong>{d.occurrence_count ?? 1}×</strong>
                          {d.first_seen_at ? ` · first ${ago(d.first_seen_at)}` : ''}
                        </span>
                      </div>
                      <div className="min-w-0" style={{gridColumn: '1 / -1'}}>
                        <div className="eyebrow">Source Run</div>
                        {sourceJobId ? (
                          <div className="row-gap">
                            <button type="button" className="link-btn mono" onClick={() => openRun(sourceJobId)}>
                              {String(sourceJobId).slice(0, 8)} · {humanEngine(sourceEngine, true)}
                            </button>
                            {isReplayable && (
                              <button type="button" className="btn btn-secondary btn-xs" onClick={() => openReplay(sourceJobId)}>
                                <IconFilm size={13} /> Watch Replay →
                              </button>
                            )}
                          </div>
                        ) : (
                          <span className="muted small-copy">No source run linked</span>
                        )}
                      </div>
                    </div>

                    {!diag && sourceJob?.summary && (
                      <div className="card-subtle" style={{marginTop: 12}}>
                        <div className="eyebrow">Observed Run Summary</div>
                        <p className="small-copy">{sourceJob.summary}</p>
                      </div>
                    )}
                  </div>
                </div>

                {diag ? (
                  <div className="card">
                    <div className="card-header">
                      <div className="row-gap">
                        <h3>Root-Cause Diagnosis</h3>
                        <Badge value={diag.status} />
                        {diag.verdict && <span className="chip">{diag.verdict}</span>}
                        {diag.confidence && <span className="chip">{diag.confidence} confidence</span>}
                      </div>
                      <span className="small-copy muted">
                        {diag.model ? `${diag.model} · ` : ''}{ago(diag.createdAt)}
                      </span>
                    </div>
                    <div className="card-body stack">
                      {diag.summary && <p>{diag.summary}</p>}
                      {diag.rootCause && (
                        <div>
                          <div className="eyebrow">Root Cause</div>
                          <p>{diag.rootCause}</p>
                        </div>
                      )}
                      {diag.suggestedFix && (
                        <div className="card-subtle">
                          <div className="eyebrow">Suggested Fix (for Engineer Review)</div>
                          <p>{diag.suggestedFix}</p>
                        </div>
                      )}
                      {diag.status !== 'grounded' && Number(diag.rejectedCitations ?? 0) > 0 && (
                        <div className="alert alert-warn">
                          <IconShield size={16} />
                          <span>{diag.rejectedCitations} unverified citation(s) were rejected by the grounding verifier.</span>
                        </div>
                      )}
                      {Array.isArray(diag.citations) && diag.citations.length > 0 && (
                        <div className="stack-sm">
                          <div className="eyebrow">Verified Source Citations ({diag.citations.length})</div>
                          {diag.citations.map((c: any, idx: number) => (
                            <div key={idx} className="citation-card">
                              <div className="row-between">
                                <code className="mono">{c.repo ? `${c.repo}/` : ''}{c.file}:{c.line}</code>
                                {c.role && <span className="chip">{c.role}</span>}
                              </div>
                              {c.quote && <pre style={{padding: '8px 10px'}}>{c.quote}</pre>}
                            </div>
                          ))}
                        </div>
                      )}
                      {Array.isArray(diag.logQuotes) && diag.logQuotes.length > 0 && (
                        <div className="stack-sm">
                          <div className="eyebrow">Correlated Log Evidence</div>
                          {diag.logQuotes.map((q: string, idx: number) => (
                            <pre key={idx} style={{padding: '8px 10px'}}>{q}</pre>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                ) : (
                  <div className="card-subtle">
                    <div className="eyebrow">Root-Cause Diagnosis</div>
                    <p className="small-copy muted">
                      No automated root-cause diagnosis is stored yet for this issue. Inspect the source run or copy the structured brief for a coding agent.
                    </p>
                  </div>
                )}

                {decisionCards.map((dc: any) => {
                  const steps: string[] = Array.isArray(dc.minimal_steps) ? dc.minimal_steps : [];
                  return (
                    <div key={dc.id} className="card">
                      <div className="card-header">
                        <div className="row-gap">
                          <h3>Linked Decision Card</h3>
                          <Badge value={dc.status} />
                          {dc.route && <code>{dc.route}</code>}
                        </div>
                      </div>
                      <div className="card-body stack-sm">
                        <strong>{dc.title}</strong>
                        {dc.summary && <p className="small-copy">{dc.summary}</p>}
                        {steps.length > 0 && (
                          <div>
                            <div className="eyebrow">Minimal Reproduction Steps</div>
                            <ol style={{margin: 0, paddingLeft: 20}} className="small-copy">
                              {steps.map((step, i) => (
                                <li key={i} style={{marginBottom: 4}}>{step}</li>
                              ))}
                            </ol>
                          </div>
                        )}
                        {dc.brd_citation && (
                          <p className="small-copy muted"><strong>Rule / BRD:</strong> {dc.brd_citation}</p>
                        )}
                        {dc.owner_note && (
                          <p className="small-copy"><strong>Owner note:</strong> “{dc.owner_note}”</p>
                        )}
                      </div>
                    </div>
                  );
                })}

                {d.resolution && (d.resolution.reason || d.resolution.resolvedBy || d.resolution.dismissedBy) && (
                  <div className="alert alert-info">
                    <IconCheck size={16} />
                    <div className="stack-sm" style={{gap: 2}}>
                      <strong>
                        {d.status === 'dismissed' ? 'Dismissed' : 'Resolution Note'}
                        {d.resolution.dismissedBy ? ` by ${d.resolution.dismissedBy}` : d.resolution.resolvedBy ? ` by ${d.resolution.resolvedBy}` : ''}
                      </strong>
                      {d.resolution.reason && <span className="small-copy">{d.resolution.reason}</span>}
                    </div>
                  </div>
                )}

                <div className="card">
                  <div className="card-body row-between">
                    <div className="row-gap">
                      <label className="row-gap small-copy">
                        <span className="muted">Stage</span>
                        <select
                          aria-label="Board stage"
                          value={currentStage}
                          onChange={e => handleMoveStage(e.target.value as StageKey)}
                        >
                          {STAGES.map(s => (
                            <option key={s.key} value={s.key}>{s.label}</option>
                          ))}
                        </select>
                      </label>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={!sourceJobId}
                        title={sourceJobId ? 'Queue a fresh verification run from the source job' : 'No source job available to reproduce'}
                        onClick={handleReproduce}
                      >
                        <IconRefresh size={14} /> Re-verify / Reproduce
                      </button>
                    </div>
                    {!isClosed && (
                      <button
                        type="button"
                        className="btn btn-danger-soft btn-sm"
                        onClick={() => {
                          setDismissError('');
                          setDismissReason('');
                          setDismissOpen(true);
                        }}
                      >
                        Dismiss Issue
                      </button>
                    )}
                  </div>
                </div>
              </div>
            )}

            {incTab === 'evidence' && <Evidence artifacts={artifacts} />}

            {incTab === 'history' && (
              <div className="stack">
                {occurrences.length === 0 && attempts.length === 0 ? (
                  <EmptyState
                    title="No history recorded yet"
                    body="Repeated detections and automated repair attempts appear here as runs complete."
                  />
                ) : (
                  <>
                    <div className="card">
                      <div className="card-header">
                        <h3>Occurrences ({occurrences.length})</h3>
                      </div>
                      <div className="card-body">
                        {occurrences.length === 0 ? (
                          <p className="muted small-copy">No occurrence history rows stored.</p>
                        ) : (
                          <div className="list-stack">
                            {occurrences.map((occ, idx) => {
                              const sum = typeof occ.summary === 'string'
                                ? occ.summary
                                : occ.summary?.title || '';
                              const sev = occ.summary?.severity;
                              return (
                                <div key={idx} className="list-row">
                                  <div className="min-w-0 stack-sm" style={{gap: 4}}>
                                    <div className="row-gap">
                                      {sev && <Severity value={sev} />}
                                      {occ.summary?.suppression && (
                                        <span className="chip chip-warn">Suppressed: {occ.summary.suppression}</span>
                                      )}
                                      <span className="small-copy muted">{ago(occ.seen_at)}</span>
                                    </div>
                                    {sum && <span className="small-copy" style={{overflowWrap: 'anywhere'}}>{sum}</span>}
                                  </div>
                                  {occ.job_id && (
                                    <button
                                      type="button"
                                      className="btn btn-secondary btn-xs mono"
                                      onClick={() => openRun(occ.job_id)}
                                    >
                                      Run {String(occ.job_id).slice(0, 8)}
                                    </button>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    </div>

                    <div className="card">
                      <div className="card-header">
                        <h3>Repair Attempts ({attempts.length})</h3>
                      </div>
                      <div className="card-body">
                        {attempts.length === 0 ? (
                          <p className="muted small-copy">No repair attempts recorded for this issue.</p>
                        ) : (
                          <div className="list-stack">
                            {attempts.map((att, idx) => {
                              const res = att.result ?? {};
                              const status = res.status || att.status || 'recorded';
                              const summary = res.summary || res.reason || 'Repair attempt recorded.';
                              return (
                                <div key={att.id ?? idx} className="list-row">
                                  <div className="min-w-0 stack-sm" style={{gap: 4}}>
                                    <div className="row-gap">
                                      <Badge value={status} />
                                      <span className="small-copy muted">{ago(att.created_at)}</span>
                                    </div>
                                    <span className="small-copy" style={{overflowWrap: 'anywhere'}}>{summary}</span>
                                  </div>
                                  {att.job_id && (
                                    <button
                                      type="button"
                                      className="btn btn-secondary btn-xs mono"
                                      onClick={() => openRun(att.job_id)}
                                    >
                                      Run {String(att.job_id).slice(0, 8)}
                                    </button>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    </div>
                  </>
                )}
              </div>
            )}

            {incTab === 'raw' && (
              <div className="stack-sm">
                <div className="row-between">
                  <span className="small-copy muted">Raw incident payload for debugging</span>
                  <CopyButton label="Copy JSON" size="xs" text={rawJson} />
                </div>
                <pre style={{maxHeight: '65vh'}}>{rawJson}</pre>
              </div>
            )}
          </div>
        </aside>

        <Modal
          open={dismissOpen}
          title="Dismiss Issue"
          subtitle="Dismissing suppresses re-opening alerts while continuing to count recurrences in the audit log."
          onClose={() => setDismissOpen(false)}
          footer={
            <>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setDismissOpen(false)}>
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-danger btn-sm"
                disabled={trimmedReason.length < 10}
                onClick={handleConfirmDismiss}
              >
                Confirm Dismiss
              </button>
            </>
          }
        >
          <div className="stack-sm">
            <label className="field">
              <span>Why is this a false positive or accepted risk?</span>
              <textarea
                rows={4}
                value={dismissReason}
                onChange={e => setDismissReason(e.target.value)}
                placeholder="Explain why this issue should be dismissed (minimum 10 characters)…"
              />
              <span className={`field-hint ${trimmedReason.length >= 10 ? 'text-ok' : ''}`}>
                {trimmedReason.length} / 10 characters minimum
              </span>
            </label>
            {dismissError && (
              <div className="alert alert-error" role="alert">
                {dismissError}
              </div>
            )}
          </div>
        </Modal>

        <Lightbox src={zoom?.src ?? null} title={zoom?.title} onClose={() => setZoom(null)} />
      </div>
    );
  }

  // kind === 'job'
  const assertions: any[] = Array.isArray(d.assertions) ? d.assertions : [];
  const incidents: any[] = Array.isArray(d.incidents) ? d.incidents : [];
  const passedAssertions = assertions.filter(a => a.status === 'passed');
  const failedAssertions = assertions.filter(a => a.status === 'failed');
  const otherAssertions = assertions.filter(a => a.status !== 'passed' && a.status !== 'failed');
  const imageArtifacts = artifacts.filter(isImageArtifact);

  const reviews: any[] = d.engine === 'ux-review' && Array.isArray(d.result?.details?.reviews)
    ? d.result.details.reviews
    : [];
  let confirmedRevCursor = 0;
  const uxCards = reviews.flatMap((rev: any, revIdx: number) => {
    const confirmed: any[] = Array.isArray(rev?.confirmed) ? rev.confirmed : [];
    if (!confirmed.length) return [];
    const idxForUxPng = confirmedRevCursor++;
    const shot = matchUxScreenshot(rev, idxForUxPng, revIdx, imageArtifacts);
    const shotUrl = shot ? (shot.url || '/api/v1/artifacts/' + shot.id) : null;
    return confirmed.map((f: any, fIdx: number) => ({
      key: `${revIdx}-${fIdx}`,
      rev,
      finding: f,
      shot,
      shotUrl,
    }));
  });

  const findingsCount = failedAssertions.length + incidents.length + uxCards.length;
  const isReplayable = REPLAYABLE_ENGINES.has(String(d.engine ?? ''));
  const canCancel = ['queued', 'running'].includes(String(d.status ?? ''));
  const canReproduce = ['passed', 'failed', 'blocked'].includes(String(d.status ?? ''));

  const durationMs =
    typeof d.result?.durationMs === 'number'
      ? d.result.durationMs
      : d.created_at && d.updated_at && !canCancel
        ? Math.max(0, new Date(d.updated_at).getTime() - new Date(d.created_at).getTime())
        : null;

  const sortedAssertions = [...failedAssertions, ...otherAssertions, ...passedAssertions];
  const filteredAssertions =
    assertionFilter === 'failed'
      ? failedAssertions
      : assertionFilter === 'passed'
        ? passedAssertions
        : sortedAssertions;
  const visibleAssertions = showAllAssertions ? filteredAssertions : filteredAssertions.slice(0, 40);

  const refreshJob = async () => {
    const fresh = await api('/jobs/' + encodeURIComponent(d.id));
    setLiveDetail(fresh);
  };

  const handleRerunJob = () =>
    void runDrawerMutation(async () => {
      const res = await api('/jobs/' + encodeURIComponent(d.id) + '/reproduce', {});
      const newId = res?.id ?? res?.jobId;
      setDrawerNotice({
        text: newId ? `Queued new verification run ${String(newId).slice(0, 8)}.` : 'Queued new verification run.',
        runId: newId,
      });
    });

  const handleCancelJob = () =>
    void runDrawerMutation(async () => {
      await api('/jobs/' + encodeURIComponent(d.id) + '/cancel', {});
      await refreshJob();
      setDrawerNotice({text: 'Run cancelled.'});
    });

  const renderUxSection = () => {
    if (d.engine !== 'ux-review' || !reviews.length) return null;
    return (
      <div className="card">
        <div className="card-header">
          <div className="row-gap">
            <h3>Visual UX Findings ({uxCards.length})</h3>
            <span className="chip">{reviews.length} screen(s) reviewed</span>
          </div>
        </div>
        <div className="card-body stack">
          {uxCards.length === 0 ? (
            <p className="small-copy muted">
              No broken-UX findings confirmed across {reviews.length} reviewed screenshot(s).
            </p>
          ) : (
            uxCards.map(({key, rev, finding, shot, shotUrl}) => {
              const box = finding?.box;
              const hasBox = box && Number.isFinite(box.x) && Number.isFinite(box.y) && Number.isFinite(box.w) && Number.isFinite(box.h);
              return (
                <div key={key} className="card-subtle stack-sm">
                  <div className="row-between">
                    <div className="row-gap">
                      <Severity value={finding.severity ?? 'P2'} />
                      <span className="chip chip-bad">{finding.defectClass || 'ux'}</span>
                      {rev.model && <span className="chip">{rev.model}</span>}
                    </div>
                    {shot?.name && <span className="mono small-copy muted">{shot.name}</span>}
                  </div>
                  <div style={{display: 'flex', flexWrap: 'wrap', gap: 14, alignItems: 'flex-start'}}>
                    {shotUrl && (
                      <div
                        className="shot-overlay-wrap"
                        style={{
                          flex: '0 0 auto',
                          maxWidth: '100%',
                          background: 'var(--bg-stage)',
                          borderRadius: 8,
                          padding: 6,
                        }}
                      >
                        <img
                          src={shotUrl}
                          alt={finding.observed || 'UX finding screenshot'}
                          onClick={() => setZoom({src: shotUrl, title: shot?.name || finding.observed})}
                          style={{maxHeight: 280, maxWidth: '100%', display: 'block', borderRadius: 4, cursor: 'zoom-in'}}
                        />
                        {hasBox && (
                          <div
                            className="ux-box-overlay"
                            style={{
                              left: `${box.x / 10}%`,
                              top: `${box.y / 10}%`,
                              width: `${box.w / 10}%`,
                              height: `${box.h / 10}%`,
                            }}
                          >
                            <span className="ux-box-label">{finding.defectClass || 'UX'}</span>
                          </div>
                        )}
                      </div>
                    )}
                    <div className="stack-sm min-w-0" style={{flex: '1 1 220px'}}>
                      <div>
                        <div className="eyebrow">Observed</div>
                        <p className="small-copy" style={{color: 'var(--ink)'}}>{finding.observed}</p>
                      </div>
                      {finding.whyBroken && (
                        <div>
                          <div className="eyebrow">Why It Impacts Users</div>
                          <p className="small-copy">{finding.whyBroken}</p>
                        </div>
                      )}
                      {finding.confirmReason && (
                        <div>
                          <div className="eyebrow">Second-Pass Confirmation</div>
                          <p className="small-copy muted">{finding.confirmReason}</p>
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>
    );
  };

  const renderLinkedIncidents = () => {
    if (!incidents.length) return null;
    return (
      <div className="card">
        <div className="card-header">
          <h3>Linked Issues ({incidents.length})</h3>
        </div>
        <div className="card-body">
          <div className="list-stack">
            {incidents.map(inc => (
              <div
                key={inc.id}
                className="list-row list-row-clickable"
                role="button"
                tabIndex={0}
                onClick={() => openIncident(inc.id)}
                onKeyDown={e => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    openIncident(inc.id);
                  }
                }}
              >
                <div className="min-w-0 stack-sm" style={{gap: 4}}>
                  <div className="row-gap">
                    <Severity value={inc.severity} />
                    <Badge value={inc.status} />
                    <span className="chip">{humanSurface(inc.surface)}</span>
                  </div>
                  <strong style={{overflowWrap: 'anywhere'}}>{inc.title}</strong>
                  {inc.location && <code className="small-copy">{inc.location}</code>}
                </div>
                <span className="btn btn-secondary btn-xs">Open →</span>
              </div>
            ))}
          </div>
        </div>
      </div>
    );
  };

  return (
    <div className="drawer-backdrop" role="dialog" aria-modal="true" aria-label={`${humanEngine(d.engine)} run details`} onClick={onClose}>
      <aside className="drawer" onClick={e => e.stopPropagation()}>
        <div className="drawer-head">
          <div className="min-w-0" style={{flex: '1 1 220px'}}>
            <div className="row-gap">
              <Badge value={d.status} />
              <span className="chip mono">{String(d.id ?? '').slice(0, 8)}</span>
              <span className="small-copy muted">{ago(d.created_at)}</span>
            </div>
            <h2 style={{marginTop: 8}}>{humanEngine(d.engine)}</h2>
          </div>
          <div className="row-gap" style={{flexShrink: 0}}>
            {isReplayable && (
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => openReplay(d.id)}>
                <IconFilm size={14} /> Watch Replay →
              </button>
            )}
            <CopyButton
              label="Copy for Agent"
              variant="primary"
              size="sm"
              text={buildRunAgentPrompt(d)}
            />
            <button type="button" className="btn btn-ghost btn-icon" aria-label="Close detail drawer" onClick={onClose}>
              <IconX size={18} />
            </button>
          </div>
        </div>

        <div className="drawer-body">
          {d.id && !['queued', 'running'].includes(d.status) && <div style={{marginBottom: 12}}><ExportShareBar kind="job" id={d.id} /></div>}
          <div className="tab-bar" role="tablist" aria-label="Run sections">
            <button type="button" role="tab" aria-selected={jobTab === 'summary'} className={'tab-btn' + (jobTab === 'summary' ? ' active' : '')} onClick={() => setJobTab('summary')}>
              Summary
            </button>
            <button type="button" role="tab" aria-selected={jobTab === 'findings'} className={'tab-btn' + (jobTab === 'findings' ? ' active' : '')} onClick={() => setJobTab('findings')}>
              Findings ({findingsCount})
            </button>
            <button type="button" role="tab" aria-selected={jobTab === 'evidence'} className={'tab-btn' + (jobTab === 'evidence' ? ' active' : '')} onClick={() => setJobTab('evidence')}>
              Evidence ({artifacts.length})
            </button>
            <button type="button" role="tab" aria-selected={jobTab === 'raw'} className={'tab-btn' + (jobTab === 'raw' ? ' active' : '')} onClick={() => setJobTab('raw')}>
              Raw JSON
            </button>
          </div>

          {drawerError && (
            <div className="alert alert-error" role="alert" style={{marginBottom: 14}}>
              <IconAlert size={16} />
              <span>{drawerError}</span>
            </div>
          )}
          {drawerNotice && (
            <div className="alert alert-ok" role="status" style={{marginBottom: 14}}>
              <IconCheck size={16} />
              <div className="row-between" style={{flex: 1}}>
                <span>{drawerNotice.text}</span>
                {drawerNotice.runId && (
                  <button type="button" className="btn btn-secondary btn-xs" onClick={() => openRun(drawerNotice.runId!)}>
                    Open Run →
                  </button>
                )}
              </div>
            </div>
          )}

          {jobTab === 'summary' && (
            <div className="stack">
              <div className={`alert ${d.status === 'failed' ? 'alert-error' : d.status === 'blocked' ? 'alert-warn' : d.status === 'passed' ? 'alert-ok' : 'alert-info'}`}>
                <IconCode size={16} />
                <span>{d.result?.summary || 'Run queued or currently executing. Live results appear automatically.'}</span>
              </div>

              <div className="stat-grid">
                <div className="stat-card">
                  <span className="stat-label">Device</span>
                  <span className="small-copy" style={{fontWeight: 600, overflowWrap: 'anywhere'}}>
                    {d.device_id || d.input?.deviceId || 'Headless / Server'}
                  </span>
                </div>
                <div className="stat-card">
                  <span className="stat-label">Surface</span>
                  <span className="small-copy" style={{fontWeight: 600}}>
                    {humanSurface(d.surface || d.input?.surface || inferSurfaceFromEngine(d.engine))}
                  </span>
                </div>
                <div className="stat-card">
                  <span className="stat-label">Timing</span>
                  <span className="small-copy" style={{fontWeight: 600}}>
                    {durationMs !== null ? fmtDuration(durationMs) : ago(d.created_at)}
                  </span>
                  <span className="stat-meta">Updated {ago(d.updated_at)}</span>
                </div>
                <div className={`stat-card ${failedAssertions.length > 0 ? 'stat-bad' : passedAssertions.length > 0 ? 'stat-ok' : ''}`}>
                  <span className="stat-label">Assertions</span>
                  <strong className="stat-value" style={{fontSize: 20}}>
                    {passedAssertions.length} / {assertions.length}
                  </strong>
                  <span className="stat-meta">{failedAssertions.length} failed</span>
                </div>
              </div>

              {renderUxSection()}
              {renderLinkedIncidents()}

              {assertions.length > 0 && (
                <div className="card">
                  <div className="card-header">
                    <div className="row-gap">
                      <h3>Assertions Breakdown</h3>
                      <span className="chip chip-ok">{passedAssertions.length} passed</span>
                      <span className={`chip ${failedAssertions.length > 0 ? 'chip-bad' : ''}`}>{failedAssertions.length} failed</span>
                      {otherAssertions.length > 0 && <span className="chip chip-warn">{otherAssertions.length} other</span>}
                    </div>
                    <div className="row-gap">
                      {(['all', 'failed', 'passed'] as const).map(f => (
                        <button
                          key={f}
                          type="button"
                          className={`btn btn-xs ${assertionFilter === f ? 'btn-primary' : 'btn-secondary'}`}
                          onClick={() => setAssertionFilter(f)}
                        >
                          {f === 'all' ? 'All' : f === 'failed' ? `Failed (${failedAssertions.length})` : `Passed (${passedAssertions.length})`}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="card-body" style={{padding: 0}}>
                    <Scroll>
                      <table className="data-table">
                        <thead>
                          <tr>
                            <th>Status</th>
                            <th>Surface &amp; Location</th>
                            <th>Check</th>
                            <th>Issue</th>
                          </tr>
                        </thead>
                        <tbody>
                          {visibleAssertions.map((a, idx) => {
                            const probe = a.details?.probe ?? {};
                            const incId = a.details?.incidentId;
                            return (
                              <tr key={a.probe_key ? `${a.probe_key}-${idx}` : idx}>
                                <td><Badge value={a.status} /></td>
                                <td>
                                  <div className="stack-sm" style={{gap: 2}}>
                                    <span className="small-copy muted">{humanSurface(probe.surface)}</span>
                                    <code>{probe.location || '—'}</code>
                                  </div>
                                </td>
                                <td>
                                  <div className="stack-sm" style={{gap: 2}}>
                                    <span>{probe.defectClass || a.status}</span>
                                    {probe.deviceProfile && <small className="muted">{probe.deviceProfile}</small>}
                                  </div>
                                </td>
                                <td>
                                  {incId ? (
                                    <button type="button" className="link-btn mono" onClick={() => openIncident(incId)}>
                                      {String(incId).slice(0, 8)} →
                                    </button>
                                  ) : (
                                    <span className="muted">—</span>
                                  )}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </Scroll>
                    {filteredAssertions.length > 40 && !showAllAssertions && (
                      <div style={{padding: '10px 14px', borderTop: '1px solid var(--border)'}}>
                        <button type="button" className="btn btn-secondary btn-xs" onClick={() => setShowAllAssertions(true)}>
                          Show all {filteredAssertions.length} assertions
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {(canReproduce || canCancel) && (
                <div className="card">
                  <div className="card-body row-gap">
                    {canReproduce && (
                      <button type="button" className="btn btn-secondary btn-sm" onClick={handleRerunJob}>
                        <IconPlay size={14} /> Re-run
                      </button>
                    )}
                    {canCancel && (
                      <button type="button" className="btn btn-danger btn-sm" onClick={handleCancelJob}>
                        <IconX size={14} /> Cancel Run
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}

          {jobTab === 'findings' && (
            <div className="stack">
              {findingsCount === 0 ? (
                <EmptyState
                  title="No defects found in this run"
                  body="All recorded assertions passed without linked issues or visual UX regressions."
                />
              ) : (
                <>
                  {renderUxSection()}
                  {renderLinkedIncidents()}
                  {failedAssertions.length > 0 && (
                    <div className="card">
                      <div className="card-header">
                        <h3>Failed Assertions ({failedAssertions.length})</h3>
                      </div>
                      <div className="card-body">
                        <div className="list-stack">
                          {failedAssertions.map((a, idx) => {
                            const probe = a.details?.probe ?? {};
                            const incId = a.details?.incidentId;
                            return (
                              <div key={idx} className="list-row">
                                <div className="min-w-0 stack-sm" style={{gap: 4}}>
                                  <div className="row-gap">
                                    <Badge value="failed" />
                                    <span className="chip">{humanSurface(probe.surface)}</span>
                                    {probe.defectClass && <code>{probe.defectClass}</code>}
                                  </div>
                                  <code style={{display: 'inline-block', maxWidth: '100%'}}>{probe.location || 'unknown'}</code>
                                  {probe.deviceProfile && (
                                    <span className="small-copy muted">Profile: {probe.deviceProfile}</span>
                                  )}
                                </div>
                                {incId && (
                                  <button type="button" className="btn btn-secondary btn-xs" onClick={() => openIncident(incId)}>
                                    Open Issue →
                                  </button>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {jobTab === 'evidence' && <Evidence artifacts={artifacts} />}

          {jobTab === 'raw' && (
            <div className="stack-sm">
              <div className="row-between">
                <span className="small-copy muted">
                  {artifacts.length} artifact(s) · {fmtBytes(artifacts.reduce((n, a) => n + Number(a.size ?? 0), 0))}
                </span>
                <CopyButton label="Copy JSON" size="xs" text={rawJson} />
              </div>
              <pre style={{maxHeight: '65vh'}}>{rawJson}</pre>
            </div>
          )}
        </div>
      </aside>

      <Lightbox src={zoom?.src ?? null} title={zoom?.title} onClose={() => setZoom(null)} />
    </div>
  );
}
