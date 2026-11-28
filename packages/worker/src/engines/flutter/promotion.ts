import {setTimeout as delay} from 'node:timers/promises';
import {
  ADB_TEXT,
  PERMISSION_GROUPS,
  type MobileBootstrapStep,
} from '../../../../contracts/src/index.ts';
import {DeviceBroker} from '../../android/broker.ts';
import {bounds, flutterErrorCounts, keyboardState, type Bounds} from '../../android/diagnostics.ts';
import {compileFlow} from '../../android/flow.ts';
import {FlutterBridge} from '../../android/flutter-bridge.ts';
import {resolvePlaceholders} from './explore-ai.ts';
import {
  boxIntersects,
  isDynamicContentLabel,
  normalizeRoute,
  type ExploreStepRecord,
} from './explore-graph.ts';

const decodeXml = (s: string) =>
  s.replace(/&(amp|quot|apos|lt|gt);/g, (_, n) => ({amp: '&', quot: '"', apos: "'", lt: '<', gt: '>'})[n as 'amp']);

const escapeDart = (s: string) =>
  s
    .replaceAll('\\', '\\\\')
    .replaceAll("'", "\\'")
    .replaceAll('$', '\\$')
    .replaceAll('\n', '\\n')
    .replaceAll('\r', '\\r');

export type CompiledDartIntegrationTest = {
  dart: string;
  stepsCount: number;
  skippedSteps: number;
  valid: boolean;
};

/**
 * Compile a minimized mobile exploration trace into a quarantined, secret-free Flutter
 * `integration_test` Dart file equipped with:
 *  - `IntegrationTestWidgetsFlutterBinding.ensureInitialized()`
 *  - `binding.watchPerformance(...)` timeline capture
 *  - `meetsGuideline(androidTapTargetGuideline)`
 *  - `meetsGuideline(labeledTapTargetGuideline)`
 *  - `meetsGuideline(textContrastGuideline)`
 *
 * Generated files remain quarantined until owner review and never embed credentials.
 */
export function compileFlutterIntegrationTest(opts: {
  pkg: string;
  name: string;
  trace: ExploreStepRecord[];
  clearState?: boolean;
  deviceProfile: string;
  requiresAuth?: boolean;
  stableOnly?: boolean;
}): CompiledDartIntegrationTest | undefined {
  const stableOnly = opts.stableOnly !== false;
  const bodyLines: string[] = [];
  let stepsCount = 0;
  let skippedSteps = 0;

  const isUnstableSelector = (sel: ExploreStepRecord['action'] extends never ? never : any): boolean => {
    if (!stableOnly || !sel) return false;
    const text = typeof sel === 'string' ? sel : sel.text;
    return Boolean(text && isDynamicContentLabel(text));
  };

  for (const rec of opts.trace) {
    if (stepsCount >= 40) break;
    const a = rec.action;
    if (a.kind === 'tap' || a.kind === 'double-tap') {
      if (!a.selector || isUnstableSelector(a.selector)) {
        skippedSteps++;
        if (rec.changed) break;
        continue;
      }
      const finder = typeof a.selector === 'string'
        ? `_findControl('${escapeDart(a.selector)}')`
        : a.selector.text
          ? `_findControl('${escapeDart(a.selector.text)}')`
          : a.selector.className === 'android.widget.EditText'
            ? `find.byType(EditableText)`
            : a.selector.id
              ? `find.byKey(const ValueKey<String>('${escapeDart(a.selector.id)}'))`
              : undefined;
      if (!finder) {
        skippedSteps++;
        if (rec.changed) break;
        continue;
      }
      bodyLines.push(`        // Step ${stepsCount + 1}: ${escapeDart(rec.fromRoute)} -> ${escapeDart(rec.toRoute)}`);
      bodyLines.push(`        final target${stepsCount} = ${finder}.first;`);
      bodyLines.push(`        expect(target${stepsCount}, findsOneWidget);`);
      bodyLines.push(`        await tester.tap(target${stepsCount});`);
      if (a.kind === 'double-tap') {
        bodyLines.push(`        await tester.pump(const Duration(milliseconds: 120));`);
        bodyLines.push(`        await tester.tap(target${stepsCount});`);
      }
      bodyLines.push(`        await tester.pumpAndSettle(const Duration(seconds: 2));`);
      stepsCount++;
    } else if (a.kind === 'type') {
      if (a.isSecret || !a.selector || isUnstableSelector(a.selector) || !a.text || a.text.includes('${') || /[\x00-\x1f\x7f]/.test(a.text)) {
        skippedSteps++;
        if (rec.changed) break;
        continue;
      }
      const finder = typeof a.selector === 'string'
        ? `_findTextField('${escapeDart(a.selector)}')`
        : a.selector.className === 'android.widget.EditText'
          ? `find.byType(EditableText)`
          : a.selector.text
            ? `_findTextField('${escapeDart(a.selector.text)}')`
            : `find.byType(EditableText)`;
      bodyLines.push(`        // Step ${stepsCount + 1}: enter synthetic input on ${escapeDart(rec.fromRoute)}`);
      bodyLines.push(`        final field${stepsCount} = ${finder}.first;`);
      bodyLines.push(`        await tester.tap(field${stepsCount});`);
      bodyLines.push(`        await tester.pumpAndSettle();`);
      bodyLines.push(`        await tester.enterText(field${stepsCount}, '${escapeDart(a.text)}');`);
      bodyLines.push(`        await tester.pumpAndSettle(const Duration(seconds: 1));`);
      stepsCount++;
    } else if (a.kind === 'scroll') {
      const dy = a.direction === 'UP' ? 360 : -360;
      bodyLines.push(`        // Step ${stepsCount + 1}: scroll ${a.direction} on ${escapeDart(rec.fromRoute)}`);
      bodyLines.push(`        final scrollable${stepsCount} = find.byType(Scrollable);`);
      bodyLines.push(`        if (scrollable${stepsCount}.evaluate().isNotEmpty) {`);
      bodyLines.push(`          await tester.drag(scrollable${stepsCount}.first, const Offset(0, ${dy}));`);
      bodyLines.push(`          await tester.pumpAndSettle(const Duration(seconds: 1));`);
      bodyLines.push(`        }`);
      stepsCount++;
    } else if (a.kind === 'back') {
      const count = Math.min(2, Math.max(1, a.count ?? 1));
      for (let i = 0; i < count; i++) {
        bodyLines.push(`        await tester.pageBack();`);
        bodyLines.push(`        await tester.pumpAndSettle(const Duration(seconds: 1));`);
      }
      stepsCount++;
    } else if (a.kind === 'hide-keyboard') {
      bodyLines.push(`        FocusManager.instance.primaryFocus?.unfocus();`);
      bodyLines.push(`        await tester.pumpAndSettle();`);
      stepsCount++;
    }
  }

  if (stepsCount === 0) return undefined;

  const safeTitle = escapeDart(opts.name.slice(0, 120));
  const dart = [
    `// QUARANTINED GENERATED TEST — owner review required before promoting to target repo.`,
    `// Package: ${opts.pkg} | Device profile: ${opts.deviceProfile} | clearState: ${Boolean(opts.clearState)} | requiresAuth: ${Boolean(opts.requiresAuth)}`,
    `// Contains zero credentials; supply synthetic test session bootstrap in your app harness if requiresAuth=true.`,
    `import 'package:flutter/material.dart';`,
    `import 'package:flutter_test/flutter_test.dart';`,
    `import 'package:integration_test/integration_test.dart';`,
    ``,
    `/// Replace with your target app's entrypoint widget builder before promoting out of quarantine.`,
    `typedef TargetAppLauncher = Future<void> Function(WidgetTester tester);`,
    ``,
    `Finder _findControl(String label) {`,
    `  final bySem = find.bySemanticsLabel(label);`,
    `  if (bySem.evaluate().isNotEmpty) return bySem;`,
    `  final byTxt = find.text(label);`,
    `  if (byTxt.evaluate().isNotEmpty) return byTxt;`,
    `  return find.textContaining(label);`,
    `}`,
    ``,
    `Finder _findTextField(String label) {`,
    `  final bySem = find.bySemanticsLabel(label);`,
    `  if (bySem.evaluate().isNotEmpty) return bySem;`,
    `  final byField = find.widgetWithText(TextField, label);`,
    `  if (byField.evaluate().isNotEmpty) return byField;`,
    `  return find.byType(EditableText);`,
    `}`,
    ``,
    `void registerQuarantinedJourneyTest(TargetAppLauncher launchApp) {`,
    `  final binding = IntegrationTestWidgetsFlutterBinding.ensureInitialized();`,
    `  binding.framePolicy = LiveTestWidgetsFlutterBindingFramePolicy.fullyLive;`,
    ``,
    `  testWidgets('${safeTitle}', (WidgetTester tester) async {`,
    `    final SemanticsHandle semantics = tester.ensureSemantics();`,
    `    try {`,
    `      await launchApp(tester);`,
    `      await tester.pumpAndSettle(const Duration(seconds: 2));`,
    ``,
    `      await binding.watchPerformance(() async {`,
    ...bodyLines,
    `      }, reportKey: 'journey_timeline');`,
    ``,
    `      // Built-in Flutter accessibility guidelines (tap target >=48dp, labeled controls, WCAG text contrast).`,
    `      await expectLater(tester, meetsGuideline(androidTapTargetGuideline));`,
    `      await expectLater(tester, meetsGuideline(labeledTapTargetGuideline));`,
    `      await expectLater(tester, meetsGuideline(textContrastGuideline));`,
    `    } finally {`,
    `      semantics.dispose();`,
    `    }`,
    `  });`,
    `}`,
    ``,
  ].join('\n');

  const valid = dart.includes('IntegrationTestWidgetsFlutterBinding.ensureInitialized()') &&
    dart.includes('meetsGuideline(androidTapTargetGuideline)') &&
    dart.includes('meetsGuideline(labeledTapTargetGuideline)') &&
    dart.includes('meetsGuideline(textContrastGuideline)') &&
    dart.includes('binding.watchPerformance');

  return {dart, stepsCount, skippedSteps, valid};
}

export type ReplayWithAuthResult = {
  passed: boolean;
  stepsRan: number;
  totalSteps: number;
  authRan: boolean;
  authSucceeded: boolean;
  durationMs: number;
  error?: string;
};

/**
 * Execute a deterministic Maestro-subset YAML replay with 0 LLM calls on any granted Android device
 * (physical phone or `ta-*` AVD). When `authSteps` and in-memory `creds` are provided, executes the
 * secret-free runtime authentication bootstrap before running the YAML journey (so 3/3 replay succeeds
 * cleanly after DB/Redis snapshot restores without storing secrets in YAML).
 */
export async function executeReplayWithAuth(opts: {
  serial: string;
  pkg: string;
  yamlText: string;
  clearState?: boolean;
  permissions?: Record<string, 'allow' | 'deny'>;
  authSteps?: MobileBootstrapStep[];
  creds?: {email?: string; password?: string; phone?: string};
  links?: {schemes: string[]; hosts: string[]};
  signal?: AbortSignal;
}): Promise<ReplayWithAuthResult> {
  const started = Date.now();
  const steps = compileFlow(opts.yamlText, opts.pkg, {clearState: opts.clearState, links: opts.links});
  const broker = new DeviceBroker(opts.serial, opts.pkg, undefined, opts.signal);
  let bridge: FlutterBridge | undefined;
  let authRan = false;
  let authSucceeded = false;

  const readScreen = async () => {
    const r = await broker.adb(['shell', 'dumpsys', 'window', 'displays'], {timeout: 5000}).catch(() => undefined);
    const m = /\bcur=(\d+)x(\d+)\b/.exec(r?.stdout ?? '') ?? /\binit=(\d+)x(\d+)\b/.exec(r?.stdout ?? '');
    return {width: m ? Number(m[1]) : 720, height: m ? Number(m[2]) : 1280};
  };

  const waitForForeground = async (timeoutMs = 12_000) => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      try {
        await broker.assertForeground();
        return true;
      } catch {
        await delay(300, undefined, {signal: opts.signal});
      }
    }
    return false;
  };

  const connectBridge = async (timeoutMs = 12_000): Promise<FlutterBridge> => {
    if (bridge) {
      try {
        await bridge.route();
        return bridge;
      } catch {
        await bridge.close().catch(() => undefined);
        bridge = undefined;
      }
    }
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const pid = (await broker.adb(['shell', 'pidof', opts.pkg], {timeout: 5000})).stdout.trim().split(/\s+/).at(-1);
      if (pid && /^\d+$/.test(pid)) {
        const log = await broker.adb(['logcat', '--pid=' + pid, '-d', '-s', 'flutter:V'], {timeout: 6000}).catch(() => undefined);
        const candidate = new FlutterBridge(broker, opts.signal);
        try {
          bridge = await candidate.connect(log?.stdout ?? '', 8000);
          return bridge;
        } catch {
          await candidate.close().catch(() => undefined);
        }
      }
      await delay(700, undefined, {signal: opts.signal});
    }
    throw Error('Flutter bridge unavailable during replay');
  };

  const findPlatformNodes = async () => {
    const dump = await broker.adb(['shell', '-tt', 'uiautomator', 'dump', '/dev/tty'], {timeout: 12_000}).catch(() => undefined);
    const xml = dump?.stdout ?? '';
    return [...xml.matchAll(/<node\s+([^>]+)>/g)].flatMap(([, src]) => {
      const attrs = Object.fromEntries([...src.matchAll(/([\w-]+)="([^"]*)"/g)].map(([, k, v]) => [k, decodeXml(v)]));
      const box = bounds(attrs.bounds ?? '');
      return box && attrs.package === opts.pkg ? [{box, labels: [attrs.text, attrs['content-desc'], attrs.hint].filter(Boolean), id: attrs['resource-id'], className: attrs.class}] : [];
    });
  };

  const applyPermissions = async (perms?: Record<string, 'allow' | 'deny'>) => {
    if (!perms) return;
    for (const [grp, st] of Object.entries(perms)) {
      for (const p of PERMISSION_GROUPS[grp] ?? []) {
        await broker.setPermission('android.permission.' + p, st === 'allow');
      }
    }
  };

  const launchFresh = async (clear: boolean, perms?: Record<string, 'allow' | 'deny'>) => {
    await bridge?.close().catch(() => undefined);
    bridge = undefined;
    if (clear) await broker.adb(['shell', 'pm', 'clear', opts.pkg]);
    else await broker.adb(['shell', 'am', 'force-stop', opts.pkg]).catch(() => undefined);
    await applyPermissions(perms);
    await broker.launch({clearTask: true});
    if (!(await waitForForeground(14_000))) throw Error('App did not reach foreground after launch');
    await delay(2000, undefined, {signal: opts.signal});
  };

  const screen = await readScreen();
  const swipeDir = async (dir: 'UP' | 'DOWN') => {
    const x = Math.round(screen.width / 2);
    const top = Math.round(screen.height * 0.25);
    const bottom = Math.round(screen.height * 0.74);
    const [y1, y2] = dir === 'UP' ? [top, bottom] : [bottom, top];
    await broker.adb(['shell', 'input', 'swipe', String(x), String(y1), String(x), String(y2), '350']);
  };

  const typeString = async (text: string) => {
    if (ADB_TEXT.test(text)) {
      await broker.inputText(text);
    } else {
      const entered = await (await connectBridge(8000)).enterText(text);
      if (!entered.entered) throw Error('Bridge enterText failed during replay');
    }
  };

  const normLabel = (s: string) => s.replace(/\s+/g, ' ').trim();

  /**
   * M9 fix: replay assertions are real checks. (Before M9 the replay loop had no branch for assertVisible /
   * assertNotVisible, so those steps were silently counted as passed.) Matches bridge semantics label/hint/identifier and
   * non-obscured values, polling until `timeoutMs`.
   */
  const selectorVisible = async (sel: string | {text?: string; id?: string; className?: string}, timeoutMs: number) => {
    const want = typeof sel === 'string' ? normLabel(sel) : sel.text ? normLabel(sel.text) : undefined;
    const end = Date.now() + timeoutMs;
    do {
      try {
        const snap = await (await connectBridge(5000)).semantics();
        const hit = snap.nodes.some(n => {
          const labels = [n.label, n.hint, n.identifier, n.obscured ? '' : n.value ?? ''].filter(Boolean).map(l => normLabel(String(l)));
          if (typeof sel !== 'string' && sel.id && n.identifier !== sel.id) return false;
          return want ? labels.some(l => l === want || (typeof sel === 'string' && l.includes(want))) : true;
        });
        if (hit) return true;
      } catch {}
      if (Date.now() < end) await delay(500, undefined, {signal: opts.signal});
    } while (Date.now() < end);
    return false;
  };

  const tapSelector = async (sel: string | {text?: string; id?: string; className?: string}, timeoutMs = 10_000) => {
    const selNorm = typeof sel === 'string' ? normLabel(sel) : sel.text ? normLabel(sel.text) : undefined;
    const matchPlatform = (n: {labels: string[]; id?: string; className?: string}) => {
      const nl = n.labels.map(normLabel);
      return typeof sel === 'string'
        ? nl.some(l => l === selNorm || l.includes(selNorm!))
        : (!selNorm || nl.includes(selNorm)) && (!sel.id || n.id === sel.id) && (!sel.className || n.className === sel.className);
    };

    let found: {box: Bounds} | undefined;
    let dismissedImeOnce = false;
    const end = Date.now() + timeoutMs;

    while (!found && Date.now() < end) {
      const ime = await keyboardState(broker).catch(() => ({shown: false, frame: undefined}));
      const imeFrame = ime.shown ? ime.frame : undefined;
      try {
        const b = await connectBridge(5000);
        const snap = await b.semantics();
        const eligible = snap.nodes.filter(n => {
          if (!n.enabled) return false;
          const box: Bounds = {left: n.rect[0], top: n.rect[1], right: n.rect[2], bottom: n.rect[3]};
          return !imeFrame || !boxIntersects(box, imeFrame);
        });
        const matchBridge = (n: typeof eligible[number], exactOnly: boolean) => {
          const labels = [n.label, n.hint, n.identifier].filter(Boolean).map(normLabel);
          if (typeof sel === 'string') {
            if (!n.tap && !n.button && !n.textField) return false;
            return exactOnly ? labels.some(l => l === selNorm) : labels.some(l => l === selNorm || l.includes(selNorm!));
          }
          const hasFilter = Boolean(selNorm || sel.id || sel.className);
          if (!hasFilter) return false;
          return (
            (!selNorm || labels.includes(selNorm)) &&
            (!sel.id || n.identifier === sel.id) &&
            (!sel.className || (sel.className === 'android.widget.EditText' && n.textField))
          );
        };
        const bn = eligible.find(n => matchBridge(n, true)) ?? eligible.find(n => matchBridge(n, false));
        if (bn) found = {box: {left: bn.rect[0], top: bn.rect[1], right: bn.rect[2], bottom: bn.rect[3]}};
      } catch {}

      if (!found) {
        const pNodes = await findPlatformNodes();
        found = pNodes.find(n => (!imeFrame || !boxIntersects(n.box, imeFrame)) && matchPlatform(n));
      }

      if (!found && ime.shown && !dismissedImeOnce) {
        dismissedImeOnce = true;
        await broker.adb(['shell', 'input', 'keyevent', 'KEYCODE_BACK']).catch(() => undefined);
        await delay(450, undefined, {signal: opts.signal});
        continue;
      }
      if (!found) await delay(400, undefined, {signal: opts.signal});
    }

    if (!found) throw Error(`Replay control not visible: ${JSON.stringify(sel)}`);
    const isField = typeof sel !== 'string' && sel.className === 'android.widget.EditText';
    const x = isField
      ? Math.round(found.box.left + (found.box.right - found.box.left) * 0.35)
      : Math.round((found.box.left + found.box.right) / 2);
    const y = Math.round((found.box.top + found.box.bottom) / 2);
    await broker.adb(['shell', 'input', 'tap', String(x), String(y)]);
    await delay(700, undefined, {signal: opts.signal});
  };

  let stepsRan = 0;
  let replayPid: string | undefined;
  let replayStartEpoch = 0;
  try {
    const startClock = await broker.adb(['shell', 'date', '+%s'], {timeout: 5000}).catch(() => undefined);
    replayStartEpoch = Number(startClock?.stdout?.trim() ?? '0') || 0;
    // Optional secret-free runtime auth bootstrap (in-memory creds, never embedded in YAML).
    if (opts.authSteps?.length) {
      authRan = true;
      await launchFresh(Boolean(opts.clearState), opts.permissions);
      replayPid = (await broker.adb(['shell', 'pidof', opts.pkg], {timeout: 5000}).catch(() => undefined))?.stdout?.trim().split(/\s+/).at(-1);
      for (const bstep of opts.authSteps) {
        opts.signal?.throwIfAborted();
        if (bstep.kind === 'hideKeyboard') {
          if ((await keyboardState(broker).catch(() => ({shown: false}))).shown) {
            await broker.adb(['shell', 'input', 'keyevent', 'KEYCODE_BACK']).catch(() => undefined);
          }
          if (bstep.waitMs) await delay(bstep.waitMs, undefined, {signal: opts.signal});
        } else if (bstep.kind === 'pressBack') {
          await broker.adb(['shell', 'input', 'keyevent', 'KEYCODE_BACK']).catch(() => undefined);
          if (bstep.waitMs) await delay(bstep.waitMs, undefined, {signal: opts.signal});
        } else if (bstep.kind === 'scroll') {
          await swipeDir(bstep.direction);
          if (bstep.waitMs) await delay(bstep.waitMs, undefined, {signal: opts.signal});
        } else if (bstep.kind === 'waitRoute') {
          const end = Date.now() + bstep.timeoutMs;
          while (Date.now() < end) {
            const curRoute = normalizeRoute(await (await connectBridge(4000)).route().catch(() => null));
            if (curRoute === bstep.route || curRoute.startsWith(bstep.route)) break;
            await delay(500, undefined, {signal: opts.signal});
          }
        } else if (bstep.kind === 'tap') {
          try {
            await tapSelector(bstep.text, bstep.optional ? 3500 : 10_000);
          } catch (err) {
            if (!bstep.optional) throw err;
            continue;
          }
          if (bstep.waitMs) await delay(bstep.waitMs, undefined, {signal: opts.signal});
        } else if (bstep.kind === 'type') {
          const resolved = resolvePlaceholders(bstep.text, opts.creds ?? {});
          const b = await connectBridge(8000);
          const snap = await b.semantics();
          const fields = snap.nodes.filter(n => n.enabled && n.textField);
          const target = bstep.field
            ? fields.find(n => `${n.label} ${n.hint} ${n.identifier}`.toLowerCase().includes(bstep.field!.toLowerCase()))
            : fields[0];
          if (!target) throw Error(`Auth bootstrap field not found: ${bstep.field ?? 'first EditText'}`);
          const x = Math.round(target.rect[0] + (target.rect[2] - target.rect[0]) * 0.35);
          const y = Math.round((target.rect[1] + target.rect[3]) / 2);
          await broker.adb(['shell', 'input', 'tap', String(x), String(y)]);
          await delay(450, undefined, {signal: opts.signal});
          await typeString(resolved.text);
          if (bstep.waitMs) await delay(bstep.waitMs, undefined, {signal: opts.signal});
        }
      }
      const postAuthRoute = normalizeRoute(await (await connectBridge(6000)).route().catch(() => null));
      authSucceeded = postAuthRoute !== '/welcome' && !postAuthRoute.startsWith('/sign-') && postAuthRoute !== '/unknown';
      if (!authSucceeded) {
        throw Error(`Runtime auth bootstrap did not leave auth flow (landed on ${postAuthRoute})`);
      }
    }

    for (let idx = 0; idx < steps.length; idx++) {
      const step = steps[idx];
      opts.signal?.throwIfAborted();
      if ('launchApp' in step) {
        // If auth bootstrap just authenticated a clean launch right before step 0, skip redundant restart unless YAML explicitly requests clearState.
        if (idx === 0 && authSucceeded && !step.launchApp.clearState) {
          stepsRan++;
          continue;
        }
        await launchFresh(Boolean(step.launchApp.clearState), step.launchApp.permissions ?? opts.permissions);
        await delay(1500, undefined, {signal: opts.signal});
        replayPid = (await broker.adb(['shell', 'pidof', opts.pkg], {timeout: 5000}).catch(() => undefined))?.stdout?.trim().split(/\s+/).at(-1);
      } else if ('assertVisible' in step) {
        // Same bound as mobile-flow's visibility wait (cold ARM-translated starts on AVDs publish semantics late).
        if (!(await selectorVisible(step.assertVisible, 20_000))) throw Error(`assertVisible failed at step ${idx + 1}`);
      } else if ('assertNotVisible' in step) {
        if (await selectorVisible(step.assertNotVisible, 1_500)) throw Error(`assertNotVisible failed at step ${idx + 1}`);
      } else if ('tapOn' in step) {
        await tapSelector(step.tapOn);
      } else if ('inputText' in step) {
        await typeString(step.inputText);
        await delay(450, undefined, {signal: opts.signal});
      } else if ('scroll' in step) {
        await swipeDir(step.scroll);
        await delay(600, undefined, {signal: opts.signal});
      } else if ('pressKey' in step) {
        await broker.adb(['shell', 'input', 'keyevent', 'KEYCODE_' + step.pressKey]);
        await delay(600, undefined, {signal: opts.signal});
      } else if ('hideKeyboard' in step) {
        if ((await keyboardState(broker).catch(() => ({shown: false}))).shown) {
          await broker.adb(['shell', 'input', 'keyevent', 'KEYCODE_BACK']);
          await delay(450, undefined, {signal: opts.signal});
        }
      } else if ('openLink' in step) {
        await broker.adb(['shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', step.openLink, '-p', opts.pkg]);
        await delay(1200, undefined, {signal: opts.signal});
      }
      stepsRan++;
    }

    // Independent post-replay oracle: verify the app stayed foregrounded, did not crash/restart, and threw 0 Flutter errors.
    await broker.assertForeground();
    const pidAfter = (await broker.adb(['shell', 'pidof', opts.pkg], {timeout: 5000}).catch(() => undefined))?.stdout?.trim().split(/\s+/).at(-1);
    if (!pidAfter || !/^\d+$/.test(pidAfter)) {
      throw Error('App process is not running after replay');
    }
    if (replayPid && pidAfter !== replayPid) {
      throw Error(`App process restarted mid-replay (pid ${replayPid} -> ${pidAfter})`);
    }
    const errLog = await broker.adb(['logcat', '--pid=' + pidAfter, '-d', '-v', 'epoch', '-s', 'flutter:V', 'AndroidRuntime:E'], {timeout: 8000}).catch(() => undefined);
    if (errLog && errLog.code === 0) {
      const counts = flutterErrorCounts(errLog.stdout, replayStartEpoch);
      const totalErrors = Object.values(counts).reduce((sum, n) => sum + n, 0);
      if (totalErrors > 0) {
        const nonZero = Object.entries(counts)
          .filter(([, n]) => n > 0)
          .map(([k, n]) => `${k}=${n}`)
          .join(', ');
        throw Error(`Replay triggered ${totalErrors} Flutter/runtime error(s) (${nonZero})`);
      }
    }

    return {
      passed: true,
      stepsRan,
      totalSteps: steps.length,
      authRan,
      authSucceeded,
      durationMs: Date.now() - started,
    };
  } catch (e: any) {
    return {
      passed: false,
      stepsRan,
      totalSteps: steps.length,
      authRan,
      authSucceeded,
      durationMs: Date.now() - started,
      error: String(e?.message ?? e).slice(0, 220),
    };
  } finally {
    await bridge?.close().catch(() => undefined);
  }
}
