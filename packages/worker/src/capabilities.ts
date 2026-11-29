import fs from 'node:fs';
import os from 'node:os';
import {isSubscriptionModel, LANES, PROBE_REQUIRED_CLIS, SUBSCRIPTION_PROBE_MAX_AGE_DAYS, type SubscriptionCli, type WorkerTool} from '../../contracts/src/index.ts';
import {workerConfig} from './config.ts';
import {findTool, hasIOSRuntimeTools} from './platform/tools.ts';
import {ENGINE_REGISTRY} from './engines/index.ts';
import {readProbes, type SubscriptionProbe} from './repair/codex-review.ts';

export const workerName = () => `${os.hostname()}-${process.platform}`;

/**
 * Host tools from the engine manifests' `requires` (C2 routing; enforced for fleet workers, those with a `site`).
 * `modelGateway` is the coordinator's own gateway, which every paired worker reaches; Flutter counts only when an SDK
 * is configured, because the Flutter engines refuse an unconfigured one.
 */
export function workerTools(config = workerConfig, find: (name: string) => string | undefined = findTool): WorkerTool[] {
  const tools: WorkerTool[] = ['modelGateway'];
  if (find(config.containerEngine)) tools.push('containerEngine');
  if (Object.keys(config.flutterSdks).length) tools.push('flutterSdk');
  return tools;
}

export type SubscriptionProbeStatus = {model: string; pass: boolean; expiresAt: string | null};

/**
 * Status of each subscription model that has a live probe record (repair/codex-review.ts), for operators reading
 * `worker status [--fleet]`. Only model id, pass and expiry: never token paths, auth details or errors. `expiresAt` is
 * when the probe stops admitting the model, null for CLIs that need no probe (Codex). Informational: routing ignores it.
 */
export function subscriptionProbeCapability(probes: Record<string, SubscriptionProbe> = readProbes()): {subscriptionProbes?: SubscriptionProbeStatus[]} {
  const list = Object.entries(probes ?? {}).filter(([model, p]) => isSubscriptionModel(model) && p && typeof p === 'object').map(([model, p]) => {
    const at = Date.parse(String(p.at));
    const probeRequired = PROBE_REQUIRED_CLIS.includes(model.split(':')[0] as SubscriptionCli);
    return {model, pass: p.pass === true, expiresAt: probeRequired && Number.isFinite(at) ? new Date(at + SUBSCRIPTION_PROBE_MAX_AGE_DAYS * 86_400_000).toISOString() : null};
  });
  return list.length ? {subscriptionProbes: list} : {};
}

/** The same capabilities with the probe status re-read: probes are run while the worker is up, so each heartbeat refreshes it. */
export function withCurrentProbeStatus<T extends object>(capabilities: T, probes?: Record<string, SubscriptionProbe>) {
  const {subscriptionProbes: _startup, ...rest} = capabilities as T & {subscriptionProbes?: unknown};
  return {...rest, ...subscriptionProbeCapability(probes)};
}

export function workerCapabilities() {
  const devicePlatforms: string[] = fs.existsSync(workerConfig.adb) ? ['android'] : [];
  if (hasIOSRuntimeTools()) devicePlatforms.push('ios');
  return {
    engines: Object.keys(ENGINE_REGISTRY),
    lanes: [...LANES],
    platform: process.platform,
    architecture: process.arch,
    site: workerConfig.site,
    workspaces: Object.keys(workerConfig.workspaceRoots),
    devicePlatforms,
    tools: workerTools(),
    /** Concurrent light-lane jobs this worker runs (the coordinator caps its light leases at this; heavy is always 1). */
    lightJobs: workerConfig.lightJobs,
    version: '0.3.0-phase-a',
    ...subscriptionProbeCapability(),
  };
}
