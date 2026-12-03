// W10 X8.1 — what the code at this commit can and cannot do, detected (never assumed). A packet whose proof needs a
// missing piece reports BLOCKED with that piece named instead of pretending.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {repoRoot} from './host.ts';
import {FIXTURE_PACKAGE, fixtureRoutes, routeMatchesPattern} from './policy.ts';

const sha256 = (file: string) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const read = (rel: string) => { try { return fs.readFileSync(path.join(repoRoot, rel), 'utf8'); } catch { return ''; } };

export type Capabilities = {
  /** A target project manifest declares a Flutter target with the fixture's package (needed for coordinator jobs). */
  fixtureProject: string | null;
  /** `mobile-explore` insists on a loopback-HTTPS origin and a `flutter-build` identity (the fixture is HTTP). */
  exploreEngineNeedsHttps: boolean;
  /** `w10` resolves to at least one non-default plug-in (else the w10 arm equals the frozen baseline). */
  w10Plugins: {wired: boolean; nonDefault: string[]};
  /** Scenario driver adapters registered (`registerScenarioDriver`), including the ones the worker registers at start. */
  scenarioDrivers: string[];
  scenarioDriverProbe: 'full-engine-registry' | 'scenario-module-only';
  /** The worker start (`packages/worker/src/index.ts`) registers its scenario adapters (`registerWorkerScenarioDrivers`). */
  workerRegistersScenarioDrivers: boolean;
  /**
   * The realism catalogue is invoked from the explore loop (X6.4). Detected by running the real core loop against the
   * fake driver with one case configured and seeing the case run, not by reading the source.
   */
  realismInLoop: boolean;
  /** How `realismInLoop` was decided (the probe's outcome or its error). */
  realismProbe: string;
  /** A frozen finding matcher for Suite C/D (fixture) ground truth exists. */
  suiteCMatcher: boolean;
  /** The plain-agent arm exists (bar I4, X7.4): a gym arm with its own loop and the device runner `plainAgentOnce`. */
  plainAgentArm: boolean;
  /**
   * W10 X4.2: explorer findings carry real evidence levels — the recorder and clean-room replay exist and the direct
   * harness runs them (else every explorer finding is E0 and "no finding at E2+" is empty by construction).
   */
  evidenceLadder: {real: boolean; replay: boolean; harness: boolean; levels: string[]};
  /** Fixture scenario documents whose UI routes all exist in the fixture app. */
  fixtureScenarios: {file: string; id: string; valid: boolean; routesInFixture: boolean; unknownRoutes: string[]}[];
};

export async function detectCapabilities(opts: {fullRegistry: boolean}): Promise<Capabilities> {
  // 1. Fixture project manifest.
  let fixtureProject: string | null = null;
  const targetsDir = path.join(repoRoot, 'targets');
  for (const d of fs.existsSync(targetsDir) ? fs.readdirSync(targetsDir) : []) {
    const f = path.join('targets', d, 'project.json');
    const raw = read(f);
    if (raw && raw.includes(`"${FIXTURE_PACKAGE}"`) && /"kind"\s*:\s*"flutter"/.test(raw)) fixtureProject = f;
  }
  // 2. HTTPS requirement of the engine's Android setup.
  const exploreEngineNeedsHttps = /requires loopback HTTPS/.test(read('packages/worker/src/engines/flutter/explore-android-setup.ts'));
  // 3. w10 plug-ins.
  const drv = await import('../../packages/worker/src/engines/flutter/explore-driver.ts');
  const {FakeExploreDriver} = await import('../../packages/worker/src/engines/flutter/explore-driver-fake.ts');
  const fake = new FakeExploreDriver({start: '/a', screens: {'/a': {controls: []}}});
  // The w10 profile is built by `buildW10PluginSet` (explore-w10.ts); `resolvePlugins('w10')` alone keeps no-op defaults.
  const w10 = await import('../../packages/worker/src/engines/flutter/explore-w10.ts').catch(() => null);
  const p = w10 ? w10.buildW10PluginSet({driverKind: fake.kind, seed: 1}).plugins : drv.resolvePlugins('w10', fake as any);
  const nonDefault = [
    ...(p.ranker !== drv.ruleOrderRanker ? ['ranker'] : []),
    ...(!(p.reward instanceof drv.NullRewardSink) ? ['reward'] : []),
    ...(p.human !== drv.fixedHumanModel ? ['human'] : []),
    ...(!(p.world instanceof drv.MemoryWorldGraph) ? ['world'] : []),
    ...(p.checks.list().length ? ['checks'] : []),
  ];
  // 4. Scenario drivers. The full engine registry is slow to import (~10 s); dry runs probe the scenario module only.
  if (opts.fullRegistry) await import('../../packages/worker/src/engines/index.ts');
  const scen = await import('../../packages/worker/src/engines/scenario/index.ts');
  // The worker registers its adapters at start; do what it does (and only if it does), then list them.
  const workerRegistersScenarioDrivers = /^\s*registerWorkerScenarioDrivers\(\);/m.test(read('packages/worker/src/index.ts'));
  if (workerRegistersScenarioDrivers) (await import('../../packages/worker/src/engines/scenario/android-driver.ts')).registerWorkerScenarioDrivers();
  const scenarioDrivers = scen.scenarioDriverPlatforms();
  // 5. Realism wired into the loop: run it, do not grep for it.
  const {realismInLoop, realismProbe} = await probeRealismInLoop();
  // 6. Suite C/D matcher and the plain agent arm.
  const bench = fs.existsSync(path.join(repoRoot, 'scripts/ta-bench')) ? fs.readdirSync(path.join(repoRoot, 'scripts/ta-bench')).filter(f => f.endsWith('.ts')).map(f => read('scripts/ta-bench/' + f)).join('\n') : '';
  // The frozen Suite C/D matcher: `scripts/ta-bench/suite-cd.ts`, its sha256 pinned in the manifest (Suites C and D).
  const manifest = (() => { try { return JSON.parse(read('scripts/ta-bench/manifest.json')); } catch { return {}; } })();
  const pin = manifest?.suites?.C?.matcher;
  const suiteCMatcher = (/ta-bench-mobile\/ground-truth\.json/.test(bench) && /function match/.test(bench))
    || (!!pin?.file && fs.existsSync(path.join(repoRoot, pin.file)) && sha256(path.join(repoRoot, pin.file)) === pin.sha256 && manifest.suites.D?.matcher?.sha256 === pin.sha256);
  // X7.4: the arm is registered with its own loop (gym), and the device runner exists (packet P7). Detected by import.
  const plainAgentArm = await (async () => {
    if (!fs.existsSync(path.join(repoRoot, 'packages/worker/src/gym/plain-agent-arm.ts'))) return false;
    const {getArm} = await import('../../packages/worker/src/gym/arms.ts');
    await import('../../packages/worker/src/gym/plain-agent-arm.ts');
    const arm = (() => { try { return getArm('plain-agent'); } catch { return undefined; } })();
    const harness = read('scripts/x10/harness.ts');
    return !!arm?.runLoop && /export async function plainAgentOnce/.test(harness);
  })();
  // 7. Evidence ladder (X4.2): the replay module and the harness that levels the packets' findings.
  const ladder = await import('../../packages/worker/src/engines/flutter/finding-evidence.ts').catch(() => null);
  const replay = !!ladder && typeof ladder.promoteByReplay === 'function' && typeof ladder.FindingRecorder === 'function';
  const harness = /promoteByReplay\(/.test(read('scripts/x10/harness.ts')) && /levelReportFindings\(/.test(read('scripts/x10/harness.ts'));
  const rank = await import('../../packages/contracts/src/finding-rank.ts');
  const evidenceLadder = {real: replay && harness, replay, harness, levels: [...rank.EVIDENCE_LEVELS]};
  // 8. Fixture scenarios: every `goto` route must exist in the fixture route table.
  const contracts = await import('../../packages/contracts/src/index.ts');
  const patterns = fixtureRoutes(repoRoot).map(r => r.pattern);
  const fixtureScenarios: Capabilities['fixtureScenarios'] = [];
  for (const dir of ['fixtures/fake-social-scenarios', 'fixtures/ta-bench-mobile/scenarios']) {
    const abs = path.join(repoRoot, dir);
    for (const f of fs.existsSync(abs) ? fs.readdirSync(abs).filter(n => n.endsWith('.json')).sort() : []) {
      const raw = JSON.parse(fs.readFileSync(path.join(abs, f), 'utf8'));
      const v = contracts.validateScenario(raw);
      const routes = [...JSON.stringify(raw).matchAll(/"action":"goto","route":"([^"]+)"/g)].map(m => m[1]);
      const unknownRoutes = [...new Set(routes.filter(r => !patterns.some(p => routeMatchesPattern(r, p))))];
      fixtureScenarios.push({file: `${dir}/${f}`, id: String(raw.id ?? f), valid: v.ok, routesInFixture: routes.length > 0 && unknownRoutes.length === 0, unknownRoutes});
    }
  }
  return {
    fixtureProject, exploreEngineNeedsHttps, w10Plugins: {wired: nonDefault.length > 0, nonDefault},
    scenarioDrivers, scenarioDriverProbe: opts.fullRegistry ? 'full-engine-registry' : 'scenario-module-only', workerRegistersScenarioDrivers,
    realismInLoop, realismProbe, suiteCMatcher, plainAgentArm, evidenceLadder, fixtureScenarios,
  };
}

/**
 * Run the core loop (`explore-core.ts`) for a few steps on the fake driver with realism case RC01 configured
 * (`explorer.realism`, profile w10, a synthetic lane, the in-app lifecycle signal). Wired means the case ran from the
 * loop: it was logged by the loop's scheduler with a verdict, and its background step reached the driver as the in-app
 * lifecycle signal. Anything else, including an error, is "not wired" with the reason.
 */
export async function probeRealismInLoop(): Promise<{realismInLoop: boolean; realismProbe: string}> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'x10-realism-probe-'));
  try {
    const contracts = await import('../../packages/contracts/src/index.ts');
    const core: any = await import('../../packages/worker/src/engines/flutter/explore-core.ts');
    const {resolvePlugins} = await import('../../packages/worker/src/engines/flutter/explore-driver.ts');
    const {FakeExploreDriver} = await import('../../packages/worker/src/engines/flutter/explore-driver-fake.ts');
    const app = {start: '/form', screens: {'/form': {controls: [{label: 'Name', kind: 'textField' as const}, {label: 'Save'}]}}};
    const driver: any = new (FakeExploreDriver as any)(app, 'probe', {lifecycle: true});
    const cfg = contracts.flutterExplorerConfigSchema.parse({enabled: true, maxSteps: 5, maxMinutes: 1, realism: {cases: ['RC01'], rate: 1, seed: 1}} as any);
    const input = contracts.mobileExploreInputSchema.parse({buildJobId: '00000000-0000-4000-8000-0000000000aa', buildSha256: 'c'.repeat(64), strategy: 'rule', authenticate: false, seed: 1});
    const s = core.createExploreSession({
      job: {id: 'x10-realism-probe', input: {}, project: {config: {}}}, input, cfg, ctx: {}, profile: 'w10', plugins: resolvePlugins('w10', driver),
      dir, deviceProfile: 'probe', screen: driver.screen, runStartMs: Date.now(), deadline: Date.now() + 30_000, maxSteps: 3, maxMinutes: 1,
      goals: [], creds: {}, initialDisplayMode: '1x-light', realism: {device: {physical: true, platform: 'android', lane: 'local'}},
    });
    await core.runExploreLoop(s);
    const firings: any[] = typeof s.realismSummary === 'function' ? s.realismSummary().firings ?? [] : [];
    const ran = firings.filter(f => f.caseId === 'RC01' && (f.status === 'passed' || f.status === 'failed'));
    const signalled = (driver.lifecycleEvents ?? []).includes('pause');
    if (ran.length && signalled) return {realismInLoop: true, realismProbe: `core loop fired RC01 (${ran[0].status}) through the in-app lifecycle signal`};
    return {realismInLoop: false, realismProbe: firings.length ? `the loop logged ${firings.map(f => `${f.caseId}=${f.status}`).join(', ')} but no case ran to a verdict through the lifecycle signal` : 'the core loop fired no realism case with explorer.realism configured'};
  } catch (e: any) {
    return {realismInLoop: false, realismProbe: `probe error: ${String(e?.message ?? e).slice(0, 160)}`};
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
}
