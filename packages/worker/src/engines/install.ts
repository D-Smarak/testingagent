import fs from 'node:fs';
import path from 'node:path';
import {devicePackage, type EngineResult} from '../../../contracts/src/index.ts';
import {sdk, run, evidence, evidenceDir, logEvidence, under} from '../runtime.ts';
import {DeviceBroker} from '../android/broker.ts';
import {deviceReady} from '../android/adb.ts';
import {jobPackage} from '../android/policy.ts';
import {findTool} from '../platform/tools.ts';
import type {EngineContext} from './types.ts';

/**
 * The Android build-tools binary that reads an APK's manifest (`aapt`/`aapt2 dump badging`): the newest under the
 * configured SDK's `build-tools`, else `aapt2` on PATH. Also decides whether a worker reports the `androidSdk` tool.
 */
export function findAapt(sdkDir: string, find: (name: string) => string | undefined = findTool): string | undefined {
  const dir = path.join(sdkDir, 'build-tools');
  const versions = fs.existsSync(dir) ? fs.readdirSync(dir).filter(v => /^\d+\.\d+\.\d+(?:-.*)?$/.test(v)) : [];
  versions.sort((a, b) => {
    const [va, pa] = a.split('-', 2), [vb, pb] = b.split('-', 2);
    return vb.localeCompare(va, 'en', {numeric: true}) ||
      (pa && pb ? pb.localeCompare(pa, 'en', {numeric: true}) : Number(!!pa) - Number(!!pb));
  });
  return versions.flatMap(v => ['aapt', 'aapt2'].map(tool => path.join(dir, v, tool))).find(file => fs.existsSync(file))
    ?? find('aapt2');
}

/** Verify an APK's manifest package against the job's allowlisted, granted package, then install it. */
export async function apkBadging(file: string, signal?: AbortSignal) {
  const aapt = findAapt(sdk);
  if (!aapt) throw Error('Android build-tools (aapt or aapt2) missing');
  const info = await run(aapt, ['dump', 'badging', file], {timeout: 15000, signal});
  if (info.code !== 0) throw Error('Could not read APK manifest');
  return info.stdout;
}

export async function apkPackage(file: string, signal?: AbortSignal) {
  return (await apkBadging(file, signal)).match(/package: name='([^']+)'/)?.[1];
}

export async function install(job: any, signal?: AbortSignal, ctx: EngineContext = {}): Promise<EngineResult> {
  const pkg = jobPackage(job);
  const broker = new DeviceBroker(job.device_id, pkg, ctx.guard, signal);
  await deviceReady(broker);
  const file = under(job.project.sourcePath, job.project.apkPath);
  const dir = evidenceDir(job.id);
  const actual = await apkPackage(file, signal);
  if (actual !== pkg) throw Error('APK manifest package is not authorized');
  // The pilot app talks to its local API through this explicit reverse mapping.
  if (pkg === devicePackage) {
    const reverse = await broker.adb(['reverse', 'tcp:18500', 'tcp:18500'], {timeout: 10000});
    if (reverse.code) throw Error('Pilot API forwarding failed');
  }
  const result = await broker.adb(['install', '-r', file], {timeout: 60000});
  return {
    status: result.code === 0 ? 'passed' : 'failed',
    summary: result.code === 0 ? 'Authorized APK installed with an exclusive device lease' : 'APK installation failed',
    evidence: [await logEvidence(dir, 'install.log', result.stdout + '\n' + result.stderr)],
    exitCode: result.code,
    details: {packageName: actual, deviceId: job.device_id, apkSha256: (await evidence(file)).sha256},
  };
}
