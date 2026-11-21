import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import type {Assertion, EngineResult} from '../../../../contracts/src/index.ts';
import {androidCapture, deviceGone, deviceReady} from '../../android/adb.ts';
import {createCodexMobileBrain, createGatewayMobileBrain, ENVIRONMENT_DEFECT_CLASSES, type MobileBrain, type MobileDecision} from '../../android/brain.ts';
import {DeviceBroker} from '../../android/broker.ts';
import {flutterErrorCounts, flutterErrorExcerpts, flutterFrameStats, frameStats, keyboardState, latestAndroidFrame, latestLogTimestamp, type Bounds} from '../../android/diagnostics.ts';
import {jobPackage} from '../../android/policy.ts';
import {AndroidObservationError, annotateScreenshot, captureHierarchy, extractScreenState, formatElementSummary, pngSize, type InteractiveElement, type ScreenState} from '../../android/ui-map.ts';
import {api, credentials, evidenceDir, hashFile, logEvidence, state, under} from '../../runtime.ts';
import {resolveAccounts} from '../../shared/credentials.ts';
import {captureCorrelatedLogs} from '../../shared/logs.ts';
import {extractOtpOrLink, Mailpit} from '../../shared/mailpit.ts';
import {redactText} from '../../shared/redact.ts';
import {apkPackage} from '../install.ts';
import type {EngineContext} from '../types.ts';
import {flutterTarget} from './matrix.ts';
import {loopbackCertificate} from './mobile.ts';

const intersects = (a: Bounds, b: Bounds) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '').slice(0, 48) || 'screen';
const sha16 = (buf: Buffer | string) => crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);

export type ExploreDeps = {
  brain?: MobileBrain;
  mailpit?: Mailpit;
};

type TraceEntry = {
  step: number;
  screenLabel: string;
  screenHash: string;
  authState: string;
  technique: string;
  action: string;
  target?: string;
  thought: string;
  changed: boolean;
  keyboardShown: boolean;
  screenshot?: string;
  note?: string;
  model: string;
  ms: number;
  findings: MobileDecision['findings'];
};

function generateSyntheticAccount(domain = 'testingagent.invalid') {
  const safeDomain = /^[a-z0-9.-]+\.invalid$/i.test(domain) ? domain : 'testingagent.invalid';
  const suffix = crypto.randomBytes(4).toString('hex');
  return {
    email: `ta-mob-${suffix}@${safeDomain}`,
    username: `ta_mob_${suffix}`,
    // Strictly shell-inert alphabet [A-Za-z0-9@_-] satisfying uppercase/lowercase/digit/symbol/length validators.
    password: `Ta9@${crypto.randomBytes(9).toString('base64url')}`,
    firstName: 'Testing',
    lastName: 'Explorer',
    age: '25',
  };
}

function isSignupScreen(decision: MobileDecision, screen: ScreenState): boolean {
  const hay = `${decision.screenLabel} ${screen.visibleText.slice(0, 15).join(' ')}`;
  if (/sign\s*in\s+with\s+email|log\s*in/i.test(hay) && !/sign\s*up\s+with\s+email/i.test(hay)) return false;
  return /sign[- ]?up[- ]?with[- ]?email|create[- ]?account|register|sign[- ]?up[- ]?form/i.test(hay);
}

/** Label patterns for sign-in providers that a given environment cannot complete (e.g. OAuth in local dev builds). */
const PROVIDER_LABELS: Record<string, RegExp> = {
  'google-oauth': /\bgoogle\b/i,
  'facebook-oauth': /\bfacebook\b/i,
  'apple-oauth': /\bapple\b/i,
  'phone-otp': /\b(phone|mobile)\s*(number|login|sign)/i,
};

/** Keep only characters the shell-inert ADB text alphabet can carry; report whether anything was dropped. */
export function sanitizeTypedText(raw: string): {text: string; altered: boolean} {
  const text = raw.normalize('NFKD').replace(/[^A-Za-z0-9@._:+/,\- ]/g, '').replace(/ {2,}/g, ' ').slice(0, 160);
  return {text, altered: text !== raw};
}

/** Visible text typical of signed-out entry screens (welcome carousels, sign-in/sign-up forms, provider pickers). */
const STRONG_SIGNED_OUT = /\b(skip intro|forgot (your )?password|already have an account|don'?t have an account|continue with (google|facebook|apple|email|phone))\b/i;
const WEAK_SIGNED_OUT = /^(sign ?in|log ?in|sign ?up|register|create (an )?account|sign in with email|sign up with email)$/i;
/** One strong marker, or two distinct weak ones (a lone "Sign in" may appear on signed-in settings screens). */
export const looksSignedOut = (visibleText: string[]) => {
  const texts = visibleText.slice(0, 40).map(t => t.trim());
  if (texts.some(t => STRONG_SIGNED_OUT.test(t))) return true;
  return new Set(texts.filter(t => WEAK_SIGNED_OUT.test(t)).map(t => t.toLowerCase().replace(/\s+/g, ''))).size >= 2;
};

/** Bottom/top navigation chrome with a visible label (tabs, app-bar actions). */
const navTargets = (screen: ScreenState) => screen.elements
  .filter(e => e.label && e.kind === 'button' && (e.box.top >= screen.height * 0.86 || e.box.bottom <= screen.height * 0.12))
  .map(e => e.label.slice(0, 40));

/**
 * AI-driven, multi-technique mobile exploration and goal-directed testing engine (`mobile-explore`).
 *
 * Operates strictly through the package-scoped DeviceBroker:
 *  - Authenticates automatically (seeded OpenBao account, or fresh synthetic signup + local Mailpit OTP + onboarding)
 *    without ever exposing raw passwords to AI prompts, logs, or traces.
 *  - Supports both human-directed feature goals (`input.goal`) and autonomous diverse exploration.
 *  - Combines Set-of-Mark annotated screenshots + UIAutomator hierarchy + pluggable AI brain (TestingAgent gateway
 *    or bubblewrap-isolated Codex) + deterministic anti-stuck, keyboard-occlusion, Flutter logcat, frame-timing,
 *    and backend X-TestingAgent-Run log correlation.
 */
export async function mobileExplore(job: any, signal?: AbortSignal, ctx: EngineContext = {}, deps: ExploreDeps = {}): Promise<EngineResult & {assertions?: Assertion[]}> {
  const target = flutterTarget(job);
  const pkg = jobPackage(job);
  const dir = evidenceDir(job.id);
  const flavorPackages: string[] = Object.values(target.flavors).map(f => f!.packageName);
  if (!flavorPackages.includes(pkg)) {
    return {status: 'blocked', summary: 'Mobile explore requires a granted manifest flavor package', evidence: []};
  }
  if (!job.device_id) throw Error('Device id required');

  const input = job.input ?? {};
  const skipInstall = input.skipInstall === true;
  const apkId = input.buildJobId;
  const digest = input.buildSha256;
  const originStr: string | undefined = job.environment?.config?.origin;
  const url = originStr ? new URL(originStr) : undefined;

  let verifiedApk: string | undefined;
  if (!skipInstall) {
    if (typeof apkId !== 'string' || !/^[a-f0-9-]{36}$/.test(apkId) || typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) {
      return {status: 'blocked', summary: 'Mobile explore requires buildJobId + buildSha256 (or skipInstall=true for an already-installed granted dev build)', evidence: []};
    }
    const buildRoot = path.join(state, 'spool', apkId);
    const candidates = fs.existsSync(buildRoot)
      ? fs.readdirSync(buildRoot, {withFileTypes: true}).filter(e => e.isDirectory() && /^[a-f0-9-]{36}$/.test(e.name)).map(e => e.name)
      : [];
    for (const attempt of candidates) {
      for (const name of fs.readdirSync(path.join(buildRoot, attempt)).filter(n => n.endsWith('.apk'))) {
        const local = under(buildRoot, path.join(buildRoot, attempt, name));
        if ((await hashFile(local)).sha256 === digest) { verifiedApk = local; break; }
      }
      if (verifiedApk) break;
    }
    if (!verifiedApk || (await apkPackage(verifiedApk, signal)) !== pkg) throw Error('Local build identity or package does not match the job');
    const identity = JSON.parse(fs.readFileSync(under(buildRoot, path.join(path.dirname(verifiedApk), 'build-identity.json')), 'utf8'));
    if (!url || identity.syntheticEnvironmentVerified !== true || identity.sha256 !== digest || identity.packageName !== pkg ||
        identity.origin !== url.origin || (await loopbackCertificate(url)) !== identity.pinnedSha256) {
      throw Error('Local APK identity or HTTPS certificate changed');
    }
  }

  const broker = new DeviceBroker(job.device_id, pkg, ctx.guard, signal);
  await deviceReady(broker);

  if (skipInstall) {
    const installed = await broker.adb(['shell', 'pm', 'path', pkg], {timeout: 5000});
    if (installed.code !== 0 || !installed.stdout.includes('package:')) {
      return {status: 'blocked', summary: `Granted package ${pkg} is not installed on device ${job.device_id}`, evidence: []};
    }
  }

  // Forward loopback HTTPS port to the device when targeting a local origin.
  let portSpec: string | undefined;
  let existingReverse = false;
  if (url && ['localhost', '127.0.0.1'].includes(url.hostname)) {
    portSpec = 'tcp:' + Number(url.port || (url.protocol === 'https:' ? 443 : 80));
    const mappings = await broker.adb(['reverse', '--list']);
    if (mappings.code) throw Error('Could not inspect Android reverse mappings');
    const found = mappings.stdout.trim().split('\n').map(l => l.trim().split(/\s+/)).find(p => p.at(-2) === portSpec);
    if (found && found.at(-1) !== portSpec) throw Error('Android loopback port is already mapped');
    existingReverse = Boolean(found);
    if (!existingReverse && (await broker.adb(['reverse', '--no-rebind', portSpec, portSpec])).code) {
      throw Error('Could not forward the local target port');
    }
  }

  // Resolve credentials in memory ONLY (never logged, never placed in prompts).
  const authMode: 'auto' | 'signin' | 'signup' | 'none' = ['auto', 'signin', 'signup', 'none'].includes(input.authMode) ? input.authMode : 'auto';
  const accountRole: string = input.accountRole || target.mobileAuth?.defaultRole || 'userA';
  let seededCreds: Record<string, string> | undefined;
  if (authMode !== 'none' && authMode !== 'signup') {
    const resolved = await resolveAccounts(job, [accountRole]);
    seededCreds = resolved.found[accountRole];
  }
  if (authMode === 'signin' && !seededCreds) {
    return {status: 'blocked', summary: `authMode=signin requires the declared account role "${accountRole}", which could not be resolved`, evidence: []};
  }
  const synthetic = generateSyntheticAccount(target.mobileAuth?.syntheticEmailDomain);
  const envKind: string = job.environment?.kind ?? 'local';
  const limitations = (target.mobileExplore?.environmentLimitations ?? [])
    .filter((l: {environments: string[]}) => l.environments.includes(envKind))
    .map((l: {id: string; pattern: string; reason: string}) => ({...l, re: new RegExp(l.pattern, 'i')}));
  const unavailableProviders: string[] = job.environment?.kind === 'local' ? (target.mobileAuth?.unavailableInLocal ?? ['google-oauth', 'facebook-oauth', 'apple-oauth']) : [];
  const mailpitUrl: string | undefined = input.mailpitUrl || job.environment?.config?.mailpitUrl;
  const mailpit = deps.mailpit ?? (mailpitUrl ? new Mailpit(mailpitUrl) : undefined);

  // Choose AI brain: explicit dep, explicit `codex:<model>`, or TestingAgent's metered model gateway.
  let brain: MobileBrain;
  if (deps.brain) {
    brain = deps.brain;
  } else if (typeof input.model === 'string' && input.model.startsWith('codex:')) {
    brain = createCodexMobileBrain(input.model);
  } else {
    const scoped = await api(`/api/v1/jobs/${job.id}/model-token`, {}, job);
    brain = createGatewayMobileBrain({gatewayUrl: credentials().server + '/model/v1', token: scoped.token, model: input.model || 'tier:vision'});
  }

  const maxSteps = Math.max(3, Math.min(60, Number(input.maxSteps ?? target.mobileExplore?.maxSteps ?? 25)));
  const maxMinutes = Math.max(1, Math.min(30, Number(input.maxMinutes ?? target.mobileExplore?.maxMinutes ?? 12)));
  const deadline = Date.now() + maxMinutes * 60_000;
  const denyRe = new RegExp(input.denyActionPattern || target.mobileExplore?.denyActionPattern || 'delete account|permanently delete|deactivate account|pay now|confirm payment|withdraw|payout|purchase|buy now|log\\s?out|sign\\s?out', 'i');
  const clearState = input.clearState === true;
  if (clearState && !job.environment?.safety?.allowClearState) {
    return {status: 'blocked', summary: 'clearState is disabled by environment policy', evidence: []};
  }

  const trace: TraceEntry[] = [];
  const evidenceItems: any[] = [];
  const assertions: Assertion[] = [];
  const seenAssertionKeys = new Set<string>();
  const deviceProfile = 'android-' + crypto.createHash('sha256').update(job.device_id).digest('hex').slice(0, 12);

  const environmentGaps: {screen: string; title: string}[] = [];
  const addAssertion = (location: string, defectClass: string, status: 'passed' | 'failed' | 'blocked', severity: 'P0' | 'P1' | 'P2' | 'P3', title?: string, detail?: string) => {
    // Environment gaps (missing local seed data/services) block a run; they are never reported as app defects.
    if (ENVIRONMENT_DEFECT_CLASSES.has(defectClass) && status === 'failed') {
      status = 'blocked';
      severity = 'P3';
      if (!environmentGaps.some(g => g.screen === location)) environmentGaps.push({screen: location, title: redactText(title ?? defectClass).slice(0, 160)});
    }
    const key = `${location}|${defectClass}|${status}`;
    if (seenAssertionKeys.has(key)) return;
    seenAssertionKeys.add(key);
    assertions.push({
      probe: {surface: 'android', location: slug(location), deviceProfile, defectClass},
      status,
      severity,
      ...(title ? {title: redactText(title).slice(0, 160)} : {}),
      ...(detail ? {evidence: {detail: redactText(detail).slice(0, 400)}} : {}),
    } as Assertion);
  };

  try {
    if (clearState) {
      const cleared = await broker.adb(['shell', 'pm', 'clear', pkg]);
      if (cleared.code) throw Error('Could not clear granted package');
    }
    if (verifiedApk) {
      const install = await broker.adb(['install', '-r', '-g', verifiedApk], {timeout: 180000});
      if (install.code) {
        const reason = (install.stdout + install.stderr).match(/\bINSTALL_[A-Z0-9_]+\b/)?.[0];
        throw Error('Could not install verified dev APK' + (reason ? ' (' + reason + ')' : ''));
      }
    }
    // Pre-grant standard media/camera/notification runtime permissions to this granted package (pm clear revokes them).
    await broker.grantRuntimePermissions();

    const since = Number((await broker.adb(['shell', 'date', '+%s'])).stdout.trim());
    const uptime = await broker.adb(['shell', 'dumpsys', 'gfxinfo', pkg, 'framestats']).catch(() => ({stdout: ''}));
    const pids = new Set<string>();
    const addPids = async () => {
      const r = await broker.adb(['shell', 'pidof', pkg], {timeout: 5000});
      for (const p of r.stdout.trim().split(/\s+/)) if (/^\d+$/.test(p)) pids.add(p);
    };

    await broker.launch();
    await waitForForeground(broker, signal);
    await addPids();
    await delay(1800, undefined, {signal}); // Allow Flutter cold splash / initial frame to settle.

    const visitedScreens: Record<string, number> = {};
    const savedScreenShots = new Set<string>();
    const techniquesUsed = new Set<string>();
    const recentHistory: string[] = [];
    const seenActionCounts = new Map<string, number>();

    let prevScreenHash = '';
    let prevPngHash = '';
    let consecutiveNoChange = 0;
    let stuckWarning: string | undefined;
    let authReached = authMode === 'none';
    let syntheticEmailTyped = false;
    let signupStartedAt = new Date();
    let escapes = 0;
    const labelByHash = new Map<string, string>();
    const triedByScreen = new Map<string, Set<string>>();
    const navSeen = new Set<string>();
    const navOpened = new Set<string>();
    let stepsSinceNav = 0;
    let lastRelaunchStep = 0; // steps where TestingAgent itself restarted/relaunched the app
    let sessionLostReported = false;
    let sawOnboarding = false; // depth budget: autonomous runs should not spend the whole budget in one sub-area
    const errorExcerptsSeen = new Set<string>();
    let logCursor = 0; // device epoch seconds; excerpts are taken only from lines newer than the previous step
    const limitedCounts: Record<string, number> = {};
    const limitationsHit = new Map<string, {reason: string; screens: Set<string>}>();
    const ALL_TECHNIQUES = ['auth', 'navigation', 'form-ergonomics', 'edge-case', 'back-resilience', 'visual-audit', 'goal-task'];
    let crashCount = 0;
    let lastErrorCounts: Record<string, number> = {};
    let brainFailures = 0;
    let goalDone = false;
    let doneSummary = '';

    for (let step = 1; step <= maxSteps && Date.now() < deadline; step++) {
      ctx.guard?.assertValid();
      signal?.throwIfAborted();

      // Ensure app is alive and foregrounded; recover cleanly from transient OS sheets or crashes.
      const fg = await ensureAppForeground(broker, pids, signal);
      if (fg !== 'ok') lastRelaunchStep = step;
      if (fg === 'crashed') {
        crashCount++;
        addAssertion('app-runtime', 'app-crash', 'failed', 'P1', 'App process exited unexpectedly during exploration', `Crash detected before step ${step}`);
        recentHistory.push(`Step ${step - 1} caused app crash; relaunched app.`);
        if (crashCount >= 2) break;
      } else if (fg === 'recovered-external') {
        recentHistory.push(`Previous action opened an external/system screen; returned cleanly to the granted app. Avoid repeating that trigger.`);
      } else if (fg === 'unrecoverable') {
        return {
          status: 'blocked',
          summary: 'Granted Android package lost foreground and could not be restored',
          evidence: [...evidenceItems, await logEvidence(dir, 'exploration-trace.json', JSON.stringify({trace, visitedScreens, authReached}, null, 2))],
          assertions,
        };
      }
      await addPids();

      // Capture raw screenshot + UIAutomator hierarchy + IME state + scoped Flutter logs.
      const rawShotName = `step-${String(step).padStart(2, '0')}-raw.png`;
      let shotEv: any;
      try {
        shotEv = await androidCapture(broker, dir, rawShotName);
      } catch (e) {
        if (await deviceGone(broker)) return interruptedResult(dir, trace, evidenceItems, assertions, visitedScreens, authReached, step);
        throw e;
      }
      const rawPngPath = path.join(dir, rawShotName);
      const rawPng = fs.readFileSync(rawPngPath);
      const rawPngHash = sha16(rawPng);

      let nodes = [] as Awaited<ReturnType<typeof captureHierarchy>>;
      try {
        nodes = await captureHierarchy(broker, signal);
      } catch (e: any) {
        if (await deviceGone(broker)) return interruptedResult(dir, trace, evidenceItems, assertions, visitedScreens, authReached, step);
        if (e?.policyBlocked) {
          recentHistory.push(`Step ${step}: foreground briefly interrupted during hierarchy read; continuing.`);
        } else if (!(e instanceof AndroidObservationError)) {
          throw e;
        }
        // Keep going with vision-only coordinates if UIAutomator transiently cannot dump.
      }
      const screen = extractScreenState(nodes, pngSize(rawPng));
      const ime = await keyboardState(broker).catch(() => ({shown: false as const, frame: undefined as Bounds | undefined}));

      // Detect stuck / no-op after previous step.
      const changed = step === 1 || screen.screenHash !== prevScreenHash || rawPngHash !== prevPngHash;
      if (!changed) {
        consecutiveNoChange++;
        stuckWarning = `Last ${consecutiveNoChange} action(s) left the screen visually and structurally unchanged (hash=${screen.screenHash}). Do NOT repeat the same control; try a different elementId, tap_xy on an exact visual target, dismiss the keyboard, scroll, or press BACK.`;
      } else {
        consecutiveNoChange = 0;
        stuckWarning = undefined;
      }
      if (trace.length) trace[trace.length - 1].changed = changed;

      // Deterministic keyboard occlusion check on currently focused EditText.
      if (ime.shown && ime.frame) {
        const focusedInput = screen.elements.find(e => e.focused && e.kind === 'input');
        if (focusedInput && intersects(focusedInput.box, ime.frame)) {
          addAssertion(trace.at(-1)?.screenLabel ?? `step-${step}`, 'keyboard-occlusion', 'failed', 'P2', 'Focused input occluded by Android keyboard');
        }
      }

      // Check incremental Flutter errors so we can attribute them to the current screen.
      const logTail = await collectScopedLogs(broker, pids);
      const curCounts = flutterErrorCounts(logTail, since);
      const newErrorLines: string[] = [];
      for (const [kind, count] of Object.entries(curCounts)) {
        if (count > (lastErrorCounts[kind] ?? 0)) {
          newErrorLines.push(`${kind} (+${count - (lastErrorCounts[kind] ?? 0)})`);
        }
      }
      lastErrorCounts = curCounts;
      const newExcerpts = newErrorLines.length
        ? flutterErrorExcerpts(logTail, Math.max(since, logCursor)).map(x => redactText(x)).filter(x => !errorExcerptsSeen.has(x))
        : [];
      for (const x of newExcerpts) errorExcerptsSeen.add(x);
      logCursor = Math.max(logCursor, latestLogTimestamp(logTail) + 0.001);
      // Errors explained entirely by a declared environment limitation are not app defects.
      const limitation = newExcerpts.length ? limitations.find((l: {re: RegExp}) => newExcerpts.some(x => l.re.test(x))) : undefined;
      const limitedHere = Boolean(limitation) && newExcerpts.every(x => limitations.some((l: {re: RegExp}) => l.re.test(x)));

      // Render Set-of-Mark annotated screenshot for the AI brain (never overwrites clean raw screenshot).
      const annotatedPng = annotateScreenshot(rawPng, screen.elements, {maxWidth: 540});

      // Deterministic escape if stuck 3 times in a row so we never burn all steps looping.
      if (consecutiveNoChange >= 3) {
        // Alternate escapes: BACK first (closes dialogs/sheets/keyboard), then a scroll (BACK on a root screen would
        // only background the app, which the foreground guard then has to undo).
        const scroll = !ime.shown && escapes++ % 2 === 1;
        const escapeNote = ime.shown ? 'Deterministic escape: HIDE_KEYBOARD after 3 no-op steps'
          : scroll ? 'Deterministic escape: scroll after 3 no-op steps' : 'Deterministic escape: BACK after 3 no-op steps';
        const cmd = scroll
          ? ['shell', 'input', 'swipe', ...[screen.width / 2, screen.height * 0.7, screen.width / 2, screen.height * 0.35].map(v => String(Math.round(v))), '400']
          : ['shell', 'input', 'keyevent', 'KEYCODE_BACK'];
        await broker.adb(cmd).catch(() => {});
        await delay(700, undefined, {signal});
        recentHistory.push(`Step ${step}: ${escapeNote}`);
        consecutiveNoChange = 0;
        prevScreenHash = screen.screenHash;
        prevPngHash = rawPngHash;
        continue;
      }

      // Deterministic coverage hints so autonomous runs spread across controls, tabs and techniques.
      const knownLabel = labelByHash.get(screen.screenHash) ?? (!changed ? trace.at(-1)?.screenLabel : undefined);
      for (const t of navTargets(screen)) navSeen.add(t);
      const tried = knownLabel ? [...(triedByScreen.get(knownLabel) ?? [])] : [];
      const unopenedNav = authReached ? [...navSeen].filter(t => !navOpened.has(t)) : [];
      const unusedTechniques = authReached && !input.goal ? ALL_TECHNIQUES.filter(t => t !== 'auth' && t !== 'goal-task' && !techniquesUsed.has(t)) : [];
      const coverageHints = [
        tried.length ? `Already exercised on this screen (${knownLabel}): ${tried.slice(-12).join(', ')}` : '',
        unopenedNav.length ? `Navigation targets seen but never opened: ${unopenedNav.slice(0, 10).join(', ')}` : '',
        unusedTechniques.length ? `Techniques not yet used this session: ${unusedTechniques.join(', ')}` : '',
        authReached && !input.goal && stepsSinceNav >= 6
          ? `Depth budget reached: ${stepsSinceNav} steps since the last top-level navigation. Wrap up this area, go back to the main navigation and open a different tab, top bar action or feature.`
          : '',
        environmentGaps.length ? `Known environment gaps (do not re-investigate): ${environmentGaps.map(g => g.screen).join(', ')}` : '',
      ].filter(Boolean).join('\n') || undefined;

      // Ask the AI brain for the next structured step.
      let brainRes;
      try {
        brainRes = await brain.decide({
          step,
          maxSteps,
          goal: typeof input.goal === 'string' && input.goal.trim() ? input.goal.trim() : undefined,
          authMode,
          hasSeededAccount: Boolean(seededCreds),
          canSignupWithMailpit: Boolean(mailpit),
          signupIdentityHint: {firstName: synthetic.firstName, lastName: synthetic.lastName, age: synthetic.age},
          unavailableAuthProviders: unavailableProviders,
          authNotes: target.mobileAuth?.notes,
          allowedDeepLinks: target.deepLinks?.schemes ?? [],
          focusAreas: target.mobileExplore?.focusAreas ?? [],
          denyActionPattern: denyRe.source,
          keyboardShown: ime.shown,
          elementSummary: formatElementSummary(screen),
          recentHistory,
          visitedScreens,
          techniquesUsed: [...techniquesUsed],
          stuckWarning,
          recentLogErrors: newErrorLines.length ? [newErrorLines.join(', '), ...newExcerpts].join('\n') : undefined,
          coverageHints,
          annotatedPng,
        }, signal);
        brainFailures = 0;
      } catch (e: any) {
        brainFailures++;
        const msg = redactText(String(e?.message ?? e)).slice(0, 260);
        recentHistory.push(`Step ${step}: brain error (${msg})`);
        if (brainFailures >= 2 || e?.statusCode === 429) {
          return {
            status: 'blocked',
            summary: `Mobile exploration stopped: AI model unavailable (${msg})`,
            evidence: [...evidenceItems, await logEvidence(dir, 'exploration-trace.json', JSON.stringify({trace, visitedScreens, authReached}, null, 2))],
            assertions,
            details: {deviceProfile, steps: trace.length, visitedScreens, authReached, model: brain.label},
          };
        }
        await delay(1500, undefined, {signal});
        continue;
      }

      const d = brainRes.decision;
      const label = slug(d.screenLabel);
      visitedScreens[label] = (visitedScreens[label] ?? 0) + 1;
      techniquesUsed.add(d.technique);
      // The model's auth claim is corroborated by the screen: a welcome/sign-in screen is never "signed in".
      const signedOutScreen = looksSignedOut(screen.visibleText);
      if (d.authState === 'signed_in' && !signedOutScreen) authReached = true;
      if (d.authState === 'onboarding' && !signedOutScreen) sawOnboarding = true;
      // A signed-in session that falls back to welcome/sign-in screens, without TestingAgent restarting the app, is a defect.
      if ((authReached || sawOnboarding) && signedOutScreen && !sessionLostReported && lastRelaunchStep < step - 1 && authMode !== 'none') {
        sessionLostReported = true;
        addAssertion(slug(d.screenLabel), 'broken-flow', 'failed', 'P1',
          authReached ? 'Signed-in session fell back to the welcome/sign-in screens' : 'Completed sign-up/onboarding fell back to the welcome/sign-in screens',
          `Previous steps: ${recentHistory.slice(-3).join(' / ')}`);
      }
      labelByHash.set(screen.screenHash, label);
      const onSignupScreen = isSignupScreen(d, screen);

      // Attribute any newly surfaced Flutter errors to this screen, with redacted excerpts as evidence.
      for (const errTag of newErrorLines) {
        const kind = errTag.split(' ')[0];
        if (limitedHere && limitation) {
          limitedCounts[kind] = (limitedCounts[kind] ?? 0) + Number(errTag.match(/\+(\d+)/)?.[1] ?? 1);
          const hit = limitationsHit.get(limitation.id) ?? {reason: limitation.reason, screens: new Set<string>()};
          hit.screens.add(label);
          limitationsHit.set(limitation.id, hit);
          addAssertion(label, 'environment-limitation', 'failed', 'P3', `${limitation.id}: ${kind} on ${label}`, `${limitation.reason} || ${newExcerpts.join(' || ')}`);
        } else {
          addAssertion(label, kind, 'failed', 'P1', `Flutter ${kind} occurred on ${label}`, newExcerpts.join(' || ') || undefined);
        }
      }
      // Record AI-identified concrete defects as v2 assertions. When the model attributes the same screen to an
      // environment gap, its blocker/empty-state findings on that screen are environment consequences, not app bugs.
      // A screen also counts as limited when its visible text shows the limitation (e.g. Flutter's error widget) or when
      // it was already attributed to one earlier (revisits surface no new log lines).
      // Log capture is not reliable on every device (logd prunes chatty apps), so a limitation may also be recognised
      // from what the model transcribed off the screen (e.g. the text of Flutter's red error widget).
      const findingLimitation = limitations.find((l: {re: RegExp}) => d.findings.some(f => l.re.test(`${f.title} ${f.detail}`)));
      if (findingLimitation) {
        const hit = limitationsHit.get(findingLimitation.id) ?? {reason: findingLimitation.reason, screens: new Set<string>()};
        hit.screens.add(label);
        limitationsHit.set(findingLimitation.id, hit);
      }
      const screenLimited = limitedHere || Boolean(findingLimitation) ||
        limitations.some((l: {re: RegExp}) => screen.visibleText.some(t => l.re.test(t))) ||
        [...limitationsHit.values()].some(h => h.screens.has(label));
      const envGapHere = screenLimited || d.findings.some(f => ENVIRONMENT_DEFECT_CLASSES.has(f.defectClass));
      for (const f of d.findings) {
        const consequence = envGapHere && ['auth-blocker', 'empty-or-broken-state', 'broken-flow', 'raw-error-shown', 'error-toast-or-banner'].includes(f.defectClass);
        const reason = screenLimited ? [...limitationsHit.values()].find(h => h.screens.has(label))?.reason : undefined;
        addAssertion(label, consequence ? (screenLimited ? 'environment-limitation' : 'missing-test-data') : f.defectClass, 'failed', f.severity, f.title,
          consequence && reason ? `${reason} || ${f.detail}` : f.detail);
      }

      // Keep clean screenshots for every newly discovered screen and every step with findings.
      let keptShot: string | undefined;
      if (!savedScreenShots.has(label) || d.findings.length > 0 || step === 1 || d.action === 'done') {
        savedScreenShots.add(label);
        evidenceItems.push(shotEv);
        keptShot = rawShotName;
      } else {
        fs.rmSync(rawPngPath, {force: true});
      }

      prevScreenHash = screen.screenHash;
      prevPngHash = rawPngHash;

      if (d.action === 'done') {
        goalDone = d.goalAchieved !== false;
        doneSummary = d.doneSummary || d.thought;
        trace.push({
          step, screenLabel: label, screenHash: screen.screenHash, authState: d.authState, technique: d.technique,
          action: 'done', thought: redactText(d.thought), changed: true, keyboardShown: ime.shown, screenshot: keptShot,
          model: brainRes.model, ms: brainRes.ms, findings: d.findings,
        });
        break;
      }

      // Execute the chosen action safely through DeviceBroker.
      let exec: {targetDesc: string; note?: string; settleMs: number};
      try {
        exec = await executeDecision(d, screen, {
          broker, denyRe, target, signal,
          // Seeded credentials on sign-in screens; synthetic ones for signup, and for everything after a synthetic
          // email was submitted (OTP, onboarding, signing back in with the fresh account).
          activeCreds: authMode === 'signup' || !seededCreds || syntheticEmailTyped || onSignupScreen ? synthetic : seededCreds,
          onSignupEmailTyped: () => { syntheticEmailTyped = true; signupStartedAt = new Date(); },
          mailpit, syntheticEmail: synthetic.email, signupStartedAt,
          unavailableProviders: ['signed_out', 'authenticating', 'unknown'].includes(d.authState) ? unavailableProviders : [],
        });
      } catch (e: any) {
        if (await deviceGone(broker)) {
          trace.push({
            step, screenLabel: label, screenHash: screen.screenHash, authState: d.authState, technique: d.technique,
            action: d.action, thought: redactText(d.thought), changed: false, keyboardShown: ime.shown, screenshot: keptShot,
            note: 'USB device disconnected during action execution', model: brainRes.model, ms: brainRes.ms, findings: d.findings,
          });
          return interruptedResult(dir, trace, evidenceItems, assertions, visitedScreens, authReached, step);
        }
        if (e?.policyBlocked) {
          exec = {targetDesc: `${d.action}`, note: 'External/system screen interrupted action; will restore app on next step', settleMs: 600};
        } else {
          throw e;
        }
      }

      if (['tap', 'tap_xy', 'long_press', 'type_text', 'swipe'].includes(d.action)) {
        const set = triedByScreen.get(label) ?? new Set<string>();
        set.add(`${d.action === 'tap' ? '' : d.action + ' '}${exec.targetDesc}`.slice(0, 60));
        triedByScreen.set(label, set);
      }
      const tappedLabel = d.action === 'tap' ? screen.elements.find(e => e.id === d.elementId)?.label.slice(0, 40) : undefined;
      if (tappedLabel && navSeen.has(tappedLabel)) {
        navOpened.add(tappedLabel);
        stepsSinceNav = 0;
      } else if (authReached) {
        stepsSinceNav++;
      }
      const actionKey = `${screen.screenHash}:${d.action}:${exec.targetDesc}`;
      const repeats = (seenActionCounts.get(actionKey) ?? 0) + 1;
      seenActionCounts.set(actionKey, repeats);
      if (repeats >= 2 && !changed) {
        recentHistory.push(`Step ${step} (${label}): repeated ${d.action} ${exec.targetDesc} had no effect; move on.`);
      } else {
        recentHistory.push(`Step ${step} (${label}, auth=${d.authState}): ${d.action} ${exec.targetDesc}${exec.note ? ' [' + exec.note + ']' : ''}`);
      }

      trace.push({
        step, screenLabel: label, screenHash: screen.screenHash, authState: d.authState, technique: d.technique,
        action: d.action, target: exec.targetDesc, thought: redactText(d.thought), changed: true, keyboardShown: ime.shown,
        screenshot: keptShot, note: exec.note, model: brainRes.model, ms: brainRes.ms, findings: d.findings,
      });
      if (process.env.TESTINGAGENT_MOBILE_VERBOSE === '1') {
        console.log(`[mobile-explore] step=${step}/${maxSteps} screen=${label} auth=${d.authState} tech=${d.technique} action=${d.action} target=${exec.targetDesc} findings=${d.findings.length} (${brainRes.ms}ms)${exec.note ? ' note=' + exec.note : ''}`);
      }

      await delay(exec.settleMs, undefined, {signal});
    }

    if (await deviceGone(broker)) return interruptedResult(dir, trace, evidenceItems, assertions, visitedScreens, authReached, trace.length);

    // Final scoped diagnostics (logcat errors, frame timings, correlated backend logs).
    await addPids();
    const fullLog = await collectScopedLogs(broker, pids);
    const errors = flutterErrorCounts(fullLog, since || Math.floor(Date.now() / 1000));
    const frames = await broker.adb(['shell', 'dumpsys', 'gfxinfo', pkg, 'framestats']).catch(() => ({stdout: ''}));
    const gfx = frameStats(frames.stdout, latestAndroidFrame(uptime.stdout) + 1);
    const flutter = flutterFrameStats(fullLog, since);
    const timing = flutter.frames ? flutter : gfx;
    const timingSource = flutter.frames ? 'flutter' : gfx.frames ? 'gfxinfo' : null;
    const diagnosticsComplete = since > 0 && pids.size > 0 && timing.frames > 0;
    for (const [kind, total] of Object.entries(errors)) {
      // Errors already attributed to a declared environment limitation are not counted against the app.
      const count = Math.max(0, total - (limitedCounts[kind] ?? 0));
      if (!count && !diagnosticsComplete) continue;
      addAssertion('session-summary', kind, count ? 'failed' : 'passed', 'P1', count ? `${count} unexplained ${kind} log event(s) during the session` : undefined);
    }

    // If authentication was expected and never succeeded, do not quietly mark the run passed. When an environment gap
    // was recorded on the way (e.g. empty onboarding pickers), the run is blocked by the environment, not failed.
    if (authMode !== 'none' && !authReached) {
      const why = `Visited screens: ${Object.keys(visitedScreens).join(', ')}`;
      if (environmentGaps.length) addAssertion('auth', 'auth-blocker', 'blocked', 'P2', `Sign-in/onboarding stopped at an environment gap (${environmentGaps.map(g => g.screen).join(', ')})`, why);
      else addAssertion('auth', 'auth-blocker', 'failed', 'P1', `Mobile exploration did not reach a signed-in state (authMode=${authMode})`, why);
    }

    let correlatedLines = 0;
    if (job.environment) {
      // Flutter local dev builds bake TA_RUN_ID=buildJobId into Dio headers; check both job.id and buildJobId.
      const runId = typeof input.buildJobId === 'string' && /^[a-f0-9-]{36}$/.test(input.buildJobId) ? input.buildJobId : job.id;
      const correlated = await captureCorrelatedLogs(job.environment, runId, dir, {since: '15m'}).catch(() => undefined);
      if (correlated?.lines) {
        correlatedLines = correlated.lines;
        evidenceItems.push(await logEvidence(dir, 'correlated-logs.txt', fs.readFileSync(correlated.file, 'utf8')));
      }
    }

    const summaryPayload = {
      mode: input.goal ? 'goal-directed' : 'autonomous',
      goal: input.goal ?? null,
      authMode,
      authReached,
      usedSyntheticSignup: syntheticEmailTyped,
      environmentGaps,
      environmentLimitations: Object.fromEntries([...limitationsHit].map(([id, v]) => [id, {reason: v.reason, screens: [...v.screens]}])),
      navigationTargetsSeen: [...navSeen],
      navigationTargetsOpened: [...navOpened],
      errorExcerpts: [...errorExcerptsSeen],
      stepsExecuted: trace.length,
      visitedScreens,
      techniquesUsed: [...techniquesUsed],
      errors,
      timing,
      timingSource,
      diagnosticsComplete,
      correlatedBackendLines: correlatedLines,
      goalDone,
      doneSummary,
      trace,
    };
    const traceEv = await logEvidence(dir, 'exploration-trace.json', JSON.stringify(summaryPayload, null, 2));
    evidenceItems.unshift(traceEv);

    // A goal run only passes when the model completed the goal. Running out of budget is inconclusive (blocked); a
    // reported failure is a finding unless the environment explains it.
    if (input.goal) {
      if (!doneSummary) addAssertion('goal', 'goal-incomplete', 'blocked', 'P3', 'Goal not completed within the step/time budget');
      else if (!goalDone) addAssertion('goal', 'goal-not-achieved', environmentGaps.length ? 'blocked' : 'failed', 'P2', 'Goal not achieved', doneSummary);
    }
    const hasFailures = assertions.some(a => a.status === 'failed');
    const goalBlocked = assertions.some(a => a.probe.location === 'goal' && a.status === 'blocked');
    const visited = `visited ${Object.keys(visitedScreens).length} screens in ${trace.length} steps (authReached=${authReached})`;
    const gapNote = environmentGaps.length ? `; environment gaps: ${environmentGaps.map(g => g.screen).join(', ')}` : '';
    return {
      status: hasFailures ? 'failed' : environmentGaps.length || goalBlocked || !diagnosticsComplete ? 'blocked' : 'passed',
      summary: hasFailures
        ? `Mobile exploration ${visited} and found defects${gapNote}`
        : environmentGaps.length ? `Mobile exploration ${visited} without app defects but was limited by the environment${gapNote}`
          : goalBlocked ? `Mobile exploration ${visited} but did not complete the goal within its budget`
          : `Mobile exploration ${visited} cleanly`,
      evidence: evidenceItems,
      assertions,
      details: {
        deviceProfile,
        steps: trace.length,
        screensVisited: Object.keys(visitedScreens),
        authReached,
        techniquesUsed: [...techniquesUsed],
        timing,
        timingSource,
        correlatedBackendLines: correlatedLines,
        model: brain.label,
        environmentGaps,
        goalDone,
      },
    };
  } finally {
    if (portSpec && !existingReverse && !signal?.aborted && (!ctx.guard || ctx.guard.valid())) {
      await broker.adb(['reverse', '--remove', portSpec]).catch(() => {});
    }
  }
}

export async function executeDecision(
  d: MobileDecision,
  screen: ScreenState,
  env: {
    broker: DeviceBroker;
    denyRe: RegExp;
    target: ReturnType<typeof flutterTarget>;
    signal?: AbortSignal;
    activeCreds: Record<string, string>;
    onSignupEmailTyped: () => void;
    mailpit?: Mailpit;
    syntheticEmail: string;
    signupStartedAt: Date;
    /** Providers this environment cannot complete; taps on their buttons are refused during auth. */
    unavailableProviders?: string[];
  },
): Promise<{targetDesc: string; note?: string; settleMs: number}> {
  const byId = (id: number | null) => (id ? screen.elements.find(e => e.id === id) : undefined);
  const checkDeny = (el?: InteractiveElement, point?: [number, number]) => {
    const texts: string[] = [];
    if (el) texts.push(el.label, el.hint, el.resourceId);
    if (point) {
      for (const n of screen.nodes) {
        if (point[0] >= n.box.left && point[0] <= n.box.right && point[1] >= n.box.top && point[1] <= n.box.bottom) {
          texts.push(...n.labels);
        }
      }
    }
    const hit = texts.find(t => t && env.denyRe.test(t));
    if (hit) return `Refused destructive control matching denyActionPattern ("${hit.slice(0, 40)}")`;
    const provider = (env.unavailableProviders ?? []).find(p => PROVIDER_LABELS[p] && texts.some(t => t && PROVIDER_LABELS[p].test(t)));
    return provider ? `Refused ${provider}: not available in this environment (use email sign-in or signup)` : undefined;
  };
  const toPx = (nx: number | null, ny: number | null): [number, number] => [
    Math.max(1, Math.min(screen.width - 1, Math.round((Math.max(1, Math.min(999, nx ?? 500)) / 1000) * screen.width))),
    Math.max(1, Math.min(screen.height - 1, Math.round((Math.max(1, Math.min(999, ny ?? 500)) / 1000) * screen.height))),
  ];
  /** Typing failures (unsupported characters, IME refusal) are reported to the model, never thrown out of the loop. */
  const typeSafely = async (value: string, secret: boolean) => {
    try {
      await env.broker.typeText(value, {secret});
      return undefined;
    } catch (e: any) {
      // Lost foreground is handled by the main loop (restore app / device-gone check); anything else is reported.
      if (e?.policyBlocked) throw e;
      return secret ? 'Secret input could not be typed' : redactText(String(e?.message ?? e)).slice(0, 120);
    }
  };

  if (d.action === 'tap') {
    const el = byId(d.elementId);
    if (!el) return {targetDesc: `#${d.elementId ?? '?'} (missing)`, note: 'Element id not found on screen', settleMs: 400};
    const blocked = checkDeny(el);
    if (blocked) return {targetDesc: `#${el.id} "${el.label}"`, note: blocked, settleMs: 300};
    await env.broker.adb(['shell', 'input', 'tap', String(el.center[0]), String(el.center[1])]);
    return {targetDesc: `#${el.id} "${el.label || el.kind}"`, settleMs: 1100};
  }

  if (d.action === 'tap_xy') {
    const [px, py] = toPx(d.x, d.y);
    const blocked = checkDeny(undefined, [px, py]);
    if (blocked) return {targetDesc: `(${d.x},${d.y})`, note: blocked, settleMs: 300};
    await env.broker.adb(['shell', 'input', 'tap', String(px), String(py)]);
    return {targetDesc: `xy(${d.x},${d.y})->[${px},${py}]`, settleMs: 1100};
  }

  if (d.action === 'long_press') {
    const el = byId(d.elementId);
    const [px, py] = el ? el.center : toPx(d.x, d.y);
    const blocked = el ? checkDeny(el) : checkDeny(undefined, [px, py]);
    if (blocked) return {targetDesc: el ? `#${el.id} "${el.label}"` : `(${d.x},${d.y})`, note: blocked, settleMs: 300};
    // A zero-distance swipe held for 800 ms is Android's long-press gesture.
    await env.broker.adb(['shell', 'input', 'swipe', String(px), String(py), String(px), String(py), '800']);
    return {targetDesc: el ? `long_press #${el.id} "${el.label || el.kind}"` : `long_press xy[${px},${py}]`, settleMs: 1100};
  }

  if (d.action === 'type_text') {
    const el = byId(d.elementId);
    if (el) {
      await env.broker.adb(['shell', 'input', 'tap', String(el.center[0]), String(el.center[1])]);
      await delay(400, undefined, {signal: env.signal});
    }
    if (d.clearFirst) await env.broker.eraseChars(40);
    const {text: val, altered} = sanitizeTypedText(d.text ?? '');
    const targetDesc = `#${el?.id ?? 'focused'} text="${redactText(val).slice(0, 40)}"`;
    const alteredNote = altered ? 'Characters outside the safe ADB alphabet [A-Za-z0-9 @._:+/,-] were dropped' : undefined;
    if (!val.trim()) {
      // An intentionally empty value is a legitimate edge case: submit the empty field.
      if (d.submit) await env.broker.adb(['shell', 'input', 'keyevent', 'KEYCODE_ENTER']);
      return {targetDesc: `#${el?.id ?? 'focused'} (empty)`, note: alteredNote ?? 'Empty text: nothing typed', settleMs: 500};
    }
    const failed = await typeSafely(val, false);
    if (failed) return {targetDesc, note: failed, settleMs: 400};
    if (d.submit) await env.broker.adb(['shell', 'input', 'keyevent', 'KEYCODE_ENTER']);
    return {targetDesc, note: alteredNote, settleMs: 900};
  }

  if (d.action === 'type_secret') {
    const field = d.secretField ?? 'email';
    const el = byId(d.elementId);
    if (el) {
      await env.broker.adb(['shell', 'input', 'tap', String(el.center[0]), String(el.center[1])]);
      await delay(450, undefined, {signal: env.signal});
    }
    if (d.clearFirst) await env.broker.eraseChars(48);
    const secretVal = env.activeCreds[field] ?? (field === 'username' ? env.activeCreds.email : undefined);
    if (!secretVal) return {targetDesc: `secret:${field}`, note: `No ${field} credential available`, settleMs: 300};
    if (field === 'email' && secretVal === env.syntheticEmail) env.onSignupEmailTyped();
    const failed = await typeSafely(secretVal, true);
    if (failed) return {targetDesc: `#${el?.id ?? 'focused'} secret:${field} (redacted)`, note: failed, settleMs: 400};
    if (d.submit) await env.broker.adb(['shell', 'input', 'keyevent', 'KEYCODE_ENTER']);
    return {targetDesc: `#${el?.id ?? 'focused'} secret:${field} (redacted)`, settleMs: 900};
  }

  if (d.action === 'fetch_otp') {
    if (!env.mailpit) return {targetDesc: 'mailpit-otp', note: 'No local Mailpit configured for OTP retrieval', settleMs: 400};
    const el = byId(d.elementId);
    if (el) {
      await env.broker.adb(['shell', 'input', 'tap', String(el.center[0]), String(el.center[1])]);
      await delay(450, undefined, {signal: env.signal});
    }
    try {
      const msg = await env.mailpit.waitForMessage({to: env.syntheticEmail, since: env.signupStartedAt, timeoutMs: 25_000, signal: env.signal});
      const extracted = extractOtpOrLink(msg, {digits: 6});
      const code = extracted.otp ?? extractOtpOrLink(msg).otp;
      if (!code) return {targetDesc: 'mailpit-otp', note: 'Verification email arrived but no OTP digits were found', settleMs: 500};
      const failed = await typeSafely(code, true);
      if (failed) return {targetDesc: 'mailpit-otp', note: failed, settleMs: 400};
      return {targetDesc: `mailpit-otp (${code.length} digits injected)`, settleMs: 1200};
    } catch (e: any) {
      return {targetDesc: 'mailpit-otp', note: redactText(String(e?.message ?? e)).slice(0, 140), settleMs: 500};
    }
  }

  if (d.action === 'swipe') {
    const dir = d.direction ?? 'UP';
    // Scope the gesture to an element (carousel, nested list) when given; otherwise use the full screen.
    const el = byId(d.elementId);
    const area = el
      ? {left: Math.max(0, el.box.left), top: Math.max(0, el.box.top), right: Math.min(screen.width, el.box.right), bottom: Math.min(screen.height, el.box.bottom)}
      : {left: 0, top: 0, right: screen.width, bottom: screen.height};
    const at = (fx: number, fy: number) => [Math.round(area.left + (area.right - area.left) * fx), Math.round(area.top + (area.bottom - area.top) * fy)];
    const coords =
      dir === 'UP' ? [...at(0.5, 0.72), ...at(0.5, 0.28)] :
      dir === 'DOWN' ? [...at(0.5, 0.28), ...at(0.5, 0.72)] :
      dir === 'LEFT' ? [...at(0.85, 0.5), ...at(0.15, 0.5)] :
      [...at(0.15, 0.5), ...at(0.85, 0.5)];
    await env.broker.adb(['shell', 'input', 'swipe', ...coords.map(v => String(Math.max(0, v))), '350']);
    return {targetDesc: el ? `swipe ${dir} in #${el.id}` : `swipe ${dir}`, settleMs: 900};
  }

  if (d.action === 'key') {
    const key = d.key ?? 'BACK';
    const keycode = key === 'HIDE_KEYBOARD' ? 'KEYCODE_BACK' : 'KEYCODE_' + key;
    await env.broker.adb(['shell', 'input', 'keyevent', keycode]);
    return {targetDesc: `key ${key}`, settleMs: 900};
  }

  if (d.action === 'open_link') {
    try {
      const parsed = new URL(d.url ?? '');
      const scheme = parsed.protocol.slice(0, -1);
      const allowed = env.target.deepLinks?.schemes.includes(scheme) && /^[a-z0-9:/._-]+$/i.test(parsed.href) &&
        (!parsed.hostname || env.target.deepLinks.hosts.includes(parsed.hostname));
      if (!allowed) return {targetDesc: 'open_link', note: 'Refused deep link outside target allowlist', settleMs: 300};
      await env.broker.adb(['shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', parsed.href, '-p', env.broker.pkg!]);
      return {targetDesc: `open_link ${parsed.href}`, settleMs: 1400};
    } catch {
      return {targetDesc: 'open_link', note: 'Malformed deep link', settleMs: 300};
    }
  }

  const ms = Math.max(500, Math.min(5000, d.waitMs ?? 1500));
  await delay(ms, undefined, {signal: env.signal});
  return {targetDesc: `wait ${ms}ms`, settleMs: 200};
}

async function waitForForeground(broker: DeviceBroker, signal?: AbortSignal, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await broker.assertForeground();
      return;
    } catch (e: any) {
      if (!e?.policyBlocked || Date.now() >= deadline) throw e;
      await delay(250, undefined, {signal});
    }
  }
}

async function ensureAppForeground(broker: DeviceBroker, pids: Set<string>, signal?: AbortSignal): Promise<'ok' | 'crashed' | 'recovered-external' | 'unrecoverable'> {
  try {
    await broker.assertForeground();
    return 'ok';
  } catch (e: any) {
    if (!e?.policyBlocked) throw e;
  }
  // Check whether our app process died or a transient external/system activity took focus.
  const pidCheck = await broker.adb(['shell', 'pidof', broker.pkg!], {timeout: 5000}).catch(() => ({stdout: ''}));
  const alive = Boolean(pidCheck.stdout.trim());
  try {
    await broker.launch();
    await waitForForeground(broker, signal, 4000);
    await delay(800, undefined, {signal});
    return alive ? 'recovered-external' : 'crashed';
  } catch {
    // If an external modal activity is pinned on our app's task stack, force-stop ONLY our granted package and relaunch.
    try {
      await broker.adb(['shell', 'am', 'force-stop', broker.pkg!], {timeout: 5000});
      await delay(500, undefined, {signal});
      await broker.launch();
      await waitForForeground(broker, signal, 8000);
      await delay(1000, undefined, {signal});
      return alive ? 'recovered-external' : 'crashed';
    } catch {
      return 'unrecoverable';
    }
  }
}

async function collectScopedLogs(broker: DeviceBroker, pids: Set<string>): Promise<string> {
  if (!pids.size) return '';
  const chunks = await Promise.all([...pids].map(pid => broker.adb(['logcat', '--pid=' + pid, '-d', '-v', 'epoch', '-s', 'flutter:V', 'AndroidRuntime:E']).catch(() => ({stdout: ''}))));
  return chunks.map(c => c.stdout).join('\n');
}

async function interruptedResult(
  dir: string,
  trace: TraceEntry[],
  evidenceItems: any[],
  assertions: Assertion[],
  visitedScreens: Record<string, number>,
  authReached: boolean,
  step: number,
): Promise<EngineResult & {assertions?: Assertion[]}> {
  const payload = {interrupted: true, interruptedAtStep: step, authReached, visitedScreens, trace};
  return {
    status: 'blocked',
    summary: `Android device disconnected at step ${step} during mobile exploration; preserved ${trace.length} completed step(s) with no false app outcome`,
    evidence: [...evidenceItems, await logEvidence(dir, 'exploration-trace.json', JSON.stringify(payload, null, 2))],
    assertions,
    details: {interrupted: true, recoverableDevice: true, interruptedAtStep: step, authReached, screensVisited: Object.keys(visitedScreens), steps: trace.length},
  };
}
