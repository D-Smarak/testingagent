import fs from 'node:fs';
import os from 'node:os';
import {DEVICE_JOB_CONCURRENCY_ENV, LANES, parseDeviceJobConcurrency, type WorkerTool} from '../../contracts/src/index.ts';
import {workerConfig} from './config.ts';
import {findTool, hasIOSRuntimeTools} from './platform/tools.ts';
import {ENGINE_REGISTRY} from './engines/index.ts';
import {findAapt} from './engines/install.ts';

export const workerName = () => `${os.hostname()}-${process.platform}`;

/**
 * Host tools from the engine manifests' `requires` (C2 routing; enforced for fleet workers, those with a `site`).
 * `modelGateway` is the coordinator's own gateway, which every paired worker reaches; Flutter counts only when an SDK
 * is configured, because the Flutter engines refuse an unconfigured one. `androidSdk` (W11) counts only when the
 * configured Android SDK (or PATH) really has the `aapt`/`aapt2` binary `apk-import` reads the APK manifest with.
 */
export function workerTools(config = workerConfig, find: (name: string) => string | undefined = findTool): WorkerTool[] {
  const tools: WorkerTool[] = ['modelGateway'];
  if (find(config.containerEngine)) tools.push('containerEngine');
  if (Object.keys(config.flutterSdks).length) tools.push('flutterSdk');
  if (findAapt(config.androidSdk, find)) tools.push('androidSdk');
  return tools;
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
    // D-42: device jobs this worker runs at once on different devices (the coordinator plans two-user runs with it).
    deviceJobConcurrency: parseDeviceJobConcurrency(process.env[DEVICE_JOB_CONCURRENCY_ENV]),
    version: '0.3.0-phase-a',
  };
}
