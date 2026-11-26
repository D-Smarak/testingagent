import {useCallback, useEffect, useMemo, useState} from 'react';
import {buildIncidentAgentPrompt} from '../agent-export.ts';
import {ago, humanSurface, v2Projects} from '../api.ts';
import {Badge, CopyButton, EmptyState, Lightbox, Modal, Severity} from '../components.tsx';
import {IconAlert, IconFilm, IconRefresh, IconSearch} from '../icons.tsx';

type StageKey = 'needs_decision' | 'triage' | 'in_fix' | 'resolved';
type CardTypeFilter = 'all' | 'decision_card' | 'incident' | 'quarantined_test';

const STAGES: {key: StageKey; title: string; subtitle: string}[] = [
  {key: 'needs_decision', title: 'Needs Decision', subtitle: 'Owner Decision Cards waiting for input'},
  {key: 'triage', title: 'Confirmed Bugs', subtitle: 'Open bugs & unverified generated tests'},
  {key: 'in_fix', title: 'Being Fixed', subtitle: 'Fixes in progress & 3/3 verified tests'},
  {key: 'resolved', title: 'Done & Verified', subtitle: 'Resolved bugs, answered decisions & promoted tests'},
];

const DEFAULT_CHOICES = [
  {id: 'confirm-bug', label: 'Confirm Bug', effect: 'file-bug' as const},
  {id: 'accept-rule', label: 'Save Permanent Rule', effect: 'accept-rule' as const},
  {id: 'defer', label: 'Defer', effect: 'defer' as const},
];

const EFFECT_LABEL: Record<string, string> = {
  'file-bug': 'Confirm Bug',
  'accept-rule': 'Save Permanent Rule',
  defer: 'Defer',
  deferred: 'Deferred',
};

const EFFECT_CLASS: Record<string, string> = {
  'file-bug': 'btn-danger',
  'accept-rule': 'btn-success',
  defer: 'btn-ghost',
  deferred: 'btn-ghost',
};

const PAGE_SIZE = 25;

type BoardItem = {
  itemType: 'decision_card' | 'incident' | 'quarantined_test';
  id: string;
  stage: StageKey;
  title: string;
  status: string;
  severity: string | null;
  surface: string | null;
  location: string | null;
  screenshotUrl: string | null;
  updatedAt: string;
  data: any;
};

function unpackColumn(rawCol: any, stage: StageKey): BoardItem[] {
  if (!rawCol) return [];
  if (Array.isArray(rawCol)) {
    return rawCol.map((item: any) => {
      const data = item?.data ? {...item.data, id: item.data.id ?? item.id} : item;
      const itemType: BoardItem['itemType'] =
        item?.itemType === 'decision_card' || item?.itemType === 'quarantined_test'
          ? item.itemType
          : 'incident';
      return {
        itemType,
        id: String(item?.id ?? data?.id ?? ''),
        stage,
        title: String(item?.title ?? data?.title ?? data?.name ?? ''),
        status: String(item?.status ?? data?.status ?? ''),
        severity: item?.severity ?? data?.severity ?? null,
        surface: item?.surface ?? data?.surface ?? null,
        location: item?.location ?? data?.location ?? data?.route ?? null,
        screenshotUrl: item?.screenshotUrl ?? data?.screenshotUrl ?? null,
        updatedAt: String(item?.updatedAt ?? data?.updated_at ?? ''),
        data,
      };
    });
  }
  const out: BoardItem[] = [];
  for (const dc of Array.isArray(rawCol.decisionCards) ? rawCol.decisionCards : []) {
    out.push({
      itemType: 'decision_card',
      id: dc.id,
      stage,
      title: dc.title ?? '',
      status: dc.status ?? 'open',
      severity: null,
      surface: dc.api_observation ? 'api' : 'android',
      location: dc.route ?? null,
      screenshotUrl: dc.screenshotUrl ?? null,
      updatedAt: dc.updated_at ?? '',
      data: dc,
    });
  }
  for (const inc of Array.isArray(rawCol.incidents) ? rawCol.incidents : []) {
    out.push({
      itemType: 'incident',
      id: inc.id,
      stage,
      title: inc.title ?? '',
      status: inc.status ?? 'detected',
      severity: inc.severity ?? 'P2',
      surface: inc.surface ?? 'legacy',
      location: inc.location ?? null,
      screenshotUrl: inc.screenshotUrl ?? null,
      updatedAt: inc.updated_at ?? '',
      data: inc,
    });
  }
  for (const qt of Array.isArray(rawCol.quarantinedTests) ? rawCol.quarantinedTests : []) {
    out.push({
      itemType: 'quarantined_test',
      id: qt.id,
      stage,
      title: qt.name ?? qt.test_key ?? '',
      status: qt.status ?? 'quarantined',
      severity: null,
      surface: qt.format === 'flutter-dart' ? 'flutter' : 'android',
      location: qt.promoted_path ?? qt.test_key ?? null,
      screenshotUrl: null,
      updatedAt: qt.updated_at ?? '',
      data: qt,
    });
  }
  return out;
}

export function Kanban({
  data,
  projectName,
  api,
  action,
  openIncident,
  openReplay,
}: {
  data: any;
  projectName: string;
  api: (u: string, b?: unknown, m?: string) => Promise<any>;
  action: (fn: () => Promise<any>, opts?: {rethrow?: boolean}) => Promise<void>;
  openIncident: (id: string) => void;
  openReplay: (id: string) => void;
}) {
  const v2 = v2Projects(data?.projects ?? []);
  const activeProject = projectName || v2[0]?.name || data?.projects?.[0]?.name || '';

  const [board, setBoard] = useState<any>(null);
  const [quarantineContentById, setQuarantineContentById] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [notice, setNotice] = useState('');

  const [search, setSearch] = useState('');
  const [typeFilter, setTypeFilter] = useState<CardTypeFilter>('all');
  const [sevFilter, setSevFilter] = useState<string>('all');

  const [cardNotes, setCardNotes] = useState<Record<string, string>>({});
  const [dragging, setDragging] = useState<{id: string; fromStage: StageKey} | null>(null);
  const [dragOverStage, setDragOverStage] = useState<StageKey | null>(null);
  const [colLimits, setColLimits] = useState<Record<StageKey, number>>({
    needs_decision: PAGE_SIZE,
    triage: PAGE_SIZE,
    in_fix: PAGE_SIZE,
    resolved: PAGE_SIZE,
  });

  const [zoom, setZoom] = useState<{src: string; title: string} | null>(null);
  const [rejectTarget, setRejectTarget] = useState<{id: string; name: string} | null>(null);
  const [rejectReason, setRejectReason] = useState('');

  const load = useCallback(async () => {
    if (!activeProject) {
      setBoard(null);
      setLoadError('');
      return;
    }
    setLoading(true);
    setLoadError('');
    try {
      const enc = encodeURIComponent(activeProject);
      const [res, qRows] = await Promise.all([
        api('/projects/' + enc + '/kanban'),
        api('/projects/' + enc + '/quarantine').catch(() => []),
      ]);
      setBoard(res);
      const map: Record<string, string> = {};
      if (Array.isArray(qRows)) {
        for (const r of qRows) if (r?.id && typeof r.content === 'string') map[r.id] = r.content;
      }
      setQuarantineContentById(map);
    } catch (e: any) {
      setLoadError(String(e?.message ?? 'Could not load board'));
      setBoard(null);
    } finally {
      setLoading(false);
    }
  }, [api, activeProject]);

  useEffect(() => {
    setColLimits({
      needs_decision: PAGE_SIZE,
      triage: PAGE_SIZE,
      in_fix: PAGE_SIZE,
      resolved: PAGE_SIZE,
    });
    void load();
  }, [load]);

  const runAction = (fn: () => Promise<any>, message: string) =>
    void action(async () => {
      setLoadError('');
      await fn();
      setNotice(message);
      await load();
    });

  const moveIncident = (id: string, nextStage: StageKey, title?: string) => {
    const label = STAGES.find(s => s.key === nextStage)?.title ?? nextStage;
    runAction(
      () => api('/incidents/' + encodeURIComponent(id) + '/kanban', {stage: nextStage}, 'PATCH'),
      title ? `Moved "${title}" to ${label}` : `Moved issue to ${label}`,
    );
  };

  const columns = board?.columns ?? {};
  const qLower = search.trim().toLowerCase();

  const filteredByStage = useMemo(() => {
    const out = {} as Record<StageKey, BoardItem[]>;
    for (const s of STAGES) {
      const rawItems = unpackColumn(columns[s.key], s.key);
      out[s.key] = rawItems.filter(item => {
        if (typeFilter !== 'all' && item.itemType !== typeFilter) return false;
        if (sevFilter !== 'all') {
          if (item.itemType !== 'incident') return false;
          if (String(item.severity ?? 'P2').toUpperCase() !== sevFilter) return false;
        }
        if (qLower) {
          const d = item.data ?? {};
          const hay = [
            item.title,
            item.location,
            item.surface,
            d.summary,
            d.defect_class,
            d.device_profile,
            d.test_key,
          ]
            .filter(Boolean)
            .join(' ')
            .toLowerCase();
          if (!hay.includes(qLower)) return false;
        }
        return true;
      });
    }
    return out;
  }, [columns, typeFilter, sevFilter, qLower]);

  return (
    <section className="stack">
      <div className="page-head">
        <div>
          <h1>Board</h1>
          <p className="page-subtitle">
            Triage decisions, confirmed bugs, fixes in progress, and verified tests.
          </p>
        </div>
        <div className="page-actions">
          {board?.counts && (
            <span className="chip tabular">{board.counts.total ?? 0} total items</span>
          )}
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void load()} disabled={loading || !activeProject}>
            <IconRefresh size={14} /> {loading ? 'Refreshing…' : 'Reload'}
          </button>
        </div>
      </div>

      <div className="filter-bar">
        <div className="search-wrap">
          <IconSearch size={15} />
          <input
            type="search"
            value={search}
            onChange={e => setSearch(e.target.value)}
            placeholder="Search bugs, routes, tests…"
            aria-label="Search board items"
          />
        </div>
        <select
          aria-label="Filter card type"
          value={typeFilter}
          onChange={e => setTypeFilter(e.target.value as CardTypeFilter)}
        >
          <option value="all">All types</option>
          <option value="decision_card">Decisions</option>
          <option value="incident">Bugs</option>
          <option value="quarantined_test">Tests</option>
        </select>
        <select
          aria-label="Filter severity"
          value={sevFilter}
          onChange={e => setSevFilter(e.target.value)}
        >
          <option value="all">All severities</option>
          <option value="P0">P0</option>
          <option value="P1">P1</option>
          <option value="P2">P2</option>
          <option value="P3">P3</option>
        </select>
      </div>

      {notice && (
        <div className="alert alert-ok" role="status">
          <span>{notice}</span>
        </div>
      )}
      {loadError && (
        <div className="alert alert-error" role="alert">
          <IconAlert size={16} />
          <span>{loadError}</span>
        </div>
      )}

      {!activeProject ? (
        <EmptyState title="No project selected" body="Register or select a project to inspect its triage board." />
      ) : loading && !board ? (
        <div className="card">
          <div className="card-body">
            <p className="muted">Loading board…</p>
          </div>
        </div>
      ) : (
        <div className="kanban-board">
          {STAGES.map(stage => {
            const items = filteredByStage[stage.key];
            const limit = colLimits[stage.key] ?? PAGE_SIZE;
            const visible = items.slice(0, limit);
            const remaining = Math.max(0, items.length - visible.length);
            const isDropTarget = dragOverStage === stage.key && dragging?.fromStage !== stage.key;

            return (
              <div
                key={stage.key}
                className={`kanban-col kanban-col-${stage.key}${isDropTarget ? ' kanban-col-drop' : ''}`}
                onDragOver={e => {
                  if (!dragging) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = 'move';
                  if (dragOverStage !== stage.key) setDragOverStage(stage.key);
                }}
                onDragLeave={e => {
                  if (!e.currentTarget.contains(e.relatedTarget as Node)) {
                    setDragOverStage(prev => (prev === stage.key ? null : prev));
                  }
                }}
                onDrop={e => {
                  e.preventDefault();
                  const droppedId = e.dataTransfer.getData('text/plain') || dragging?.id;
                  const from = dragging?.fromStage;
                  setDragOverStage(null);
                  setDragging(null);
                  if (droppedId && from !== stage.key) {
                    moveIncident(droppedId, stage.key);
                  }
                }}
              >
                <div className="kanban-col-head">
                  <div className="min-w-0">
                    <h2 style={{fontSize: 14}}>{stage.title}</h2>
                    <small className="muted" style={{display: 'block', marginTop: 2}}>{stage.subtitle}</small>
                  </div>
                  <span className="badge tabular">{items.length}</span>
                </div>

                <div className="kanban-list">
                  {items.length === 0 && (
                    <p className="muted small-copy" style={{padding: '12px 4px', textAlign: 'center'}}>
                      Nothing in {stage.title.toLowerCase()}.
                    </p>
                  )}

                  {visible.map(item => {
                    const shotUrl = item.screenshotUrl || item.data?.screenshotUrl || null;

                    if (item.itemType === 'decision_card') {
                      const card = item.data;
                      const route = card.route ?? card.screen?.route ?? '';
                      const steps: string[] = Array.isArray(card.minimal_steps)
                        ? card.minimal_steps
                        : Array.isArray(card.minimalSteps)
                          ? card.minimalSteps
                          : [];
                      const apiObs = card.api_observation ?? card.apiObservation ?? null;
                      const citation = card.brd_citation ?? card.brdCitation ?? '';
                      const choices: Array<{id: string; label: string; effect: 'file-bug' | 'accept-rule' | 'defer'}> =
                        Array.isArray(card.choices) && card.choices.length ? card.choices : DEFAULT_CHOICES;
                      const isOpen = !card.status || card.status === 'open' || card.status === 'deferred';
                      const note = cardNotes[card.id] ?? '';

                      return (
                        <article key={'dc-' + card.id} className="k-card k-card-decision">
                          <div className="row-gap">
                            <span className="badge badge-needs_decision">Decision</span>
                            {card.status && card.status !== 'open' && <Badge value={card.status} />}
                            {route && <code className="small-copy">{route}</code>}
                          </div>

                          <div className="k-card-title">{card.title || 'Owner decision required'}</div>
                          {card.summary && <p className="small-copy" style={{overflowWrap: 'anywhere'}}>{card.summary}</p>}

                          {shotUrl && (
                            <button
                              type="button"
                              onClick={() => setZoom({src: shotUrl, title: card.title || 'Decision screenshot'})}
                              style={{border: 0, padding: 0, background: 'transparent', width: '100%', display: 'block'}}
                              aria-label="Enlarge decision screenshot"
                            >
                              <img className="k-card-thumb" src={shotUrl} alt={card.title || 'Decision screenshot'} loading="lazy" />
                            </button>
                          )}

                          {apiObs && (
                            <div className="row-gap">
                              <span
                                className={
                                  'badge ' +
                                  (Number(apiObs.status) >= 500
                                    ? 'badge-5xx'
                                    : Number(apiObs.status) >= 400
                                      ? 'badge-4xx'
                                      : 'badge-2xx')
                                }
                              >
                                {apiObs.method ?? 'HTTP'} {apiObs.status ?? '—'}
                              </span>
                              {apiObs.path && <code className="small-copy">{apiObs.path}</code>}
                            </div>
                          )}

                          {steps.length > 0 && (
                            <details open={isOpen && steps.length <= 4}>
                              <summary className="small-copy muted" style={{cursor: 'pointer'}}>
                                Steps to reproduce ({steps.length})
                              </summary>
                              <ol className="small-copy" style={{margin: '6px 0 0', paddingLeft: 18}}>
                                {steps.map((step, i) => (
                                  <li key={i} style={{overflowWrap: 'anywhere'}}>{step}</li>
                                ))}
                              </ol>
                            </details>
                          )}

                          {citation && (
                            <p className="small-copy muted" style={{overflowWrap: 'anywhere'}}>
                              <strong>Rule:</strong> {citation}
                            </p>
                          )}

                          {card.job_id && (
                            <div>
                              <button
                                type="button"
                                className="btn btn-secondary btn-xs"
                                onClick={() => openReplay(card.job_id)}
                              >
                                <IconFilm size={13} /> Watch Replay
                              </button>
                            </div>
                          )}

                          {isOpen ? (
                            <div className="stack-sm" style={{marginTop: 2}}>
                              <input
                                type="text"
                                placeholder="Optional note for audit & rules…"
                                value={note}
                                onChange={e => setCardNotes(prev => ({...prev, [card.id]: e.target.value}))}
                                aria-label={'Owner note for ' + (card.title || 'decision card')}
                              />
                              <div className="row-gap">
                                {choices.map(c => {
                                  const canonical = EFFECT_LABEL[c.effect] ?? c.label;
                                  return (
                                    <button
                                      key={c.id}
                                      type="button"
                                      className={'btn btn-xs ' + (EFFECT_CLASS[c.effect] ?? 'btn-secondary')}
                                      title={c.label}
                                      onClick={() =>
                                        runAction(
                                          () =>
                                            api('/decision-cards/' + encodeURIComponent(card.id) + '/answer', {
                                              choiceId: c.id,
                                              effect: c.effect,
                                              note: note.trim() || undefined,
                                            }),
                                          `Recorded decision (${canonical}) for "${card.title}"`,
                                        )
                                      }
                                    >
                                      {canonical}
                                    </button>
                                  );
                                })}
                              </div>
                            </div>
                          ) : (
                            <div className="stack-sm" style={{gap: 2}}>
                              <small className="muted">
                                Decision: <strong>{EFFECT_LABEL[card.status] ?? card.status}</strong>
                                {card.answered_at ? ` · ${ago(card.answered_at)}` : ''}
                              </small>
                              {card.owner_note && (
                                <p className="small-copy" style={{overflowWrap: 'anywhere'}}>“{card.owner_note}”</p>
                              )}
                            </div>
                          )}
                        </article>
                      );
                    }

                    if (item.itemType === 'quarantined_test') {
                      const qt = item.data;
                      const passed = Number(qt.replay_passed ?? qt.replayPassed ?? 0);
                      const trials = Number(qt.replay_trials ?? qt.replayTrials ?? 0);
                      const verified3of3 = passed >= 3 && passed === trials;
                      const formatLabel =
                        qt.format === 'flutter-dart'
                          ? 'Flutter Dart'
                          : qt.format === 'maestro-yaml'
                            ? 'Maestro YAML'
                            : qt.format ?? 'Test';
                      const closed = ['promoted', 'rejected'].includes(qt.status);
                      const codeContent = qt.content ?? quarantineContentById[qt.id] ?? '';
                      const testTitle = qt.name || qt.test_key || 'Generated test';

                      return (
                        <article key={'qt-' + qt.id} className="k-card k-card-quarantine">
                          <div className="row-gap">
                            <span className={`badge ${verified3of3 ? 'badge-verified' : trials > 0 && passed < trials ? 'badge-failed' : 'badge-quarantined'}`}>
                              Auto-generated test · {passed}/{trials} verified
                            </span>
                            <Badge value={qt.status || 'quarantined'} />
                          </div>

                          <div className="k-card-title">{testTitle}</div>

                          <div className="row-gap small-copy muted">
                            <span className="chip">{formatLabel}</span>
                            <span>{qt.steps_count ?? 0} steps</span>
                            {qt.original_steps && qt.original_steps > (qt.steps_count ?? 0) && (
                              <span>(shrunk from {qt.original_steps})</span>
                            )}
                            {qt.device_profile && <span>· {qt.device_profile}</span>}
                          </div>

                          {codeContent && (
                            <details>
                              <summary className="small-copy muted" style={{cursor: 'pointer'}}>
                                Preview {formatLabel} code
                              </summary>
                              <pre style={{marginTop: 6, maxHeight: 200}}>{codeContent}</pre>
                            </details>
                          )}

                          {qt.promoted_path && (
                            <div className="small-copy">
                              Promoted: <code>{qt.promoted_path}</code>
                            </div>
                          )}

                          {!closed ? (
                            <div className="row-gap" style={{marginTop: 2}}>
                              <button
                                type="button"
                                className="btn btn-success btn-xs"
                                disabled={!verified3of3}
                                title={verified3of3 ? 'Promote verified test to permanent suite' : 'Requires 3/3 passing replays before promotion'}
                                onClick={() =>
                                  runAction(
                                    () => api('/quarantine/' + encodeURIComponent(qt.id) + '/promote', {}),
                                    `Promoted "${testTitle}"`,
                                  )
                                }
                              >
                                Promote
                              </button>
                              <button
                                type="button"
                                className="btn btn-danger-soft btn-xs"
                                onClick={() => {
                                  setRejectReason('');
                                  setRejectTarget({id: qt.id, name: testTitle});
                                }}
                              >
                                Reject
                              </button>
                            </div>
                          ) : (
                            qt.reviewer_note && (
                              <p className="small-copy muted" style={{overflowWrap: 'anywhere'}}>
                                “{qt.reviewer_note}”
                              </p>
                            )
                          )}
                        </article>
                      );
                    }

                    // item.itemType === 'incident'
                    const inc = item.data;
                    return (
                      <article
                        key={'inc-' + inc.id}
                        className="k-card k-card-incident"
                        draggable
                        onDragStart={e => {
                          e.dataTransfer.setData('text/plain', inc.id);
                          e.dataTransfer.effectAllowed = 'move';
                          setDragging({id: inc.id, fromStage: stage.key});
                        }}
                        onDragEnd={() => {
                          setDragging(null);
                          setDragOverStage(null);
                        }}
                      >
                        <div className="row-between">
                          <div className="row-gap">
                            <Severity value={inc.severity} />
                            <Badge value={inc.status || 'detected'} />
                            <span className="small-copy muted tabular">×{inc.occurrence_count ?? 1}</span>
                          </div>
                          <CopyButton
                            size="xs"
                            label="Agent"
                            title="Copy bug brief for coding agent"
                            onClick={async () => {
                              const full = await api('/incidents/' + encodeURIComponent(inc.id)).catch(() => inc);
                              return buildIncidentAgentPrompt(full, activeProject);
                            }}
                          />
                        </div>

                        {shotUrl && (
                          <button
                            type="button"
                            onClick={() => setZoom({src: shotUrl, title: inc.title})}
                            style={{border: 0, padding: 0, background: 'transparent', width: '100%', display: 'block'}}
                            aria-label={'Enlarge screenshot for ' + inc.title}
                          >
                            <img className="k-card-thumb" src={shotUrl} alt={inc.title} loading="lazy" />
                          </button>
                        )}

                        <button
                          type="button"
                          className="link-btn k-card-title"
                          onClick={() => openIncident(inc.id)}
                          title={inc.title}
                        >
                          {inc.title}
                        </button>

                        <div className="row-gap">
                          <span className="chip">{humanSurface(inc.surface)}</span>
                          {inc.location && <code className="small-copy">{inc.location}</code>}
                        </div>

                        <div className="row-between" style={{marginTop: 2}}>
                          <small className="muted min-w-0 truncate" style={{maxWidth: '52%'}}>
                            {inc.device_profile ? `${inc.device_profile} · ` : ''}
                            {ago(inc.updated_at)}
                          </small>
                          <select
                            aria-label={'Stage for ' + inc.title}
                            value={stage.key}
                            onChange={e => moveIncident(inc.id, e.target.value as StageKey, inc.title)}
                            style={{padding: '3px 7px', fontSize: 11.5, maxWidth: '48%'}}
                          >
                            {STAGES.map(s => (
                              <option key={s.key} value={s.key}>{s.title}</option>
                            ))}
                          </select>
                        </div>
                      </article>
                    );
                  })}

                  {remaining > 0 && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-xs"
                      onClick={() =>
                        setColLimits(prev => ({
                          ...prev,
                          [stage.key]: (prev[stage.key] ?? PAGE_SIZE) + PAGE_SIZE,
                        }))
                      }
                    >
                      Show more ({remaining} remaining)
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      <Modal
        open={Boolean(rejectTarget)}
        title="Reject Generated Test"
        subtitle={rejectTarget ? `Reject "${rejectTarget.name}" from quarantine.` : undefined}
        onClose={() => setRejectTarget(null)}
        footer={
          <>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setRejectTarget(null)}>
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-danger btn-sm"
              onClick={() => {
                if (!rejectTarget) return;
                const target = rejectTarget;
                const note = rejectReason.trim() || undefined;
                setRejectTarget(null);
                runAction(
                  () => api('/quarantine/' + encodeURIComponent(target.id) + '/reject', {note}),
                  `Rejected "${target.name}"`,
                );
              }}
            >
              Reject Test
            </button>
          </>
        }
      >
        <label className="field">
          <span>Optional reviewer reason</span>
          <textarea
            rows={3}
            value={rejectReason}
            onChange={e => setRejectReason(e.target.value)}
            placeholder="Why is this test flaky, duplicate, or invalid? (optional)…"
          />
        </label>
      </Modal>

      <Lightbox src={zoom?.src ?? null} title={zoom?.title} onClose={() => setZoom(null)} />
    </section>
  );
}
