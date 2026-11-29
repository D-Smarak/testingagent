import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {LIGHT_LANE_JOBS_DEFAULT, parseLightJobs} from '../../contracts/src/index.ts';

export const root = path.resolve(process.env.TESTINGAGENT_ROOT || process.cwd());
export const state = path.join(root, '.state');
export const workerConfigFile = path.join(state, 'worker-config.json');

/**
 * Non-secret worker configuration. Sources, lowest to highest precedence: derived defaults,
 * `.state/worker-config.json` (written by `testingagent worker configure`), environment variables.
 */
export type WorkerConfig = {
  workspaceRoots: Record<string, string>;
  androidSdk: string;
  adb: string;
  flutterSdks: Record<string, string>;
  containerEngine: 'podman' | 'docker';
  javaHome?: string;
  toolDirs: string[];
  site?: string;
  iosAllowedBundleIds: string[];
  /** Concurrent light-lane jobs (1..6, default 1). The heavy lane always runs one job. */
  lightJobs: number;
};

function firstExisting(candidates: string[]) {
  return candidates.find(p => fs.existsSync(p)) ?? candidates[0];
}

export function loadWorkerConfig(file = workerConfigFile, env = process.env): WorkerConfig {
  const saved: Partial<WorkerConfig> = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  const home = os.homedir();
  const linuxSdks = [path.join(home, '.cache/android-sdk'), path.join(home, 'Android/Sdk')];
  const macSdk = path.join(home, 'Library/Android/sdk');
  const androidSdk = env.ANDROID_HOME || env.ANDROID_SDK_ROOT || saved.androidSdk ||
    firstExisting(process.platform === 'darwin' ? [macSdk, ...linuxSdks] : [...linuxSdks, macSdk]);
  const site = env.TESTINGAGENT_SITE || saved.site;
  // A fleet worker (one with a site) reads only the workspaces it was configured with: no implicit parent-folder root.
  const workspaceRoots: Record<string, string> = {...(site ? {} : {default: path.dirname(root)}), ...(saved.workspaceRoots || {})};
  if (env.TESTINGAGENT_WORKSPACE_ROOTS)
    for (const entry of env.TESTINGAGENT_WORKSPACE_ROOTS.split(',')) {
      const [name, dir] = entry.split('=');
      if (name && dir) workspaceRoots[name.trim()] = path.resolve(dir.trim());
    }
  const engine = (env.TESTINGAGENT_CONTAINER_ENGINE || saved.containerEngine || 'podman') as WorkerConfig['containerEngine'];
  if (engine !== 'docker' && engine !== 'podman') throw Error('Container engine must be podman or docker');
  // An invalid value fails worker start instead of silently running a different concurrency than configured.
  const lightJobs = env.TESTINGAGENT_LIGHT_JOBS !== undefined && env.TESTINGAGENT_LIGHT_JOBS !== '' ? parseLightJobs(env.TESTINGAGENT_LIGHT_JOBS)
    : saved.lightJobs !== undefined ? parseLightJobs(saved.lightJobs) : LIGHT_LANE_JOBS_DEFAULT;
  return {
    workspaceRoots,
    androidSdk,
    adb: env.ADB_PATH || saved.adb || path.join(androidSdk, 'platform-tools/adb'),
    flutterSdks: saved.flutterSdks || {},
    containerEngine: engine,
    javaHome: saved.javaHome,
    toolDirs: saved.toolDirs ?? [],
    site,
    iosAllowedBundleIds: Array.isArray(saved.iosAllowedBundleIds) && saved.iosAllowedBundleIds.every(id => typeof id === 'string')
      ? saved.iosAllowedBundleIds : [],
    lightJobs,
  };
}

export const workerConfig = loadWorkerConfig();
