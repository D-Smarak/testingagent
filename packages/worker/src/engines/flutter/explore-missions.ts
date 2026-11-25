import {setTimeout as delay} from 'node:timers/promises';
import type {
  Assertion,
  MobileMission,
  UiApiReconcileRule,
} from '../../../../contracts/src/index.ts';
import type {DeviceBroker} from '../../android/broker.ts';
import type {FlutterBridge} from '../../android/flutter-bridge.ts';
import {resolveAccounts} from '../../shared/credentials.ts';
import {TargetClient} from '../../shared/http-client.ts';
import {signIn} from '../api/auth.ts';
import {
  buildSetOfMarkImage,
  shouldUseSetOfMark,
  type MobileAiPlanner,
} from './explore-ai.ts';
import {
  normalizeRoute,
  routePatternMatches,
  type ExploreAction,
  type ExploreStepAction,
  type ExploreStepRecord,
  type ScreenGraph,
} from './explore-graph.ts';
import {
  DecisionCardCollector,
  humanStepsFromTrace,
  type VisitedRouteSnapshot,
} from './explore-oracles.ts';
import type {WalkerSnapshot} from './explore-fastcheck.ts';

export type EntryRecipe = {
  fromRoute: string;
  toRoute: string;
  actionKind: ExploreStepAction['kind'];
  label: string;
};

export type ReconcileOutcome = {
  ruleId: string;
  title: string;
  status: 'passed' | 'failed' | 'blocked' | 'skipped';
  apiPath: string;
  apiValue?: unknown;
  uiValue?: string | null;
  route?: string;
  reason?: string;
};

export type PersistenceOutcome = {
  mode: MobileMission['persistenceCheck'];
  status: 'passed' | 'failed' | 'skipped' | 'blocked';
  checkedLabels: string[];
  missingLabels: string[];
  reason?: string;
};

export type MissionOutcome = {
  id: string;
  name: string;
  goal: string;
  role: string;
  status: 'passed' | 'failed' | 'incomplete' | 'blocked';
  stepsExecuted: number;
  reachedTarget: boolean;
  finalRoute: string;
  reconcileResults: ReconcileOutcome[];
  persistenceResult: PersistenceOutcome;
  entryRecipes: EntryRecipe[];
  screenshotRef?: string;
};

/** Extract a nested value from a JSON object using dot/index notation (e.g. `data.summary.total` or `items.0.id`). */
export function extractJsonPath(obj: unknown, dotPath: string): unknown {
  let cur: any = obj;
  for (const part of dotPath.split('.').filter(Boolean)) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    if (Array.isArray(cur)) {
      const idx = Number(part);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return undefined;
      cur = cur[idx];
    } else {
      cur = cur[part];
    }
  }
  return cur;
}

/** Extract a displayed UI value from live semantics labels using a regex (preferring capture group 1). */
export function extractUiValue(labels: string[], regexPattern: string): string | null {
  let re: RegExp;
  try {
    re = new RegExp(regexPattern, 'i');
  } catch {
    return null;
  }
  for (const label of labels) {
    const m = re.exec(label);
    if (m) return (m[1] ?? m[0]).trim();
  }
  const joined = labels.join(' \n ');
  const m = re.exec(joined);
  return m ? (m[1] ?? m[0]).trim() : null;
}

/** Parse a numeric value from a formatted UI string (e.g. `Rs. 1,040.50`, `NPR 80`, `250 diamonds`) or backend value. */
export function parseLooseNumber(raw: unknown): number | undefined {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : undefined;
  if (typeof raw !== 'string') return undefined;
  // Normalize Nepali Devanagari digits if present in displayed text.
  const ascii = raw.replace(/[\u0966-\u096f]/g, ch => String(ch.charCodeAt(0) - 0x0966));
  const cleaned = ascii.replace(/,/g, '');
  const m = /-?\d+(?:\.\d+)?/.exec(cleaned);
  if (!m) return undefined;
  const n = Number(m[0]);
  return Number.isFinite(n) ? n : undefined;
}

/** Compare an extracted UI display value against a backend API value using the rule's comparator. */
export function compareReconciledValues(
  uiRaw: string | null,
  apiVal: unknown,
  comparator: UiApiReconcileRule['comparator'],
  tolerance = 0.01,
): {pass: boolean; reason: string} {
  if (uiRaw === null || uiRaw.trim() === '') {
    return {pass: false, reason: 'UI regex did not match any visible label on screen'};
  }
  if (comparator === 'non-empty') {
    const ok = uiRaw.trim().length > 0 && apiVal !== null && apiVal !== undefined && String(apiVal).trim().length > 0;
    return {pass: ok, reason: ok ? 'Both UI and API values are non-empty' : `UI="${uiRaw}" vs API="${String(apiVal ?? '')}"`};
  }
  if (comparator === 'exact') {
    const ok = uiRaw.trim().toLowerCase() === String(apiVal ?? '').trim().toLowerCase();
    return {pass: ok, reason: ok ? 'Exact match' : `UI="${uiRaw}" !== API="${String(apiVal ?? '')}"`};
  }
  if (comparator === 'contains') {
    const ok = uiRaw.toLowerCase().includes(String(apiVal ?? '').toLowerCase())
      || String(apiVal ?? '').toLowerCase().includes(uiRaw.toLowerCase());
    return {pass: ok, reason: ok ? 'Substring match' : `UI="${uiRaw}" does not match API="${String(apiVal ?? '')}"`};
  }
  // numeric-eq
  const uiNum = parseLooseNumber(uiRaw);
  const apiNum = parseLooseNumber(apiVal);
  if (uiNum === undefined || apiNum === undefined) {
    return {pass: false, reason: `Non-numeric comparison: UI="${uiRaw}" vs API="${String(apiVal ?? '')}"`};
  }
  const diff = Math.abs(uiNum - apiNum);
  const ok = diff <= tolerance;
  return {
    pass: ok,
    reason: ok
      ? `Numeric match (${uiNum} ≈ ${apiNum})`
      : `Numeric mismatch: UI displayed ${uiNum} ("${uiRaw}"), backend returned ${apiNum} (diff ${diff.toFixed(2)} > ${tolerance})`,
  };
}

/** Check whether a list of expected labels survived a persistence check (case-insensitive substring match). */
export function evaluatePersistedLabels(afterLabels: string[], expectedLabels: string[]): {pass: boolean; missingLabels: string[]} {
  const haystack = afterLabels.map(l => l.toLowerCase());
  const missingLabels = expectedLabels.filter(exp => !haystack.some(h => h.includes(exp.toLowerCase())));
  return {pass: missingLabels.length === 0, missingLabels};
}

/** Record a minimal, secret-free parent -> child route entry recipe for parameterized/deep routes. */
export function recordEntryRecipe(
  recipes: EntryRecipe[],
  fromRoute: string,
  toRoute: string,
  action: ExploreStepAction,
): void {
  const from = normalizeRoute(fromRoute);
  const to = normalizeRoute(toRoute);
  if (from === to || from === '/unknown' || to === '/unknown') return;
  const label = 'label' in action ? action.label : action.kind;
  if (!label || label === '[REDACTED]') return;
  const key = `${from}|${to}|${action.kind}|${label.toLowerCase()}`;
  if (recipes.some(r => `${r.fromRoute}|${r.toRoute}|${r.actionKind}|${r.label.toLowerCase()}` === key)) return;
  recipes.push({fromRoute: from, toRoute: to, actionKind: action.kind, label: label.slice(0, 80)});
}

type MissionSnapshot = WalkerSnapshot & {rawLabels: string[]};

/**
 * M6 Phase 6B: Execute goal-driven missions with entry-recipe recording and 3-way check-and-balance oracles
 * (UI step progress <-> Backend API state reconciliation <-> Cold-relaunch / pull-to-refresh persistence).
 */
export async function runMobileMissions(opts: {
  missions: MobileMission[];
  job: any;
  apiTarget?: any;
  pkg: string;
  deviceProfile: string;
  screen: {width: number; height: number};
  dir: string;
  deadline: number;
  broker: DeviceBroker;
  graph: ScreenGraph;
  trace: ExploreStepRecord[];
  visitedRoutes: Map<string, VisitedRouteSnapshot>;
  decisionCards: DecisionCardCollector;
  aiPlanner?: MobileAiPlanner;
  creds: {email?: string; password?: string; phone?: string};
  sampleInputs: string[];
  seedLinks: string[];
  triedLinks: Set<string>;
  observe: () => Promise<MissionSnapshot>;
  performAction: (
    action: ExploreStepAction,
    source: ExploreStepRecord['source'],
    reason: string,
    before: MissionSnapshot,
  ) => Promise<{after: MissionSnapshot; changed: boolean; defects: string[]; stop?: boolean}>;
  ensureBridge: (timeoutMs?: number) => Promise<FlutterBridge | undefined>;
  launchAndWait: (forceRestart?: boolean) => Promise<void>;
  maybeSnap: (label: string, force?: boolean, meta?: {route?: string; stateId?: string; imeShown?: boolean}) => Promise<string | undefined>;
  signal?: AbortSignal;
}): Promise<{outcomes: MissionOutcome[]; assertions: Assertion[]; entryRecipes: EntryRecipe[]}> {
  const outcomes: MissionOutcome[] = [];
  const assertions: Assertion[] = [];
  const allRecipes: EntryRecipe[] = [];
  if (!opts.missions.length) return {outcomes, assertions, entryRecipes: allRecipes};

  const rolesNeeded = [
    ...new Set([
      ...opts.missions.map(m => m.role),
      ...opts.missions.flatMap(m => m.reconcileChecks.map(r => r.role)),
    ]),
  ];
  const {found: accounts} = rolesNeeded.length
    ? await resolveAccounts(opts.job, rolesNeeded)
    : {found: {} as Record<string, Record<string, string>>};
  const client = opts.job.environment?.config?.origin
    ? new TargetClient(opts.job.environment.config.origin, opts.job, {signal: opts.signal})
    : undefined;
  const authCache = new Map<string, {token?: string; headers?: Record<string, string>}>();

  const authFor = async (role: string) => {
    if (authCache.has(role)) return authCache.get(role);
    if (!client || !opts.apiTarget?.auth || !accounts[role]) return undefined;
    try {
      const tokenObj = await signIn(client, opts.apiTarget.auth, accounts[role], role);
      authCache.set(role, tokenObj);
      return tokenObj;
    } catch {
      return undefined;
    }
  };

  for (const mission of opts.missions) {
    if (opts.signal?.aborted || Date.now() >= opts.deadline) break;

    const missionRecipes: EntryRecipe[] = [];
    const missionStartSteps = opts.trace.length;
    let cur = await opts.observe();

    // Optional entryRoute hint jump via FlutterBridge so deep missions start reliably near their target domain.
    if (mission.entryRoute && !routePatternMatches(mission.entryRoute, cur.route)) {
      const b = await opts.ensureBridge(5000);
      if (b) {
        await b.navigate(mission.entryRoute, 'go').catch(() => undefined);
        await delay(900, undefined, {signal: opts.signal}).catch(() => undefined);
        cur = await opts.observe();
      }
    }

    const matchesTarget = (snap: MissionSnapshot): boolean => {
      // Never declare a mission complete on `/unknown` when a target/entry route was expected.
      if (snap.route === '/unknown' && (mission.successRoutePattern || mission.entryRoute)) return false;
      const routeOk = mission.successRoutePattern
        ? routePatternMatches(mission.successRoutePattern, snap.route)
        : true;
      const labelsLower = snap.rawLabels.map(l => l.toLowerCase());
      const labelOk = mission.successLabelsAny.length > 0
        ? mission.successLabelsAny.some(want => labelsLower.some(l => l.includes(want.toLowerCase())))
        : true;
      if (!mission.successRoutePattern && !mission.successLabelsAny.length) return false;
      return routeOk && labelOk;
    };

    let reachedTarget = matchesTarget(cur);
    let stepsExecuted = 0;

    while (!reachedTarget && stepsExecuted < mission.maxSteps && !opts.signal?.aborted && Date.now() < opts.deadline) {
      let chosen: {action: ExploreStepAction; reason: string; source: ExploreStepRecord['source']} | undefined;

      if (opts.aiPlanner) {
        const node = opts.graph.states.get(cur.stateId);
        let somImageDataUrl: string | undefined;
        if (shouldUseSetOfMark(stepsExecuted > 0 && stepsExecuted % 3 === 0 ? 'stall-recovery' : 'mission', cur.actions)) {
          const refName = node?.screenshotRef ?? await opts.maybeSnap(`mission-som-${mission.id}`, false, {route: cur.route, stateId: cur.stateId, imeShown: cur.imeShown});
          if (refName) {
            somImageDataUrl = await buildSetOfMarkImage({
              screenshotPath: `${opts.dir}/${refName}`,
              actions: cur.actions,
              screen: opts.screen,
              dir: opts.dir,
              signal: opts.signal,
            });
          }
        }
        const plan = await opts.aiPlanner.choose({
          route: cur.route,
          stateId: cur.stateId,
          imeShown: cur.imeShown,
          trigger: `mission:${mission.id}`,
          goals: [mission.goal],
          sampleInputs: opts.sampleInputs,
          seedLinks: opts.seedLinks,
          actions: cur.actions,
          triedOnState: node?.triedActionKeys ?? new Set(),
          graph: opts.graph,
          recentTrace: opts.trace,
          creds: opts.creds,
          multiStep: false,
          persona: mission.persona,
          somImageDataUrl,
        });
        if (plan.action) {
          chosen = {action: plan.action, reason: `[Mission ${mission.id}] ${plan.reason ?? mission.goal}`, source: 'ai'};
        }
      }

      if (!chosen) {
        // Deterministic mission fallback: prefer controls whose labels share tokens with the mission goal or successLabelsAny.
        const goalTokens = `${mission.goal} ${mission.successLabelsAny.join(' ')}`
          .toLowerCase()
          .split(/[^a-z0-9]+/)
          .filter(t => t.length >= 3);
        const node = opts.graph.states.get(cur.stateId);
        const untried = cur.actions.filter(a => !node?.triedActionKeys.has(a.controlKey));
        const ranked = untried
          .map(a => {
            const hay = `${a.label} ${a.hint}`.toLowerCase();
            const score = goalTokens.reduce((s, tok) => s + (hay.includes(tok) ? 1 : 0), 0);
            return {a, score};
          })
          .sort((x, y) => y.score - x.score);
        if (ranked[0] && ranked[0].score > 0) {
          const best = ranked[0].a;
          chosen = {
            action: best.kind === 'textField'
              ? {kind: 'type', actionId: best.id, label: best.label, center: best.center, text: opts.sampleInputs[0] ?? 'TA M1', selector: best.selector}
              : {kind: 'tap', actionId: best.id, label: best.label, center: best.center, selector: best.selector},
            reason: `[Mission ${mission.id}] Goal keyword match on "${best.label}"`,
            source: 'rule',
          };
        } else {
          const rulePick = opts.graph.pickRuleAction({
            stateId: cur.stateId,
            route: cur.route,
            actions: cur.actions,
            screenHeight: opts.screen.height,
            imeShown: cur.imeShown,
            step: opts.trace.length,
            creds: opts.creds,
            sampleInputs: opts.sampleInputs,
            seedLinks: opts.seedLinks,
            triedLinks: opts.triedLinks,
          });
          chosen = {action: rulePick.action, reason: `[Mission ${mission.id}] ${rulePick.reason}`, source: 'rule'};
        }
      }

      const prevRoute = cur.route;
      const res = await opts.performAction(chosen.action, chosen.source, chosen.reason, cur);
      stepsExecuted++;
      if (res.after.route !== prevRoute) {
        recordEntryRecipe(missionRecipes, prevRoute, res.after.route, chosen.action);
        recordEntryRecipe(allRecipes, prevRoute, res.after.route, chosen.action);
      }
      cur = res.after;
      reachedTarget = matchesTarget(cur);
      if (res.stop) break;
    }

    const finalShot = await opts.maybeSnap(`mission-${mission.id}`, true, {
      route: cur.route,
      stateId: cur.stateId,
      imeShown: cur.imeShown,
    });

    // Check 1: Incomplete mission telemetry / Owner Decision Card (never a false pass).
    if (!reachedTarget && (mission.successRoutePattern || mission.successLabelsAny.length > 0)) {
      opts.decisionCards.add({
        title: `Mission "${mission.name}" did not reach its expected screen within ${mission.maxSteps} steps`,
        screen: {route: cur.route, stateId: cur.stateId},
        summary: `Goal: ${mission.goal}. Ended on ${cur.route} after ${stepsExecuted} step(s). Check whether navigation, fixtures, or a UI blocker prevented completion.`,
        minimalSteps: humanStepsFromTrace(opts.trace.slice(missionStartSteps)),
        screenshotRef: finalShot,
        brdCitation: mission.brdCitation ?? 'End-to-end user flow reachability',
        choices: [
          {id: 'file-bug', label: 'Investigate as a broken user flow', effect: 'file-bug'},
          {id: 'accept-rule', label: 'Flow requires different preconditions (update mission)', effect: 'accept-rule'},
          {id: 'defer', label: 'Defer flow review', effect: 'defer'},
        ],
      });
    }

    // Check 2: 3-Way UI <-> Backend API Reconciliation Oracle.
    const reconcileResults: ReconcileOutcome[] = [];
    let anyReconcileFailed = false;
    for (const rule of mission.reconcileChecks) {
      if (!client) {
        reconcileResults.push({ruleId: rule.id, title: rule.title, status: 'blocked', apiPath: rule.apiPath, reason: 'No target HTTP origin available'});
        continue;
      }
      const uiSnap = rule.uiRoutePattern
        ? (routePatternMatches(rule.uiRoutePattern, cur.route)
          ? {route: cur.route, labels: cur.rawLabels, screenshotRef: finalShot}
          : [...opts.visitedRoutes.values()].find(v => routePatternMatches(rule.uiRoutePattern!, v.route)))
        : {route: cur.route, labels: cur.rawLabels, screenshotRef: finalShot};
      if (!uiSnap) {
        reconcileResults.push({ruleId: rule.id, title: rule.title, status: 'skipped', apiPath: rule.apiPath, reason: `Target route ${rule.uiRoutePattern} was not visited during mission`});
        continue;
      }
      const auth = await authFor(rule.role);
      if (!auth) {
        reconcileResults.push({ruleId: rule.id, title: rule.title, status: 'blocked', apiPath: rule.apiPath, route: uiSnap.route, reason: `Could not authenticate role ${rule.role}`});
        continue;
      }
      const resp = await client.request('GET', rule.apiPath, {token: auth.token, headers: auth.headers, identity: rule.role, timeoutMs: 15_000}).catch(() => undefined);
      if (!resp || resp.status < 200 || resp.status >= 300) {
        reconcileResults.push({
          ruleId: rule.id,
          title: rule.title,
          status: 'blocked',
          apiPath: rule.apiPath,
          route: uiSnap.route,
          reason: `Backend ${rule.apiPath} returned HTTP ${resp?.status ?? 'ERR'}`,
        });
        continue;
      }
      const apiVal = extractJsonPath(resp.json, rule.apiJsonPath);
      if (apiVal === undefined) {
        reconcileResults.push({
          ruleId: rule.id,
          title: rule.title,
          status: 'blocked',
          apiPath: rule.apiPath,
          route: uiSnap.route,
          reason: `JSON path "${rule.apiJsonPath}" not found in backend response`,
        });
        continue;
      }
      const uiVal = extractUiValue(uiSnap.labels, rule.uiExtractRegex);
      const cmp = compareReconciledValues(uiVal, apiVal, rule.comparator, rule.tolerance);
      reconcileResults.push({
        ruleId: rule.id,
        title: rule.title,
        status: cmp.pass ? 'passed' : 'failed',
        apiPath: rule.apiPath,
        apiValue: apiVal,
        uiValue: uiVal,
        route: uiSnap.route,
        reason: cmp.reason,
      });
      if (!cmp.pass) {
        anyReconcileFailed = true;
        assertions.push({
          probe: {
            surface: 'android',
            location: uiSnap.route,
            deviceProfile: opts.deviceProfile,
            defectClass: 'ui-backend-mismatch',
          },
          status: 'failed',
          severity: rule.severity,
          signature: `reconcile:${mission.id}:${rule.id}`,
          title: `${rule.title}: ${cmp.reason}`.slice(0, 240),
          ...(uiSnap.screenshotRef ? {evidenceRefs: [uiSnap.screenshotRef]} : {}),
        });
      }
    }

    // Check 3: Persistence Check (`pull-to-refresh` or package-scoped `cold-relaunch`).
    let persistenceResult: PersistenceOutcome = {
      mode: mission.persistenceCheck,
      status: 'skipped',
      checkedLabels: mission.expectPersistedLabels,
      missingLabels: [],
    };
    let persistenceFailed = false;
    if (mission.persistenceCheck !== 'none' && reachedTarget && mission.expectPersistedLabels.length > 0 && Date.now() < opts.deadline) {
      const targetRouteBefore = cur.route;
      try {
        if (mission.persistenceCheck === 'pull-to-refresh') {
          const x = Math.round(opts.screen.width / 2);
          // Physical-device safe: start below top 22% so Android notification shade is never pulled down.
          const yStart = Math.round(opts.screen.height * 0.28);
          const yEnd = Math.round(opts.screen.height * 0.72);
          await opts.broker.adb(['shell', 'input', 'swipe', String(x), String(yStart), String(x), String(yEnd), '650']);
          await delay(1400, undefined, {signal: opts.signal});
        } else if (mission.persistenceCheck === 'cold-relaunch') {
          await opts.broker.adb(['shell', 'am', 'force-stop', opts.pkg]);
          await delay(800, undefined, {signal: opts.signal});
          await opts.launchAndWait(true);
          if (targetRouteBefore && targetRouteBefore !== '/unknown') {
            const b = await opts.ensureBridge(6000);
            if (b) {
              await b.navigate(targetRouteBefore, 'go').catch(() => undefined);
              await delay(1200, undefined, {signal: opts.signal});
            }
          }
        }
        const afterPersist = await opts.observe();
        const evalRes = evaluatePersistedLabels(afterPersist.rawLabels, mission.expectPersistedLabels);
        persistenceResult = {
          mode: mission.persistenceCheck,
          status: evalRes.pass ? 'passed' : 'failed',
          checkedLabels: mission.expectPersistedLabels,
          missingLabels: evalRes.missingLabels,
          reason: evalRes.pass
            ? `Persisted labels survived ${mission.persistenceCheck}`
            : `Missing after ${mission.persistenceCheck}: ${evalRes.missingLabels.join(', ')}`,
        };
        if (!evalRes.pass) {
          persistenceFailed = true;
          const persistShot = await opts.maybeSnap(`persist-lost-${mission.id}`, true, {
            route: afterPersist.route,
            stateId: afterPersist.stateId,
            imeShown: afterPersist.imeShown,
          });
          assertions.push({
            probe: {
              surface: 'android',
              location: targetRouteBefore,
              deviceProfile: opts.deviceProfile,
              defectClass: 'ui-persistence-lost',
            },
            status: 'failed',
            severity: 'P1',
            signature: `persistence:${mission.id}:${mission.persistenceCheck}`,
            title: `Mission "${mission.name}" lost expected UI state after ${mission.persistenceCheck} (missing: ${evalRes.missingLabels.join(', ')})`.slice(0, 240),
            ...(persistShot ? {evidenceRefs: [persistShot]} : {}),
          });
        }
      } catch (e: any) {
        persistenceResult = {
          mode: mission.persistenceCheck,
          status: 'blocked',
          checkedLabels: mission.expectPersistedLabels,
          missingLabels: [],
          reason: String(e?.message ?? e).slice(0, 140),
        };
      }
    }

    const allReconcileInconclusive =
      mission.reconcileChecks.length > 0 &&
      reconcileResults.length > 0 &&
      reconcileResults.every(r => r.status === 'blocked' || r.status === 'skipped');

    const status: MissionOutcome['status'] =
      anyReconcileFailed || persistenceFailed
        ? 'failed'
        : allReconcileInconclusive
          ? 'blocked'
          : reachedTarget
            ? 'passed'
            : 'incomplete';

    outcomes.push({
      id: mission.id,
      name: mission.name,
      goal: mission.goal,
      role: mission.role,
      status,
      stepsExecuted,
      reachedTarget,
      finalRoute: cur.route,
      reconcileResults,
      persistenceResult,
      entryRecipes: missionRecipes,
      screenshotRef: finalShot,
    });
  }

  return {outcomes, assertions, entryRecipes: allRecipes};
}
