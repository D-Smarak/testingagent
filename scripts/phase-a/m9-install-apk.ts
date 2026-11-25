// Install a verified flutter-build APK on a granted device through DeviceBroker (allowlist + APK manifest package check).
//   npx tsx scripts/phase-a/m9-install-apk.ts --serial emulator-5554 --build-job <id>
import fs from 'node:fs';
import path from 'node:path';
import {adminApi} from '../../packages/cli/src/api.ts';
import {state} from '../../apps/coordinator/src/config.ts';
import {DeviceBroker} from '../../packages/worker/src/android/broker.ts';
import {hashFile} from '../../packages/worker/src/runtime.ts';

const arg = (n: string) => process.argv[process.argv.indexOf('--' + n) + 1];
const serial = arg('serial'), buildJob = arg('build-job');
if (!/^[a-f0-9-]{36}$/.test(buildJob ?? '')) throw Error('--build-job <uuid> required');
const job = await adminApi('/jobs/' + buildJob);
if (job.engine !== 'flutter-build' || job.status !== 'passed') throw Error('Not a passed flutter-build job');
const dir = path.join(state, 'spool', buildJob);
const attempt = fs.readdirSync(dir).find(d => fs.existsSync(path.join(dir, d, 'build-identity.json')))!;
const identity = JSON.parse(fs.readFileSync(path.join(dir, attempt, 'build-identity.json'), 'utf8'));
const apk = path.join(dir, attempt, identity.apkFile);
const {sha256} = await hashFile(apk);
if (sha256 !== identity.sha256) throw Error('APK sha256 does not match its build identity');
const device = (await adminApi('/devices')).find((d: any) => d.id === serial);
if (!device?.grants?.includes(identity.packageName)) throw Error(`No grant for ${identity.packageName} on ${serial}`);
const broker = new DeviceBroker(serial, identity.packageName);
const r = await broker.adb(['install', '-r', '-t', '--abi', 'arm64-v8a', apk], {timeout: 300_000});
console.log(JSON.stringify({serial, package: identity.packageName, sha256, code: r.code, out: r.stdout.trim().slice(-200)}));
if (r.code !== 0) process.exitCode = 1;
