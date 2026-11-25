import React, {useEffect, useMemo, useState} from 'react';
import {ago, v2Projects} from '../api.ts';
import {Badge, Scroll} from '../components.tsx';

const LAUNCH_ENGINES = [
  {id: 'mobile-explore', label: 'mobile-explore · Autonomous Mobile Explorer', kind: 'flutter', device: true},
  {id: 'api-coverage', label: 'api-coverage · Full OpenAPI Sweep', kind: 'api', device: false},
  {id: 'android-profile', label: 'android-profile · Frame / Memory / CPU Profile', kind: 'flutter', device: true},
  {id: 'mobile-flow', label: 'mobile-flow · Deterministic Mobile Flow', kind: 'flutter', device: true},
  {id: 'web', label: 'web · Multi-Viewport Web & A11y Probe', kind: 'web', device: false},
  {id: 'api-contract', label: 'api-contract · OpenAPI Contract Check', kind: 'api', device: false},
  {id: 'api-authz', label: 'api-authz · Role & AuthZ Matrix', kind: 'api', device: false},
  {id: 'flutter-test', label: 'flutter-test · Widget & Unit Suite', kind: 'flutter', device: false},
  {id: 'flutter-build', label: 'flutter-build · Build & Verify Local APK', kind: 'flutter', device: false},
] as const;

const DEVICE_ENGINE_SET = new Set(['mobile-explore', 'mobile-flow', 'android-profile', 'maestro', 'artemis', 'install']);
const OBSERVE_ENGINE_SET = new Set([
  'web',
  'api-contract',
  'ws-auth',
  'infra-security',
  'repo-secrets',
  'image-scan',
  'flutter-test',
  'apk-audit',
  'static-analysis',
  'playwright',
]);

function isConnectedDevice(d: any) {
  return Date.now() - new Date(d.last_seen).getTime() < 60000 && d.info?.status === 'connected';
}

export function Runs({
  data,
  open,
  openReplay,
  action,
  api,
}: {
  data: any;
  open: (id: string) => void;
  openReplay?: (id: string) => void;
  action: (fn: () => Promise<any>, opts?: {rethrow?: boolean}) => Promise<void> | void;
  api: (u: string, b?: unknown, m?: string) => Promise<any>;
}) {
  const v2 = v2Projects(data.projects ?? []);
  const projectList = v2.length ? v2 : (data.projects ?? []);
  const [projectId, setProjectId] = useState<string>(projectList[0]?.id ?? '');
  const [environment, setEnvironment] = useState<string>('local');
  const [engine, setEngine] = useState<string>('mobile-explore');
  const [strategy, setStrategy] = useState<'rule' | 'fast-check' | 'ai'>('rule');
  const [persona, setPersona] = useState<'default' | 'first-time-user' | 'unicode-a11y' | 'impatient-buyer' | 'edge-input'>('default');
  // M7: AVD-only display override (ignored and recorded as skipped on physical phones) and System One mode.
  const [displayOverride, setDisplayOverride] = useState<'persona' | 'off' | '1.3' | '2.0' | '2.0-dark' | 'dark'>('persona');
  const [systemOneMode, setSystemOneMode] = useState<'shadow' | 'off' | 'act'>('shadow');
  const [sweepAllRoutes, setSweepAllRoutes] = useState<boolean>(false);
  const [autoUxReview, setAutoUxReview] = useState<boolean>(false);
  const [adaptabilityPass, setAdaptabilityPass] = useState<boolean>(false);
  const [faultProfile, setFaultProfile] = useState<'none' | 'slow-3g' | 'http-500' | 'timeout'>('none');
  const [selectedMissionIds, setSelectedMissionIds] = useState<string[]>([]);
  const [maxSteps, setMaxSteps] = useState<number>(40);
  const [pinnedSha256, setPinnedSha256] = useState<string>('');
  const [deviceId, setDeviceId] = useState<string>('');
  const [targetId, setTargetId] = useState<string>('');
  const [selectedBuildKey, setSelectedBuildKey] = useState<string>('');
  const [profileOp, setProfileOp] = useState<'observe' | 'cold-start'>('observe');
  const [launchNotice, setLaunchNotice] = useState<{id: string; engine: string} | null>(null);
  const [launchError, setLaunchError] = useState<string>('');

  useEffect(() => {
    if (!projectId && projectList[0]?.id) setProjectId(projectList[0].id);
  }, [projectList.length]);

  const selectedProject = useMemo(
    () => (data.projects ?? []).find((p: any) => p.id === projectId) ?? projectList[0] ?? null,
    [data.projects, projectId, projectList],
  );

  const projectEnvs = useMemo(() => {
    const envs = (data.environments ?? []).filter((e: any) => !projectId || e.project_id === projectId);
    if (envs.length) return envs;
    const cfgEnvs = selectedProject?.config?.environments ?? [];
    if (cfgEnvs.length) return cfgEnvs;
    return [{id: 'local', name: 'local', kind: 'local'}];
  }, [data.environments, projectId, selectedProject]);

  useEffect(() => {
    const fallbackEnv = projectEnvs.find((e: any) => e.kind === 'local') ?? projectEnvs.find((e: any) => e.kind !== 'production') ?? projectEnvs[0];
    if (fallbackEnv && !projectEnvs.some((e: any) => e.name === environment && e.kind !== 'production')) {
      setEnvironment(fallbackEnv.name);
    }
  }, [projectEnvs, environment]);

  const engineMeta = LAUNCH_ENGINES.find(e => e.id === engine) ?? LAUNCH_ENGINES[0];
  const needsDevice = DEVICE_ENGINE_SET.has(engine);

  const matchingTargets = useMemo(() => {
    const targets: any[] = selectedProject?.config?.targets ?? [];
    return targets.filter(
      (t: any) => t.kind === engineMeta.kind && (!t.environment || t.environment === environment),
    );
  }, [selectedProject, engineMeta.kind, environment]);

  useEffect(() => {
    if (matchingTargets.length && !matchingTargets.some(t => t.id === targetId)) {
      setTargetId(matchingTargets[0].id);
    } else if (!matchingTargets.length && targetId) {
      setTargetId('');
    }
  }, [matchingTargets]);

  const devices: any[] = data.devices ?? [];
  useEffect(() => {
    if (!needsDevice) return;
    if (deviceId && devices.some(d => d.id === deviceId)) return;
    const preferred =
      (engine === 'android-profile'
        ? devices.find(d => d.kind === 'emulator' && String(d.avd_name ?? '').startsWith('ta-') && isConnectedDevice(d))
        : null) ??
      devices.find(d => isConnectedDevice(d)) ??
      devices[0];
    if (preferred?.id) setDeviceId(preferred.id);
  }, [needsDevice, engine, devices.length]);

  // Discover reusable verified local APK builds from recent flutter-build or mobile-explore jobs
  const availableBuilds = useMemo(() => {
    const seen = new Map<string, {buildJobId: string; buildSha256: string; packageName?: string; mode?: string; label: string}>();
    for (const j of data.jobs ?? []) {
      if (projectId && j.project_id !== projectId) continue;
      if (j.engine === 'flutter-build' && j.status === 'passed' && j.result?.details?.sha256) {
        const mode = String(j.result.details.mode ?? j.input?.mode ?? 'debug');
        const key = `${j.id}:${j.result.details.sha256}`;
        if (!seen.has(key)) {
          seen.set(key, {
            buildJobId: j.id,
            buildSha256: j.result.details.sha256,
            packageName: j.result.details.packageName,
            mode,
            label: `${j.id.slice(0, 8)} · ${j.result.details.flavor ?? 'dev'}/${mode} · ${ago(j.created_at)}`,
          });
        }
      } else if ((j.engine === 'mobile-explore' || j.engine === 'mobile-flow') && j.input?.buildJobId && j.input?.buildSha256) {
        const key = `${j.input.buildJobId}:${j.input.buildSha256}`;
        if (!seen.has(key)) {
          seen.set(key, {
            buildJobId: j.input.buildJobId,
            buildSha256: j.input.buildSha256,
            packageName: j.policy_snapshot?.packageName,
            mode: 'debug',
            label: `${String(j.input.buildJobId).slice(0, 8)} · reused from ${j.engine} · ${ago(j.created_at)}`,
          });
        }
      }
    }
    const all = [...seen.values()];
    if (engine === 'mobile-explore') {
      return all.filter(b => !b.mode || b.mode === 'debug');
    }
    return all;
  }, [data.jobs, projectId, engine]);

  useEffect(() => {
    if (availableBuilds.length && !availableBuilds.some(b => `${b.buildJobId}:${b.buildSha256}` === selectedBuildKey)) {
      setSelectedBuildKey(`${availableBuilds[0].buildJobId}:${availableBuilds[0].buildSha256}`);
    }
  }, [availableBuilds]);

  const selectedBuild = availableBuilds.find(b => `${b.buildJobId}:${b.buildSha256}` === selectedBuildKey) ?? availableBuilds[0] ?? null;

  const availableMissions = useMemo(() => {
    const tgt = matchingTargets.find(t => t.id === targetId) ?? matchingTargets[0];
    return Array.isArray(tgt?.explorer?.missions) ? tgt.explorer.missions : [];
  }, [matchingTargets, targetId]);

  const toggleMission = (id: string) => {
    setSelectedMissionIds(prev => (prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]));
  };

  const inferPackageName = () => {
    if (!needsDevice) return undefined;
    if (selectedBuild?.packageName) return selectedBuild.packageName;
    const tgt = matchingTargets.find(t => t.id === targetId) ?? matchingTargets[0];
    if (tgt?.flavors) {
      const devFlavor = tgt.flavors.dev ?? Object.values(tgt.flavors)[0];
      if ((devFlavor as any)?.packageName) return (devFlavor as any).packageName as string;
    }
    if (selectedProject?.config?.packageName) return selectedProject.config.packageName as string;
    const dev = devices.find(d => d.id === deviceId);
    if (dev?.grants?.length) return dev.grants[0] as string;
    return undefined;
  };

  const launchRun = (e: React.FormEvent) => {
    e.preventDefault();
    setLaunchError('');
    setLaunchNotice(null);
    if (!selectedProject?.id) {
      setLaunchError('Select a project first.');
      return;
    }
    if (needsDevice && !deviceId) {
      setLaunchError('Select a connected Android device or TestingAgent AVD for this mobile engine.');
      return;
    }

    const input: Record<string, unknown> = {};
    if (engine === 'mobile-explore') {
      if (!selectedBuild) {
        setLaunchError('No verified local flutter-build APK found in recent runs. Run flutter-build first.');
        return;
      }
      input.buildJobId = selectedBuild.buildJobId;
      input.buildSha256 = selectedBuild.buildSha256;
      input.strategy = strategy;
      input.persona = persona;
      input.displayOverride = displayOverride === 'persona' || displayOverride === 'off' ? displayOverride
        : displayOverride === 'dark' ? {night: true} : {fontScale: displayOverride.replace('-dark', ''), ...(displayOverride.endsWith('-dark') ? {night: true} : {})};
      input.systemOne = {mode: systemOneMode};
      input.sweepAllRoutes = sweepAllRoutes;
      input.autoUxReview = autoUxReview;
      input.adaptabilityPass = adaptabilityPass;
      if (faultProfile !== 'none') input.faultProfile = faultProfile;
      if (selectedMissionIds.length) input.missionIds = selectedMissionIds;
      input.maxSteps = Math.max(5, Math.min(300, Number(maxSteps) || 40));
      input.exportDartTest = true;
    } else if (engine === 'mobile-flow') {
      if (!selectedBuild) {
        setLaunchError('No verified local flutter-build APK found in recent runs. Run flutter-build first.');
        return;
      }
      input.buildJobId = selectedBuild.buildJobId;
      input.buildSha256 = selectedBuild.buildSha256;
    } else if (engine === 'android-profile') {
      input.seconds = 5;
      input.operation = profileOp;
    } else if (engine === 'api-coverage') {
      input.concurrency = 4;
      input.safeDestructiveProbe = true;
    } else if (engine === 'flutter-build') {
      const tgt = matchingTargets.find((t: any) => t.id === targetId) ?? matchingTargets[0];
      const firstFlavor = tgt?.flavors ? Object.keys(tgt.flavors)[0] : undefined;
      if (firstFlavor) input.flavor = firstFlavor;
      input.mode = 'debug';
      if (pinnedSha256.trim()) input.pinnedSha256 = pinnedSha256.trim();
    }

    const payload: Record<string, unknown> = {
      projectId: selectedProject.id,
      environment,
      engine,
      input,
    };
    if (targetId) payload.targetId = targetId;
    if (needsDevice) {
      payload.deviceId = deviceId;
      const pkg = inferPackageName();
      if (pkg) payload.packageName = pkg;
    }

    void Promise.resolve(action(async () => {
      const created = await api('/jobs', payload);
      setLaunchNotice({id: created.id, engine: created.engine ?? engine});
    }, {rethrow: true})).catch(err => setLaunchError(String((err as Error)?.message ?? err)));
  };

  return (
    <section>
      <h1>Runs</h1>
      <p>Launch local QA runs without a terminal, or inspect the latest 100 jobs. Original evidence stays attached to each attempt.</p>

      <article className="launcher-panel">
        <div className="section-head" style={{marginBottom: '10px'}}>
          <div>
            <h2>Launch QA Run</h2>
            <small className="muted">Local control plane only — production execution remains disabled by policy.</small>
          </div>
          <span className="badge blocked">Production disabled · local only</span>
        </div>

        <form onSubmit={launchRun} className="form-grid">
          <label>
            Project
            <select value={projectId} onChange={e => setProjectId(e.target.value)}>
              {projectList.map((p: any) => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
            </select>
          </label>

          <label>
            Environment
            <select value={environment} onChange={e => setEnvironment(e.target.value)}>
              {projectEnvs.map((env: any) => {
                const isProd = env.kind === 'production';
                return (
                  <option key={env.id ?? env.name} value={env.name} disabled={isProd}>
                    {env.name} ({env.kind}){isProd ? ' — disabled' : ''}
                  </option>
                );
              })}
            </select>
          </label>

          <label>
            Engine
            <select value={engine} onChange={e => setEngine(e.target.value)}>
              {LAUNCH_ENGINES.map(eng => (
                <option key={eng.id} value={eng.id}>{eng.label}</option>
              ))}
            </select>
          </label>

          {matchingTargets.length > 1 && (
            <label>
              Target
              <select value={targetId} onChange={e => setTargetId(e.target.value)}>
                {matchingTargets.map((t: any) => (
                  <option key={t.id} value={t.id}>{t.id} ({t.kind})</option>
                ))}
              </select>
            </label>
          )}

          {needsDevice && (
            <label>
              Android Device / AVD
              <select value={deviceId} onChange={e => setDeviceId(e.target.value)}>
                {!devices.length && <option value="">No devices registered</option>}
                {devices.map((d: any) => {
                  const connected = isConnectedDevice(d);
                  const title = d.kind === 'emulator' ? `${d.avd_name ?? 'emulator'} (${d.id})` : (d.info?.description || d.id);
                  return (
                    <option key={d.id} value={d.id}>
                      {connected ? '● ' : '○ '}{title} · {(d.grants?.length ?? 0)} grant(s)
                    </option>
                  );
                })}
              </select>
            </label>
          )}

          {engine === 'mobile-explore' && (
            <>
              <label>
                Strategy
                <select value={strategy} onChange={e => setStrategy(e.target.value as 'rule' | 'fast-check' | 'ai')}>
                  <option value="rule">rule · Deterministic state-graph frontier</option>
                  <option value="fast-check">fast-check · Property-based &amp; shrinking</option>
                  <option value="ai">ai · Hybrid AI-guided planner</option>
                </select>
              </label>

              <label>
                Persona
                <select value={persona} onChange={e => setPersona(e.target.value as any)}>
                  <option value="default">default · Balanced functional explorer</option>
                  <option value="first-time-user">first-time-user · Unfamiliar newcomer, empty states &amp; Back flows</option>
                  <option value="unicode-a11y">unicode-a11y · Non-ASCII Unicode &amp; semantics focus</option>
                  <option value="impatient-buyer">impatient-buyer · Rapid commerce &amp; double-tap/back stress</option>
                  <option value="edge-input">edge-input · Boundary numbers, empty &amp; special inputs</option>
                </select>
              </label>

              <label>
                Display (ta-* AVD only)
                <select value={displayOverride} onChange={e => setDisplayOverride(e.target.value as any)}
                  title="Font scale / dark mode are changed only on TestingAgent-owned ta-* AVDs and restored afterwards; physical phones are never changed">
                  <option value="persona">persona default (unicode-a11y: 200% + dark)</option>
                  <option value="off">off · no display change</option>
                  <option value="1.3">font 130%</option>
                  <option value="2.0">font 200%</option>
                  <option value="2.0-dark">font 200% + dark</option>
                  <option value="dark">dark mode only</option>
                </select>
                {(() => {
                  const d = devices.find((x: any) => x.id === deviceId);
                  return d && d.kind !== 'emulator' ? <small className="muted">Physical phone: display overrides will be skipped; the persona still runs.</small> : null;
                })()}
              </label>

              <label>
                System One (clef)
                <select value={systemOneMode} onChange={e => setSystemOneMode(e.target.value as any)}
                  title="shadow records zero-output-token decisions without acting; act lets confident picks replace a chat call on stalls/new routes">
                  <option value="shadow">shadow · record only</option>
                  <option value="off">off</option>
                  <option value="act">act · confident stall/new-route picks</option>
                </select>
              </label>

              <label>
                Max Steps
                <input
                  type="number"
                  min={5}
                  max={300}
                  value={maxSteps}
                  onChange={e => setMaxSteps(Number(e.target.value))}
                  style={{minWidth: '110px'}}
                />
              </label>

              <label className="checkbox-label">
                <input
                  type="checkbox"
                  checked={sweepAllRoutes}
                  onChange={e => setSweepAllRoutes(e.target.checked)}
                />
                <span><code>sweepAllRoutes</code> — Sweep every registered Flutter route after interactive pass</span>
              </label>

              <label className="checkbox-label">
                <input
                  type="checkbox"
                  checked={autoUxReview}
                  onChange={e => setAutoUxReview(e.target.checked)}
                />
                <span><code>autoUxReview</code> — Chain live Android Vision UX Review (v3, max 8 screens, free pool)</span>
              </label>

              <label className="checkbox-label">
                <input
                  type="checkbox"
                  checked={adaptabilityPass}
                  onChange={e => setAdaptabilityPass(e.target.checked)}
                />
                <span><code>adaptabilityPass</code> — Revisit clean routes at 1.3× font scale &amp; Dark Mode</span>
              </label>

              <label>
                Degraded-Network Fault UX
                <select value={faultProfile} onChange={e => setFaultProfile(e.target.value as any)}>
                  <option value="none">none · Normal local network</option>
                  <option value="slow-3g">slow-3g · 800 ms latency &amp; double-submit guard</option>
                  <option value="http-500">http-500 · Server error &amp; Retry recovery check</option>
                  <option value="timeout">timeout · Infinite-spinner guard (12 s)</option>
                </select>
              </label>

              {availableMissions.length > 0 && (
                <fieldset style={{gridColumn: '1 / -1', border: '1px solid var(--line)', borderRadius: '8px', padding: '10px 12px'}}>
                  <legend style={{fontSize: '12px', fontWeight: 600, padding: '0 6px'}}>
                    Check-and-Balance Missions ({selectedMissionIds.length} selected)
                  </legend>
                  <div style={{display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '6px 12px'}}>
                    {availableMissions.map((m: any) => (
                      <label key={m.id} className="checkbox-label" style={{margin: 0}}>
                        <input
                          type="checkbox"
                          checked={selectedMissionIds.includes(m.id)}
                          onChange={() => toggleMission(m.id)}
                        />
                        <span><strong>{m.name}</strong> <small className="muted">({m.role})</small></span>
                      </label>
                    ))}
                  </div>
                </fieldset>
              )}
            </>
          )}

          {(engine === 'mobile-explore' || engine === 'mobile-flow') && (
            <label>
              Verified APK Build
              <select
                value={selectedBuildKey}
                onChange={e => setSelectedBuildKey(e.target.value)}
                disabled={!availableBuilds.length}
              >
                {!availableBuilds.length && <option value="">No local flutter-build found</option>}
                {availableBuilds.map(b => (
                  <option key={`${b.buildJobId}:${b.buildSha256}`} value={`${b.buildJobId}:${b.buildSha256}`}>
                    {b.label}
                  </option>
                ))}
              </select>
            </label>
          )}

          {engine === 'flutter-build' && (
            <label>
              Local HTTPS TLS Certificate SHA-256 (optional if set on environment)
              <input
                type="text"
                pattern="[a-fA-F0-9]{64}"
                placeholder="64-hex SHA-256 of local TLS certificate"
                value={pinnedSha256}
                onChange={e => setPinnedSha256(e.target.value)}
              />
            </label>
          )}

          {engine === 'android-profile' && (
            <label>
              Profile Mode
              <select value={profileOp} onChange={e => setProfileOp(e.target.value as 'observe' | 'cold-start')}>
                <option value="observe">observe (foreground 5 s)</option>
                <option value="cold-start">cold-start (force-stop + launch 5 s)</option>
              </select>
            </label>
          )}

          <div className="form-actions">
            <button type="submit" className="btn-primary" disabled={!projectList.length}>
              Run Now
            </button>
            {engine === 'mobile-explore' && !availableBuilds.length && (
              <button type="button" className="btn-ghost" onClick={() => setEngine('flutter-build')}>
                Switch to flutter-build first
              </button>
            )}
          </div>
        </form>

        {launchError && <p className="error" role="alert" style={{marginTop: '10px'}}>{launchError}</p>}
        {launchNotice && (
          <p className="banner banner-ok" role="status" style={{marginTop: '10px'}}>
            Queued <strong>{launchNotice.engine}</strong> run{' '}
            <button type="button" className="link" onClick={() => open(launchNotice.id)}>
              {launchNotice.id.slice(0, 8)}
            </button>
            .
          </p>
        )}
      </article>

      <Scroll>
        <table>
          <thead><tr><th>Run</th><th>Engine</th><th>Lane</th><th>Status</th><th>Result</th><th>Actions</th></tr></thead>
          <tbody>
            {(data.jobs ?? []).map((j: any) => {
              const canCancel = ['queued', 'running'].includes(j.status);
              const canReproduce =
                ['passed', 'failed', 'blocked'].includes(j.status) &&
                !j.device_id &&
                OBSERVE_ENGINE_SET.has(j.engine) &&
                j.input?.mutatingHttp !== true &&
                j.input?.clearState !== true;
              const isReplayable = j.engine === 'mobile-explore' || j.engine === 'mobile-flow';
              return (
                <tr key={j.id}>
                  <td>
                    <button className="link" onClick={() => open(j.id)}>{j.id.slice(0, 8)}</button>
                    <br />
                    <small>{j.input?.scheduled?.schedule ?? 'manual'}</small>
                  </td>
                  <td>{j.engine}</td>
                  <td>{j.lane ?? '—'}</td>
                  <td><Badge value={j.status} /></td>
                  <td>{j.result?.summary || 'Awaiting execution'}</td>
                  <td className="actions-cell">
                    {canCancel && (
                      <button className="btn-sm btn-danger" onClick={() => action(() => api('/jobs/' + j.id + '/cancel', {}))}>
                        Cancel
                      </button>
                    )}
                    {canReproduce && (
                      <button className="btn-sm" onClick={() => action(() => api('/jobs/' + j.id + '/reproduce', {}))}>
                        Reproduce
                      </button>
                    )}
                    {isReplayable && openReplay && (
                      <button className="btn-sm btn-primary" onClick={() => openReplay(j.id)}>
                        Replay
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </Scroll>
      {!(data.jobs ?? []).length && <p>No runs yet. Register a project and start a test.</p>}
    </section>
  );
}
