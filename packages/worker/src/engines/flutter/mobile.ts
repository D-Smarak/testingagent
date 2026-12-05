import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import tls from 'node:tls';
import {setTimeout as delay} from 'node:timers/promises';
import {ADB_TEXT, PERMISSION_GROUPS, type Assertion} from '../../../../contracts/src/index.ts';
import {androidCapture, deviceGone, deviceReady} from '../../android/adb.ts';
import {DeviceBroker} from '../../android/broker.ts';
import {emulatorNeedsArmTranslation} from '../../android/emulator-abi.ts';
import {bounds, flutterErrorCounts, flutterFrameStats, frameStats, keyboardState, latestAndroidFrame, type Bounds} from '../../android/diagnostics.ts';
import {compileFlow} from '../../android/flow.ts';
import {runFlowV2Step} from './flow-v2-steps.ts';
import {resolveDeviceProfile} from '../../android/device-profile.ts';
import {FlutterBridge} from '../../android/flutter-bridge.ts';
import {routesFromLog, stepChecks, stepPassAssertions} from '../../android/flow-outcomes.ts';
import {jobPackage} from '../../android/policy.ts';
import {evidenceDir, hashFile, logEvidence, root, state, under} from '../../runtime.ts';
import {apkPackage} from '../install.ts';
import {flutterEngineAbis} from './build-artifact.ts';
import type {EngineContext} from '../types.ts';
import {flutterTarget} from './matrix.ts';

const decode = (text: string) => text.replace(/&(amp|quot|apos|lt|gt);/g, (_, name) =>
  ({amp: '&', quot: '"', apos: "'", lt: '<', gt: '>'})[name as 'amp']);
const intersects = (a: Bounds, b: Bounds) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
const center = (box: Bounds) => [Math.round((box.left + box.right) / 2), Math.round((box.top + box.bottom) / 2)];

function loopbackCertificate(origin: URL) {
  if (origin.protocol !== 'https:' || !['localhost', '127.0.0.1'].includes(origin.hostname)) throw Error('Mobile flows require loopback HTTPS');
  return new Promise<string>((resolve, reject) => {
    const socket = tls.connect({host: '127.0.0.1', port: Number(origin.port || 443), rejectUnauthorized: false, servername: 'localhost'});
    socket.setTimeout(5000, () => socket.destroy(Error('Local target HTTPS is unavailable')));
    socket.once('error', reject);
    socket.once('secureConnect', () => {
      const cert = socket.getPeerCertificate();
      socket.destroy();
      if (!cert.raw) reject(Error('Local HTTPS certificate is unavailable'));
      else resolve(crypto.createHash('sha256').update(cert.raw).digest('hex'));
    });
  });
}

class AndroidObservationError extends Error {}

/** UIAutomator output stays in memory. Only nodes owned by the granted app are used. */
async function nodes(broker: DeviceBroker, signal?: AbortSignal) {
  let xml = '';
  let reason = 'missing XML';
  // Bounded backoff (≈15 s): an emulator running an ARM Flutter build through translation publishes its accessibility
  // tree much later than a physical phone. Assertions and flow timeouts are unchanged; only observation waits longer.
  const waits = [400, 800, 1600, 3200, 4000, 4000];
  for (let attempt = 0; attempt <= waits.length; attempt++) {
    const dump = await broker.adb(['shell', '-tt', 'uiautomator', 'dump', '/dev/tty'], {timeout: 14000});
    if (dump.code === 0 && dump.stdout.includes('</hierarchy>')) {
      xml = dump.stdout;
      break;
    }
    const output = dump.stdout + dump.stderr;
    reason = /could not get idle state/i.test(output) ? 'Android UI remained busy'
      : /null root/i.test(output) ? 'Android accessibility root was absent' : dump.code ? `ADB exit ${dump.code}` : 'missing XML';
    if (attempt < waits.length) await delay(waits[attempt], undefined, {signal});
  }
  if (!xml) throw new AndroidObservationError('Android app hierarchy is unavailable (' + reason + ')');
  return [...xml.matchAll(/<node\s+([^>]+)>/g)].flatMap(([, source]) => {
    const attrs = Object.fromEntries([...source.matchAll(/([\w-]+)="([^"]*)"/g)].map(([, key, value]) => [key, decode(value)]));
    const box = bounds(attrs.bounds ?? '');
    return box && attrs.package === broker.pkg ? [{
      box,
      labels: [attrs.text, attrs['content-desc'], attrs.hint].filter(Boolean),
      id: attrs['resource-id'],
      className: attrs.class,
      focused: attrs.focused === 'true',
    }] : [];
  });
}

export async function mobileFlow(job: any, signal?: AbortSignal, ctx: EngineContext = {}) {
  // W11: the staging device lane is implemented for mobile-explore only; a scripted flow keeps the loopback rules.
  if (job.environment?.kind === 'staging') return {status: 'blocked' as const, summary: 'mobile-flow does not run on the staging lane yet (W11: use mobile-explore)', evidence: []};
  const target = flutterTarget(job);
  const pkg = jobPackage(job);
  const dir = evidenceDir(job.id);
  const apkId = job.input?.buildJobId;
  const digest = job.input?.buildSha256;
  const flavorPackages: string[] = Object.values(target.flavors).map(f => f!.packageName);
  if (!flavorPackages.includes(pkg) || typeof apkId !== 'string' || !/^[a-f0-9-]{36}$/.test(apkId) ||
      typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) {
    return {status: 'blocked' as const, summary: 'Mobile flow requires a granted manifest flavor package and an exact local build', evidence: []};
  }
  const buildRoot = path.join(state, 'spool', apkId);
  const candidates = fs.existsSync(buildRoot) ? fs.readdirSync(buildRoot, {withFileTypes: true})
    .filter(entry => entry.isDirectory() && /^[a-f0-9-]{36}$/.test(entry.name)).map(entry => entry.name) : [];
  let apk: string | undefined;
  // The build job's APK is identified by its digest, whatever the artifact is named.
  for (const attempt of candidates) {
    for (const name of fs.readdirSync(path.join(buildRoot, attempt)).filter(n => n.endsWith('.apk'))) {
      const local = under(buildRoot, path.join(buildRoot, attempt, name));
      if ((await hashFile(local)).sha256 === digest) { apk = local; break; }
    }
    if (apk) break;
  }
  const verifiedApk = apk;
  if (!verifiedApk || await apkPackage(verifiedApk, signal) !== pkg) throw Error('Local build identity or package does not match the job');
  const identity = JSON.parse(fs.readFileSync(under(buildRoot, path.join(path.dirname(verifiedApk), 'build-identity.json')), 'utf8'));
  const url = new URL(job.environment.config.origin);
  if (identity.syntheticEnvironmentVerified !== true || identity.sha256 !== digest || identity.packageName !== pkg ||
      identity.origin !== url.origin || await loopbackCertificate(url) !== identity.pinnedSha256) {
    throw Error('Local APK identity or HTTPS certificate changed');
  }
  const flowName = job.scenario_id ?? 'startup';
  if (!target.maestroFlowsDir || !/^[a-z0-9-]{1,65}$/.test(flowName)) throw Error('Unknown Android flow');
  const flowRoot = under(path.join(root, 'targets'), path.resolve(root, target.maestroFlowsDir));
  const flow = under(flowRoot, path.join(flowRoot, flowName + '.yaml'));
  const steps = compileFlow(fs.readFileSync(flow, 'utf8'), pkg, {clearState: job.environment.safety?.allowClearState, flowRoot, links: target.deepLinks}, flow);
  if (!('launchApp' in steps[0])) throw Error('Android flow must begin by launching its granted app');
  const port = Number(url.port || 443);
  const broker = new DeviceBroker(job.device_id, pkg, ctx.guard, signal);
  await deviceReady(broker);
  const portSpec = 'tcp:' + port;
  const mappings = await broker.adb(['reverse', '--list']);
  if (mappings.code) throw Error('Could not inspect Android reverse mappings');
  const existing = mappings.stdout.trim().split('\n').map(line => line.trim().split(/\s+/)).find(parts => parts.at(-2) === portSpec);
  if (existing && existing.at(-1) !== portSpec) throw Error('Android loopback port is already mapped');
  if (!existing && (await broker.adb(['reverse', '--no-rebind', portSpec, portSpec])).code) throw Error('Could not forward the local target HTTPS port');
  let failureShot: Awaited<ReturnType<typeof androidCapture>> | undefined;
  const report: {command: string; status: string; keyboardShown?: boolean; keyboardFrameKnown?: boolean;
    occlusion?: {control: Bounds; keyboard: Bounds}; via?: 'adb' | 'bridge'; chars?: number; accepted?: boolean;
    permissions?: Record<string, string>}[] = [];
  let bridge: FlutterBridge | undefined;
  let currentStep: string | undefined;
  try {
    const result = await executeFlow(verifiedApk);
    // A step that "failed" because the USB link dropped mid-flow is an interruption, not an app defect.
    if (result.status !== 'passed' && await deviceGone(broker)) return interrupted(result.evidence);
    return result;
  } catch (error) {
    if (!(error instanceof AndroidObservationError)) throw error;
    if (await deviceGone(broker)) return interrupted([]);
    const summary = error.message;
    return {status: 'blocked' as const, summary, evidence: [await logEvidence(dir, 'android-flow.json',
      JSON.stringify({steps: report, blockedAt: currentStep, reason: summary}, null, 2))], details: {blockedAt: currentStep}};
  } finally {
    // Leave pre-existing mappings alone. An expired lease cannot issue cleanup commands.
    const mayCleanUp = !signal?.aborted && (!ctx.guard || ctx.guard.valid());
    // The local VM-service socket always closes; device-side cleanup needs a valid lease.
    await bridge?.close({removeForward: mayCleanUp});
    if (mayCleanUp && !existing) await broker.adb(['reverse', '--remove', portSpec]);
  }

  async function interrupted(previous: any[]) {
    return {status: 'blocked' as const, summary: 'Android device disconnected during the flow; no app outcome recorded',
      evidence: [...previous, await logEvidence(dir, 'android-interrupted.json', JSON.stringify({steps: report, interruptedAt: currentStep}, null, 2))],
      details: {interrupted: true, recoverableDevice: true, interruptedAt: currentStep}};
  }

  async function executeFlow(candidate: string) {
    // An ARM-only Flutter engine on an x86_64 emulator: install as arm64 so the image's ARM translation runs the whole app.
    const engineAbis = flutterEngineAbis(candidate);
    const forceArm = await emulatorNeedsArmTranslation(broker, engineAbis);
    const install = await broker.adb(['install', '-r', ...(forceArm ? ['--abi', 'arm64-v8a'] : []), candidate], {timeout: 180000});
    if (install.code) {
      const reason = (install.stdout + install.stderr).match(/\bINSTALL_[A-Z0-9_]+\b/)?.[0];
      throw Error('Could not install the verified local dev APK' + (reason ? ' (' + reason + ')' : ''));
    }
    const since = Number((await broker.adb(['shell', 'date', '+%s'])).stdout.trim());
    const uptime = await broker.adb(['shell', 'dumpsys', 'gfxinfo', pkg, 'framestats']).catch(() => ({stdout: ''}));
    const pids = new Set<string>();
    const addPids = async () => {
      const result = await broker.adb(['shell', 'pidof', pkg], {timeout: 5000});
      for (const pid of result.stdout.trim().split(/\s+/)) if (/^\d+$/.test(pid)) pids.add(pid);
    };
    // Screen class, not unit identity: the AVD's declared profile, else display metrics (physical phones and AVDs alike).
    const resolvedProfile = await resolveDeviceProfile(broker);
    const deviceProfile = resolvedProfile.id;
    const assertions: Assertion[] = [];
    const checked = new Set<string>(), failedClasses = new Set<string>();
    let completed = true;
    const v2Notes: Record<string, unknown>[] = [];
    for (const step of steps) {
      const command = Object.keys(step)[0];
      currentStep = command;
      let defect: string | undefined;
      let keyboard: Awaited<ReturnType<typeof keyboardState>> | undefined;
      let occlusion: {control: Bounds; keyboard: Bounds} | undefined;
      let continueAfterFinding = false;
      let input: {via: 'adb' | 'bridge'; chars: number; accepted?: boolean} | undefined;
      let permissionStates: Record<string, string> | undefined;
      if ('launchApp' in step) {
        if (step.launchApp.clearState && (await broker.adb(['shell', 'pm', 'clear', pkg])).code) throw Error('Could not clear the granted package');
        // After clearState (which resets grants) and before launch (revoking kills a running process).
        if (step.launchApp.permissions) {
          permissionStates = {};
          for (const [group, state] of Object.entries(step.launchApp.permissions)) {
            for (const name of PERMISSION_GROUPS[group]) {
              permissionStates['android.permission.' + name] = await broker.setPermission('android.permission.' + name, state === 'allow');
            }
          }
        }
        await bridge?.close();
        bridge = undefined;
        await broker.launch();
        await waitForForeground();
        await addPids();
      } else if ('inputText' in step) {
        const text = step.inputText;
        if (ADB_TEXT.test(text)) {
          await broker.inputText(text);
          input = {via: 'adb', chars: [...text].length};
        } else {
          // Unicode (e.g. Devanagari digits) and shell-active ASCII go through the app's own text input path.
          const entered = await (await connectBridge()).enterText(text);
          if (!entered.entered) throw new AndroidObservationError('No focused Flutter text field accepted input (' + (entered.reason ?? 'unknown') + ')');
          input = {via: 'bridge', chars: [...text].length, accepted: entered.accepted};
        }
      } else if ('openRoute' in step || 'waitForAnimationToEnd' in step || 'aiAction' in step || 'inputSecret' in step || ('inputText' in step && (step as {into?: unknown}).into !== undefined) ||
          (('tapOn' in step || 'assertVisible' in step || 'assertNotVisible' in step) && typeof (step as any)[command] === 'object' && (step as any)[command].intent)) {
        // M9 flow v2 steps run on the in-app bridge (semantics + locator cache); see flow-v2-steps.ts.
        const r = await runFlowV2Step(step, {job, broker, bridge: await connectBridge(), flowKey: flowName, signal});
        if (r.defect) {
          defect = r.defect;
          continueAfterFinding = r.soft || 'aiAction' in step;
        }
        if (r.input) input = r.input;
        v2Notes.push({command, ...r.note});
      } else if ('openLink' in step) {
        const res = await broker.adb(['shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', step.openLink, '-p', pkg]);
        if (res.code || /^Error:/m.test(res.stdout + res.stderr)) defect = 'app-link-not-opened';
      } else if ('assertKeyboard' in step) {
        const expected = step.assertKeyboard === 'visible';
        keyboard = await waitForKeyboard(expected);
        if (keyboard.shown !== expected) defect = expected ? 'keyboard-not-shown' : 'keyboard-not-dismissed';
        else if (expected && !keyboard.frame) throw new AndroidObservationError('Android keyboard bounds are unavailable');
      } else if ('pressKey' in step || 'hideKeyboard' in step) {
        const hide = 'hideKeyboard' in step;
        if (!hide || (await keyboardState(broker)).shown) {
          const res = await broker.adb(['shell', 'input', 'keyevent', 'KEYCODE_' + ('pressKey' in step ? step.pressKey : 'BACK')]);
          if (res.code) throw Error('Android input command failed');
        }
        if (hide) {
          keyboard = await waitForKeyboard(false);
          if (keyboard.shown) defect = 'keyboard-not-dismissed';
        }
      } else {
        if ('scroll' in step) {
          const before = await nodes(broker, signal);
          const viewport = before[0]?.box;
          if (!viewport) throw Error('No granted app viewport is available');
          const ime = await keyboardState(broker);
          if (ime.shown && !ime.frame) throw new AndroidObservationError('Android keyboard bounds are unavailable');
          const bottom = ime.frame && intersects(viewport, ime.frame) ? ime.frame.top : viewport.bottom;
          if (bottom - viewport.top < 40) throw Error('No touchable scroll region remains above the keyboard');
          const [x] = center(viewport);
          const low = Math.round(viewport.top + (bottom - viewport.top) * 0.25);
          const high = Math.round(viewport.top + (bottom - viewport.top) * 0.75);
          const [a, b] = step.scroll === 'UP' ? [low, high] : [high, low];
          if ((await broker.adb(['shell', 'input', 'swipe', ...[x, a, x, b].map(String), '350'])).code) throw Error('Android scroll command failed');
          if (JSON.stringify(before) === JSON.stringify(await nodes(broker, signal))) {
            defect = 'scroll-did-not-move';
            continueAfterFinding = true;
          }
          keyboard = await keyboardState(broker);
        } else {
          const selected = 'tapOn' in step ? step.tapOn : 'assertVisible' in step ? step.assertVisible : (step as {assertNotVisible: any}).assertNotVisible;
          const soft = 'soft' in step && step.soft === true;
          const match = (node: Awaited<ReturnType<typeof nodes>>[number]) => typeof selected === 'string' ? node.labels.includes(selected) :
            (selected.text === undefined || node.labels.includes(selected.text)) &&
            (selected.id === undefined || node.id === selected.id || node.id === pkg + ':id/' + selected.id) &&
            (selected.className === undefined || node.className === selected.className);
          let matches = (await nodes(broker, signal)).filter(match);
          if (!('assertNotVisible' in step)) {
            const deadline = Date.now() + 18000;
            while (!matches.length && Date.now() < deadline) {
              await delay(350, undefined, {signal});
              matches = (await nodes(broker, signal)).filter(match);
            }
          }
          const canInspect = 'tapOn' in step ? matches.length === 1 : 'assertVisible' in step && matches.length > 0;
          if (canInspect) {
            const ime = await keyboardState(broker);
            if (ime.shown && !ime.frame) throw new AndroidObservationError('Android keyboard bounds are unavailable');
            const frame = ime.frame;
            if (frame && matches.every(node => intersects(node.box, frame))) {
              keyboard = ime;
              defect = 'keyboard-occlusion';
              occlusion = {control: matches[0].box, keyboard: frame};
              continueAfterFinding = 'assertVisible' in step;
            }
            else if ('tapOn' in step) {
              if ((await broker.adb(['shell', 'input', 'tap', ...center(matches[0].box).map(String)])).code) throw Error('Android tap command failed');
              const editable = matches[0].className === 'android.widget.EditText';
              keyboard = editable ? await waitForKeyboard(true) : await keyboardState(broker);
              if (editable && keyboard.shown) {
                // Let IME and app scroll animations settle before comparing coordinates.
                await delay(500, undefined, {signal});
                const focused = (await nodes(broker, signal)).find(node => node.focused && node.className === 'android.widget.EditText');
                keyboard = await keyboardState(broker);
                if (keyboard.shown && (!keyboard.frame || !focused)) throw new AndroidObservationError('Focused Android field or keyboard bounds are unavailable');
                if (focused && keyboard.frame && intersects(focused.box, keyboard.frame)) {
                  defect = 'keyboard-occlusion';
                  occlusion = {control: focused.box, keyboard: keyboard.frame};
                  continueAfterFinding = true;
                }
              }
            }
          } else if ('assertNotVisible' in step ? matches.length > 0 : matches.length !== 1) {
            defect = 'control-visibility';
            // v2 softAssert: the failure is recorded, the flow continues.
            if (soft) continueAfterFinding = true;
          }
        }
      }
      for (const defectClass of stepChecks(step)) checked.add(defectClass);
      report.push({command, status: defect ? 'failed' : 'passed',
        ...(keyboard ? {keyboardShown: keyboard.shown, keyboardFrameKnown: Boolean(keyboard.frame)} : {}),
        ...(occlusion ? {occlusion} : {}), ...(input ?? {}), ...(permissionStates ? {permissions: permissionStates} : {})});
      if (defect) {
        failedClasses.add(defect);
        assertions.push({probe: {surface: 'android', location: flowName, deviceProfile, defectClass: defect}, status: 'failed', severity: 'P2'});
        // Evidence of what was on screen, on TestingAgent-owned emulators only: a physical phone's status bar can show the
        // owner's notifications and must be cropped first, which this runner does not do yet.
        if (!failureShot && job.device_id?.startsWith('emulator-')) {
          const name = `shot-${deviceProfile}-${flowName.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'root'}.png`.replace(/[^a-zA-Z0-9._-]/g, '_');
          failureShot = await androidCapture(broker, dir, name).catch(() => undefined);
        }
        if (!continueAfterFinding) {
          completed = false;
          break;
        }
      }
    }
    assertions.push(...stepPassAssertions({location: flowName, deviceProfile, completed, checked, failed: failedClasses}));
    await addPids();
    const logs = await Promise.all([...pids].map(pid => broker.adb(['logcat', '--pid=' + pid, '-d', '-v', 'epoch', '-s', 'flutter:V', 'AndroidRuntime:E'])));
    const log = logs.map(result => result.stdout).join('\n');
    const errors = flutterErrorCounts(log, since || Math.floor(Date.now() / 1000));
    const frames = await broker.adb(['shell', 'dumpsys', 'gfxinfo', pkg, 'framestats']);
    const gfx = frameStats(frames.stdout, latestAndroidFrame(uptime.stdout) + 1);
    const flutter = flutterFrameStats(log, since);
    const timing = flutter.frames ? flutter : gfx;
    const timingSource = flutter.frames ? 'flutter' : gfx.frames ? 'gfxinfo' : null;
    const diagnosticsComplete = since > 0 && logs.length > 0 && logs.every(result => result.code === 0 && result.stdout.length < 3_900_000) && timing.frames > 0;
    for (const [kind, count] of Object.entries(errors)) {
      if (!count && !diagnosticsComplete) continue;
      assertions.push({probe: {surface: 'android', location: flowName, deviceProfile, defectClass: kind}, status: count ? 'failed' : 'passed', severity: 'P1'});
    }
    const failed = assertions.some(assertion => assertion.status === 'failed');
    const routes = routesFromLog(log);
    const evidence = await logEvidence(dir, 'android-flow.json', JSON.stringify({steps: report, errors, timing, timingSource, diagnosticsComplete,
      deviceProfile: resolvedProfile, routes, ...(v2Notes.length ? {flowV2: v2Notes} : {})}, null, 2));
    return {status: failed ? 'failed' as const : diagnosticsComplete ? 'passed' as const : 'blocked' as const,
      summary: failed ? 'Android flow found a defect' : diagnosticsComplete ? 'Android flow completed with scoped diagnostics' : 'Android flow diagnostics are incomplete',
      evidence: [evidence, ...(failureShot ? [failureShot] : [])], assertions,
      details: {deviceProfile, deviceProfileSource: resolvedProfile.source, steps: report.length, completed, routes, timing, timingSource}};
  }

  /** The in-app bridge for the current app process, connected lazily from the app's own pid-scoped log. */
  async function connectBridge() {
    if (bridge) return bridge;
    const current = await broker.adb(['shell', 'pidof', pkg], {timeout: 5000});
    const pid = current.stdout.trim().split(/\s+/).filter(p => /^\d+$/.test(p)).at(-1);
    if (!pid) throw new AndroidObservationError('The granted app is not running');
    const deadline = Date.now() + 20000;
    for (;;) {
      const log = await broker.adb(['logcat', '--pid=' + pid, '-d', '-s', 'flutter:V']);
      const candidate = new FlutterBridge(broker, signal);
      try {
        bridge = await candidate.connect(log.stdout);
        return bridge;
      } catch (error) {
        await candidate.close();
        if (Date.now() > deadline) throw new AndroidObservationError('Flutter bridge unavailable: ' + (error as Error).message);
        await delay(1000, undefined, {signal});
      }
    }
  }

  async function waitForKeyboard(shown: boolean) {
    const deadline = Date.now() + 3000;
    let keyboard = await keyboardState(broker);
    while (keyboard.shown !== shown && Date.now() < deadline) {
      await delay(200, undefined, {signal});
      keyboard = await keyboardState(broker);
    }
    return keyboard;
  }

  async function waitForForeground() {
    // Activity Manager can return before the requested activity becomes resumed.
    const deadline = Date.now() + 8000;
    for (;;) {
      try {
        await broker.assertForeground();
        return;
      } catch (error) {
        if (!(error as {policyBlocked?: boolean})?.policyBlocked || Date.now() >= deadline) throw error;
        await delay(250, undefined, {signal});
      }
    }
  }
}
