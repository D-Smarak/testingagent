/**
 * Mobile explorer evidence and report (moved verbatim from `explore.ts`, W10 X0.4): independent diagnostics and
 * oracles, decision cards, replay export, coverage, the summary report and the final job status.
 */
import {
  catalogCoverageItemSchema,
  evaluateTemporalInvariants,
  quarantinedTestPayloadSchema,
  summarizeLatencies,
  type Assertion,
  type CatalogCoverageItem,
  type QuarantinedTestPayload,
} from '../../../../contracts/src/index.ts';
import {flutterErrorCounts, flutterFrameStats, frameStats, latestAndroidFrame} from '../../android/diagnostics.ts';
import {routesFromLog} from '../../android/flow-outcomes.ts';
import {logEvidence} from '../../runtime.ts';
import type {ExploreRunContext} from './explore-android-setup.ts';
import {exploreSlug as slug} from './explore-core.ts';
import {shrinkFailingSteps} from './explore-fastcheck.ts';
import {compileReplayYaml, minimizeTrace, normalizeRoute, routePatternMatches, type ExploreStepRecord} from './explore-graph.ts';
import {computeFalsePasses} from './explore-m7.ts';
import {
  attributeFlutterExceptions,
  collectCorrelatedApiTraffic,
  detectSilentApiFailures,
  evaluateUiHealthSnapshots,
  extractBoundedFlutterErrorLog,
  humanStepsFromTrace,
  oracleFindingsToAssertions,
  runDeclarativeOracles,
} from './explore-oracles.ts';
import type {ExplorePassesResult} from './explore-passes.ts';
import {apiEventsFromAppLog, detectApiHealth} from './checks/f01-ui-backend.ts';
import {describeControl, endpointShape, maskUserText, safeLabel} from './finding-text.ts';
import {distillExplorationLessons, persistTargetMemoryReflection} from './memory-reflect.ts';
import {compileFlutterIntegrationTest} from './promotion.ts';


/**
 * Final job status of a mobile exploration run.
 * W10 X0.2: a run whose configured sign-in failed and that saw no API traffic tested nothing behind the sign-in
 * screen, so it is `blocked` (never `passed`); a blocked run resolves no incident.
 */
export function exploreRunStatus(o: {failed: boolean; diagnosticsComplete: boolean; backendLogsRead: boolean; signInAttempted: boolean; signInSucceeded: boolean; observedRequests: number}):
  {status: 'passed' | 'failed' | 'blocked'; reason?: string} {
  if (o.failed) return {status: 'failed'};
  if (!o.diagnosticsComplete || !o.backendLogsRead) return {status: 'blocked'};
  if (o.signInAttempted && !o.signInSucceeded && o.observedRequests === 0) {
    return {status: 'blocked', reason: 'sign-in failed and no API traffic was observed; nothing behind the sign-in screen was tested'};
  }
  return {status: 'passed'};
}

/**
 * Whether a failed assertion fails the run (X0.2). When the configured sign-in failed and no API traffic reached the
 * backend, a control that "does nothing" (dead-control) reflects the cut-off environment, not the app: nothing the
 * control could call was reachable. Such a finding alone does not fail the run; it stays in the report and the run
 * is `blocked`. Every other failed assertion (crash, Flutter exception, error screen, oracle) still fails it.
 */
export function failsRun(a: {status: string; probe?: {defectClass?: string}}, signInBlocked: boolean): boolean {
  return a.status === 'failed' && !(signInBlocked && a.probe?.defectClass === 'dead-control');
}

/**
 * Human-readable minimal steps for a decision card about `screen`: the trace up to the last step that reached that
 * screen (exact state first, then route), not the trace up to wherever the run ended. The start screen needs no
 * step; a screen the trace never reached keeps the previous behaviour (the recent trace).
 */
export function stepsToScreen(trace: ExploreStepRecord[], screen: {route: string; stateId: string}): string[] {
  const lastIndex = (pred: (r: ExploreStepRecord) => boolean) => {
    for (let i = trace.length - 1; i >= 0; i--) if (pred(trace[i])) return i;
    return -1;
  };
  let end = lastIndex(r => r.toState === screen.stateId);
  if (end < 0) end = lastIndex(r => r.toRoute === screen.route);
  if (end >= 0) return humanStepsFromTrace(trace.slice(0, end + 1));
  if (trace[0] && (trace[0].fromState === screen.stateId || trace[0].fromRoute === screen.route)) return humanStepsFromTrace([]);
  return humanStepsFromTrace(trace);
}

/**
 * Route a captured screenshot is recorded under. Explicit metadata wins; a file label such as
 * `occlusion-/sign-in` names the route after its prefix; otherwise the last observed route (the screen on display).
 */
export function shotRoute(label: string, metaRoute: string | undefined, lastRoute: string | undefined): string {
  if (metaRoute) return normalizeRoute(metaRoute);
  const slash = label.indexOf('/');
  if (slash >= 0) return normalizeRoute(label.slice(slash));
  return normalizeRoute(lastRoute);
}

/** D-42 dead-control title: what was tapped (by role unless plain chrome), where, and what did not happen. */
export function deadControlTitle(label: string, route: string, taps: number): string {
  return `Tapping ${describeControl(label, 'button')} on ${route} changed nothing in ${taps} taps (no UI, route or keyboard change)`;
}

/** Dead-control identity: the control key for chrome labels; a user-content label is never stored (one per route). */
export function deadControlSignature(controlKey: string, label: string): string {
  return safeLabel(label) ? controlKey : `${controlKey.split(':', 1)[0]}:user-content`;
}

const CHECK_SEVERITY = {critical: 'P0', high: 'P1', medium: 'P2', low: 'P3'} as const;

/**
 * D-42 stuck-loader title. The detector saw the spinner in two snapshots `durationMs` apart (not continuously), and
 * "no request in between" is claimed only when the app's requests were observable in this run.
 */
export function stuckLoaderTitle(s: {spinnerType: string; route: string; displayMode: string; durationMs: number}, apiObservable: boolean): string {
  const base = `${s.spinnerType} was showing on ${s.route} (${s.displayMode}) in two checks ${Math.round(s.durationMs / 1000)} s apart`;
  return apiObservable ? `${base}; the backend logged no request from the app in between` : `${base}; app requests were not observable in this run`;
}

/** Dead controls, logcat/frame diagnostics, backend oracles, cards, replays, coverage, summary report and job status. */
export async function buildExploreReport(rc: ExploreRunContext, passes: ExplorePassesResult) {
  const {job, signal, target, pkg, dir, input, cfg, broker, driver, capturedEvidence, m7Display, runStartedAt, runStartMs,
    resolvedProfile, deviceProfile, screen, liveOps, apiTarget, effectivePermissions, deviceSince, uptime, sinceIso} = rc;
  const s = rc.s;
  const {graph, trace, visitedRoutes, decisionCards, stepAssertions, stepDefectKeys, shots, capturedScreens, uiHealthSnapshots, stepTimings,
    accessibilityByRoute, addStepDefect} = s;
  const {unauthPrePassExecuted, bootstrapStepsExecuted, bootstrapEndStep, bootstrapSucceeded, exploreStartStep, fastCheckSummary, aiPlanner, m7} = rc.loop;
  const {missionOutcomes, missionEntryRecipes, adaptabilitySummary, faultUxReport, catalogSweepEntries, liveRegisteredRoutesCount, sweepStartSec, sweepStartMs} = passes;
  // End-of-run conservative dead-control detection (tapped >= 2x with zero state/route/IME change and never proven live).
  // D-42: the title names the control by role unless its label is plain app chrome, and states only what was observed.
  for (const dead of graph.confirmedDeadControls()) {
    addStepDefect(
      'dead-control', 'P2', dead.route,
      deadControlSignature(dead.controlKey, dead.label),
      deadControlTitle(dead.label, dead.route, dead.tapCount),
    );
  }

  // Independent Flutter logcat & frame diagnostics (pid-scoped).
  await driver.refreshPids();
  const logDumps = await Promise.all([...driver.pids].map(pid =>
    driver.epochAppLog(pid, 10_000).catch(() => ({code: 1, stdout: '', stderr: ''}))));
  const appLog = logDumps.map(d => d.stdout).join('\n');
  const flutterErrors = flutterErrorCounts(appLog, deviceSince);
  const totalFlutterErrors = Object.values(flutterErrors).reduce((sum, n) => sum + n, 0);
  const loggedRoutes = routesFromLog(appLog).map(normalizeRoute);
  for (const r of loggedRoutes) graph.routes.add(r);

  // Correlate TA_ROUTE timestamps with Flutter exception timestamps for exact route attribution & deduplication.
  const attributedExceptions = attributeFlutterExceptions(appLog, deviceSince);

  // Update interactive catalog sweep entries if an attributed exception actually happened on that route.
  for (const entry of catalogSweepEntries) {
    if (entry.source === 'interactive-explore' && entry.status === 'clean') {
      const hit = attributedExceptions.filter(ex => routePatternMatches(entry.pattern, ex.route));
      if (hit.length) {
        entry.status = 'error';
        entry.newFlutterErrors = hit.reduce((s, h) => s + h.count, 0);
        entry.errorSamples = hit.map(h => h.rootCause).slice(0, 4);
        entry.reason = `Interactive exploration recorded ${entry.newFlutterErrors} Flutter error(s) on ${entry.pattern}`;
      }
    }
  }

  // Check for local-transport blocked off-target egress attempts, separating offline font CDN fetches
  // (caused by our own loopback transport blocking runtime google_fonts) from real off-target API/host egress.
  const egressLines = appLog.split('\n').filter(l => l.includes('TestingAgent local build blocked an off-target request'));
  const blockedFontFetches = egressLines.filter(l => /fonts\.(?:gstatic|googleapis)\.com/i.test(l)).length;
  const realEgressLines = egressLines.filter(l => !/fonts\.(?:gstatic|googleapis)\.com/i.test(l));
  const egressBlocks = realEgressLines.length;
  if (egressBlocks > 0) {
    addStepDefect('off-target-egress', 'P1', loggedRoutes.at(-1) ?? '/unknown', 'blocked-off-target-request', `App attempted ${egressBlocks} off-target external request(s) blocked by local transport`);
  }

  const framesRaw = await driver.gfxFramestats(5000);
  const gfx = frameStats(framesRaw.stdout, latestAndroidFrame(uptime.stdout) + 1);
  const fltFrames = flutterFrameStats(appLog, deviceSince);
  const timing = fltFrames.frames ? fltFrames : gfx;
  const timingSource = fltFrames.frames ? 'flutter' : gfx.frames ? 'gfxinfo' : null;
  const diagnosticsComplete = deviceSince > 0 && logDumps.length > 0 && logDumps.every(d => d.code === 0 && d.stdout.length < 3_900_000);

  // Capture a redacted, bounded `flutter-errors.log` (up to 64 KiB) whenever Flutter emitted any errors.
  if (totalFlutterErrors > 0 || attributedExceptions.length > 0) {
    const errorLog = extractBoundedFlutterErrorLog(appLog, deviceSince, 65_536);
    if (errorLog.trim()) {
      capturedEvidence.push(await logEvidence(dir, 'flutter-errors.log', errorLog));
    }
  }

  const exceptionSamples = attributedExceptions.length
    ? attributedExceptions.map(e => `[${e.route}] ${e.rootCause}`).slice(0, 10)
    : [...new Set(
      appLog.split('\n')
        .filter(l => /ProviderException|No Firebase App|RenderFlex overflowed|RenderBox was not laid out|setState\(\) called after dispose|Unhandled Exception|FATAL EXCEPTION/i.test(l))
        .map(l => l.replace(/^.*?\bflutter\s*:\s*/, '').trim().slice(0, 160)),
    )].slice(0, 6);

  // Emit failed assertions for interactive exploration exceptions (and non-requires-extra catalog sweep errors).
  // Routes classified as `requires-extra` during synthetic `sweepAllRoutes` are recorded in route-catalog-audit.json,
  // not as P1 runtime crashes.
  const requiresExtraSweepRoutes = new Set(
    catalogSweepEntries
      .filter(e => e.source === 'catalog-sweep' && e.status === 'requires-extra')
      .map(e => normalizeRoute(e.pattern)),
  );
  const emittedClasses = new Set<string>();
  for (const ex of attributedExceptions) {
    const duringSweep = sweepStartSec !== undefined && ex.firstTimestamp >= sweepStartSec;
    if (duringSweep && [...requiresExtraSweepRoutes].some(p => routePatternMatches(p, ex.route))) continue;
    emittedClasses.add(ex.defectClass);
    addStepDefect(
      ex.defectClass,
      duringSweep ? 'P2' : 'P1',
      ex.route,
      ex.signature,
      `Flutter logged ${ex.count} ${ex.defectClass} error(s) on ${ex.route}: ${maskUserText(ex.rootCause).slice(0, 110)}`,
    );
  }
  for (const [kind, count] of Object.entries(flutterErrors)) {
    if (count > 0 && !emittedClasses.has(kind) && sweepStartSec === undefined) {
      const sample = exceptionSamples[0] ? `: ${maskUserText(exceptionSamples[0]).slice(0, 100)}` : '';
      // No TA_ROUTE line placed these errors, so the title does not name a screen.
      addStepDefect(kind, 'P1', loggedRoutes.at(-1) ?? '/unknown', `${kind}:${exceptionSamples[0] ?? `count=${count}`}`, `Flutter logged ${count} ${kind} error(s) (screen not attributed)${sample}`);
    }
  }

  // Independent Correlated Backend API Traffic & Coverage Oracle (strictly APK's TA_RUN_ID = buildJobId).
  const traffic = await collectCorrelatedApiTraffic({
    env: job.environment,
    appRunId: input.buildJobId,
    sinceIso,
    liveOps,
    pollingCutoffMs: sweepStartMs,
    signal,
  });

  for (const err of traffic.serverErrors) {
    const op = err.matchedOp ?? `${err.method} ${endpointShape(err.path)}`;
    const sig = `${op}:${err.status}`;
    if (!stepDefectKeys.has('backend-5xx|' + sig)) {
      stepDefectKeys.add('backend-5xx|' + sig);
      stepAssertions.push({
        probe: {surface: 'api', location: op, deviceProfile, defectClass: 'backend-5xx'},
        status: 'failed',
        severity: 'P1',
        signature: sig,
        title: `The backend answered ${op} with HTTP ${err.status} during this mobile run`,
      });
    }
  }

  for (const storm of traffic.retryStorms) {
    const shape = endpointShape(storm.path);
    const sig = `${storm.method} ${shape} ${storm.status}`;
    if (!stepDefectKeys.has('api-retry-storm|' + sig)) {
      stepDefectKeys.add('api-retry-storm|' + sig);
      stepAssertions.push({
        probe: {surface: 'api', location: `${storm.method} ${shape}`, deviceProfile, defectClass: 'api-retry-storm'},
        status: 'failed',
        severity: 'P2',
        signature: sig,
        title: `The mobile app sent ${storm.method} ${shape} ${storm.count} times and each got HTTP ${storm.status}`,
      });
    }
  }

  // D-42: API health from the app's own log (HTTP errors after an action, identical repeated requests, slow responses).
  // When the backend's access log was read, its 5xx/4xx view is authoritative and app-side http-error findings are skipped.
  const appApiFindings = detectApiHealth(apiEventsFromAppLog(appLog, deviceSince, stepTimings))
    .filter(f => !(traffic.observedRequests > 0 && f.signature.startsWith('ui-backend/http-error@')));
  for (const f of appApiFindings) addStepDefect(f.family, CHECK_SEVERITY[f.severity], f.route ?? '/unknown', f.signature, f.message);

  // M6: Silent API Failure Detector (interactive tap + correlated 4xx/5xx + zero UI change/feedback).
  const silentApiFailures = detectSilentApiFailures(stepTimings, [...traffic.serverErrors, ...traffic.clientErrors]);
  for (const sf of silentApiFailures) {
    const shape = endpointShape(sf.path);
    const verb = sf.actionKind === 'type' ? 'Typing into' : 'Tapping';
    addStepDefect(
      'ux-silent-api-failure',
      'P2',
      sf.route,
      `silent-api-failure:${sf.route}:${safeLabel(sf.actionLabel)?.toLowerCase() ?? 'user-content'}:${sf.method}:${shape}:${sf.status}`,
      `${verb} ${describeControl(sf.actionLabel, sf.actionKind === 'type' ? 'textField' : 'button')} on ${sf.route} was followed by HTTP ${sf.status} from ${sf.method} ${shape}; the screen did not change and showed no error message`,
      sf.screenshotRef,
    );
  }
  // Whether the app's requests were visible to this run at all (backend access log read with this build's run id).
  const apiObservable = traffic.observedRequests > 0;

  // M6: Deterministic Flutter UI Health Audit (raw errors, stuck loaders >=5s, broken visible images, hard-clipped text).
  const requestTsAsReqs = traffic.requestTimestampsMs.map(ts => ({
    container: 'api',
    method: 'GET',
    path: '/',
    status: 200,
    durationMs: 0,
    timestampMs: ts,
  }));
  const uiHealthAudit = evaluateUiHealthSnapshots(uiHealthSnapshots, requestTsAsReqs);
  for (const rawErr of uiHealthAudit.rawErrorFindings) {
    const masked = maskUserText(rawErr.text);
    addStepDefect(
      'ux-raw-error-text',
      'P2',
      rawErr.route,
      `raw-error:${rawErr.route}:${masked.slice(0, 60)}`,
      `Raw developer error text shown on ${rawErr.route}: "${masked.slice(0, 160)}"`,
      rawErr.screenshotRef,
    );
  }
  for (const stuck of uiHealthAudit.stuckLoaderFindings) {
    // D-42: two snapshots N s apart both showed the spinner; whether requests happened is stated only when observable.
    addStepDefect(
      'ux-stuck-loader',
      apiObservable ? 'P2' : 'P3',
      stuck.route,
      `stuck-loader:${stuck.route}:${stuck.displayMode}:${stuck.spinnerType}`,
      stuckLoaderTitle(stuck, apiObservable),
      stuck.screenshotRef,
    );
  }
  for (const brokenImg of uiHealthAudit.brokenImageFindings.slice(0, 8)) {
    addStepDefect(
      'ux-broken-image',
      'P2',
      brokenImg.route,
      `broken-image:${brokenImg.route}:${brokenImg.displayMode}:${brokenImg.width}x${brokenImg.height}`,
      `An image area (${brokenImg.width}×${brokenImg.height}) on ${brokenImg.route} (${brokenImg.displayMode}) had no image loaded when the screen was checked (${brokenImg.reason})`,
      brokenImg.screenshotRef,
    );
  }
  // X0.2: Flutter's error screen (ErrorWidget) on a rendered route, from the bridge's own render tree.
  for (const entry of uiHealthSnapshots) {
    if (!entry.health.errorScreen) continue;
    const sample = entry.health.errorWidgets?.samples[0]?.text;
    addStepDefect(
      'ux-error-screen',
      'P1',
      entry.route,
      `error-screen:${entry.route}:${entry.displayMode}`,
      `Flutter error screen (ErrorWidget) shown on ${entry.route} (${entry.displayMode})${sample ? `: "${maskUserText(sample).slice(0, 100)}"` : ''}`,
      entry.screenshotRef,
    );
  }
  for (const clipped of uiHealthAudit.clippedTextFindings.slice(0, 6)) {
    const chrome = safeLabel(clipped.text);
    const what = chrome ? `text "${chrome}"` : 'a text element';
    decisionCards.add({
      title: `Is clipped ${what} on ${clipped.route} (${clipped.displayMode}) a layout defect?`,
      screen: {route: clipped.route, stateId: clipped.stateId},
      summary: `RenderParagraph reported ${clipped.overflowsViewport ? 'viewport overflow' : `hard clipping (${clipped.overflow})`} for ${what} on ${clipped.route} under ${clipped.displayMode}.`,
      minimalSteps: stepsToScreen(trace, {route: clipped.route, stateId: clipped.stateId}),
      screenshotRef: clipped.screenshotRef ?? visitedRoutes.get(clipped.route)?.screenshotRef,
      brdCitation: 'Visual readability — text should not clip silently or overflow viewport',
      choices: [
        {id: 'file-bug', label: 'Fix text clipping / overflow defect', effect: 'file-bug'},
        {id: 'accept-rule', label: 'Truncation is intentional on this layout', effect: 'accept-rule'},
        {id: 'defer', label: 'Review with design team', effect: 'defer'},
      ],
    });
  }

  const stateLabelMap = new Map<string, string[]>();
  for (const [sid, node] of graph.states.entries()) stateLabelMap.set(sid, node.sampleLabels);
  const temporalInvariants = evaluateTemporalInvariants({
    trace,
    uiHealth: uiHealthAudit,
    silentApiFailures,
    monotonicRules: cfg.monotonicRules,
    stateLabels: stateLabelMap,
  });
  for (const tv of temporalInvariants.violations) {
    // Avoid duplicating M6 assertions already emitted for raw-error, stuck-loader, and silent-api-failure.
    if (tv.propertyId === 'no-raw-error-leak' || tv.propertyId === 'no-infinite-spinner' || tv.propertyId === 'no-silent-error-swallow') continue;
    addStepDefect(
      'temporal-invariant',
      tv.severity,
      tv.route,
      `temporal:${tv.propertyId}:${tv.route}`,
      `[Temporal ${tv.propertyId}] ${tv.evidence}`,
      visitedRoutes.get(tv.route)?.screenshotRef,
    );
  }

  const lastObservedRoute = trace.at(-1)?.toRoute ?? loggedRoutes.at(-1) ?? '/unknown';
  const lastObservedState = trace.at(-1)?.toState ?? `${lastObservedRoute}#unknown`;
  const traceWithMs = trace
    .map(t => ({ts: Date.parse(t.at), route: t.toRoute, stateId: t.toState}))
    .filter(t => Number.isFinite(t.ts));
  const screenAtTimestamp = (tsMs?: number): {route: string; stateId: string} => {
    if (tsMs === undefined || !traceWithMs.length) return {route: lastObservedRoute, stateId: lastObservedState};
    let best = traceWithMs[0];
    for (const entry of traceWithMs) {
      if (entry.ts <= tsMs + 1500) best = entry;
      else break;
    }
    return {route: best.route, stateId: best.stateId};
  };

  // Emit Owner Decision Cards for 2xx GET polling storms (>=10 calls within a 60s window).
  for (const poll of traffic.pollingStorms.slice(0, 4)) {
    const scr = screenAtTimestamp(poll.firstTimestampMs);
    decisionCards.add({
      title: `Should the app poll GET ${endpointShape(poll.path)} ${poll.count} times in one short session?`,
      screen: scr,
      summary: `During interactive exploration, the mobile app sent ${poll.count} identical 2xx GET requests to ${endpointShape(poll.path)} (peak ${poll.peakIn60s ?? poll.count}/60s, average ${poll.avgDurationMs} ms). Repeated polling can drain battery and overload the API.`,
      minimalSteps: stepsToScreen(trace, scr),
      screenshotRef: visitedRoutes.get(scr.route)?.screenshotRef,
      apiObservation: {method: 'GET', path: endpointShape(poll.path), status: 200, durationMs: poll.avgDurationMs},
      brdCitation: 'Performance & battery budget — repeated 2xx GET polling (>=10 calls/60s)',
      choices: [
        {id: 'file-bug', label: 'Fix as a polling/caching defect', effect: 'file-bug'},
        {id: 'accept-rule', label: 'Polling frequency is intentional (save permanent rule)', effect: 'accept-rule'},
        {id: 'defer', label: 'Review with backend/mobile team later', effect: 'defer'},
      ],
    });
  }

  // Emit Owner Decision Cards for slow API endpoints (>=1500 ms).
  for (const slow of traffic.slowEndpoints.filter(s => s.maxDurationMs >= 1500).slice(0, 4)) {
    const scr = screenAtTimestamp(slow.firstTimestampMs);
    decisionCards.add({
      title: `Is ${slow.maxDurationMs} ms latency acceptable for ${slow.method} ${endpointShape(slow.path)}?`,
      screen: scr,
      summary: `${slow.method} ${endpointShape(slow.path)} took up to ${slow.maxDurationMs} ms (avg ${slow.avgDurationMs} ms across ${slow.count} slow call(s), HTTP ${slow.status}) during local mobile execution.`,
      minimalSteps: stepsToScreen(trace, scr),
      screenshotRef: visitedRoutes.get(scr.route)?.screenshotRef,
      apiObservation: {method: slow.method, path: endpointShape(slow.path), status: slow.status, durationMs: slow.maxDurationMs},
      brdCitation: 'Mobile latency budget — API response exceeded 1500 ms threshold',
      choices: [
        {id: 'file-bug', label: 'Report as a backend performance defect', effect: 'file-bug'},
        {id: 'accept-rule', label: 'Latency is expected for this endpoint (record rule)', effect: 'accept-rule'},
        {id: 'defer', label: 'Track in performance backlog', effect: 'defer'},
      ],
    });
  }

  // Emit Owner Decision Cards for duplicate mutation / rapid POST tracking bursts.
  for (const burst of traffic.duplicateBursts.slice(0, 4)) {
    const scr = screenAtTimestamp(burst.firstTimestampMs);
    decisionCards.add({
      title: `Should ${burst.method} ${burst.path.split(", ").map(endpointShape).join(", ")} fire ${burst.burstCount} rapid duplicate requests?`,
      screen: scr,
      summary: `The mobile client sent ${burst.burstCount} mutating/tracking request(s) to ${burst.path.split(", ").map(endpointShape).join(", ")} within ${burst.windowMs} ms (${burst.totalCount} total in this run). Duplicate writes can skew analytics or double-submit user actions.`,
      minimalSteps: stepsToScreen(trace, scr),
      screenshotRef: visitedRoutes.get(scr.route)?.screenshotRef,
      apiObservation: {method: burst.method, path: burst.path.split(", ").map(endpointShape).join(", ").slice(0, 280), status: 200},
      brdCitation: 'Client request deduplication — duplicate mutation/tracking burst within 2s',
      choices: [
        {id: 'file-bug', label: 'Fix duplicate client request burst', effect: 'file-bug'},
        {id: 'accept-rule', label: 'Burst firing is intentional (record rule)', effect: 'accept-rule'},
        {id: 'defer', label: 'Defer for mobile telemetry review', effect: 'defer'},
      ],
    });
  }

  // Emit plain-English Owner Decision Cards for unexpected 4xx mobile responses not covered by locked rules.
  const seen4xx = new Set<string>();
  for (const cErr of traffic.clientErrors) {
    const key = `${cErr.method} ${cErr.matchedOp ?? cErr.path} ${cErr.status}`;
    if (seen4xx.has(key) || seen4xx.size >= 4) continue;
    seen4xx.add(key);
    const scr = screenAtTimestamp(cErr.timestampMs);
    decisionCards.add({
      title: `Should ${cErr.method} ${endpointShape(cErr.path)} return HTTP ${cErr.status} during mobile use?`,
      screen: scr,
      summary: `While exploring the app, a mobile request to ${cErr.method} ${endpointShape(cErr.path)} returned HTTP ${cErr.status}. No locked product rule specifies whether this error is expected or a defect.`,
      minimalSteps: stepsToScreen(trace, scr),
      screenshotRef: visitedRoutes.get(scr.route)?.screenshotRef,
      apiObservation: {method: cErr.method, path: endpointShape(cErr.path), status: cErr.status, durationMs: cErr.durationMs},
      brdCitation: 'No locked BRD rule specifies expected status for this mobile API interaction',
      choices: [
        {id: 'file-bug', label: 'Report as a bug (client or backend should handle cleanly)', effect: 'file-bug'},
        {id: 'accept-rule', label: 'Expected validation/state response (save permanent rule)', effect: 'accept-rule'},
        {id: 'defer', label: 'Leave for next triage review', effect: 'defer'},
      ],
    });
  }

  // Independent Declarative Backend / BRD / Mailpit / UI Oracles.
  const oracleResult = input.runOracles && cfg.oracles.length
    ? await runDeclarativeOracles({
      job,
      oracles: cfg.oracles,
      apiTarget,
      mailpitUrl: cfg.mailpitUrl,
      deviceProfile,
      runStartedAt,
      visitedRoutes,
      trace,
      decisionCards,
      signal,
    })
    : {outcomes: [], findings: []};

  const rawAssertions: Assertion[] = [
    ...stepAssertions,
    ...oracleFindingsToAssertions(oracleResult.findings, deviceProfile),
    // D-43: a limit the app states that contradicts the product feature catalogue (only contradictions are findings).
    ...(s.features?.contradictionFindings(deviceProfile) ?? []),
  ];
  // D-43: findings on inactive-by-design features are recorded, not filed; the others carry their feature (expected behaviour).
  const allAssertions: Assertion[] = s.features ? s.features.applyToFindings(rawAssertions) : rawAssertions;
  const featureCoverage = s.features?.coverage();

  // Shrink & export deterministic Maestro-subset YAML replays (0 LLM calls) + optional Flutter integration_test Dart.
  // Use `stableOnly: true` so journey exports prefer deterministic chrome/nav selectors over volatile feed/product strings.
  const exportedReplays: {name: string; kind: 'journey' | 'defect-repro' | 'integration-test'; format?: 'maestro-yaml' | 'flutter-dart'; steps: number; valid: boolean; requiresAuth?: boolean; originalSteps?: number; shrinkTrials?: number}[] = [];
  const quarantinedTests: QuarantinedTestPayload[] = [];
  const postAuthTrace = bootstrapSucceeded ? trace.slice(bootstrapEndStep) : trace;
  const minimizedJourney = minimizeTrace(postAuthTrace);

  const compileJourneyCandidate = (candidateTrace: ExploreStepRecord[]) => compileReplayYaml({
    pkg,
    name: `Explored ${input.strategy} journey (${deviceProfile}, seed ${input.seed})`,
    trace: candidateTrace,
    clearState: bootstrapSucceeded ? false : input.clearState,
    permissions: bootstrapSucceeded ? undefined : effectivePermissions,
    links: target.deepLinks,
    stableOnly: true,
  });

  let journeyTraceForExport = minimizedJourney;
  let journeyYaml = compileJourneyCandidate(minimizedJourney);
  if (!journeyYaml?.valid && postAuthTrace.length > 1) {
    // If step 0 tapped a dynamic feed item, look for a later return to the initial post-auth route with stable chrome steps.
    const startRoute = postAuthTrace[0]?.fromRoute;
    for (let i = 1; i < postAuthTrace.length; i++) {
      if (postAuthTrace[i].fromRoute !== startRoute) continue;
      const sub = minimizeTrace(postAuthTrace.slice(i));
      const cand = compileJourneyCandidate(sub);
      if (cand?.valid) {
        journeyTraceForExport = sub;
        journeyYaml = cand;
        break;
      }
    }
  }

  if (journeyYaml?.valid) {
    capturedEvidence.push(await logEvidence(dir, 'replay-journey.yaml', journeyYaml.yaml));
    exportedReplays.push({name: 'replay-journey.yaml', kind: 'journey', format: 'maestro-yaml', steps: journeyYaml.stepsCount, valid: true, requiresAuth: bootstrapSucceeded, originalSteps: postAuthTrace.length});
    const qYaml = quarantinedTestPayloadSchema.safeParse({
      testKey: `journey-${input.strategy}-${deviceProfile}-${input.seed}`,
      name: `Explored ${input.strategy} journey (${deviceProfile})`,
      kind: 'journey',
      format: 'maestro-yaml',
      deviceProfile,
      requiresAuth: bootstrapSucceeded,
      stepsCount: journeyYaml.stepsCount,
      originalSteps: postAuthTrace.length,
      content: journeyYaml.yaml,
    });
    if (qYaml.success) quarantinedTests.push(qYaml.data);
  }

  if (input.exportDartTest) {
    const dartExport = compileFlutterIntegrationTest({
      pkg,
      name: `Explored ${input.strategy} journey (${deviceProfile}, seed ${input.seed})`,
      trace: journeyTraceForExport,
      clearState: bootstrapSucceeded ? false : input.clearState,
      deviceProfile,
      requiresAuth: bootstrapSucceeded,
      stableOnly: true,
    });
    if (dartExport?.valid) {
      capturedEvidence.push(await logEvidence(dir, 'replay_journey_test.dart', dartExport.dart));
      exportedReplays.push({name: 'replay_journey_test.dart', kind: 'integration-test', format: 'flutter-dart', steps: dartExport.stepsCount, valid: true, requiresAuth: bootstrapSucceeded, originalSteps: postAuthTrace.length});
      const qDart = quarantinedTestPayloadSchema.safeParse({
        testKey: `dart-journey-${input.strategy}-${deviceProfile}-${input.seed}`,
        name: `Flutter integration_test ${input.strategy} journey (${deviceProfile})`,
        kind: 'integration-test',
        format: 'flutter-dart',
        deviceProfile,
        requiresAuth: bootstrapSucceeded,
        stepsCount: dartExport.stepsCount,
        originalSteps: postAuthTrace.length,
        content: dartExport.dart,
      });
      if (qDart.success) quarantinedTests.push(qDart.data);
    }
  }

  // For UI step defects, run bounded trace shrinking and export minimized repro YAML(s).
  const defectTraceIndices = trace
    .map((rec, idx) => ({rec, idx}))
    .filter(x => x.rec.defects && x.rec.defects.length > 0)
    .slice(0, 3);
  for (const {rec, idx} of defectTraceIndices) {
    const defectName = rec.defects![0];
    const isPostAuthDefect = bootstrapSucceeded && idx >= bootstrapEndStep;
    const baseSlice = isPostAuthDefect ? trace.slice(bootstrapEndStep, idx + 1) : trace.slice(0, idx + 1);
    const prefix = minimizeTrace(baseSlice);
    let finalSteps = prefix;
    let shrinkTrials = 0;
    if (input.shrinkOnFailure && prefix.length > 2) {
      // State-connectivity-preserving shrink: preserve exact start/handoff states so in-route form/tab setup steps aren't dropped.
      const startState = prefix[0].fromState;
      const targetState = rec.fromState;
      const targetAction = JSON.stringify(rec.action);
      const shrunk = await shrinkFailingSteps(prefix, candidate => {
        if (!candidate.length || candidate[0].fromState !== startState) return false;
        for (let i = 0; i < candidate.length - 1; i++) {
          if (candidate[i].toState !== candidate[i + 1].fromState) return false;
        }
        const last = candidate[candidate.length - 1];
        return last.fromState === targetState && JSON.stringify(last.action) === targetAction;
      }, {maxTrials: 24, seed: input.seed});
      finalSteps = shrunk.minimized;
      shrinkTrials = shrunk.trials;
    }
    const reproName = `repro-${slug(defectName)}-${idx + 1}.yaml`;
    const reproYaml = compileReplayYaml({
      pkg,
      name: `Shrunk repro: ${defectName} on ${rec.fromRoute}`,
      trace: finalSteps,
      clearState: isPostAuthDefect ? false : input.clearState,
      permissions: isPostAuthDefect ? undefined : effectivePermissions,
      links: target.deepLinks,
    });
    if (reproYaml?.valid) {
      capturedEvidence.push(await logEvidence(dir, reproName, reproYaml.yaml));
      exportedReplays.push({name: reproName, kind: 'defect-repro', format: 'maestro-yaml', steps: reproYaml.stepsCount, valid: true, requiresAuth: isPostAuthDefect, originalSteps: baseSlice.length, shrinkTrials});
      const qRepro = quarantinedTestPayloadSchema.safeParse({
        testKey: `repro-${slug(defectName)}-${slug(rec.fromRoute)}-${deviceProfile}`,
        name: `Shrunk repro: ${defectName} on ${rec.fromRoute}`,
        kind: 'defect-repro',
        format: 'maestro-yaml',
        deviceProfile,
        requiresAuth: isPostAuthDefect,
        stepsCount: reproYaml.stepsCount,
        originalSteps: baseSlice.length,
        shrinkTrials,
        content: reproYaml.yaml,
      });
      if (qRepro.success) quarantinedTests.push(qRepro.data);
    }
  }

  // Build structured accessibility-audit.json report across all observed/swept routes,
  // including deduplicated `uniqueTotals` so persistent shared chrome (e.g. bottom nav bar)
  // is never double-counted across every screen.
  const accessibilityRoutes = [...accessibilityByRoute.values()]
    .sort((a, b) => a.route.localeCompare(b.route))
    .map(b => ({
      route: b.route,
      smallTouchTargets: [...b.smallTouchTargets.values()],
      unlabeledButtons: [...b.unlabeledButtons.values()],
      doubledLabels: [...b.doubledLabels.values()],
    }));
  const uniqueSmallKeys = new Set<string>();
  const uniqueUnlabeledKeys = new Set<string>();
  const uniqueDoubledKeys = new Set<string>();
  for (const r of accessibilityRoutes) {
    for (const s of r.smallTouchTargets) {
      uniqueSmallKeys.add(`${s.label.toLowerCase()}|${Math.round(s.center[0] / 24)}|${Math.round(s.center[1] / 24)}`);
    }
    for (const u of r.unlabeledButtons) {
      uniqueUnlabeledKeys.add(`${u.kind}|${Math.round(u.center[0] / 24)}|${Math.round(u.center[1] / 24)}`);
    }
    for (const d of r.doubledLabels) {
      uniqueDoubledKeys.add(`${d.repeatedToken.toLowerCase()}|${Math.round(d.center[0] / 24)}|${Math.round(d.center[1] / 24)}`);
    }
  }
  const accessibilityAudit = {
    deviceProfile,
    routesAudited: accessibilityRoutes.length,
    uniqueTotals: {
      smallTouchTargets: uniqueSmallKeys.size,
      unlabeledButtons: uniqueUnlabeledKeys.size,
      doubledLabels: uniqueDoubledKeys.size,
    },
    perRouteOccurrences: {
      smallTouchTargets: accessibilityRoutes.reduce((s, r) => s + r.smallTouchTargets.length, 0),
      unlabeledButtons: accessibilityRoutes.reduce((s, r) => s + r.unlabeledButtons.length, 0),
      doubledLabels: accessibilityRoutes.reduce((s, r) => s + r.doubledLabels.length, 0),
    },
    totals: {
      smallTouchTargets: uniqueSmallKeys.size,
      unlabeledButtons: uniqueUnlabeledKeys.size,
      doubledLabels: uniqueDoubledKeys.size,
    },
    routes: accessibilityRoutes,
  };
  capturedEvidence.push(await logEvidence(dir, 'accessibility-audit.json', JSON.stringify(accessibilityAudit, null, 2)));

  // Build unified catalogCoverage (CatalogCoverageItem[]) for coordinator persistence & route-catalog-audit.json.
  const catalogCoverage: CatalogCoverageItem[] = [];
  const catalogRouteKeys = new Set<string>();
  const addCatalogItem = (item: CatalogCoverageItem) => {
    const parsed = catalogCoverageItemSchema.safeParse(item);
    if (parsed.success) catalogCoverage.push(parsed.data);
  };

  if (catalogSweepEntries.length > 0) {
    const counts = {clean: 0, error: 0, redirected: 0, 'requires-extra': 0};
    for (const e of catalogSweepEntries) {
      counts[e.status]++;
      catalogRouteKeys.add(e.pattern);
      addCatalogItem({
        catalogKind: 'flutter-route',
        itemKey: e.pattern,
        status: e.status,
        source: e.source,
        durationMs: e.durationMs,
        detail: {
          concretePath: e.concretePath,
          landedRoute: e.landedRoute,
          newFlutterErrors: e.newFlutterErrors,
          errorSamples: e.errorSamples,
          reason: e.reason,
        },
      });
    }
    const catalogAuditReport = {
      deviceProfile,
      registeredRoutesCount: liveRegisteredRoutesCount ?? catalogSweepEntries.length,
      sweptCount: catalogSweepEntries.length,
      counts,
      routes: catalogSweepEntries,
    };
    capturedEvidence.push(await logEvidence(dir, 'route-catalog-audit.json', JSON.stringify(catalogAuditReport, null, 2)));
  }

  // Deduplicate observed concrete/normalized routes against canonical catalog patterns so
  // `/product/:id` and `/product/:productId` never inflate route counts past catalog size.
  const canonicalPatterns = catalogSweepEntries.map(e => e.pattern);
  const nonCoveredSweepPatterns = new Set(
    catalogSweepEntries
      .filter(e => e.status === 'error' || e.status === 'requires-extra')
      .map(e => e.pattern),
  );
  const coveredSweepRoutes = catalogSweepEntries
    .filter(e => e.status === 'clean' || e.status === 'redirected')
    .map(e => e.pattern);
  const extraGraphRoutes = [...graph.routes].filter(r => !canonicalPatterns.some(p => routePatternMatches(p, r)));
  const attemptedRoutes = [...new Set([...canonicalPatterns, ...extraGraphRoutes])].sort();
  const coveredRoutes = [
    ...new Set([
      ...coveredSweepRoutes,
      ...extraGraphRoutes.filter(r => !attributedExceptions.some(ex => routePatternMatches(r, ex.route))),
    ]),
  ].sort();
  const routes = attemptedRoutes;
  for (const r of extraGraphRoutes) {
    if (catalogRouteKeys.has(r)) continue;
    const routeErrors = attributedExceptions.filter(ex => routePatternMatches(r, ex.route));
    addCatalogItem({
      catalogKind: 'flutter-route',
      itemKey: r,
      status: routeErrors.length ? 'error' : 'clean',
      source: 'mobile-explore',
      ...(routeErrors.length ? {detail: {errors: routeErrors.map(e => e.rootCause).slice(0, 4)}} : {}),
    });
  }
  for (const op of traffic.uniqueApiOps) {
    const has5xx = traffic.serverErrors.some(e => e.matchedOp === op);
    const has4xx = traffic.clientErrors.some(e => e.matchedOp === op);
    addCatalogItem({
      catalogKind: 'api-op',
      itemKey: op,
      status: has5xx ? '5xx' : has4xx ? '4xx' : '2xx',
      source: 'mobile-explore',
    });
  }

  const durationSeconds = Number(((Date.now() - runStartMs) / 1000).toFixed(2));
  const actionsExecuted = trace.length - exploreStartStep;
  const actionsPerMinute = durationSeconds > 0 ? Number(((actionsExecuted / durationSeconds) * 60).toFixed(2)) : 0;
  const memEndMiB = s.sampleMem();
  const cards = decisionCards.list();
  // Hermes post-run reflection (0 LLM tokens): distill verified quirks and optionally merge into target MEMORY.md.
  const reflection = distillExplorationLessons({
    trace,
    attributedExceptions: attributedExceptions.map(e => ({route: e.route, rootCause: e.rootCause, count: e.count})),
    catalogSweepErrors: catalogSweepEntries.filter(e => e.status === 'error').map(e => ({route: e.pattern, error: e.errorSamples?.[0] ?? e.reason})),
    pollingStorms: traffic.pollingStorms.map(p => ({op: p.matchedOp || `${p.method} ${p.path}`, count: p.count})),
    retryStorms: traffic.retryStorms.map(r => ({op: `${r.method} ${r.path}`, count: r.count})),
    decisionCards: cards.map(c => ({title: c.title, screen: {route: c.screen.route}})),
    a11yHotspots: accessibilityRoutes.map(r => ({route: r.route, smallTargets: r.smallTouchTargets.length, unlabeled: r.unlabeledButtons.length})),
  });
  const memoryPersist = input.updateMemory
    ? persistTargetMemoryReflection(cfg.memoryFile, reflection.lessons, {runLabel: `${input.strategy}/${input.persona} ${job.id.slice(0, 8)}`})
    : {persisted: false, addedCount: 0, totalLearned: 0, reason: 'update-memory-disabled'};
  const routeCatalogCount = liveRegisteredRoutesCount ?? cfg.routeCatalogCount ?? null;
  const routeCoveragePct = routeCatalogCount ? Number((Math.min(1, coveredRoutes.length / routeCatalogCount) * 100).toFixed(2)) : null;
  const apiCoveragePct = traffic.totalKnownApiOps ? Number(((traffic.uniqueApiOps.length / traffic.totalKnownApiOps) * 100).toFixed(2)) : null;

  // Report only cleanly/redirected covered routes to coordinator screen_coverage (never mark crashed/requires-extra routes clean).
  const coverage = coveredRoutes
    .filter(route => !nonCoveredSweepPatterns.has(route))
    .map(route => ({
      surface: 'android',
      location: route,
      deviceProfile,
      contentHash: [...graph.states.values()].find(n => routePatternMatches(route, n.route))?.stateId.split('#')[1]
        ?? (catalogRouteKeys.has(route) ? 'catalog-sweep' : null),
    }));

  // M7: false passes are measured (passed exploration assertion contradicted by a failed independent oracle), never a literal 0.
  const m7FalsePasses = computeFalsePasses(stepAssertions, oracleFindingsToAssertions(oracleResult.findings, deviceProfile),
    oracleResult.outcomes.filter(o => o.status === 'passed' || o.status === 'failed').length);
  const summaryReport = {
    strategy: input.strategy,
    persona: input.persona,
    seed: input.seed,
    deviceProfile: resolvedProfile,
    screen,
    durationSeconds,
    unauthPrePassExecuted,
    bootstrapStepsExecuted,
    bootstrapSucceeded,
    actionsExecuted,
    totalTraceSteps: trace.length,
    actionsPerMinute,
    uniqueAbstractStates: graph.states.size,
    uniqueRoutes: coveredRoutes.length,
    coveredRoutesCount: coveredRoutes.length,
    attemptedRoutesCount: attemptedRoutes.length,
    routeCatalogCount,
    routeCoveragePct,
    routes: coveredRoutes,
    attemptedRoutes,
    catalogSweep: catalogSweepEntries.length
      ? {
        registeredRoutesCount: liveRegisteredRoutesCount ?? catalogSweepEntries.length,
        sweptCount: catalogSweepEntries.length,
        clean: catalogSweepEntries.filter(e => e.status === 'clean').length,
        error: catalogSweepEntries.filter(e => e.status === 'error').length,
        redirected: catalogSweepEntries.filter(e => e.status === 'redirected').length,
        requiresExtra: catalogSweepEntries.filter(e => e.status === 'requires-extra').length,
      }
      : undefined,
    correlatedApi: {
      appRunId: traffic.runId,
      // The app sends the flutter-build job's compiled TA_RUN_ID: build-scoped (this job's window), not step-scoped.
      matchedBy: 'build',
      observedRequests: traffic.observedRequests,
      uniqueApiOpsCount: traffic.uniqueApiOps.length,
      totalKnownApiOps: traffic.totalKnownApiOps,
      apiCoveragePct,
      uniqueApiOps: traffic.uniqueApiOps,
      serverErrorsCount: traffic.serverErrors.length,
      retryStorms: traffic.retryStorms,
      pollingStorms: traffic.pollingStorms,
      slowEndpoints: traffic.slowEndpoints,
      duplicateBursts: traffic.duplicateBursts,
      backendLogs: traffic.backendLogs,
    },
    observation: {
      bridgeSnapshots: driver.stats.bridgeSnapshots,
      platformFallbacks: driver.stats.platformFallbacks,
      foregroundRecoveries: driver.stats.foregroundRecoveries,
      appCrashes: driver.stats.appCrashes,
      smallTouchTargetsSeen: s.counters.smallTouchTargetsSeen,
      unlabeledInteractiveMax: s.counters.unlabeledInteractiveMax,
      doubledLabelsSeen: s.counters.doubledLabelsSeen,
      occludedByImeSkipped: s.counters.occludedByImeSkipped,
      accessibilityTotals: accessibilityAudit.totals,
    },
    flutterErrors,
    attributedExceptions,
    exceptionSamples,
    egressBlocks,
    blockedFontFetches,
    timing,
    timingSource,
    diagnosticsComplete,
    oracles: oracleResult.outcomes,
    missions: missionOutcomes,
    entryRecipes: missionEntryRecipes,
    adaptability: adaptabilitySummary,
    ...(faultUxReport ? {faultUx: faultUxReport} : {}),
    uiHealth: uiHealthAudit,
    silentApiFailures,
    temporalInvariants,
    capturedScreens,
    confirmedDefectsCount: allAssertions.length,
    falsePasses: m7FalsePasses,
    decisionCardsCount: cards.length,
    decisionCards: cards,
    exportedReplays,
    quarantinedTestsCount: quarantinedTests.length,
    hostMemoryMiB: {start: s.memory.startMiB, min: s.memory.minMiB, end: memEndMiB},
    memoryReflection: {lessonsCount: reflection.lessons.length, ...memoryPersist},
    m7: m7.details(aiPlanner?.stats.promptChars),
    displayOverrides: m7Display,
    modelStats: aiPlanner?.stats ?? {requestedModel: 'none', servedModels: [], calls: 0, succeeded: 0, failed: 0, fallbackChoices: 0, tokens: 0, totalLatencyMs: 0, estimatedUsd: 0, errors: []},
    fastCheck: fastCheckSummary ? {seed: fastCheckSummary.seed, commandsExecuted: fastCheckSummary.commandsExecuted} : undefined,
    graph: graph.summary(),
    ...(s.carrySummary ? {explorationMemory: s.carrySummary} : {}),
    ...(rc.loop.goalCoverage ? {goalCoverage: rc.loop.goalCoverage} : {}),
    ...(featureCoverage ? {featureCoverage} : {}),
  };

  capturedEvidence.push(
    await logEvidence(dir, 'mobile-explore.json', JSON.stringify(summaryReport, null, 2)),
    await logEvidence(dir, 'explore-trace.json', JSON.stringify(trace, null, 2)),
    await logEvidence(dir, 'decision-cards.json', JSON.stringify(cards, null, 2)),
    await logEvidence(dir, 'memory-reflection.md', reflection.markdown),
    await logEvidence(dir, 'context-budget.json', JSON.stringify({engine: 'mobile-explore', ...m7.details(aiPlanner?.stats.promptChars), modelPromptChars: aiPlanner?.stats.promptChars ?? []}, null, 2)),
    await logEvidence(dir, 'system-one-decisions.json', JSON.stringify({summary: m7.s1.summary(), records: m7.s1.records}, null, 2)),
    ...(m7.decisionPoints.length ? [await logEvidence(dir, 'ai-decision-points.jsonl', m7.decisionPointsJsonl())] : []),
    await logEvidence(dir, 'ui-health-audit.json', JSON.stringify({...uiHealthAudit, silentApiFailures}, null, 2)),
    await logEvidence(dir, 'temporal-invariants.json', JSON.stringify(temporalInvariants, null, 2)),
  );
  if (traffic.sampleLines.length) {
    capturedEvidence.push(await logEvidence(dir, 'mobile-correlated-api.log', traffic.sampleLines.join('\n')));
  }

  const signInAttempted = Boolean(input.authenticate && cfg.authSteps.length);
  const signInBlocked = signInAttempted && !bootstrapSucceeded && traffic.observedRequests === 0;
  const failed = allAssertions.some(a => failsRun(a, signInBlocked));
  // Unreadable backend logs mean the backend oracles were not evaluated: never a pass, never a product defect.
  const backendLogsRead = traffic.backendLogs.status !== 'unavailable';
  // X0.2: a configured sign-in that failed, with no API traffic at all, is `blocked`, never `passed`.
  const runStatus = exploreRunStatus({failed, diagnosticsComplete, backendLogsRead,
    signInAttempted, signInSucceeded: bootstrapSucceeded, observedRequests: traffic.observedRequests});
  return {
    status: runStatus.status,
    summary: failed
      ? `Mobile exploration (${input.strategy}) found ${allAssertions.length} confirmed defect(s) across ${routes.length} routes and ${graph.states.size} abstract states`
      : runStatus.reason && diagnosticsComplete && backendLogsRead
        ? `Mobile exploration (${input.strategy}) blocked: ${runStatus.reason}`
        : !diagnosticsComplete
        ? 'Mobile exploration diagnostics are incomplete'
        : backendLogsRead
          ? `Mobile exploration (${input.strategy}) completed: ${routes.length} routes, ${graph.states.size} abstract states, ${traffic.uniqueApiOps.length} API ops, ${cards.length} decision card(s)`
          : 'Mobile exploration diagnostics are incomplete: correlated backend logs unavailable (' +
            (traffic.backendLogs.failures ?? []).slice(0, 3).map(f => `${f.container}: ${f.reason}`).join(', ') + ')',
    evidence: [...capturedEvidence, ...shots],
    assertions: allAssertions,
    coverage,
    details: {
      // D-42: the run-level line the dashboard and the next agent read ("learned this run: …").
      ...(s.carrySummary ? {explorationMemory: s.carrySummary, learnedThisRun: s.carrySummary.learned} : {}),
      // D-42: how far the goal steering got (goal routes and controls reached); absent without job goals/areas/peer.
      ...(rc.loop.goalCoverage ? {goalCoverage: rc.loop.goalCoverage} : {}),
      // D-43: product feature coverage (in scope, reached, exercised, not reached) and findings kept out as inactive by design.
      ...(featureCoverage ? {featureCoverage} : {}),
      strategy: input.strategy,
      persona: input.persona,
      seed: input.seed,
      observe: {mode: input.observeMode, transport: broker.transport, ...summarizeLatencies(driver.observeStats.samples), rpcCalls: driver.observeStats.rpc,
        batchedSnapshots: driver.observeStats.batched, broker: {...broker.stats}},
      deviceProfile,
      durationSeconds,
      unauthPrePassExecuted,
      actionsExecuted,
      actionsPerMinute,
      uniqueAbstractStates: graph.states.size,
      uniqueRoutes: routes.length,
      routeCatalogCount,
      routeCoveragePct,
      routes,
      catalogSweep: summaryReport.catalogSweep,
      uniqueApiOpsCount: traffic.uniqueApiOps.length,
      totalKnownApiOps: traffic.totalKnownApiOps,
      apiCoveragePct,
      correlatedApi: summaryReport.correlatedApi,
      accessibilityTotals: accessibilityAudit.totals,
      uiHealthTotals: uiHealthAudit.totals,
      silentApiFailures,
      temporalInvariants: {
        checkedProperties: temporalInvariants.checkedProperties,
        passedProperties: temporalInvariants.passedProperties,
        failedProperties: temporalInvariants.failedProperties,
        violations: temporalInvariants.violations.slice(0, 20),
      },
      capturedScreens,
      missions: missionOutcomes,
      entryRecipes: missionEntryRecipes,
      adaptability: adaptabilitySummary,
      ...(faultUxReport ? {faultUx: faultUxReport} : {}),
      confirmedDefectsCount: allAssertions.length,
      falsePasses: m7FalsePasses,
      decisionCardsCount: cards.length,
      decisionCards: cards,
      exportedReplays,
      quarantinedTests,
      catalogCoverage,
      hostMemoryMiB: summaryReport.hostMemoryMiB,
      memoryReflection: summaryReport.memoryReflection,
      m7: summaryReport.m7,
      displayOverrides: summaryReport.displayOverrides,
      modelStats: summaryReport.modelStats,
      oracles: oracleResult.outcomes,
    },
  };
}
