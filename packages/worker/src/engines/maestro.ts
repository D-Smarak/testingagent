import fs from 'node:fs';
import path from 'node:path';
import {parseAllDocuments} from 'yaml';
import {devicePackage, type EngineResult} from '../../../contracts/src/index.ts';
import {root, run, evidence, evidenceDir, logEvidence} from '../runtime.ts';
import {DeviceBroker} from '../android/broker.ts';
import {androidCapture, deviceReady} from '../android/adb.ts';
import {jobPackage} from '../android/policy.ts';
import type {EngineContext} from './types.ts';

/**
 * Phase 1 flow validator, generalized from the pilot to the job's allowlisted package.
 * (Replaced by the parsed YAML AST allowlist in milestone A3.)
 */
export function validateFlow(raw: string, pkg: string) {
  const docs = parseAllDocuments(raw);
  if (docs[0]?.toJSON()?.appId !== pkg) throw Error('Maestro flow package mismatch');
  const visit = (value: any): void => {
    if (Array.isArray(value)) return value.forEach(visit);
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      if (key === 'appId' && child !== pkg) throw Error('Nested Maestro package is not authorized');
      if (['launchApp', 'clearState', 'stopApp'].includes(key) && typeof child === 'string' && child !== pkg) throw Error('Maestro package operation is not authorized');
      if (key === 'pressKey' && typeof child === 'string' && !['ENTER', 'TAB'].includes(child)) throw Error('Global device key is not authorized');
      visit(child);
    }
  };
  for (const doc of docs) visit(doc.toJSON());
  if (/\b(runScript|evalScript|openLink|runFlow|clearKeychain|setLocation)\s*:/.test(raw)) throw Error('Flow contains an unapproved device operation');
}

export async function maestro(job: any, signal?: AbortSignal, ctx: EngineContext = {}): Promise<EngineResult> {
  const base = evidenceDir(job.id);
  const dir = job.captureTag ? path.join(base, job.captureTag) : base;
  fs.mkdirSync(dir, {recursive: true});
  const pkg = jobPackage(job);
  const serial = job.device_id;
  if (!serial) throw Error('Device id required');
  const broker = new DeviceBroker(serial, pkg, ctx.guard, signal);
  await deviceReady(broker);
  const flow = job.project.maestroFlow || (pkg === devicePackage ? path.join(root, 'fixtures/android/check.yaml') : undefined);
  if (!flow) throw Error('No Maestro flow configured for ' + pkg);
  const raw = fs.readFileSync(flow, 'utf8');
  validateFlow(raw, pkg);
  // Execute the exact validated bytes (no time-of-check/time-of-use gap).
  const validated = path.join(dir, 'validated-flow.yaml');
  fs.writeFileSync(validated, raw);
  const out = path.join(dir, 'maestro');
  fs.mkdirSync(out, {recursive: true});
  ctx.guard?.assertValid();
  const result = await run(path.join(root, '.tools/bin/maestro'), ['--device', serial, 'test', '--test-output-dir', out, '--debug-output', out, '--format', 'junit', '--output', path.join(dir, 'junit.xml'), validated], {timeout: 180000, signal});
  const items: any[] = [await logEvidence(dir, 'maestro.log', result.stdout + '\n' + result.stderr)];
  try {
    items.push(await androidCapture(broker, dir));
  } catch (e) {
    items.push(await logEvidence(dir, 'missing-screenshot.txt', String(e)));
  }
  const collect = async (p: string) => {
    for (const f of fs.readdirSync(p, {withFileTypes: true})) {
      const full = path.join(p, f.name);
      if (f.isDirectory()) await collect(full);
      else if (/\.(png|mp4|json|xml)$/.test(f.name)) {
        const flat = path.join(dir, 'maestro-' + items.length + '-' + f.name.replace(/[^a-zA-Z0-9._-]/g, '_'));
        fs.copyFileSync(full, flat);
        items.push(await evidence(flat));
      }
    }
  };
  await collect(out);
  if (fs.existsSync(path.join(dir, 'junit.xml'))) items.push(await evidence(path.join(dir, 'junit.xml'), 'application/xml'));
  const pid = await broker.adb(['shell', 'pidof', pkg], {timeout: 5000}).catch(() => ({stdout: ''}));
  if (pid.stdout.trim()) {
    const logcat = await broker.adb(['logcat', '--pid=' + pid.stdout.trim().split(' ')[0], '-d', '-t', '200'], {timeout: 10000});
    items.push(await logEvidence(dir, 'logcat.txt', logcat.stdout + logcat.stderr));
  }
  const disconnected = result.code !== 0 && /device.*(?:offline|not found|not connected|disconnected)|connection.*(?:closed|reset)|device_disconnected/i.test(result.stdout + result.stderr);
  return {
    status: disconnected ? 'blocked' : result.code === 0 ? 'passed' : 'failed',
    summary: disconnected ? 'Android transport interrupted' : result.code === 0 ? 'Android Maestro acceptance passed' : 'Android Maestro acceptance failed',
    evidence: items.map(i => ({...i, name: job.captureTag ? job.captureTag + '-' + i.name : i.name})),
    exitCode: result.code,
    details: {deviceId: serial, packageName: pkg, interrupted: disconnected, recoverableDevice: disconnected},
  };
}
