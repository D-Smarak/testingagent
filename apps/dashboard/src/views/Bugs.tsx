import React, {useEffect, useMemo, useState} from 'react';
import {api} from '../api.ts';
import {Empty, LazyImg, TechToggle, BackBar, when, GalleryLightbox, Sheet, useTechMode} from '../friendly.tsx';
import {bugBucket, confidenceOf, deviceName, featureAreaOf, paginate, plainSteps, plainTitle, screenName, bugReportText, routeFromShotName} from '../plain.ts';
import {CopyButton} from '../components.tsx';
import {ExportShareBar} from '../export-share.tsx';

/**
 * Bugs: the calm home for non-technical bug finders. Each bug is a card in everyday words (title, screenshot, screen,
 * numbered steps, how sure we are, device, time). Severity, evidence levels and signatures sit behind "Technical details".
 */

const PAGE = 12;
const detailCache = new Map<string, Promise<any>>();
export const loadIncident = (id: string) => {
  if (!detailCache.has(id)) detailCache.set(id, api('/incidents/' + id).catch(e => { detailCache.delete(id); throw e; }));
  return detailCache.get(id)!;
};

const TONE: Record<string, string> = {bad: 'fr-pill-bad', warn: 'fr-pill-warn', info: 'fr-pill-info', muted: ''};

export function ConfidencePill({inc}: {inc: any}) {
  const c = confidenceOf(inc);
  return <span className={`fr-pill ${TONE[c.tone]}`} title={c.detail}>{c.label}</span>;
}

function TechFacts({inc}: {inc: any}) {
  return (
    <dl className="fr-facts">
      <dt>Severity</dt><dd>{inc.severity ?? '—'}</dd>
      <dt>Evidence level</dt><dd>{typeof inc.evidence_level === 'number' ? `E${inc.evidence_level}` : 'not ranked'}</dd>
      <dt>Times seen</dt><dd>{inc.occurrence_count ?? 1}</dd>
      <dt>Defect class</dt><dd>{inc.defect_class ?? '—'}</dd>
      <dt>Signature</dt><dd><code>{inc.signature ?? inc.fingerprint ?? '—'}</code></dd>
      <dt>Route</dt><dd><code>{inc.location ?? '—'}</code></dd>
      <dt>Incident id</dt><dd><code>{inc.id}</code></dd>
      <ServerSideFact inc={inc} />
    </dl>
  );
}

const SERVER_SIDE_WORDS: Record<string, string> = {backend: 'Server (backend)', frontend: 'App (frontend)', unknown: 'Not sure'};

/** Y4.1: the staging server's side of the bug, from the log join (a short redacted server line, never raw logs). */
export function ServerSideFact({inc}: {inc: any}) {
  const s = inc?.details?.serverSide;
  if (!s || typeof s !== 'object') return null;
  return (
    <>
      <dt>Server side</dt>
      <dd>
        <b>{SERVER_SIDE_WORDS[s.side] ?? s.side}</b>{s.reason ? ` · ${s.reason}` : ''}
        {s.excerpt && <><br /><code className="fr-server-excerpt">{s.excerpt}</code></>}
      </dd>
    </>
  );
}

/** D-43: the product feature the finding belongs to and what the product inventory says it should do. */
export function FeatureFact({inc}: {inc: any}) {
  const f = inc?.details?.feature;
  if (!f || typeof f !== 'object' || typeof f.name !== 'string') return null;
  return (
    <>
      <dt>Feature</dt>
      <dd><b>{f.name}</b>{f.status && f.status !== 'implemented' ? ` · ${String(f.status).replace(/-/g, ' ')}` : ''}</dd>
      {typeof f.expected === 'string' && f.expected && <><dt>Expected</dt><dd>{f.expected}</dd></>}
    </>
  );
}

function BugCard({inc, tech, featureMap, devices, onZoom}: {inc: any; tech: boolean; featureMap: any[]; devices: any[]; onZoom: (url: string, caption: string) => void}) {
  const [detail, setDetail] = useState<any>(null);
  const [seen, setSeen] = useState(false);
  const ref = React.useRef<HTMLElement>(null);
  useEffect(() => {
    if (!ref.current || typeof IntersectionObserver === 'undefined') { setSeen(true); return; }
    const io = new IntersectionObserver(es => { if (es.some(e => e.isIntersecting)) { setSeen(true); io.disconnect(); } }, {rootMargin: '300px'});
    io.observe(ref.current);
    return () => io.disconnect();
  }, []);
  useEffect(() => { if (seen) loadIncident(inc.id).then(setDetail).catch(() => undefined); }, [seen, inc.id]);
  const shot = detail?.primaryScreenshot?.url ?? null;
  const steps = plainSteps(inc, detail?.decisionCards?.[0]);
  const title = plainTitle(inc);
  return (
    <article className="fr-card fr-card-compact" ref={ref}>
      <LazyImg className="fr-card-thumb" src={shot} alt={`Screenshot for: ${title}`} onClick={shot ? () => onZoom(shot, title) : undefined} />
      <div className="fr-card-body">
        <div className="fr-card-top">
          <ConfidencePill inc={inc} />
          <span className="fr-muted">{when(inc.last_seen_at ?? inc.updated_at)}</span>
        </div>
        <h3 className="fr-card-title"><a href={`#bug/${inc.id}`}>{title}</a></h3>
        <div className="fr-meta">
          <span><b>{screenName(inc.location)}</b> · {featureAreaOf(inc.location, featureMap)}</span>
          <span>{deviceName(inc, detail?.sourceJob, devices)}</span>
        </div>
        <ol className="fr-steps fr-steps-card">{steps.slice(0, 3).map((s, i) => <li key={i}>{s}</li>)}{steps.length > 3 && <li className="fr-muted">…and {steps.length - 3} more</li>}</ol>
        {tech && <TechFacts inc={inc} />}
      </div>
    </article>
  );
}

export function Bugs({data, projectName}: {data: any; projectName: string}) {
  const project = (data.projects ?? []).find((p: any) => p.name === projectName);
  const featureMap: any[] = Array.isArray(project?.config?.featureMap) ? project.config.featureMap : [];
  const [bucket, setBucket] = useState<'all' | 'new' | 'confirmed' | 'closed'>(() => (sessionStorage.getItem('ta_bug_bucket') as any) || 'all');
  const [area, setArea] = useState('');
  const [device, setDevice] = useState('');
  const [q, setQ] = useState('');
  const [page, setPage] = useState(0);
  const [tech] = useTechMode();
  const [filterOpen, setFilterOpen] = useState(false);
  const [zoom, setZoom] = useState<number | null>(null);
  const incidents: any[] = useMemo(() => (data.incidents ?? []).filter((i: any) => !project || i.project_id === project.id), [data.incidents, project?.id]);
  const rows = useMemo(() => incidents.map(i => ({i, bucket: bugBucket(i), area: featureAreaOf(i.location, featureMap), device: deviceName(i, undefined, data.devices)})), [incidents, featureMap, data.devices]);
  const areas = [...new Set(rows.map(r => r.area))].sort();
  const devices = [...new Set(rows.map(r => r.device))].sort();
  const count = (b: string) => rows.filter(r => (b === 'all' ? r.bucket !== 'closed' : r.bucket === b)).length;
  const shown = rows.filter(r => (bucket === 'all' ? r.bucket !== 'closed' : r.bucket === bucket) && (!area || r.area === area) && (!device || r.device === device)
    && (!q || plainTitle(r.i).toLowerCase().includes(q.toLowerCase()) || screenName(r.i.location).toLowerCase().includes(q.toLowerCase())))
    .sort((a, b) => String(b.i.last_seen_at ?? b.i.updated_at).localeCompare(String(a.i.last_seen_at ?? a.i.updated_at)));
  const pg = paginate(shown, page, PAGE);
  const activeFilters = [area, device, q].filter(Boolean).length;
  useEffect(() => setPage(0), [bucket, area, device, q]);
  useEffect(() => sessionStorage.setItem('ta_bug_bucket', bucket), [bucket]);
  const [zoomItems, setZoomItems] = useState<{url: string; caption: string}[]>([]);
  const openZoom = (url: string, caption: string) => { setZoomItems([{url, caption}]); setZoom(0); };

  return (
    <div className="fr-page">
      <header className="fr-head">
        <div>
          <h1 className="fr-h1">Bugs</h1>
          <p className="fr-sub">Problems the testers found. Tap one to see how to spot it yourself.</p>
        </div>
      </header>

      <div className="fr-seg" role="tablist" aria-label="Bug status">
        {([['all', 'Open'], ['new', 'New'], ['confirmed', 'Confirmed'], ['closed', 'Closed']] as const).map(([k, label]) => (
          <button key={k} type="button" role="tab" aria-selected={bucket === k} className={bucket === k ? 'on' : ''} onClick={() => setBucket(k)}>{label} <span className="fr-count">{count(k)}</span></button>
        ))}
      </div>

      <div className="fr-filterbar">
        <button type="button" className="fr-btn" onClick={() => setFilterOpen(true)} aria-haspopup="dialog">Filter{activeFilters ? ` · ${activeFilters}` : ''}</button>
        {activeFilters > 0 && <button type="button" className="fr-link" onClick={() => { setArea(''); setDevice(''); setQ(''); }}>Clear</button>}
        <span className="fr-muted fr-filtercount">{shown.length} bug{shown.length === 1 ? '' : 's'}</span>
      </div>
      <Sheet open={filterOpen} title="Filter bugs" onClose={() => setFilterOpen(false)}>
        <label className="fr-field">Search<input className="fr-input" type="search" placeholder="Words in the bug title or screen" aria-label="Search bugs" value={q} onChange={e => setQ(e.target.value)} /></label>
        <label className="fr-field">Feature area<select className="fr-input" aria-label="Feature area" value={area} onChange={e => setArea(e.target.value)}><option value="">All areas</option>{areas.map(a => <option key={a}>{a}</option>)}</select></label>
        <label className="fr-field">Device<select className="fr-input" aria-label="Device" value={device} onChange={e => setDevice(e.target.value)}><option value="">All devices</option>{devices.map(a => <option key={a}>{a}</option>)}</select></label>
      </Sheet>

      {!shown.length && (rows.length
        ? <Empty title="No bugs match" body="Try a different filter or clear the search." action={<button type="button" className="fr-btn" onClick={() => { setArea(''); setDevice(''); setQ(''); setBucket('all'); }}>Clear filters</button>} />
        : <Empty title="No bugs yet" body="When a test finds a problem it shows up here with a picture and steps. Start a test to look for bugs." action={<a className="fr-btn fr-btn-primary" href="#New">Start a test</a>} />)}

      <div className="fr-grid">
        {pg.items.map(r => <BugCard key={r.i.id} inc={r.i} tech={tech} featureMap={featureMap} devices={data.devices ?? []} onZoom={openZoom} />)}
      </div>

      {pg.pages > 1 && (
        <nav className="fr-pager" aria-label="Pages">
          <button type="button" className="fr-btn" disabled={pg.page === 0} onClick={() => setPage(pg.page - 1)}>‹ Newer</button>
          <span>Page {pg.page + 1} of {pg.pages}</span>
          <button type="button" className="fr-btn" disabled={pg.page >= pg.pages - 1} onClick={() => setPage(pg.page + 1)}>Older ›</button>
        </nav>
      )}
      <GalleryLightbox items={zoomItems} index={zoom} onIndex={setZoom} onClose={() => setZoom(null)} />
    </div>
  );
}

/** One bug, full page: plain story first, technical details and raw data one tap deeper. */
export function BugDetail({id, data, projectName, onRerun}: {id: string; data: any; projectName: string; onRerun: (jobId: string) => void}) {
  const [inc, setInc] = useState<any>(null);
  const [err, setErr] = useState('');
  const [zoom, setZoom] = useState<number | null>(null);
  const project = (data.projects ?? []).find((p: any) => p.name === projectName);
  const featureMap: any[] = Array.isArray(project?.config?.featureMap) ? project.config.featureMap : [];
  useEffect(() => { setInc(null); loadIncident(id).then(setInc).catch(e => setErr(e.message)); }, [id]);
  if (err) return <div className="fr-page"><BackBar label="Bugs" /><Empty title="Could not open this bug" body={err} action={<a className="fr-btn" href="#Bugs">Back to bugs</a>} /></div>;
  if (!inc) return <div className="fr-page"><BackBar label="Bugs" /><p className="fr-muted" role="status">Loading…</p></div>;
  const title = plainTitle(inc);
  const card = inc.decisionCards?.[0];
  const steps = plainSteps(inc, card);
  const imgs: any[] = (inc.artifacts ?? []).filter((a: any) => a.status === 'available' && (a.mime?.startsWith('image/') || /\.(png|jpe?g|webp)$/i.test(a.name ?? ''))).slice(0, 12);
  const items = imgs.map(a => ({url: `/api/v1/artifacts/${a.id}`, caption: screenName(routeFromShotName(a.name, inc.location ? [inc.location] : []))}));
  const conf = confidenceOf(inc);
  const text = bugReportText({title, screen: screenName(inc.location), area: featureAreaOf(inc.location, featureMap), steps, confidence: `${conf.label} (${conf.detail})`, device: deviceName(inc, inc.sourceJob, data.devices), when: when(inc.last_seen_at ?? inc.updated_at)});
  const diag = (inc.diagnoses ?? []).find((d: any) => d.status === 'grounded');
  return (
    <div className="fr-page">
      <BackBar label="Bugs" right={<a className="fr-btn" href={`#report/bug/${inc.id}`}>Share report</a>} />
      <h1 className="fr-h1">{title}</h1>
      <div className="fr-card-top"><ConfidencePill inc={inc} /><span className="fr-muted">{conf.detail} · Found {when(inc.last_seen_at ?? inc.updated_at)}</span></div>
      <div className="fr-detail">
        <section>
          {inc.primaryScreenshot && <LazyImg className="fr-hero" src={inc.primaryScreenshot.url} alt={`Screenshot: ${title}`} onClick={() => { const i = items.findIndex(x => x.url === inc.primaryScreenshot.url); setZoom(i >= 0 ? i : 0); }} />}
          {!inc.primaryScreenshot && <LazyImg className="fr-hero" src={null} alt="" />}
        </section>
        <section>
          <h2 className="fr-h2">How to see it yourself</h2>
          <ol className="fr-steps fr-steps-big">{steps.map((s, i) => <li key={i}>{s}</li>)}</ol>
          <dl className="fr-facts">
            <dt>Screen</dt><dd>{screenName(inc.location)}</dd>
            <dt>Area</dt><dd>{featureAreaOf(inc.location, featureMap)}</dd>
            <dt>Device</dt><dd>{deviceName(inc, inc.sourceJob, data.devices)}</dd>
          </dl>
          {card?.summary && <p>{card.summary}</p>}
          {inc.details?.feature && <dl className="fr-facts"><FeatureFact inc={inc} /></dl>}
          {inc.details?.serverSide && <dl className="fr-facts"><ServerSideFact inc={inc} /></dl>}
          <div className="fr-actions">
            <CopyButton text={text} label="Copy as text" />
            {inc.sourceJob?.id && <a className="fr-btn" href={`#run/${inc.sourceJob.id}`}>See the test run</a>}
          </div>
          <ExportShareBar kind="incident" id={inc.id} tone="friendly" />
        </section>
      </div>
      {items.length > 1 && (
        <section><h2 className="fr-h2">More pictures</h2>
          <div className="fr-strip">{items.map((it, i) => <LazyImg key={it.url} src={it.url} alt={it.caption} onClick={() => setZoom(i)} />)}</div></section>
      )}
      <TechToggle>
        <TechFacts inc={inc} />
        {diag && <><h3 className="fr-h3">Likely cause</h3><p>{diag.summary}</p>{diag.rootCause && <p><b>Root cause:</b> {diag.rootCause}</p>}{diag.suggestedFix && <p><b>Suggested fix:</b> {diag.suggestedFix}</p>}</>}
        <h3 className="fr-h3">Seen in {inc.occurrences?.length ?? 0} run(s)</h3>
        <ul>{(inc.occurrences ?? []).slice(0, 10).map((o: any) => <li key={o.job_id + o.seen_at}><a href={`#run/${o.job_id}`}>{when(o.seen_at)}</a> <span className="fr-muted">{o.summary}</span></li>)}</ul>
        {inc.sourceJob?.id && <button type="button" className="fr-btn" onClick={() => onRerun(inc.sourceJob.id)}>Re-run this check</button>}
        <details><summary>Raw data (JSON)</summary><pre className="fr-pre">{JSON.stringify({...inc, artifacts: undefined}, null, 2).slice(0, 20000)}</pre></details>
      </TechToggle>
      <GalleryLightbox items={items} index={zoom} onIndex={setZoom} onClose={() => setZoom(null)} />
    </div>
  );
}
