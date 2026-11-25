import fs from 'node:fs';
import os from 'node:os';
import {LANES} from '../../contracts/src/index.ts';
import {workerConfig} from './config.ts';
import {hasIOSRuntimeTools} from './platform/tools.ts';
import {ENGINE_REGISTRY} from './engines/index.ts';

export const workerName = () => `${os.hostname()}-${process.platform}`;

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
    version: '0.3.0-phase-a',
  };
}
