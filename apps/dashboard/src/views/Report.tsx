import React, {useEffect, useMemo, useRef, useState} from 'react';
import {api, fmtDuration} from '../api.ts';
import {BackBar, Empty, LazyImg, when} from '../friendly.tsx';
import {CopyButton} from '../components.tsx';
import {bugReportText, buildRunMap, confidenceOf, deviceName, featureAreaOf, plainSteps, plainTitle, redactForShare as R, routeCoverage, screenName} from '../plain.ts';
import {loadIncident} from './Bugs.tsx';
import {describeSession} from './Sessions.tsx';
import {statusWords} from './RunStory.tsx';

/**
 * Read-only report pages (one per bug, one per run) made to be printed, saved as PDF, copied as text or saved as a file.
 * Every string goes through redactForShare (emails, phones, tokens, secrets). No ids, signatures, logs or raw JSON appear.
 * Screenshots can contain real people's data, so they are OFF until the reader turns them on, and never go into the saved file.
 */

function Chrome({title, children, text, fileName, shots, setShots, hasShots}: {title: string; children: React.ReactNode; text: string; fileName: string; shots: boolean; setShots: (v: boolean) => void; hasShots: boolean}) {
  const ref = useRef<HTMLElement>(null);
  const save = () => {
    const el = ref.current!.cloneNode(true) as HTMLElement;
    el.querySelectorAll('img,svg,button,.fr-noprint').forEach(n => n.remove());
    const html = `<!doctype html><html lang="en"><meta charset="utf-8"><title>${R(title).replace(/</g, '&lt;')}</title><style>body{font:16px/1.5 -apple-system,system-ui,sans-serif;max-width:720px;margin:24px auto;padding:0 16px;color:#111}h1{font-size:26px}ol li{margin:6px 0}</style><body>${el.innerHTML}</body></html>`;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([html], {type: 'text/html'}));
    a.download = fileName;
    a.click();
    URL.revokeObjectURL(a.href);
  };
  return (
    <div className="fr-page fr-report-page">
      <div className="fr-noprint"><BackBar label="Back" title="Report" /></div>
      <div className="fr-toolbar fr-noprint">
        <button type="button" className="fr-btn fr-btn-primary" onClick={() => window.print()}>Print or save as PDF</button>
        <CopyButton text={text} label="Copy as text" />
        <button type="button" className="fr-btn" onClick={save}>Save as file</button>
        <CopyButton text={location.href} label="Copy link" />
        {hasShots && <label className="fr-switch"><input type="checkbox" checked={shots} onChange={e => setShots(e.target.checked)} /> <span>Include screenshots</span></label>}
      </div>
      <p className="fr-note fr-noprint">The link opens this report for people signed in to this dashboard. For anyone else, use the saved file or PDF. Emails, phone numbers and tokens are hidden. Screenshots may show real people, so check them before sharing.</p>
      <article ref={ref} className="fr-report">{children}</article>
    </div>
  );
}

export function BugReport({id, data, projectName}: {id: string; data: any; projectName: string}) {
  const [inc, setInc] = useState<any>(null);
  const [err, setErr] = useState('');
  const [shots, setShots] = useState(false);
  useEffect(() => { loadIncident(id).then(setInc).catch(e => setErr(e.message)); }, [id]);
  const project = (data.projects ?? []).find((p: any) => p.name === projectName);
  const featureMap: any[] = Array.isArray(project?.config?.featureMap) ? project.config.featureMap : [];
  if (err) return <div className="fr-page"><BackBar /><Empty title="Report not available" body={err} /></div>;
  if (!inc) return <div className="fr-page"><BackBar /><p className="fr-muted" role="status">Loading…</p></div>;
  const title = R(plainTitle(inc));
  const steps = plainSteps(inc, inc.decisionCards?.[0]).map(R);
  const conf = confidenceOf(inc);
  const f = {title, screen: R(screenName(inc.location)), area: R(featureAreaOf(inc.location, featureMap)), steps, confidence: `${conf.label} (${conf.detail})`, device: R(deviceName(inc, inc.sourceJob, data.devices)), when: when(inc.last_seen_at ?? inc.updated_at)};
  return (
    <Chrome title={title} text={bugReportText(f)} fileName="bug-report.html" shots={shots} setShots={setShots} hasShots={!!inc.primaryScreenshot}>
      <p className="fr-eyebrow">Bug report</p>
      <h1 className="fr-h1">{title}</h1>
      <p><b>{conf.label}</b> · {conf.detail}</p>
      <dl className="fr-facts"><dt>Screen</dt><dd>{f.screen}</dd><dt>Area</dt><dd>{f.area}</dd><dt>Device</dt><dd>{f.device}</dd><dt>Found</dt><dd>{f.when}</dd></dl>
      <h2 className="fr-h2">Steps to reproduce</h2>
      <ol className="fr-steps fr-steps-big">{steps.map((s, i) => <li key={i}>{s}</li>)}</ol>
      {inc.decisionCards?.[0]?.summary && <p>{R(inc.decisionCards[0].summary)}</p>}
      {shots && inc.primaryScreenshot && <LazyImg className="fr-hero" src={inc.primaryScreenshot.url} alt="Screenshot of the bug" />}
    </Chrome>
  );
}

export function RunReport({id, data, projectName}: {id: string; data: any; projectName: string}) {
  const [job, setJob] = useState<any>(null);
  const [replay, setReplay] = useState<any>(null);
  const [err, setErr] = useState('');
  const [shots, setShots] = useState(false);
  useEffect(() => { api('/jobs/' + id).then(setJob).catch(e => setErr(e.message)); api(`/jobs/${id}/replay`).then(setReplay).catch(() => setReplay({})); }, [id]);
  const steps: any[] = replay?.alignedSteps ?? [];
  const map = useMemo(() => buildRunMap(steps), [steps]);
  const project = (data.projects ?? []).find((p: any) => p.name === projectName);
  const cov = routeCoverage(map.nodes.map(n => n.route), replay?.featureMap?.length ? replay.featureMap : project?.config?.featureMap);
  if (err) return <div className="fr-page"><BackBar /><Empty title="Report not available" body={err} /></div>;
  if (!job) return <div className="fr-page"><BackBar /><p className="fr-muted" role="status">Loading…</p></div>;
  const title = R(describeSession(job));
  const st = statusWords(job.status).label;
  const found: any[] = job.incidents ?? [];
  const dur = fmtDuration(new Date(job.updated_at).getTime() - new Date(job.created_at).getTime());
  const lines = [`Test run: ${title}`, `Result: ${st}`, `Started: ${when(job.created_at)} (took ${dur})`, `Screens visited: ${cov.screens}${cov.pct != null ? `, ${cov.covered} of ${cov.total} app areas` : ''}`, '',
    `Problems found: ${found.length}`, ...found.map((b, i) => `${i + 1}. ${R(plainTitle(b))} (${screenName(b.location)})`), '', 'Screens visited:', ...map.nodes.map(n => `- ${R(n.label)}${n.defects ? ' (problems)' : ''}`)];
  const shotMap = map.nodes.filter(n => n.shotId).slice(0, 12);
  return (
    <Chrome title={title} text={R(lines.join('\n'))} fileName="run-report.html" shots={shots} setShots={setShots} hasShots={shotMap.length > 0}>
      <p className="fr-eyebrow">Test run report</p>
      <h1 className="fr-h1">{title}</h1>
      <p><b>{st}</b> · started {when(job.created_at)} · took {dur}</p>
      {job.result?.summary && <p>{R(job.result.summary)}</p>}
      <h2 className="fr-h2">Problems found ({found.length})</h2>
      {found.length ? <ol>{found.map(b => <li key={b.id}>{R(plainTitle(b))} <span className="fr-muted">· {R(screenName(b.location))}</span></li>)}</ol> : <p>No problems were recorded.</p>}
      <h2 className="fr-h2">Coverage</h2>
      <p>{cov.screens} screens visited{cov.pct != null && <>, {cov.covered} of {cov.total} app areas ({cov.pct}%)</>}.</p>
      <ul>{map.nodes.map(n => <li key={n.route}>{R(n.label)}{n.defects ? ' (problems seen)' : ''}</li>)}</ul>
      {shots && <div className="fr-shotgrid">{shotMap.map(n => <LazyImg key={n.route} src={`/api/v1/artifacts/${n.shotId}`} alt={n.label} />)}</div>}
    </Chrome>
  );
}
