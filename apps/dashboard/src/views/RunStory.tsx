import React, {useEffect, useMemo, useState} from 'react';
import {ExportShareBar} from '../export-share.tsx';
import {api, fmtDuration, humanEngine} from '../api.ts';
import {BackBar, Empty, GalleryLightbox, LazyImg, TechToggle, useTechMode, when} from '../friendly.tsx';
import {buildRunMap, explainBlocked, plainTitle, promptRunIdOf, routeCoverage, screenName, type RunMap} from '../plain.ts';
import {describeSession} from './Sessions.tsx';
import {RunEvidence} from './RunEvidence.tsx';

/** One test run, told simply: what it did, the map of screens it visited, how much of the app it covered, a timeline. */

const NODE_W = 132;
const NODE_H = 210;
const GAP_X = 70;
const GAP_Y = 24;
const MAX_NODES = 40;

export function statusWords(status?: string): {label: string; tone: string} {
  switch (status) {
    case 'passed': return {label: 'Finished, no problems found', tone: 'fr-pill-ok'};
    case 'failed': return {label: 'Finished, problems found', tone: 'fr-pill-bad'};
    case 'running': return {label: 'Running now', tone: 'fr-pill-info'};
    case 'queued': return {label: 'Waiting to start', tone: 'fr-pill-info'};
    case 'blocked': return {label: 'Could not run', tone: 'fr-pill-warn'};
    case 'cancelled': return {label: 'Stopped', tone: ''};
    default: return {label: String(status ?? 'Unknown'), tone: ''};
  }
}

export function MapGraph({map, shotUrl, onPick}: {map: RunMap; shotUrl: (id: string) => string; onPick: (id: string, label: string) => void}) {
  const nodes = map.nodes.slice(0, MAX_NODES);
  const pos = new Map(nodes.map(n => [n.route, {x: n.level * (NODE_W + GAP_X), y: n.col * (NODE_H + GAP_Y)}]));
  const w = map.levels * (NODE_W + GAP_X);
  const h = Math.max(1, ...nodes.map(n => n.col + 1)) * (NODE_H + GAP_Y);
  return (
    <div className="fr-map" tabIndex={0} aria-label="Map of screens visited. Scroll sideways to see more.">
      <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} role="img" aria-label={`${nodes.length} screens visited`}>
        <defs><marker id="arr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z" fill="currentColor" /></marker></defs>
        {map.edges.map(e => {
          const a = pos.get(e.from); const b = pos.get(e.to);
          if (!a || !b) return null;
          const x1 = a.x + NODE_W; const y1 = a.y + 80; const x2 = b.x; const y2 = b.y + 80;
          const back = b.x <= a.x;
          const d = back ? `M ${a.x + NODE_W / 2} ${a.y + NODE_H - 20} C ${a.x + NODE_W / 2} ${h - 4}, ${b.x + NODE_W / 2} ${h - 4}, ${b.x + NODE_W / 2} ${b.y + NODE_H - 20}`
            : `M ${x1} ${y1} C ${x1 + GAP_X / 2} ${y1}, ${x2 - GAP_X / 2} ${y2}, ${x2} ${y2}`;
          return <path key={e.from + e.to} d={d} className="fr-edge" fill="none" markerEnd="url(#arr)" strokeWidth={Math.min(4, 1 + e.count / 2)} />;
        })}
        {nodes.map(n => {
          const p = pos.get(n.route)!;
          return (
            <g key={n.route} transform={`translate(${p.x},${p.y})`} className={`fr-node ${n.defects ? 'bad' : ''}`}>
              <rect width={NODE_W} height={NODE_H - 20} rx="12" />
              {n.shotId
                ? <image href={shotUrl(n.shotId)} x="6" y="6" width={NODE_W - 12} height={NODE_H - 76} preserveAspectRatio="xMidYMin slice" onClick={() => onPick(n.shotId!, n.label)} style={{cursor: 'zoom-in'}} />
                : <text x={NODE_W / 2} y="80" textAnchor="middle" className="fr-node-none">No picture</text>}
              <text x="8" y={NODE_H - 56} className="fr-node-label">{n.label.length > 18 ? n.label.slice(0, 17) + '…' : n.label}</text>
              <text x="8" y={NODE_H - 38} className="fr-node-sub">{n.visits}×{n.defects ? ` · ⚠ ${n.defects}` : ''}</text>
            </g>
          );
        })}
      </svg>
      {map.nodes.length > MAX_NODES && <p className="fr-muted">Showing the first {MAX_NODES} of {map.nodes.length} screens.</p>}
    </div>
  );
}

export function RunStory({id, data, projectName, onRetry, onLaunch, openReplay}: {id: string; data: any; projectName: string; onRetry: (jobId: string) => Promise<void>; onLaunch: () => void; openReplay: (jobId: string) => void}) {
  const [job, setJob] = useState<any>(null);
  const [replay, setReplay] = useState<any>(null);
  const [err, setErr] = useState('');
  const [zoom, setZoom] = useState<number | null>(null);
  const [cmp, setCmp] = useState('');
  const [cmpReplay, setCmpReplay] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const [tech] = useTechMode();

  const load = () => api('/jobs/' + id).then(setJob).catch(e => setErr(e.message));
  useEffect(() => { setJob(null); setReplay(null); setErr(''); void load(); api(`/jobs/${id}/replay`).then(setReplay).catch(() => setReplay({}));
  }, [id]);
  // Following a run: refresh every few seconds while it is waiting or running.
  const active = job && ['queued', 'running'].includes(job.status);
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => { void load(); api(`/jobs/${id}/replay`).then(setReplay).catch(() => undefined); }, 5000);
    return () => clearInterval(t);
  }, [active, id]);
  useEffect(() => { setCmpReplay(null); if (cmp) api(`/jobs/${cmp}/replay`).then(setCmpReplay).catch(() => setCmpReplay({})); }, [cmp]);
  // D-43: the run digest of the prompt run this job belongs to (made a few minutes after every part has finished).
  const [runDigest, setRunDigest] = useState<any>(null);
  const [digestOpen, setDigestOpen] = useState(false);
  const promptId = job ? promptRunIdOf(job) : undefined;
  useEffect(() => {
    setRunDigest(null);
    if (promptId && !active) api(`/digests/run/${promptId}`).then(setRunDigest).catch(() => setRunDigest(null));
  }, [promptId, active]);

  const steps: any[] = replay?.alignedSteps ?? [];
  const map = useMemo(() => buildRunMap(steps), [steps]);
  const project = (data.projects ?? []).find((p: any) => p.name === projectName);
  const featureMap = replay?.featureMap?.length ? replay.featureMap : project?.config?.featureMap ?? [];
  const cov = useMemo(() => routeCoverage(map.nodes.map(n => n.route), featureMap), [map, featureMap]);
  const shots: any[] = replay?.screenshots ?? [];
  const shotUrl = (sid: string) => `/api/v1/artifacts/${sid}`;
  const lightItems = shots.map(s => ({url: s.url, caption: s.name}));
  const zoomTo = (sid: string) => { const i = shots.findIndex(s => s.id === sid); if (i >= 0) setZoom(i); };
  const others = (data.jobs ?? []).filter((j: any) => j.id !== id && job && j.engine === job.engine && j.project_id === job.project_id).slice(0, 15);
  const cmpMap = useMemo(() => buildRunMap(cmpReplay?.alignedSteps ?? []), [cmpReplay]);

  if (err) return <div className="fr-page"><BackBar label="Test runs" /><Empty title="Could not open this run" body={err} action={<a className="fr-btn" href="#Sessions">Back to test runs</a>} /></div>;
  if (!job) return <div className="fr-page"><BackBar label="Test runs" /><p className="fr-muted" role="status">Loading…</p></div>;
  const st = statusWords(job.status);
  const blockedHelp = job.status === 'blocked' ? explainBlocked(job.result?.summary, job.result?.details) : undefined;
  // D-42: the other jobs of the same prompt run (two users on two devices, plus any two-device check), shown together.
  const runId = promptRunIdOf(job);
  const linked = runId ? (data.jobs ?? []).filter((j: any) => promptRunIdOf(j) === runId).sort((a: any, b: any) => String(a.idempotency_key ?? '').localeCompare(String(b.idempotency_key ?? ''))) : [];
  const found: any[] = job.incidents ?? [];
  const dur = fmtDuration(new Date(job.updated_at).getTime() - new Date(job.created_at).getTime());
  const cmpOnlyA = cmp && cmpReplay ? map.nodes.filter(n => !cmpMap.nodes.some(m => m.route === n.route)) : [];
  const cmpOnlyB = cmp && cmpReplay ? cmpMap.nodes.filter(n => !map.nodes.some(m => m.route === n.route)) : [];

  return (
    <div className="fr-page">
      <BackBar label="Test runs" right={<a className="fr-btn" href={`#report/run/${id}`}>Share report</a>} />
      <h1 className="fr-h1">{describeSession(job)}</h1>
      <div className="fr-card-top"><span className={`fr-pill ${st.tone}`}>{st.label}</span><span className="fr-muted">Started {when(job.created_at)}{!active && ` · took ${dur}`}</span></div>
      {active && <p className="fr-muted" role="status">This page updates by itself while the test runs.</p>}
      {job.result?.summary && <p className="fr-lead">{job.result.summary}</p>}
      {typeof job.result?.details?.learnedThisRun === 'string' && <p className="fr-muted">{job.result.details.learnedThisRun}</p>}
      {blockedHelp && (
        <div className="alert" role="note" aria-label="Why it could not run">
          <p><b>Why:</b> {blockedHelp.why}</p>
          <p><b>What fixes it:</b> {blockedHelp.fix}</p>
        </div>
      )}
      {linked.length > 1 && (
        <section aria-label="Linked run">
          <h2 className="fr-h2">This run ({linked.length} parts)</h2>
          {job.input?.promptRun?.text && <p className="fr-muted">Asked: “{job.input.promptRun.text}”</p>}
          <ul className="fr-list">
            {linked.map((j: any) => (
              <li key={j.id}>
                {j.id === id ? <b>{j.engine === 'mobile-scenario' ? 'Two-device check' : `Account ${j.input?.authRole ?? '—'}`}</b>
                  : <a href={`#run/${j.id}`}>{j.engine === 'mobile-scenario' ? 'Two-device check' : `Account ${j.input?.authRole ?? '—'}`}</a>}
                <span className="fr-muted"> · {j.device_id ?? '—'}{j.input?.peer ? ` · talks only to @${j.input.peer.username}` : ''} · {statusWords(j.status).label}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
      {promptId && !active && (
        <section aria-label="Run digest">
          <h2 className="fr-h2">Run digest</h2>
          {runDigest ? (
            <>
              <p className="fr-muted">
                {runDigest.summary?.counts ? `${runDigest.summary.counts.newGroups} new and ${runDigest.summary.counts.repeatGroups} repeat problem group(s) · ${runDigest.summary.counts.selfIssues} TestingAgent issue(s)` : 'Digest ready'} · made {when(runDigest.created_at)}
              </p>
              <button type="button" className="fr-btn" aria-expanded={digestOpen} onClick={() => setDigestOpen(o => !o)}>{digestOpen ? 'Hide the digest' : 'Read the digest'}</button>
              {digestOpen && <pre className="digest-markdown" style={{whiteSpace: 'pre-wrap', maxHeight: 480, overflow: 'auto', padding: '10px 12px'}}>{runDigest.markdown}</pre>}
            </>
          ) : <p className="fr-muted">The digest of this run is made a few minutes after every part has finished.</p>}
        </section>
      )}
      <div className="fr-actions">
        <button type="button" className="fr-btn fr-btn-primary" disabled={busy || active} onClick={async () => { setBusy(true); try { await onRetry(id); } finally { setBusy(false); } }}>Run this test again</button>
        <button type="button" className="fr-btn" onClick={onLaunch}>Start a different test</button>
      </div>
      {!active && <ExportShareBar kind="job" id={id} tone="friendly" />}

      {tech && (
        <section className="fr-techbar" aria-label="Technical run tools">
          <div className="fr-techbar-row">
            <label className="fr-field fr-techbar-field">Compare with
              <select className="fr-input" aria-label="Compare with" value={cmp} onChange={e => setCmp(e.target.value)}>
                <option value="">Choose a run…</option>{others.map((j: any) => <option key={j.id} value={j.id}>{when(j.created_at)} · {j.status} · {j.id.slice(0, 8)}</option>)}
              </select>
            </label>
            <button type="button" className="fr-btn" onClick={() => openReplay(id)}>Replay inspector</button>
            <button type="button" className="fr-btn" disabled={busy || active} onClick={async () => { setBusy(true); try { await onRetry(id); } finally { setBusy(false); } }}>Re-run, same settings</button>
          </div>
          {cmp && !cmpReplay && <p className="fr-muted" role="status">Loading the other run…</p>}
          {cmp && cmpReplay && <div><p><b>Only in this run:</b> {cmpOnlyA.map(n => n.label).join(', ') || 'nothing'}</p><p><b>Only in the other run:</b> {cmpOnlyB.map(n => n.label).join(', ') || 'nothing'}</p><p className="fr-muted">Screens: {map.nodes.length} here, {cmpMap.nodes.length} there.</p></div>}
        </section>
      )}

      <FeatureCoverageSection fc={job.result?.details?.featureCoverage} />

      <section>
        <h2 className="fr-h2">Problems found {found.length ? `(${found.length})` : ''}</h2>
        {found.length ? <ul className="fr-list">{found.map(b => <li key={b.id}><a href={`#bug/${b.id}`}>{plainTitle(b)}</a><span className="fr-muted"> · {screenName(b.location)}</span></li>)}</ul>
          : <p className="fr-muted">{active ? 'Nothing so far.' : 'No problems were recorded in this run.'}</p>}
      </section>

      <section>
        <h2 className="fr-h2">Map of screens visited</h2>
        {!replay ? <p className="fr-muted" role="status">Loading map…</p> : map.nodes.length
          ? <><MapGraph map={map} shotUrl={shotUrl} onPick={sid => zoomTo(sid)} />
            <p className="fr-muted">Arrows show how the tester moved from screen to screen. Red outlines had problems. Tap a picture to enlarge it.</p></>
          : <Empty title="No map for this run" body="Maps are drawn for runs that explore the app screen by screen. This run did not record screen changes." />}
      </section>

      <section>
        <h2 className="fr-h2">How much of the app was covered</h2>
        <p><b>{cov.screens}</b> screen{cov.screens === 1 ? '' : 's'} visited{cov.pct != null && <> · <b>{cov.covered} of {cov.total}</b> app areas ({cov.pct}%)</>}</p>
        {cov.pct != null && <div className="fr-bar" role="progressbar" aria-valuenow={cov.pct} aria-valuemin={0} aria-valuemax={100} aria-label="Area coverage"><span style={{width: `${cov.pct}%`}} /></div>}
        {cov.areas.length > 0 && <ul className="fr-chips">{cov.areas.map(a => <li key={a.name} className={a.hit ? 'hit' : ''}>{a.hit ? '✓' : '○'} {a.name}</li>)}</ul>}
        <details><summary>Screens visited ({map.nodes.length})</summary><ul>{map.nodes.map(n => <li key={n.route}>{n.label} <span className="fr-muted">({n.visits}×{n.defects ? `, ${n.defects} problem(s)` : ''})</span></li>)}</ul></details>
      </section>

      <section>
        <h2 className="fr-h2">Timeline</h2>
        {steps.length ? (
          <ol className="fr-timeline">
            {steps.slice(0, 200).map(s => (
              <li key={s.index} className={s.defects?.length ? 'bad' : ''}>
                <LazyImg className="fr-tl-thumb" src={s.afterShot?.artifact?.url ?? null} alt={`After step ${s.stepNumber}`} onClick={s.afterShot?.artifact?.id ? () => zoomTo(s.afterShot.artifact.id) : undefined} />
                <div><b>{s.plainTitle || 'Step ' + s.stepNumber}</b><div className="fr-muted">{s.plainSummary}</div>
                  {s.defects?.map((d: any) => <div key={d.id} className="fr-tl-bad">Problem: {d.title}</div>)}</div>
              </li>
            ))}
          </ol>
        ) : replay ? <p className="fr-muted">No step-by-step record for this run.</p> : null}
      </section>

      <RunEvidence job={job} />

      <TechToggle>
        <dl className="fr-facts"><dt>Test type</dt><dd>{humanEngine(job.engine)} <code>{job.engine}</code></dd><dt>Run id</dt><dd><code>{job.id}</code></dd><dt>Device</dt><dd><code>{job.device_id ?? '—'}</code></dd><dt>Events</dt><dd>{job.events?.length ?? 0}</dd><dt>Evidence files</dt><dd>{job.artifacts?.length ?? 0}</dd></dl>
        <details><summary>Raw data (JSON)</summary><pre className="fr-pre">{JSON.stringify({...job, events: undefined, artifacts: undefined, input: job.input, result: job.result}, null, 2).slice(0, 20000)}</pre></details>
      </TechToggle>
      <GalleryLightbox items={lightItems} index={zoom} onIndex={setZoom} onClose={() => setZoom(null)} />
    </div>
  );
}

/** D-43: product feature coverage of the run (from the feature catalogue): reached, exercised, not reached, inactive by design. */
export function FeatureCoverageSection({fc}: {fc: any}) {
  if (!fc || typeof fc !== 'object' || !Array.isArray(fc.features)) return null;
  const notReached = fc.features.filter((f: any) => f?.state === 'not-reached');
  const inactive: any[] = Array.isArray(fc.inactiveByDesign) ? fc.inactiveByDesign : [];
  return (
    <section aria-label="Feature coverage">
      <h2 className="fr-h2">Features covered</h2>
      <p className="fr-muted">{typeof fc.line === 'string' ? fc.line : `${fc.reached ?? 0} of ${fc.inScope ?? 0} features reached`}</p>
      {notReached.length > 0 && (
        <details>
          <summary>Not reached in this run ({notReached.length})</summary>
          <ul className="fr-list">{notReached.slice(0, 40).map((f: any) => <li key={f.id}>{f.name}</li>)}</ul>
        </details>
      )}
      {inactive.length > 0 && (
        <details>
          <summary>Not filed: inactive by design ({inactive.length})</summary>
          <ul className="fr-list">{inactive.slice(0, 20).map((x: any, i: number) => <li key={i}>{x.title} <span className="fr-muted">· {x.feature} ({String(x.status ?? '').replace(/-/g, ' ')})</span></li>)}</ul>
        </details>
      )}
    </section>
  );
}
