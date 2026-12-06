/**
 * D-42 — the `ios-explore` engine: the C6 iOS explorer (`explore-ios.ts`) as a coordinator job on a Mac worker.
 *
 * Checks before any device command, in addition to the coordinator (creation and lease) and `assertJobPolicy`:
 *  - strict input (`iosExploreInputSchema`), and the iOS lane (`iosExploreLaneDecision`: simulator id, bundle scope incl.
 *    D-28, staging origin, test-account role) re-derived from the leased environment, never from the job's claim;
 *  - the worker's own exact bundle allowlist and per-device local grant (`assertGranted`, `.state/ios-grants.json`).
 * Run: the deny pattern of the environment's Flutter target (plus the staging extras on `staging-live`), staging
 * touch rules, step pacing under the environment's request ceiling. Result: `mobile-explore` shapes (failed assertions
 * with a `flutter` probe, coverage rows, screenshots and the trace as evidence), so findings, clusters, the digest and
 * exports work unchanged. Titles never carry user content (D-42 wording rules, `finding-text.ts`).
 */
import fs from 'node:fs';
import path from 'node:path';
import {iosDenyPattern, iosExploreAuthRole, iosExploreInputSchema, iosExploreLaneDecision, iosStepFloorMs, routeShape, type Assertion, type EngineResult, type IosExploreLane} from '../../../contracts/src/index.ts';
import {maskUserText} from '../engines/flutter/finding-text.ts';
import type {EngineContext} from '../engines/types.ts';
import {evidence, evidenceDir, logEvidence, state} from '../runtime.ts';

/** A finding as `exploreIos` records it (its summary's `findings`). */
export type IosRawFinding = {step: number; kind: string; route: string; detail: string};
export type IosExploreSummary = {
  steps: number; minutes: number; seed: number; lane: string; kind: string;
  graph: {uniqueStates: number; uniqueRoutes: number; routes: string[]; edges: number; deadControls: number};
  findings: IosRawFinding[]; apiOps: string[]; frames: {count: number; jankOver32ms: number}; relaunches: number;
  screens: {stateId: string; route: string; file: string; step: number}[];
  stagingSkips?: unknown; learning?: unknown;
};

/** Evidence name of the screenshot taken at a step. */
export const iosScreenName = (step: number) => `ios-screen-${String(step).padStart(3, '0')}.png`;
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/**
 * Map the explorer's raw findings to assertions in the `mobile-explore` shape. Touch-target findings are grouped: one
 * low-severity (P3) assertion per screen route with a count, never one per control and never with a label (D-42).
 */
export function iosFindingAssertions(findings: readonly IosRawFinding[], deviceProfile: string, screenFor: (route: string) => string | undefined = () => undefined): Assertion[] {
  const out: Assertion[] = [];
  const small = new Map<string, number>();
  const add = (defectClass: string, severity: Assertion['severity'], route: string, signature: string, title: string) => {
    const shot = screenFor(route);
    out.push({probe: {surface: 'flutter', location: route, deviceProfile, defectClass}, status: 'failed', severity, signature: signature.slice(0, 2000), title: title.slice(0, 240),
      ...(shot ? {evidenceRefs: [shot]} : {})});
  };
  for (const f of findings) {
    const route = routeShape(f.route);
    const text = maskUserText(String(f.detail ?? '')).slice(0, 160);
    switch (f.kind) {
      case 'small-touch-target': small.set(route, (small.get(route) ?? 0) + 1); break;
      case 'app-exit': add('app-exit', 'P1', route, `app-exit@${route}`, `The app process ended after an action on ${route}`); break;
      case 'flutter-error': add('flutter-error', 'P2', route, `flutter-error@${route}:${text}`, `Flutter logged an error on ${route}: ${text.slice(0, 110)}`); break;
      case 'raw-error-text': add('raw-error-text', 'P2', route, `raw-error-text@${route}:${text}`, `Raw error text is shown on ${route}`); break;
      case 'broken-image': add('broken-image', 'P3', route, `broken-image@${route}`, `An image failed to load on ${route}`); break;
      case 'clipped-text': add('clipped-text', 'P3', route, `clipped-text@${route}`, `Text is clipped on ${route}`); break;
      default: add(String(f.kind).toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 60) || 'ios-finding', 'P3', route, `${f.kind}@${route}:${text}`, `${f.kind} observed on ${route}`);
    }
  }
  for (const [route, n] of small) add('target-size', 'P3', route, `accessibility/target-size@${route}`, `${plural(n, 'tappable control')} on ${route} measured under 48×48 dp`);
  return out;
}

/** The engine result for a finished run (pure apart from the evidence list the caller built). */
export function iosExploreResult(summary: IosExploreSummary, o: {lane: IosExploreLane; deviceProfile: string; bundleId: string; goals?: string[]; evidence: EngineResult['evidence']; screenNames: Map<string, string>; stepFloorMs: number}) {
  const screenFor = (route: string) => o.screenNames.get(route);
  const assertions = iosFindingAssertions(summary.findings, o.deviceProfile, screenFor);
  const routes = [...new Set(summary.graph.routes.map(r => routeShape(r)))];
  const coverage = routes.map(location => ({surface: 'flutter', location, deviceProfile: o.deviceProfile, contentHash: null}));
  const capturedScreens = summary.screens.map(s => ({artifactName: iosScreenName(s.step), route: routeShape(s.route), stateId: s.stateId.slice(0, 220), deviceProfile: o.deviceProfile, imeShown: false}));
  const failed = assertions.length > 0;
  const status: EngineResult['status'] = failed ? 'failed' : 'passed';
  return {
    status,
    summary: `iOS exploration (${o.lane}): ${summary.steps} steps, ${summary.graph.uniqueRoutes} routes, ${summary.graph.uniqueStates} screens, ${plural(assertions.length, 'finding')}`,
    evidence: o.evidence,
    assertions,
    coverage,
    details: {
      platform: 'ios', lane: o.lane, environmentKind: o.lane === 'staging-live' ? 'staging' : o.lane === 'qa-clone' ? 'qa' : 'local', bundleId: o.bundleId, deviceProfile: o.deviceProfile,
      strategy: 'rule', seed: summary.seed, steps: summary.steps, minutes: summary.minutes, goals: o.goals ?? [],
      uniqueAbstractStates: summary.graph.uniqueStates, uniqueRoutes: summary.graph.uniqueRoutes, routes, edges: summary.graph.edges, deadControls: summary.graph.deadControls,
      apiOps: summary.apiOps.slice(0, 200), frames: summary.frames, relaunches: summary.relaunches, capturedScreens, stepFloorMs: o.stepFloorMs,
      ...(summary.stagingSkips ? {stagingLane: {environmentKind: 'staging', clearState: false, skippedInputs: summary.stagingSkips}} : {}),
    },
  };
}

const blocked = (summary: string, details: Record<string, unknown> = {}): EngineResult => ({status: 'blocked', summary, evidence: [], details: {policyBlocked: true, ...details}});

export async function iosExplore(job: any, signal?: AbortSignal, _ctx: EngineContext = {}): Promise<EngineResult> {
  const {bundleId: _b, deviceId: _d, ...raw} = job.input ?? {};
  const parsed = iosExploreInputSchema.safeParse(raw);
  if (!parsed.success) return blocked('Invalid ios-explore input: ' + parsed.error.issues[0]?.message);
  const input = parsed.data;
  const env = job.environment;
  const bundleId: string = job.packageName ?? job.policy_snapshot?.packageName;
  const deviceId: string = job.device_id;
  const authRole = iosExploreAuthRole(job.project, env?.name ?? '', input);
  const lane = iosExploreLaneDecision({environmentKind: env?.kind, origin: env?.config?.origin, accounts: env?.config?.accounts, authRole, bundleId, deviceId});
  if (!lane.allowed) return blocked(lane.reason, {code: lane.code});
  const udid = deviceId.slice('ios:simulator:'.length);
  // The worker's own checks: exact local bundle allowlist and local per-device grant (fail-closed).
  const {assertGranted} = await import('./session.ts');
  try { assertGranted(udid, bundleId); } catch (e: any) { return blocked(String(e?.message ?? e)); }
  let denyActionPattern: string;
  try { denyActionPattern = iosDenyPattern(job.project, lane.lane, env?.name); } catch (e: any) { return blocked(String(e?.message ?? e)); }

  const dir = evidenceDir(job.id);
  const stepFloorMs = iosStepFloorMs(lane.lane, env?.safety?.maxRequestsPerMinute);
  const deviceProfile = 'ios-simulator';
  const {exploreIos} = await import('./explore-ios.ts');
  const summary = await exploreIos({
    udid, bundleId, kind: 'simulator', lane: lane.lane, maxSteps: input.maxSteps, maxMinutes: input.maxMinutes, seed: input.seed,
    denyActionPattern, outDir: dir, learnFile: path.join(state, 'learn', `ios-${bundleId}-${lane.lane}.json`),
    sampleInputs: ['nepal', 'test', '123'], signal, minStepMs: stepFloorMs,
  }) as IosExploreSummary;

  // Screenshots become flat evidence files (`ios-screen-NNN.png`); the first one per route is the finding's picture.
  const files: EngineResult['evidence'] = [];
  const screenNames = new Map<string, string>();
  for (const s of summary.screens) {
    const from = path.join(dir, s.file);
    const name = iosScreenName(s.step);
    if (!fs.existsSync(from)) continue;
    fs.renameSync(from, path.join(dir, name));
    files.push(await evidence(path.join(dir, name), 'image/png'));
    const route = routeShape(s.route);
    if (!screenNames.has(route)) screenNames.set(route, name);
  }
  for (const name of ['summary.json', 'steps.jsonl', 'console-tail.log']) {
    const p = path.join(dir, name);
    if (fs.existsSync(p)) files.push(await logEvidence(dir, name, fs.readFileSync(p, 'utf8')));
  }
  return iosExploreResult(summary, {lane: lane.lane, deviceProfile, bundleId, goals: input.goals, evidence: files, screenNames, stepFloorMs}) as EngineResult;
}
