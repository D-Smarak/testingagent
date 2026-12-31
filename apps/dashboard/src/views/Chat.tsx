import React, {useCallback, useEffect, useRef, useState} from 'react';
import type {ChatMessage, ChatView} from '../../../../packages/contracts/src/chat.ts';
import type {TestPlan, TestRunRequest, TestRunView} from '../../../../packages/contracts/src/test-plan.ts';
import {routeHash} from '../plain.ts';

/** Say what to test in your own words. The answer is a plan; it runs only after Start. Results come from real jobs. */
type Api = (url: string, body?: unknown, method?: string) => Promise<any>;
const EXAMPLES = ['Run a smoke test', 'Can customers see each other\'s data?', 'Repeat what failed', 'What did the last run find?'];
const time = (s: number) => s < 90 ? `${Math.round(s)} s` : `${Math.round(s / 60)} min`;
const TONE: Record<string, string> = {passed: 'fr-pill-ok', failed: 'fr-pill-bad', running: 'fr-pill-info', blocked: 'fr-pill-warn', interrupted: 'fr-pill-warn', incomplete: 'fr-pill-warn', stopped: 'fr-pill-warn'};
const Pill = ({value}: {value: string}) => <span className={`fr-pill ${TONE[value] ?? ''}`}>{value === 'pending' ? 'waiting' : value}</span>;

export function Chat({api, projectName, targets, environments}: {api: Api; projectName: string; targets: {id: string; environment: string}[]; environments: string[]}) {
  const [view, setView] = useState<ChatView>({conversation: null, messages: []});
  const [text, setText] = useState('');
  const [sent, setSent] = useState('');
  const [error, setError] = useState('');
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let current = true;
    setView({conversation: null, messages: []});
    setError('');
    if (projectName) api('/chat?project=' + encodeURIComponent(projectName)).then(v => { if (current) setView(v); }).catch(e => { if (current) setError(e.message); });
    return () => { current = false; };
  }, [api, projectName]);
  useEffect(() => { end.current?.scrollIntoView({block: 'nearest'}); }, [view.messages.length, sent]);

  /** Both ways to answer end in new messages on the server, so read them from there. */
  const run = async (work: () => Promise<{conversation: string}>) => {
    setError('');
    try {
      const {conversation} = await work();
      setView(await api(`/chat?project=${encodeURIComponent(projectName)}&conversation=${conversation}`));
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    }
  };
  const send = async (message: string) => {
    if (!message.trim() || sent) return;
    setSent(message.trim());
    setText('');
    if (!await run(() => api('/chat', {project: projectName, text: message.trim(), ...(view.conversation ? {conversation: view.conversation} : {})}))) setText(message);
    setSent('');
  };
  const start = (request: TestRunRequest) => run(() => api(`/chat/${view.conversation}/start`, request));
  const last = view.messages.at(-1);

  return (
    <div className="card">
      <div className="card-header">
        <div>
          <h2>Chat</h2>
          <p className="small-copy muted">Say what you want tested, in English or Nepali. You get a plan first; nothing runs before you start it.</p>
        </div>
        {view.messages.length > 0 && <button type="button" className="btn btn-secondary btn-sm" onClick={() => setView({conversation: null, messages: []})}>New conversation</button>}
      </div>
      <div className="card-body stack">
        <div className="stack" role="log" aria-label="Conversation" aria-live="polite">
          {!view.messages.length && !sent && <div className="row-gap" style={{flexWrap: 'wrap'}}>{EXAMPLES.map(e => <button key={e} type="button" className="btn btn-secondary btn-sm" onClick={() => void send(e)}>{e}</button>)}</div>}
          {view.messages.map(m => <Message key={m.id} m={m} api={api} start={m === last ? start : undefined} targets={targets} environments={environments} />)}
          {sent && <><Bubble who="user">{sent}</Bubble><p className="small-copy muted" role="status">Working out a plan…</p></>}
          <div ref={end} />
        </div>
        {error && <div className="alert alert-error small-copy" role="alert">{error}</div>}
        <form className="stack-sm" onSubmit={e => { e.preventDefault(); void send(text); }}>
          <textarea aria-label="Your message" rows={2} maxLength={2000} value={text} placeholder="For example: check the login on phones, but skip performance"
            onChange={e => setText(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send(text); } }} />
          <div><button type="submit" className="btn btn-primary" disabled={!text.trim() || !!sent || !projectName}>Send</button></div>
        </form>
      </div>
    </div>
  );
}

const Bubble = ({who, children}: {who: 'user' | 'assistant'; children: React.ReactNode}) => (
  <div style={{alignSelf: who === 'user' ? 'flex-end' : 'flex-start', maxWidth: 'min(720px, 100%)', padding: '10px 14px', borderRadius: 12, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', background: who === 'user' ? 'var(--info-bg)' : 'var(--bg-hover)'}}>
    <span className="sr-only">{who === 'user' ? 'You: ' : 'TestingAgent: '}</span>{children}
  </div>
);

function Message({m, api, start, targets, environments}: {m: ChatMessage; api: Api; start?: (r: TestRunRequest) => Promise<unknown>; targets: {id: string; environment: string}[]; environments: string[]}) {
  return <>
    <Bubble who={m.role}>{m.text}</Bubble>
    {m.data.proposal && start && <Plan request={m.data.proposal} api={api} start={start} targets={targets} environments={environments} />}
    {m.data.runId && m.data.action !== 'status' && <Run id={m.data.runId} api={api} />}
    {!!m.data.links?.length && <div className="row-gap" style={{flexWrap: 'wrap'}}>{m.data.links.map(l => <a key={l.kind + l.id} className="btn btn-ghost btn-sm" href={routeHash({kind: l.kind, id: l.id})}>{l.kind === 'bug' ? 'Bug: ' : ''}{l.label}</a>)}</div>}
  </>;
}

/** The plan as it stands: untick a test, or choose another environment or target, and the plan is worked out again. */
function Plan({request: first, api, start, targets, environments}: {request: TestRunRequest; api: Api; start: (r: TestRunRequest) => Promise<unknown>; targets: {id: string; environment: string}[]; environments: string[]}) {
  const [request, setRequest] = useState(first);
  const [full, setFull] = useState<TestPlan | null>(null);
  const [plan, setPlan] = useState<TestPlan | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let current = true;
    setPlan(null);
    setError('');
    api('/test-runs/plan', request).then(p => { if (current) { setPlan(p); if (!request.except?.length || !full) setFull(p); } }).catch(e => { if (current) setError(e.message); });
    return () => { current = false; };
  }, [api, request]);
  const off = new Set(request.except ?? []);
  const rows = [...new Map((full ?? plan)?.items.filter(i => i.action === 'run').map(i => [i.testType, i]) ?? []).values()];
  const skipped = plan?.items.filter(i => i.action === 'skip') ?? [];
  const toggle = (type: string) => setRequest({...request, except: off.has(type) ? [...off].filter(t => t !== type) : [...off, type]});
  const pick = (key: 'environment' | 'target', value: string) => {
    const {[key]: _old, ...rest} = request;
    setFull(null);
    setRequest(value ? {...rest, [key]: value} : rest);
  };
  return (
    <section className="card" aria-label="Plan">
      <div className="card-body stack-sm">
        <div className="row-gap" style={{flexWrap: 'wrap'}}>
          <label className="field">Environment<select value={request.environment ?? ''} onChange={e => pick('environment', e.target.value)}><option value="">All local ones</option>{environments.map(e => <option key={e}>{e}</option>)}</select></label>
          <label className="field">Target<select value={request.target ?? ''} onChange={e => pick('target', e.target.value)}><option value="">All</option>{[...new Set(targets.filter(t => !request.environment || t.environment === request.environment).map(t => t.id))].map(t => <option key={t}>{t}</option>)}</select></label>
        </div>
        {rows.map(i => {
          const mine = plan?.items.filter(p => p.testType === i.testType && p.action === 'run') ?? [];
          return <label key={i.testType} className="row-gap"><input type="checkbox" checked={!off.has(i.testType)} disabled={busy} onChange={() => toggle(i.testType)} /><span>{i.name}</span><span className="muted text-sm">{mine.length > 1 ? `${mine.length} targets, ` : ''}{mine.length ? time(mine.reduce((n, p) => n + p.seconds, 0)) : ''}</span></label>;
        })}
        {skipped.length > 0 && <details><summary className="small-copy">Not run: {skipped.length}</summary><ul className="small-copy muted">{skipped.map((i, n) => <li key={n}>{i.name}: {i.reason}</li>)}</ul></details>}
        {error && <div className="alert alert-error small-copy" role="alert">{error}</div>}
        <div className="row-gap" style={{flexWrap: 'wrap'}}>
          <button type="button" className="btn btn-primary" disabled={busy || !plan?.totals.run} onClick={async () => { setBusy(true); await start(request); setBusy(false); }}>Start{plan ? ` ${plan.totals.run} test${plan.totals.run === 1 ? '' : 's'}` : ''}</button>
          <span className="small-copy muted" role="status">{plan ? `About ${time(plan.totals.seconds)}, model cost $${plan.totals.costUsd.toFixed(2)}${plan.totals.costUnknown ? ' plus an unknown part' : ''}` : error ? '' : 'Working out the plan…'}</span>
        </div>
      </div>
    </section>
  );
}

function Run({id, api}: {id: string; api: Api}) {
  const [run, setRun] = useState<TestRunView | null>(null);
  const [error, setError] = useState('');
  const load = useCallback(() => api('/test-runs/' + id).then(r => { setRun(r); setError(''); }).catch(e => setError(e.message)), [api, id]);
  useEffect(() => { void load(); }, [load]);
  const going = !run || run.status === 'running';
  useEffect(() => {
    if (!going) return;
    const t = setInterval(() => void load(), 3000);
    return () => clearInterval(t);
  }, [going, load]);
  if (!run) return error ? <div className="alert alert-error small-copy" role="alert">{error}</div> : <p className="small-copy muted">Loading the run…</p>;
  const items = run.items.filter(i => i.status !== 'skipped'), done = items.filter(i => !['pending', 'running'].includes(i.status)).length;
  return (
    <section className="card" aria-label="Test run">
      <div className="card-body stack-sm">
        <div className="row-gap" style={{flexWrap: 'wrap'}}><Pill value={run.result ?? run.status} /><span>{done} of {items.length} done</span>
          {run.status === 'running' && <button type="button" className="btn btn-secondary btn-sm" onClick={() => api(`/test-runs/${id}/stop`, {}).then(setRun).catch(e => setError(e.message))}>Stop</button>}</div>
        {error && <div className="alert alert-error small-copy" role="alert">{error}</div>}
        {items.map(i => <div key={i.position} className="row-gap" style={{flexWrap: 'wrap'}}><Pill value={i.status} />{i.jobId ? <a href={routeHash({kind: 'run', id: i.jobId})}>{i.name}</a> : <span>{i.name}</span>}
          <span className="muted text-sm">{[i.targetId, i.side === 'base' ? 'version before' : '', i.round > 1 ? 'second try' : '', i.findings ? `${i.findings} finding${i.findings === 1 ? '' : 's'}` : ''].filter(Boolean).join(', ')}</span></div>)}
        {run.comparison && <div className="stack-sm">
          <strong>Compared with the version before: {run.comparison.counts.new} new, {run.comparison.counts.old} there before, {run.comparison.counts.unclear + run.comparison.counts.unsteady} not decided</strong>
          {run.comparison.findings.filter(f => f.verdict !== 'old').map((f, n) => <div key={n} className="row-gap" style={{flexWrap: 'wrap'}}><Pill value={f.verdict} />{f.jobId ? <a href={routeHash({kind: 'run', id: f.jobId})}>{f.title}</a> : <span>{f.title}</span>}
            <span className="muted text-sm">{f.location}. {f.why}</span></div>)}</div>}
      </div>
    </section>
  );
}
