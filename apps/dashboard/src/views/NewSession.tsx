import {goalTargetsSignIn} from '../../../../packages/contracts/src/web-goal.ts';
import {D28_IOS_BUNDLE_ID} from '../../../../packages/contracts/src/android.ts';
import {TA_SIMULATOR_NAME} from '../../../../packages/contracts/src/ios-grants.ts';
import {DEFAULT_IOS_SIMULATOR, iosPlannerDevices, planIosExplore} from '../../../../packages/contracts/src/ios-explore.ts';
import {planPrompt} from '../../../../packages/contracts/src/prompt-plan.ts';
import React, {useCallback, useEffect, useMemo, useState} from 'react';
import {Bug, FileText, FlaskConical, GitPullRequest, Globe, Rocket, ShieldCheck, Smartphone, Apple, ArrowUp, Hammer, KeyRound, Plug, Upload} from 'lucide-react';
import {ago, connectedAndroidDevices, parseDeviceInfo, pickAndroidDevice} from '../api.ts';
import {UploadBuildModal} from './UploadBuild.tsx';
import {AttachMenu, SecretChips, SecretModal, type AttachMenuItem, type SecretMeta} from './SessionSecrets.tsx';

/**
 * New session (home). One box: describe what to test, pick a platform and effort, or start from a task card. Every
 * action creates real coordinator jobs (policy, grants and leases apply); nothing here is a mock.
 */
type Api = (url: string, body?: unknown, method?: string) => Promise<any>;
type Platform = 'web' | 'android' | 'ios';
type Effort = 'low' | 'medium' | 'high';
type Template = 'flow' | 'pr' | 'bugbash' | 'reproduce' | 'verify' | 'spec';

const EFFORT = {
  web: {low: {maxSteps: 8, maxMinutes: 3}, medium: {maxSteps: 15, maxMinutes: 6}, high: {maxSteps: 25, maxMinutes: 10}},
  android: {low: {maxSteps: 15, maxMinutes: 4}, medium: {maxSteps: 30, maxMinutes: 8}, high: {maxSteps: 60, maxMinutes: 15}},
} as const;

const TEMPLATES: {id: Template; title: string; text: string; icon: React.ReactNode; tone: string}[] = [
  {id: 'flow', title: 'Test a flow', text: 'Check a flow in the app.', icon: <Rocket size={16} />, tone: 'text-blue-600'},
  {id: 'pr', title: 'Test a PR', text: 'Check the changes in the app.', icon: <GitPullRequest size={16} />, tone: 'text-emerald-600'},
  {id: 'bugbash', title: 'Bug bash an area', text: 'Explore a feature and find bugs.', icon: <Bug size={16} />, tone: 'text-rose-600'},
  {id: 'reproduce', title: 'Reproduce a bug', text: 'Try a reported issue in the app.', icon: <FlaskConical size={16} />, tone: 'text-amber-600'},
  {id: 'verify', title: 'Verify a fix', text: 'Recheck a bug and nearby behavior.', icon: <ShieldCheck size={16} />, tone: 'text-violet-600'},
  {id: 'spec', title: 'Test a spec', text: 'Check the app against a rule.', icon: <FileText size={16} />, tone: 'text-sky-600'},
];

export function NewSession({data, projectName, api, onStarted}: {data: any; projectName: string; api: Api; onStarted: (jobIds: string[]) => void}) {
  const project = (data.projects ?? []).find((p: any) => p.name === projectName);
  const config = project?.config ?? {};
  const targets: any[] = config.targets ?? [];
  const webTarget = targets.find(t => t.kind === 'web' && t.environment === 'local');
  const flutterTarget = targets.find(t => t.kind === 'flutter' && t.environment === 'local');
  const featureMap: any[] = config.featureMap ?? [];
  const pkg = flutterTarget?.flavors?.dev?.packageName ?? config.packageName;

  const [platform, setPlatform] = useState<Platform>(webTarget ? 'web' : flutterTarget ? 'android' : 'web');
  const [text, setText] = useState('');
  const [effort, setEffort] = useState<Effort>('medium');
  const [template, setTemplate] = useState<Template>('flow');
  const [featureId, setFeatureId] = useState('');
  const [incidentId, setIncidentId] = useState('');
  const [rules, setRules] = useState<any[] | null>(null);
  const [ruleKey, setRuleKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // Secrets attached to this session: metadata only (the value goes straight to the coordinator and is never kept here).
  const [attached, setAttached] = useState<SecretMeta[]>([]);
  const [secretOpen, setSecretOpen] = useState(false);
  const secretIds = attached.map(s => s.id);
  // "Start signed out" follows the goal text (sign-in page goals default on) until the user ticks or unticks it.
  const [signedOutPick, setSignedOutPick] = useState<boolean | null>(null);
  const signedOut = signedOutPick ?? goalTargetsSignIn(text);
  const attachItems: AttachMenuItem[] = [
    {id: 'secret', label: 'Secret', hint: 'Give TestingAgent a password or API key for this session', icon: <KeyRound size={14} />, onSelect: () => setSecretOpen(true)},
    ...(platform === 'android' ? [{id: 'build', label: 'Upload build', hint: 'Use an APK built elsewhere (dev or staging, pointing at the local test stack)', icon: <Upload size={14} />, onSelect: () => setUploadOpen(true)}] : []),
  ];
  const removeSecret = (id: string) => {
    const s = attached.find(x => x.id === id);
    setAttached(list => list.filter(x => x.id !== id));
    if (s?.scope === 'session') api(`/projects/${encodeURIComponent(projectName)}/session-secrets/${id}`, undefined, 'DELETE').catch(() => undefined);
  };

  const openIncidents = useMemo(() => (data.incidents ?? []).filter((i: any) => i.project_id === project?.id && !['resolved', 'dismissed'].includes(i.status)).slice(0, 50), [data.incidents, project?.id]);
  const devices: any[] = data.devices ?? [];
  const connected = connectedAndroidDevices(devices);
  const granted = connected.filter(d => (d.grants ?? []).includes(pkg));
  // Usable builds: built here (flutter-build) and uploaded (apk-import), newest first, from GET /builds. Re-fetched when
  // a build/import job changes (live job updates keep data.jobs current) or after an upload finishes.
  const [builds, setBuilds] = useState<any[]>([]);
  const [buildId, setBuildId] = useState('');
  const [uploadOpen, setUploadOpen] = useState(false);
  const buildSignature = (data.jobs ?? []).filter((j: any) => j.project_id === project?.id && ['flutter-build', 'apk-import'].includes(j.engine)).map((j: any) => j.id + j.status).join(',');
  const refreshBuilds = useCallback(() => {
    if (!project) return;
    api(`/projects/${encodeURIComponent(projectName)}/builds?environment=local`).then(r => setBuilds(Array.isArray(r) ? r : [])).catch(() => setBuilds([]));
  }, [project?.id, projectName]); // `api` is intentionally omitted: its identity may change per render
  useEffect(() => { refreshBuilds(); }, [refreshBuilds, buildSignature]);
  const build = builds.find(b => b.jobId === buildId) ?? builds[0];
  const buildLabel = (b: any) => `${b.source === 'uploaded' ? 'Uploaded' : 'Built here'} · ${b.source === 'uploaded' ? (b.fileName ?? 'app.apk') : (b.mode ?? 'debug')}${b.versionName ? ' · v' + b.versionName : ''} · ${ago(b.createdAt)}`;
  const buildRunning = (data.jobs ?? []).some((j: any) => j.project_id === project?.id && j.engine === 'flutter-build' && ['queued', 'running'].includes(j.status));
  const [deviceId, setDeviceId] = useState('');
  const device = pickAndroidDevice(granted, deviceId);
  // iOS (D-42): TestingAgent-owned ta-* simulators of the Mac; the D-28 build talks to the project's staging environment.
  const iosSimulators = devices.filter(d => d.platform === 'ios' && d.kind === 'simulator' && TA_SIMULATOR_NAME.test(String(d.info?.name ?? '')) && d.info?.status === 'connected');
  const iosReady = iosPlannerDevices(devices);

  // D-42 item 2: the prompt bar plans the run from the words (platform, environment, devices, accounts, areas). The
  // same deterministic planner runs on the coordinator, which starts the run; this copy only shows the plan first.
  const plan = useMemo(() => (template === 'flow' && project && text.trim().length >= 4 ? planPrompt(text, project, {platformHint: platform, effort}) : null), [template, project, text, platform, effort]);

  const pick = (t: Template) => {
    setTemplate(t);
    setError('');
    if (t === 'spec' && rules === null) api(`/projects/${projectName}/brd`).then(r => setRules(Array.isArray(r) ? r : r.rules ?? [])).catch(() => setRules([]));
  };

  const job = (engine: string, body: Record<string, unknown>) => api('/jobs', {projectId: project.id, engine, environment: 'local', ...body}).then((r: any) => r.id as string);

  const goalFor = (): string => {
    const f = featureMap.find(x => x.id === featureId);
    const rule = (rules ?? []).find((r: any) => (r.rule_key ?? r.key ?? r.id) === ruleKey);
    if (template === 'bugbash' && f) return `Explore "${f.name}" (${f.summary}) and find bugs.${text ? ' ' + text : ''}`;
    if (template === 'spec' && rule) return `Check the app against rule ${rule.rule_key ?? rule.key}: ${rule.title ?? ''} ${rule.statement ?? rule.text ?? ''}`.trim();
    return text.trim();
  };

  async function start() {
    setBusy(true);
    setError('');
    try {
      const ids: string[] = [];
      if (secretIds.length && ['pr', 'reproduce', 'verify'].includes(template)) throw Error('Secrets work with web and Android exploration tasks. Remove them or pick another task.');
      if (template === 'pr') {
        const files = text.split(/\s+/).filter(s => s && !/^https?:/i.test(s));
        if (!files.length) throw Error('Paste the changed file paths (one per line). PR links need a GitHub connection, which is not set up.');
        const r = await api(`/projects/${projectName}/verify-change`, {changedFiles: files, includeWeb: platform === 'web', includeApi: true, includeMobile: false});
        ids.push(...r.jobs.filter((j: any) => j.id).map((j: any) => j.id));
        if (!ids.length) throw Error('No checks matched these files (no web/API target for this project).');
      } else if (template === 'reproduce' || template === 'verify') {
        if (!incidentId) throw Error('Pick the finding to recheck.');
        const r = await api(`/incidents/${incidentId}/reproduce`, {});
        ids.push(r.jobId);
        if (template === 'verify') {
          const inc = openIncidents.find((i: any) => i.id === incidentId);
          const features = featureMap.filter(f => (f.routes ?? []).some((r: string) => inc?.location?.startsWith(r.replace(/\*$/, '')))).map(f => f.id);
          if (features.length) {
            const v = await api(`/projects/${projectName}/verify-change`, {featureNames: features, includeWeb: true, includeApi: true});
            ids.push(...v.jobs.filter((j: any) => j.id).map((j: any) => j.id));
          }
        }
      } else {
        const goal = goalFor();
        if (!goal) throw Error(template === 'bugbash' ? 'Pick an area to explore.' : template === 'spec' ? 'Pick a rule to test.' : 'Describe what to test.');
        const feature = featureMap.find(x => x.id === featureId);
        // The prompt bar: the coordinator plans and starts a mobile run (devices, build, accounts, areas) or hands a web
        // plan back. A run that cannot start comes back as an error that says why and what fixes it.
        let webPlanned = false;
        if (template === 'flow' && !secretIds.length) {
          const r = await api(`/projects/${encodeURIComponent(projectName)}/prompt-runs`, {text: goal, platformHint: platform, effort});
          if (r.status === 'started') ids.push(...(r.jobs ?? []).map((j: any) => j.id));
          else webPlanned = r.status === 'web';
          // An iOS plan the coordinator refused (no granted ta-* simulator connected): say why, do not retry here.
          if (r.status === 'refused' && r.plan?.platform === 'ios') throw Error(`${r.reason} ${r.fix ?? ''}`.trim());
        }
        if (ids.length) { /* started by the planner */ }
        else if (platform === 'web' || webPlanned) {
          if (!webTarget) throw Error('This project has no local web target.');
          const routes = template === 'bugbash' && feature ? feature.routes.filter((r: string) => !r.includes('*') && !r.includes(':')) : undefined;
          ids.push(await job('web', {targetId: webTarget.id, input: {mode: 'explore', goal, ...EFFORT.web[effort], ...(routes?.length ? {routes} : {}), ...(secretIds.length ? {secrets: secretIds} : {}), ...(signedOut ? {signedOut: true} : {})}}));
        } else if (platform === 'android') {
          if (!flutterTarget) throw Error('This project has no Android app target.');
          if (!device) throw Error('Connect and allow an Android device first.');
          if (!build) throw Error('Build the app or upload a build first.');
          ids.push(await job('mobile-explore', {targetId: flutterTarget.id, deviceId: device.id, packageName: pkg, input: {buildJobId: build.jobId, buildSha256: build.sha256,
            strategy: 'ai', goals: [goal.slice(0, 240)], ...EFFORT.android[effort], ...(secretIds.length ? {secrets: secretIds} : {}), ...(template === 'bugbash' && feature?.missionIds?.length ? {missionIds: feature.missionIds.slice(0, 4)} : {})}}));
        } else {
          if (secretIds.length) throw Error('Secrets are not used by iOS runs yet. Remove them first.');
          const plan = planIosExplore({goal, effort, project: config, devices});
          if (!plan.ok) throw Error(plan.reason);
          ids.push(await api('/jobs', {projectId: project.id, ...plan.job}).then((r: any) => r.id as string));
        }
      }
      setText('');
      setAttached([]);
      onStarted(ids);
    } catch (e: any) {
      setError(String(e?.message ?? e));
    } finally {
      setBusy(false);
    }
  }

  const buildApp = () => job('flutter-build', {targetId: flutterTarget.id, input: {flavor: 'dev', mode: 'debug'}}).then(id => onStarted([id])).catch(e => setError(e.message));
  const allow = (id: string) => api(`/devices/${id}/grants`, {packageName: pkg}).then(() => onStarted([])).catch(e => setError(e.message));

  if (!project) return <div className="empty-state">Pick a project to start testing.</div>;
  const placeholder = template === 'pr' ? 'Paste the changed file paths, one per line (e.g. apps/cart/views.py)…'
    : template === 'bugbash' ? 'Optional: what to focus on in this area…'
      : template === 'spec' ? 'Optional: extra details for this rule…'
        : template === 'reproduce' || template === 'verify' ? 'Optional notes…' : 'Describe what to test, e.g. "Sign in, add a product to the cart and check the VAT total"…';

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-5 pt-6 sm:pt-12">
      <div className="text-center">
        <h1 className="m-0 text-2xl font-semibold">What should we test?</h1>
        <p className="muted m-0 mt-1 text-sm">{projectName} · local stack · free models only</p>
      </div>

      <div className="flex justify-center">
        <div className="seg" role="tablist" aria-label="Platform">
          {([['web', 'Web', <Globe key="w" size={14} />], ['android', 'Android', <Smartphone key="a" size={14} />], ['ios', 'iOS', <Apple key="i" size={14} />]] as const).map(([id, label, icon]) => (
            <button key={id} type="button" role="tab" aria-selected={platform === id} className={platform === id ? 'active' : ''} onClick={() => setPlatform(id)}>{icon}{label}</button>
          ))}
        </div>
      </div>

      <div className="card flex flex-col gap-3 p-4" style={{padding: 16}}>
        {(template === 'bugbash') && (
          <select aria-label="Area to explore" value={featureId} onChange={e => setFeatureId(e.target.value)}>
            <option value="">Pick an area to bug bash…</option>
            {featureMap.map(f => <option key={f.id} value={f.id}>{f.name}</option>)}
          </select>
        )}
        {(template === 'reproduce' || template === 'verify') && (
          <select aria-label="Finding" value={incidentId} onChange={e => setIncidentId(e.target.value)}>
            <option value="">{openIncidents.length ? 'Pick the finding to recheck…' : 'No open findings yet'}</option>
            {openIncidents.map((i: any) => <option key={i.id} value={i.id}>{i.severity ?? '—'} · {String(i.title).slice(0, 90)}</option>)}
          </select>
        )}
        {template === 'spec' && (
          <select aria-label="Rule" value={ruleKey} onChange={e => setRuleKey(e.target.value)}>
            <option value="">{rules === null ? 'Loading rules…' : rules.length ? 'Pick a rule to test…' : 'No rules for this project'}</option>
            {(rules ?? []).map((r: any) => <option key={r.rule_key ?? r.key ?? r.id} value={r.rule_key ?? r.key ?? r.id}>{r.rule_key ?? r.key} · {String(r.title ?? r.statement ?? '').slice(0, 80)}</option>)}
          </select>
        )}
        <textarea aria-label="What to test" rows={3} value={text} onChange={e => setText(e.target.value)} placeholder={placeholder}
          onKeyDown={e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void start(); }}
          style={{border: 0, resize: 'vertical', background: 'transparent', font: 'inherit', fontSize: 15, outline: 'none'}} />
        <SecretChips secrets={attached} onRemove={removeSecret} />
        <div className="flex flex-wrap items-center gap-2">
          <AttachMenu items={attachItems} />
          <span className="chip">{TEMPLATES.find(t => t.id === template)?.title}</span>
          {platform === 'android' && granted.length > 1 && (
            <select aria-label="Device" value={device?.id ?? ''} onChange={e => setDeviceId(e.target.value)}>
              {granted.map(d => <option key={d.id} value={d.id}>{parseDeviceInfo(d).title}</option>)}
            </select>
          )}
          {platform === 'web' && ['flow', 'bugbash', 'spec'].includes(template) && (
            <label className="flex items-center gap-2 text-sm muted" title="Skip the saved sign-in so the run starts on the public sign-in page">
              <input type="checkbox" aria-label="Start signed out" checked={signedOut} onChange={e => setSignedOutPick(e.target.checked)} />Start signed out
            </label>
          )}
          <label className="ml-auto flex items-center gap-2 text-sm muted">Effort
            <select aria-label="Effort" value={effort} onChange={e => setEffort(e.target.value as Effort)}>
              <option value="low">Low</option><option value="medium">Medium</option><option value="high">High</option>
            </select>
          </label>
          <button type="button" className="btn btn-primary btn-icon" aria-label="Start session" disabled={busy} onClick={() => void start()}><ArrowUp size={16} /></button>
        </div>
        {plan && (
          <details className="text-sm muted" aria-label="Planned run">
            <summary>
              Plan: {plan.platform === 'web' ? 'Web' : plan.platform === 'ios' ? 'iOS' : 'Android'} · {plan.environment}
              {plan.engine !== 'web' && <> · {plan.deviceCount} device{plan.deviceCount > 1 ? 's' : ''}{plan.host === 'mac' ? ' on the Mac' : ''} · {plan.roles.join(', ') || 'no account'}</>}
              {plan.areas.length > 0 && <> · {plan.areas.map(a => a.name).join('; ')}</>} · {plan.maxMinutes} min
            </summary>
            <ul>{[...plan.reasons, ...plan.warnings.map(w => 'Warning: ' + w)].map(r => <li key={r}>{r}</li>)}</ul>
          </details>
        )}
      </div>

      {platform === 'android' && (
        <div className="card flex flex-col gap-2 text-sm" style={{padding: 16}}>
          <strong>Android setup</strong>
          {!flutterTarget && <span className="muted">This project has no Android app target.</span>}
          {flutterTarget && (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <Smartphone size={14} aria-hidden />
                {connected.length === 0 ? <span>No device connected. Plug in a phone with USB debugging on, or start the emulator: <code>testingagent device avd start ta-small-phone</code></span>
                  : granted.length ? <span>Using <strong>{parseDeviceInfo(device).title}</strong></span>
                    : connected.map(d => <button key={d.id} type="button" className="btn btn-secondary btn-sm" onClick={() => void allow(d.id)}><Plug size={13} /> Allow TestingAgent on {parseDeviceInfo(d).title}</button>)}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Hammer size={14} aria-hidden />
                {builds.length > 1 ? (
                  <select aria-label="Build" value={build?.jobId ?? ''} onChange={e => setBuildId(e.target.value)}>
                    {builds.map(b => <option key={b.jobId} value={b.jobId}>{buildLabel(b)}</option>)}
                  </select>
                ) : build ? <span>{buildLabel(build)}</span> : <span>No app build yet.</span>}
                <button type="button" className="btn btn-secondary btn-sm" disabled={buildRunning} onClick={() => void buildApp()}>{buildRunning ? 'Building…' : build ? 'Rebuild app' : 'Build the app'}</button>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => setUploadOpen(true)}><Upload size={13} /> Upload build</button>
              </div>
            </>
          )}
        </div>
      )}
      <SecretModal open={secretOpen} onClose={() => setSecretOpen(false)} projectName={projectName} api={api} attachedIds={secretIds} onAttach={m => setAttached(list => list.some(x => x.id === m.id) ? list : [...list, m])} />
      <UploadBuildModal open={uploadOpen} projectName={projectName} onClose={() => setUploadOpen(false)} onReady={refreshBuilds} />
      {platform === 'ios' && (
        <div className="card flex flex-col gap-2 text-sm" style={{padding: 16}}>
          <strong>iOS setup</strong>
          <span className="muted">Runs the app's iOS build ({D28_IOS_BUNDLE_ID}, staging server, D-28) on the Mac's TestingAgent simulator. Test accounts only; app data is kept.</span>
          <div className="flex flex-wrap items-center gap-2">
            <Apple size={14} aria-hidden />
            {iosReady.length ? <span>Using <strong>{iosReady[0].info?.name}</strong> (simulator)</span>
              : iosSimulators.length ? iosSimulators.map(d => <button key={d.id} type="button" className="btn btn-secondary btn-sm" onClick={() => void api(`/devices/${d.id}/grants`, {packageName: D28_IOS_BUNDLE_ID}).then(() => onStarted([])).catch(e => setError(e.message))}><Plug size={13} /> Allow TestingAgent on {d.info?.name}</button>)
                : <span>No simulator connected. Start <code>{DEFAULT_IOS_SIMULATOR}</code> on the Mac (the worker keeps it booted).</span>}
          </div>
        </div>
      )}
      {error && <div className="alert alert-error" role="alert">{error}</div>}

      <div>
        <div className="muted mb-2 text-sm">Or start with a task</div>
        <div className="grid gap-3 sm:grid-cols-2">
          {TEMPLATES.map(t => (
            <button key={t.id} type="button" onClick={() => pick(t.id)} aria-pressed={template === t.id}
              className="card text-left" style={{cursor: 'pointer', padding: 16, outline: template === t.id ? '2px solid var(--accent)' : undefined, outlineOffset: -1}}>
              <span className={t.tone}>{t.icon}</span>
              <div className="mt-2 font-semibold">{t.title}</div>
              <div className="muted text-sm">{t.text}</div>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
