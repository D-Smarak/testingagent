import {z} from 'zod';

/**
 * Engine taxonomy. Policy class decides what an environment may run:
 *  observe     – reads only (navigation, GET probes, static scans)
 *  mutating    – may change target data through normal product APIs
 *  destructive – fuzzing, races, load and fault injection
 *  device      – controls an Android device (install, launch, flows)
 *  source      – edits or builds source (repair)
 *  model       – model-driven analysis over existing evidence
 */
export const ENGINE_POLICY = {
  // Phase 1 engines
  playwright: 'observe',
  maestro: 'device',
  artemis: 'device',
  repair: 'source',
  command: 'source',
  // The app's own tests, coverage, mutants and migrations on a private export, in a container without a network.
  'code-tests': 'source',
  install: 'device',
  // Phase A engines (implemented in A2–A4; declared now so policy is enforced from day one)
  web: 'observe',
  // The same pages next to approved pictures, in other browsers, in other languages. It only looks.
  'web-compare': 'observe',
  'api-contract': 'observe',
  'api-authz': 'mutating',
  'api-coverage': 'mutating',
  // W11: the Y2.2 API oracles (authz matrix, wallet conservation, session lifecycle, chat WebSocket authz) as a worker job.
  'api-oracles': 'mutating',
  'ws-auth': 'observe',
  'ws-scenario': 'mutating',
  'infra-security': 'observe',
  'repo-secrets': 'observe',
  'image-scan': 'observe',
  'api-fuzz': 'destructive',
  'api-race': 'destructive',
  // Written requirements as given/when/then scenarios. They spend, refund and suspend, so: never on staging, and only where mutating HTTP is on.
  'api-scenario': 'destructive',
  // Sessions, injection, personal data, limits and uploads. It locks accounts and leaves odd files and texts behind, so: never on staging.
  'api-security': 'destructive',
  // Load, stress, spike, soak and capacity: declared reads only, on a loopback environment with `allowLoad`.
  load: 'destructive',
  // Outages, a lost database and a broken connection, on a loopback environment with `allowFaultInjection`; it puts everything back.
  'fault-injection': 'destructive',
  // Installs, upgrades and rolls back a local copy, and reads its log; the same permission as above, and it puts everything back.
  operations: 'destructive',
  'flutter-build': 'source',
  'flutter-test': 'observe',
  'mobile-flow': 'device',
  'android-profile': 'device',
  'mobile-explore': 'device',
  'apk-audit': 'observe',
  // Uploaded-build import: deterministic worker-side verification of an APK brought from elsewhere (no device, no model).
  'apk-import': 'observe',
  'static-analysis': 'observe',
  diagnose: 'model',
  investigate: 'model',
  'ux-review': 'model',
  // M7 Harness² offline probe executor (golden floor, decision-point corpus, guidance proposals); no device, no target traffic.
  'prompt-tune': 'model',
  // M9 warm interactive sessions for the developer MCP: a web preview may click through normal product APIs (mutating);
  // a mobile session controls a granted device (device lease, grant and foreground checks as for every device engine).
  'session-web': 'mutating',
  'session-mobile': 'device',
  // M9 Clean-Room Reproducer Gate: replays shrunk candidates in a fresh context (web may click through product APIs).
  'repro-gate': 'mutating',
  'repro-gate-mobile': 'device',
  // W10 X5.2 multi-device scenarios: one job leases N granted devices (sorted, all or nothing) and drives a scenario
  // across them, same safety class as mobile-explore; synthetic lanes, or staging-live with test accounts (scenarioLaneDecision, scenario.ts).
  'mobile-scenario': 'device',
  // W11: reads the host's container logs for a device job that ran on another site and labels its findings
  // frontend/backend (log-correlation.ts). No target traffic, no device, no model.
  'log-correlate': 'observe',
  // D-42: the iOS explorer (C6 companion explorer, `packages/worker/src/ios/explore-ios.ts`) as a coordinator job, on a
  // granted `ta-*` iOS simulator of a worker that reports iOS devices (`ios-explore.ts`). Same class as mobile-explore.
  'ios-explore': 'device',
} as const;

export type Engine = keyof typeof ENGINE_POLICY;
export type EnginePolicyClass = (typeof ENGINE_POLICY)[Engine];
export const ENGINES = Object.keys(ENGINE_POLICY) as [Engine, ...Engine[]];
export const engineSchema = z.enum(ENGINES);
export const LEGACY_ENGINES: Engine[] = ['playwright', 'maestro', 'artemis', 'repair', 'command', 'install'];
export const DEVICE_ENGINES: Engine[] = (Object.keys(ENGINE_POLICY) as Engine[]).filter(e => ENGINE_POLICY[e] === 'device');
/** Device engines that drive an iOS device (simulator or iPhone) only; every other device engine drives Android. */
export const IOS_DEVICE_ENGINES: Engine[] = ['ios-explore'];
export const isIOSDeviceEngine = (engine: string) => (IOS_DEVICE_ENGINES as string[]).includes(engine);
