/**
 * Mobile explorer passes that run after the core loop (moved verbatim from `explore.ts`, W10 X0.4):
 * goal-driven missions, the app-scoped adaptability pass, the degraded-network UX pass and the live route-catalog sweep.
 */
import {setTimeout as delay} from 'node:timers/promises';
import {flutterErrorCounts} from '../../android/diagnostics.ts';
import {routesFromLog} from '../../android/flow-outcomes.ts';
import type {ExploreRunContext} from './explore-android-setup.ts';
import {classifyCatalogRoute, extractBridgeActions, materializeRoutePattern, normalizeRoute, routePatternMatches} from './explore-graph.ts';
import {runMobileMissions, type EntryRecipe, type MissionOutcome} from './explore-missions.ts';
import {attributeFlutterExceptions} from './explore-oracles.ts';
import {runFaultUxPass, type FaultUxReport} from './fault-ux.ts';

/**
 * Routes the adaptability pass may jump to with a plain `go(route)`: never `/unknown`, never a path-parameter
 * pattern, and (W10 X0.2) never a route the app entered with an `extra` argument object — a plain jump rebuilds it
 * without its argument, which crashes the screen and would be reported as a defect the explorer caused itself.
 */
export function adaptabilityCandidateRoutes(visited: Iterable<string>, routesWithArgs: ReadonlySet<string>): string[] {
  return [...visited].filter(r => r !== '/unknown' && !r.includes(':') && !routesWithArgs.has(r)).slice(0, 8);
}

export type ExplorePassesResult = Awaited<ReturnType<typeof runExplorePasses>>;

/** Missions, adaptability, fault UX and catalog sweep, in that order, each gated by its job input flag and the deadline. */
export async function runExplorePasses(rc: ExploreRunContext) {
  const {job, ctx, signal, pkg, dir, input, cfg, denyRegex, broker, driver,
    deadline, deviceProfile, screen, apiTarget, creds, deviceSince} = rc;
  const s = rc.s;
  const {graph, trace, visitedRoutes, decisionCards, stepAssertions, triedLinks,
    routesWithArgs, observe, performAction, maybeSnap, recordAccessibility} = s;
  const {aiPlanner} = rc.loop;
  // M6 Phase 6B: Optional Goal-Driven Mission Explorer with 3-way UI <-> Backend API <-> Persistence verification.
  let missionOutcomes: MissionOutcome[] = [];
  let missionEntryRecipes: EntryRecipe[] = [];
  if (input.missionIds?.length && cfg.missions.length && !s.stopExploration && !signal?.aborted && Date.now() < deadline) {
    const selectedMissions = cfg.missions.filter(m => input.missionIds!.includes(m.id));
    if (selectedMissions.length) {
      const missionRes = await runMobileMissions({
        missions: selectedMissions,
        job,
        apiTarget,
        pkg,
        deviceProfile,
        screen,
        dir,
        deadline,
        broker,
        graph,
        trace,
        visitedRoutes,
        decisionCards,
        aiPlanner,
        creds,
        sampleInputs: cfg.sampleInputs,
        seedLinks: cfg.seedLinks,
        triedLinks,
        observe,
        performAction,
        ensureBridge: (timeoutMs?: number) => driver.ensureBridge(timeoutMs),
        launchAndWait: (forceRestart?: boolean) => driver.launchAndWait(forceRestart),
        maybeSnap,
        signal,
      });
      missionOutcomes = missionRes.outcomes;
      missionEntryRecipes = missionRes.entryRecipes;
      for (const a of missionRes.assertions) {
        stepAssertions.push(a);
      }
    }
  }

  // M6 Phase 6C: App-Scoped Adaptability Pass (1.3x text scale + dark mode inside Flutter bridge, zero device settings mutated).
  const adaptabilitySummary: {enabled: boolean; routesChecked: number; modes: string[]} = {
    enabled: Boolean(input.adaptabilityPass),
    routesChecked: 0,
    modes: [],
  };
  if (input.adaptabilityPass && !s.stopExploration && !signal?.aborted && Date.now() < deadline) {
    const bAdapt = await driver.ensureBridge(6000);
    if (bAdapt) {
      const candidateRoutes = adaptabilityCandidateRoutes(visitedRoutes.keys(), routesWithArgs);
      const modes: {label: string; textScale: number; brightness: 'light' | 'dark'}[] = [
        {label: '1.3x-light', textScale: 1.3, brightness: 'light'},
        {label: '1x-dark', textScale: 1.0, brightness: 'dark'},
      ];
      try {
        for (const mode of modes) {
          if (signal?.aborted || Date.now() >= deadline) break;
          const applied = await bAdapt.setDisplayOverrides({textScale: mode.textScale, brightness: mode.brightness});
          if (!applied?.applied) break;
          s.activeDisplayMode = mode.label;
          adaptabilitySummary.modes.push(mode.label);
          const targetRoutes = candidateRoutes.length ? candidateRoutes : [trace.at(-1)?.toRoute ?? '/unknown'];
          for (const route of targetRoutes) {
            if (signal?.aborted || Date.now() >= deadline) break;
            if (route !== '/unknown' && !routesWithArgs.has(route)) {
              await bAdapt.navigate(route, 'go').catch(() => undefined);
              await delay(650, undefined, {signal}).catch(() => undefined);
            }
            const snap = await observe();
            await maybeSnap(`adapt-${mode.label}-${snap.route}`, true, {
              route: snap.route,
              stateId: snap.stateId,
              imeShown: snap.imeShown,
              displayMode: mode.label,
            });
            adaptabilitySummary.routesChecked++;
          }
        }
      } finally {
        s.activeDisplayMode = '1x-light';
        await bAdapt.setDisplayOverrides({textScale: null, brightness: null}).catch(() => undefined);
      }
    }
  }

  // M6 Phase 6C: Opt-in Loopback Toxiproxy Degraded-Network UX Pass (always removes toxics in finally).
  let faultUxReport: FaultUxReport | undefined;
  if (input.faultProfile && input.faultProfile !== 'none' && !s.stopExploration && !signal?.aborted && Date.now() < deadline) {
    const faultRes = await runFaultUxPass({
      profile: input.faultProfile,
      deviceProfile,
      routes: [...visitedRoutes.keys()].filter(r => !r.includes(':')),
      deadline,
      observe,
      performAction,
      ensureBridge: (timeoutMs?: number) => driver.ensureBridge(timeoutMs),
      maybeSnap,
      signal,
    });
    faultUxReport = faultRes.report;
    for (const a of faultRes.assertions) {
      stepAssertions.push(a);
    }
  }

  // Optional live on-device full route catalog sweep via FlutterBridge (`ext.testingagent.routes` + `navigate`).
  type CatalogSweepEntry = {
    pattern: string;
    concretePath: string;
    substitutedParams: Record<string, string>;
    source: 'interactive-explore' | 'catalog-sweep';
    status: 'clean' | 'error' | 'redirected' | 'requires-extra';
    landedRoute: string;
    newFlutterErrors: number;
    errorSamples: string[];
    durationMs: number;
    reason: string;
  };
  const catalogSweepEntries: CatalogSweepEntry[] = [];
  let liveRegisteredRoutesCount: number | null = null;
  let sweepStartSec: number | undefined;
  let sweepStartMs: number | undefined;
  if (input.sweepAllRoutes && !s.stopExploration && !signal?.aborted) {
    const mergedParamSeeds: Record<string, string> = {...(cfg.routeParamSeeds ?? {}), ...(input.routeParamSeeds ?? {})};
    const sweepDeadline = Math.max(deadline, Date.now() + 8 * 60_000);
    const b0 = await driver.ensureBridge(8000);
    if (b0) {
      sweepStartMs = Date.now();
      sweepStartSec = await driver.deviceEpochSec({timeout: 5000});
      const catalogRes = await b0.routes().catch(() => ({count: 0, routes: [] as string[]}));
      const catalogList = [...new Set(catalogRes.routes.filter(r => r.startsWith('/')))].sort();
      liveRegisteredRoutesCount = catalogList.length;

      const readCurrentPidLog = async () => {
        const pid = await driver.refreshPids();
        if (!pid) return '';
        const r = await driver.epochAppLog(pid, 6000).catch(() => undefined);
        return r?.stdout ?? '';
      };
      const maxEpochInLog = (text: string, floor: number) => {
        let maxTs = floor;
        for (const line of text.split('\n')) {
          const ts = Number(line.trim().split(/\s+/, 1)[0]);
          if (Number.isFinite(ts) && ts > maxTs) maxTs = ts;
        }
        return maxTs;
      };

      let lastLogTs = maxEpochInLog(await readCurrentPidLog(), sweepStartSec ?? deviceSince);
      let lastPid = driver.currentPid;

      const alreadyVisited = (pattern: string) =>
        [...graph.routes].some(visited => routePatternMatches(pattern, visited));

      for (const pattern of catalogList) {
        if (signal?.aborted || Date.now() >= sweepDeadline) break;
        ctx.guard?.assertValid();

        if (alreadyVisited(pattern)) {
          catalogSweepEntries.push({
            pattern,
            concretePath: pattern,
            substitutedParams: {},
            source: 'interactive-explore',
            status: 'clean',
            landedRoute: pattern,
            newFlutterErrors: 0,
            errorSamples: [],
            durationMs: 0,
            reason: 'Already visited during interactive exploration',
          });
          continue;
        }

        const stepStart = Date.now();
        const {concretePath, substitutedParams} = materializeRoutePattern(pattern, mergedParamSeeds);
        let b = await driver.ensureBridge(6000);
        if (!b) {
          await driver.launchAndWait(true).catch(() => undefined);
          b = await driver.ensureBridge(8000);
        }
        if (!b) {
          catalogSweepEntries.push({
            pattern,
            concretePath,
            substitutedParams,
            source: 'catalog-sweep',
            status: 'error',
            landedRoute: '/unknown',
            newFlutterErrors: 0,
            errorSamples: [],
            durationMs: Date.now() - stepStart,
            reason: 'FlutterBridge unavailable during catalog sweep',
          });
          continue;
        }

        const nav = await b.navigate(concretePath, 'go').catch((e: any) => ({
          navigated: false,
          requested: concretePath,
          route: null,
          error: String(e?.message ?? e).slice(0, 180),
        }));
        await delay(650, undefined, {signal});

        const inFg = await driver.waitForForeground(2000);
        const pidNow = await driver.refreshPids();
        let landedRoute = normalizeRoute(nav.route);
        let sweepLabels: string[] = [];
        let sweepExtracted: ReturnType<typeof extractBridgeActions> | undefined;

        if (inFg && pidNow) {
          const liveBridge = await driver.ensureBridge(3000);
          if (liveBridge) {
            const snap = await liveBridge.semantics().catch(() => undefined);
            if (snap) {
              if (snap.route) landedRoute = normalizeRoute(snap.route);
              sweepExtracted = extractBridgeActions(snap, screen, denyRegex);
              sweepLabels = (snap.nodes ?? []).flatMap(n => [n.label, n.hint, n.obscured ? '' : (n.value ?? '')]).filter(Boolean);
            }
          }
        } else {
          driver.stats.foregroundRecoveries++;
          await driver.launchAndWait(true).catch(() => undefined);
        }

        const curLog = await readCurrentPidLog();
        const stepSince = pidNow && pidNow === lastPid ? lastLogTs : deviceSince;
        const deltaText = curLog
          .split('\n')
          .filter(line => {
            const ts = Number(line.trim().split(/\s+/, 1)[0]);
            return Number.isFinite(ts) && ts > stepSince;
          })
          .join('\n');
        lastLogTs = maxEpochInLog(curLog, lastLogTs);
        lastPid = pidNow;

        const deltaRoutes = routesFromLog(deltaText).map(normalizeRoute);
        if (landedRoute === '/unknown' && deltaRoutes.length) landedRoute = deltaRoutes.at(-1)!;
        const deltaErrCounts = flutterErrorCounts(deltaText, deviceSince);
        const newFlutterErrors = Object.values(deltaErrCounts).reduce((a, c) => a + c, 0);
        const deltaAttr = attributeFlutterExceptions(deltaText, deviceSince);
        const errorSamples = deltaAttr.map(e => e.rootCause).slice(0, 4);

        const classified = classifyCatalogRoute({
          pattern,
          navigated: nav.navigated,
          navError: nav.error,
          landedRoute,
          newFlutterErrors,
          newErrorSamples: errorSamples,
        });

        if (classified.status === 'clean' && sweepExtracted) {
          s.counters.smallTouchTargetsSeen = Math.max(s.counters.smallTouchTargetsSeen, sweepExtracted.smallTouchTargets.length);
          s.counters.unlabeledInteractiveMax = Math.max(s.counters.unlabeledInteractiveMax, sweepExtracted.unlabeledInteractive);
          recordAccessibility(landedRoute !== '/unknown' ? landedRoute : pattern, sweepExtracted);
        }

        if (classified.status === 'clean' || classified.status === 'error') {
          graph.routes.add(normalizeRoute(pattern));
        }
        // Only record cleanly rendered routes into `visitedRoutes` so crashed/requires-extra synthetic sweep
        // routes never trigger false-pass or false-positive `ui-route-check` assertions.
        if (classified.status === 'clean' && landedRoute !== '/unknown') {
          graph.routes.add(landedRoute);
          if (!visitedRoutes.has(landedRoute)) {
            visitedRoutes.set(landedRoute, {
              route: landedRoute,
              stateId: `${landedRoute}#sweep`,
              labels: [...new Set(sweepLabels)].slice(0, 200),
              stepIndex: Math.max(0, trace.length - 1),
            });
          }
        }

        catalogSweepEntries.push({
          pattern,
          concretePath,
          substitutedParams,
          source: 'catalog-sweep',
          status: classified.status,
          landedRoute,
          newFlutterErrors,
          errorSamples,
          durationMs: Date.now() - stepStart,
          reason: classified.reason,
        });
      }
    }
  }
  return {missionOutcomes, missionEntryRecipes, adaptabilitySummary, faultUxReport, catalogSweepEntries, liveRegisteredRoutesCount, sweepStartSec, sweepStartMs};
}
