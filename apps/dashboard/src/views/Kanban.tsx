import React, {useCallback, useEffect, useState} from 'react';
import {ago, v2Projects} from '../api.ts';
import {Badge, Severity} from '../components.tsx';

type StageKey = 'needs_decision' | 'triage' | 'in_fix' | 'resolved';

type StageMeta = {
  key: StageKey;
  title: string;
  subtitle: string;
};

const STAGES: StageMeta[] = [
  {key: 'needs_decision', title: 'Needs Decision', subtitle: 'Owner review & ambiguous behaviors'},
  {key: 'triage', title: 'Triage / Confirmed', subtitle: 'Confirmed defects & quarantined tests'},
  {key: 'in_fix', title: 'In Fix / Verifying', subtitle: 'Active fixes & 3/3 replay checks'},
  {key: 'resolved', title: 'Resolved / Promoted', subtitle: 'Closed findings, locked rules & promoted tests'},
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

function unpackColumn(rawCol: any): {decisionCards: any[]; incidents: any[]; quarantinedTests: any[]} {
  if (!rawCol) return {decisionCards: [], incidents: [], quarantinedTests: []};
  if (Array.isArray(rawCol)) {
    const decisionCards: any[] = [];
    const incidents: any[] = [];
    const quarantinedTests: any[] = [];
    for (const item of rawCol) {
      const row = item?.data ? {...item.data, id: item.data.id ?? item.id} : item;
      if (item?.itemType === 'decision_card') decisionCards.push(row);
      else if (item?.itemType === 'quarantined_test') quarantinedTests.push(row);
      else if (item?.itemType === 'incident') incidents.push(row);
    }
    return {decisionCards, incidents, quarantinedTests};
  }
  return {
    decisionCards: Array.isArray(rawCol.decisionCards) ? rawCol.decisionCards : [],
    incidents: Array.isArray(rawCol.incidents) ? rawCol.incidents : [],
    quarantinedTests: Array.isArray(rawCol.quarantinedTests) ? rawCol.quarantinedTests : [],
  };
}

export function Kanban({
  data,
  api,
  action,
  openIncident,
}: {
  data: any;
  api: (u: string, b?: unknown, m?: string) => Promise<any>;
  action: (fn: () => Promise<any>) => void;
  openIncident: (id: string) => void;
}) {
  const v2 = v2Projects(data.projects ?? []);
  const projectList = v2.length ? v2 : (data.projects ?? []);
  const [project, setProject] = useState<string>(projectList[0]?.name ?? '');
  const [board, setBoard] = useState<any>(null);
  const [quarantineContentById, setQuarantineContentById] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [notice, setNotice] = useState('');
  const [cardNotes, setCardNotes] = useState<Record<string, string>>({});
  const [testNotes, setTestNotes] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!project && projectList[0]?.name) setProject(projectList[0].name);
  }, [projectList.length]);

  const load = useCallback(async () => {
    if (!project) return;
    setLoading(true);
    setLoadError('');
    try {
      const enc = encodeURIComponent(project);
      const [res, qRows] = await Promise.all([
        api('/projects/' + enc + '/kanban'),
        api('/projects/' + enc + '/quarantine').catch(() => []),
      ]);
      setBoard(res);
      if (Array.isArray(qRows)) {
        const map: Record<string, string> = {};
        for (const r of qRows) if (r?.id && typeof r.content === 'string') map[r.id] = r.content;
        setQuarantineContentById(map);
      }
    } catch (e: any) {
      setLoadError(String(e?.message ?? 'Could not load Kanban board'));
      setBoard(null);
    } finally {
      setLoading(false);
    }
  }, [api, project]);

  useEffect(() => {
    load();
  }, [load]);

  const run = (fn: () => Promise<any>, message: string) =>
    action(async () => {
      await fn();
      setNotice(message);
      await load();
    });

  const columns = board?.columns ?? {};

  return (
    <section className="kanban-section">
      <div className="section-head">
        <div>
          <h1>QA Control Kanban</h1>
          <p className="muted">
            Review ambiguous behavior in plain English, move incidents through triage, and promote 3/3 verified regression tests.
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
          <button type="button" onClick={load} disabled={loading}>
            {loading ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>
      </div>

      {notice && <p className="banner banner-ok" role="status">{notice}</p>}
      {loadError && <p className="error" role="alert">{loadError}</p>}

      {!project ? (
        <p className="muted">No projects registered yet.</p>
      ) : loading && !board ? (
        <p className="muted">Loading Kanban board…</p>
      ) : (
        <div className="kanban-grid">
          {STAGES.map((stage, stageIdx) => {
            const {decisionCards, incidents, quarantinedTests} = unpackColumn(columns[stage.key]);
            const total = decisionCards.length + incidents.length + quarantinedTests.length;

            return (
              <div key={stage.key} className={'kanban-col kanban-col-' + stage.key}>
                <div className="kanban-col-head">
                  <div>
                    <h2>{stage.title}</h2>
                    <small className="muted">{stage.subtitle}</small>
                  </div>
                  <span className="count-pill">{total}</span>
                </div>

                <div className="kanban-col-body">
                  {total === 0 && <p className="kanban-empty">Nothing in {stage.title.toLowerCase()}.</p>}

                  {decisionCards.map((card: any) => {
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
                      <article key={'dc-' + card.id} className="kanban-card decision-card">
                        <div className="card-meta">
                          <span className="badge badge-decision">Decision Card</span>
                          {card.status && card.status !== 'open' && <Badge value={card.status} />}
                          {route && <code className="route-chip">{route}</code>}
                        </div>

                        <h3>{card.title || 'Owner decision required'}</h3>
                        {card.summary && <p className="card-summary">{card.summary}</p>}

                        {apiObs && (
                          <div className="api-obs">
                            <span className={'http-badge ' + (Number(apiObs.status) >= 500 ? 'http-5xx' : Number(apiObs.status) >= 400 ? 'http-4xx' : 'http-2xx')}>
                              {apiObs.method ?? 'HTTP'} {apiObs.status ?? '—'}
                            </span>
                            <code>{apiObs.path ?? ''}</code>
                            {apiObs.durationMs !== undefined && <small className="muted">{apiObs.durationMs} ms</small>}
                          </div>
                        )}

                        {steps.length > 0 && (
                          <details className="card-steps" open={isOpen && steps.length <= 5}>
                            <summary>Minimal steps ({steps.length})</summary>
                            <ol>
                              {steps.map((s, idx) => (
                                <li key={idx}>{s}</li>
                              ))}
                            </ol>
                          </details>
                        )}

                        {citation && (
                          <p className="card-citation">
                            <strong>BRD:</strong> {citation}
                          </p>
                        )}

                        {isOpen ? (
                          <div className="decision-actions">
                            <input
                              type="text"
                              className="note-input"
                              placeholder="Optional owner note (saved to audit & rule log)…"
                              value={note}
                              onChange={e => setCardNotes(prev => ({...prev, [card.id]: e.target.value}))}
                              aria-label={'Owner note for ' + (card.title || 'decision card')}
                            />
                            <div className="choice-buttons">
                              {choices.map(c => {
                                const canonical = EFFECT_LABEL[c.effect] ?? c.label;
                                const showSub = c.label && c.label.toLowerCase() !== canonical.toLowerCase();
                                return (
                                  <button
                                    key={c.id}
                                    type="button"
                                    className={'btn-sm ' + (EFFECT_CLASS[c.effect] ?? '')}
                                    title={c.label}
                                    onClick={() =>
                                      run(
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
                                    {showSub ? <small className="choice-hint"> · {c.label}</small> : null}
                                  </button>
                                );
                              })}
                            </div>
                          </div>
                        ) : (
                          <div className="card-answered">
                            <small className="muted">
                              Decision: <strong>{EFFECT_LABEL[card.status] ?? card.status}</strong>
                              {card.answered_at ? ' · ' + ago(card.answered_at) : ''}
                            </small>
                            {card.owner_note && <p className="owner-note">“{card.owner_note}”</p>}
                          </div>
                        )}
                      </article>
                    );
                  })}

                  {incidents.map((inc: any) => (
                    <article key={'inc-' + inc.id} className="kanban-card incident-card">
                      <div className="card-meta">
                        <Severity value={inc.severity} />
                        <Badge value={inc.status || 'detected'} />
                        {inc.surface && <span className="chip">{inc.surface}</span>}
                        <span className="muted">×{inc.occurrence_count ?? 1}</span>
                      </div>

                      <h3>
                        <button type="button" className="link card-title-btn" onClick={() => openIncident(inc.id)}>
                          {inc.title}
                        </button>
                      </h3>

                      {inc.location && (
                        <p className="card-loc">
                          <code>{inc.location}</code>
                        </p>
                      )}

                      <div className="card-foot">
                        <small className="muted">
                          {inc.device_profile ? inc.device_profile + ' · ' : ''}
                          {ago(inc.updated_at)}
                        </small>
                        <div className="stage-mover">
                          {stageIdx > 0 && (
                            <button
                              type="button"
                              className="btn-xs btn-ghost"
                              title={'Move to ' + STAGES[stageIdx - 1].title}
                              aria-label={'Move incident back to ' + STAGES[stageIdx - 1].title}
                              onClick={() =>
                                run(
                                  () => api('/incidents/' + encodeURIComponent(inc.id) + '/kanban', {stage: STAGES[stageIdx - 1].key}, 'PATCH'),
                                  `Moved "${inc.title}" to ${STAGES[stageIdx - 1].title}`,
                                )
                              }
                            >
                              ←
                            </button>
                          )}
                          <select
                            className="stage-select"
                            aria-label={'Stage for ' + inc.title}
                            value={stage.key}
                            onChange={e => {
                              const nextStage = e.target.value as StageKey;
                              const label = STAGES.find(s => s.key === nextStage)?.title ?? nextStage;
                              run(
                                () => api('/incidents/' + encodeURIComponent(inc.id) + '/kanban', {stage: nextStage}, 'PATCH'),
                                `Moved "${inc.title}" to ${label}`,
                              );
                            }}
                          >
                            {STAGES.map(s => (
                              <option key={s.key} value={s.key}>{s.title}</option>
                            ))}
                          </select>
                          {stageIdx < STAGES.length - 1 && (
                            <button
                              type="button"
                              className="btn-xs btn-ghost"
                              title={'Move to ' + STAGES[stageIdx + 1].title}
                              aria-label={'Move incident forward to ' + STAGES[stageIdx + 1].title}
                              onClick={() =>
                                run(
                                  () => api('/incidents/' + encodeURIComponent(inc.id) + '/kanban', {stage: STAGES[stageIdx + 1].key}, 'PATCH'),
                                  `Moved "${inc.title}" to ${STAGES[stageIdx + 1].title}`,
                                )
                              }
                            >
                              →
                            </button>
                          )}
                        </div>
                      </div>
                    </article>
                  ))}

                  {quarantinedTests.map((qt: any) => {
                    const passed = Number(qt.replay_passed ?? qt.replayPassed ?? 0);
                    const trials = Number(qt.replay_trials ?? qt.replayTrials ?? 0);
                    const verified3of3 = passed >= 3 && passed === trials;
                    const formatLabel =
                      qt.format === 'flutter-dart'
                        ? 'Flutter Dart'
                        : qt.format === 'maestro-yaml'
                          ? 'Maestro YAML'
                          : (qt.format ?? 'Test');
                    const closed = ['promoted', 'rejected'].includes(qt.status);
                    const scoreClass = verified3of3 ? 'score-ok' : trials > 0 && passed < trials ? 'score-bad' : 'score-pending';
                    const qNote = testNotes[qt.id] ?? '';
                    const codeContent = qt.content ?? quarantineContentById[qt.id] ?? '';

                    return (
                      <article key={'qt-' + qt.id} className="kanban-card quarantine-card">
                        <div className="card-meta">
                          <span className="badge badge-format">{formatLabel}</span>
                          <span className={'badge ' + scoreClass} title="Deterministic replay pass score (requires 3/3 to promote)">
                            {passed}/{trials} replay
                          </span>
                          <Badge value={qt.status || 'quarantined'} />
                        </div>

                        <h3>{qt.name || qt.test_key}</h3>

                        <p className="card-sub">
                          <small className="muted">
                            {qt.kind ?? 'test'} · {qt.steps_count ?? 0} steps
                            {qt.original_steps && qt.original_steps > (qt.steps_count ?? 0)
                              ? ` (shrunk from ${qt.original_steps})`
                              : ''}
                            {qt.device_profile ? ` · ${qt.device_profile}` : ''}
                          </small>
                        </p>

                        {codeContent && (
                          <details className="code-toggle">
                            <summary>Preview {formatLabel} code</summary>
                            <pre className="code-preview">{codeContent}</pre>
                          </details>
                        )}

                        {qt.promoted_path && (
                          <p className="card-loc">
                            <small>Promoted: <code>{qt.promoted_path}</code></small>
                          </p>
                        )}

                        {!closed ? (
                          <div className="decision-actions">
                            <input
                              type="text"
                              className="note-input"
                              placeholder="Optional reviewer note…"
                              value={qNote}
                              onChange={e => setTestNotes(prev => ({...prev, [qt.id]: e.target.value}))}
                              aria-label={'Reviewer note for ' + (qt.name || 'quarantined test')}
                            />
                            <div className="choice-buttons">
                              <button
                                type="button"
                                className="btn-sm btn-success"
                                disabled={!verified3of3}
                                title={verified3of3 ? 'Promote verified test to permanent suite' : 'Requires 3/3 passing deterministic replays before promotion'}
                                onClick={() =>
                                  run(
                                    () => api('/quarantine/' + encodeURIComponent(qt.id) + '/promote', {note: qNote.trim() || undefined}),
                                    `Promoted "${qt.name || qt.test_key}"`,
                                  )
                                }
                              >
                                Promote
                              </button>
                              <button
                                type="button"
                                className="btn-sm btn-danger"
                                onClick={() =>
                                  run(
                                    () => api('/quarantine/' + encodeURIComponent(qt.id) + '/reject', {note: qNote.trim() || undefined}),
                                    `Rejected "${qt.name || qt.test_key}"`,
                                  )
                                }
                              >
                                Reject
                              </button>
                            </div>
                          </div>
                        ) : (
                          qt.reviewer_note && <p className="owner-note">“{qt.reviewer_note}”</p>
                        )}
                      </article>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
