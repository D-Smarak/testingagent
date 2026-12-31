import {ENGINE_POLICY, isIOSDeviceEngine} from './engines.ts';

/**
 * Host tools an engine needs beyond the worker runtime (the `requires` flags of the engine manifest, except `device`,
 * which routing handles through device ownership). A worker reports the tools it has in `capabilities.tools`.
 */
export const WORKER_TOOLS = ['flutterSdk', 'containerEngine', 'modelGateway', 'androidSdk'] as const;
export type WorkerTool = (typeof WORKER_TOOLS)[number];

/**
 * Reviewed engine → tool table. The worker's engine manifests must declare exactly these `requires` flags
 * (`engineManifestSchema` refuses a manifest that disagrees), so the coordinator can route without importing the worker.
 */
export const ENGINE_TOOL_REQUIREMENTS: Readonly<Partial<Record<keyof typeof ENGINE_POLICY, readonly WorkerTool[]>>> = {
  artemis: ['modelGateway'],
  repair: ['containerEngine', 'modelGateway'],
  command: ['containerEngine'],
  'code-tests': ['containerEngine'],
  'api-fuzz': ['containerEngine'],
  'repo-secrets': ['containerEngine'],
  'image-scan': ['containerEngine'],
  'flutter-test': ['flutterSdk'],
  'flutter-build': ['flutterSdk'],
  // W11: the import runs aapt from the Android SDK; the APK lands in that worker's spool.
  'apk-import': ['androidSdk'],
  diagnose: ['modelGateway'],
  investigate: ['modelGateway'],
  'ux-review': ['modelGateway'],
  'prompt-tune': ['modelGateway'],
};

export const engineToolRequirements = (engine: string): readonly WorkerTool[] =>
  (ENGINE_TOOL_REQUIREMENTS as Record<string, readonly WorkerTool[] | undefined>)[engine] ?? [];

/** Requirements are resolved by the coordinator from reviewed job and environment metadata. */
export type WorkerRequirements = {
  requiredPlatform?: 'linux' | 'darwin' | 'android' | 'ios';
  /** D-42: an iOS device engine needs a worker that reports iOS devices, and the job's device must be an iOS device. */
  requiredDevicePlatform?: 'ios';
  requiredWorkspace?: string;
  site?: string;
  deviceId?: string;
  /** Host tools from the engine manifest; enforced only on fleet workers (those that report a `site`). */
  tools?: readonly WorkerTool[];
};

export type RoutableWorker = {
  id: string;
  platform?: string;
  workspaces?: readonly string[];
  site?: string;
  devicePlatforms?: readonly string[];
  tools?: readonly string[];
};

export type WorkerDevice = {
  id: string;
  workerId: string;
  platform: 'android' | 'ios';
  connected: boolean;
};

/** The caller supplies current, coordinator-owned device observations; this is only an eligibility check. */
export function matchesWorkerRequirements(worker: RoutableWorker, required: WorkerRequirements, device?: WorkerDevice): boolean {
  const platform = required.requiredPlatform;
  const mobilePlatform = platform === 'ios' || platform === 'android' ? platform : undefined;
  if (platform && (mobilePlatform ? !worker.devicePlatforms?.includes(mobilePlatform) : worker.platform !== platform)) return false;
  if (required.requiredDevicePlatform) {
    if (!worker.devicePlatforms?.includes(required.requiredDevicePlatform)) return false;
    if (device && device.platform !== required.requiredDevicePlatform) return false;
  }
  if (required.requiredWorkspace && !worker.workspaces?.includes(required.requiredWorkspace)) return false;
  if (required.site && worker.site !== required.site) return false;
  if (required.deviceId) {
    if (device?.id !== required.deviceId || device.workerId !== worker.id || !device.connected) return false;
    if (mobilePlatform && device.platform !== mobilePlatform) return false;
  }
  // A worker without a site is a standalone all-in-one install: it keeps the pre-fleet behavior (it advertises every
  // engine and an engine reports its own missing tool). A fleet worker only receives jobs whose tools it reported.
  if (worker.site && required.tools?.some(tool => !worker.tools?.includes(tool))) return false;
  return true;
}

/** The routing-relevant part of a queued job, with coordinator-owned observations of its environment and device. */
export type RoutingJob = {
  engine: string;
  deviceId?: string | null;
  /** The `devices` row the coordinator holds for `deviceId` (owner = last worker that reported it). */
  device?: WorkerDevice | null;
  input?: {resourceLeases?: unknown} | null;
  /** The stored environment config (`environmentSchema`); null for Phase 1 jobs. */
  environment?: {hostSite?: string | null; logs?: {kind?: string} | null; fixtures?: {restore?: unknown} | null} | null;
};

const holdsExclusiveFixture = (input: RoutingJob['input']) =>
  Array.isArray(input?.resourceLeases) &&
  input.resourceLeases.some((l: any) => l?.mode === 'exclusive' && typeof l?.name === 'string' && l.name.startsWith('fixture:'));

/**
 * True when an engine's run sends traffic to the environment, so its correlated container logs mean something.
 * Model engines analyse evidence, and a Flutter build compiles a checkout (the origin is only baked in): neither calls it.
 */
const NO_ENVIRONMENT_TRAFFIC: readonly string[] = ['flutter-build', 'log-correlate', 'apk-import'];
export function readsEnvironmentLogs(engine: string): boolean {
  return (ENGINE_POLICY as Record<string, string>)[engine] !== 'model' && !NO_ENVIRONMENT_TRAFFIC.includes(engine);
}

/**
 * True when the job must run on the host that runs the environment's containers: every non-model engine captures
 * correlated container logs at the end of a job (`packages/worker/src/index.ts`), and a fixture restore runs a
 * reviewed script against the stack only for a job holding the exclusive `fixture:` lease.
 */
export function needsEnvironmentHost(job: RoutingJob): boolean {
  const env = job.environment;
  if (!env) return false;
  // W11: the follow-up of a `remote-host` device job exists only to read the host's container logs.
  if (job.engine === 'log-correlate') return env.logs?.kind === 'container';
  // A device cannot move: its owner runs the job, and the worker records the container logs as `remote-host`; the
  // coordinator then queues a `log-correlate` job for the host site (log-correlation.ts).
  if (job.deviceId) return false;
  const readsContainerLogs = env.logs?.kind === 'container' && readsEnvironmentLogs(job.engine);
  const restoresFixture = !!env.fixtures?.restore && holdsExclusiveFixture(job.input);
  return readsContainerLogs || restoresFixture;
}

/**
 * Pure requirement resolver (task C2). Sources, all coordinator-owned:
 *  - device job → the worker that owns the device (`devices.worker_id`), connected; an iOS device → a `darwin` worker;
 *  - container logs / fixture restore → the environment's `hostSite`, when the environment declares one;
 *  - the engine's host tools → `ENGINE_TOOL_REQUIREMENTS`.
 */
export function resolveWorkerRequirements(job: RoutingJob): WorkerRequirements {
  const required: WorkerRequirements = {};
  if (job.deviceId) {
    required.deviceId = job.deviceId;
    if (job.device?.platform === 'ios') required.requiredPlatform = 'darwin';
  }
  // D-42: `ios-explore` routes only to a darwin worker that reports iOS devices, and only to the worker that owns the
  // job's iOS device (job creation refuses an `ios-explore` job without a granted iOS device).
  if (isIOSDeviceEngine(job.engine)) {
    required.requiredPlatform = 'darwin';
    required.requiredDevicePlatform = 'ios';
  }
  const hostSite = job.environment?.hostSite;
  if (hostSite && needsEnvironmentHost(job)) required.site = hostSite;
  const tools = engineToolRequirements(job.engine);
  if (tools.length) required.tools = tools;
  return required;
}

/** Resolve and check in one step; the device passed to the matcher is the job's own device row. */
export function jobEligibleForWorker(worker: RoutableWorker, job: RoutingJob): boolean {
  if (job.engine === 'log-correlate' && (job.deviceId || !job.environment?.hostSite || !needsEnvironmentHost(job))) return false;
  return matchesWorkerRequirements(worker, resolveWorkerRequirements(job), job.device ?? undefined);
}

/** A worker as the coordinator stores it: id plus the capabilities JSON it last reported. */
export function routableWorker(id: string, capabilities: any): RoutableWorker & {engines: readonly string[]} {
  const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined);
  const c = capabilities && typeof capabilities === 'object' ? capabilities : {};
  return {
    id,
    platform: typeof c.platform === 'string' ? c.platform : undefined,
    workspaces: strings(c.workspaces),
    site: typeof c.site === 'string' && c.site ? c.site : undefined,
    devicePlatforms: strings(c.devicePlatforms),
    tools: strings(c.tools),
    engines: strings(c.engines) ?? [],
  };
}

export type RoutingExplanation = {
  requirements: WorkerRequirements;
  eligibleWorkers: string[];
  /** Plain-language reason a queued job is not leasable by any registered worker; absent when one can take it. */
  waitingFor?: string;
};

function describe(engine: string, r: WorkerRequirements): string {
  const parts = [`engine ${engine}`];
  if (r.deviceId) parts.push(`the worker that owns device ${r.deviceId}, with the device connected`);
  if (r.requiredPlatform) parts.push(`platform ${r.requiredPlatform}`);
  if (r.requiredDevicePlatform) parts.push(`${r.requiredDevicePlatform} devices reported`);
  if (r.site) parts.push(`site ${r.site} (the host of this environment's containers)`);
  if (r.tools?.length) parts.push(`tools ${r.tools.join(', ')} (fleet workers)`);
  if (r.requiredWorkspace) parts.push(`workspace ${r.requiredWorkspace}`);
  return 'a worker with ' + parts.join('; ');
}

/**
 * Why a queued job is (not) leasable: the resolved requirements, which active workers satisfy them (engine advertised
 * and requirements met), and a plain-language `waitingFor` when none does. Lane, freshness and resource leases are not
 * part of this explanation: they are transient and checked at lease time.
 */
export function explainRouting(job: RoutingJob, workers: readonly (RoutableWorker & {engines?: readonly string[]})[]): RoutingExplanation {
  const requirements = resolveWorkerRequirements(job);
  const eligibleWorkers = workers
    .filter(w => (w.engines ?? []).includes(job.engine) && jobEligibleForWorker(w, job))
    .map(w => w.id);
  return eligibleWorkers.length ? {requirements, eligibleWorkers} : {requirements, eligibleWorkers, waitingFor: describe(job.engine, requirements)};
}
