/**
 * Deterministic, honest step-to-screenshot and step-to-defect alignment for Replay Studio.
 * Shared by Coordinator (GET /api/v1/jobs/:id/replay) and Dashboard (ReplayInspector).
 * Zero external dependencies and zero target-app literals.
 */

export type ReplayShotRef = {
  id: string;
  name: string;
  url: string;
  mime?: string;
  size?: number;
};

export type ShotMatchQuality = 'exact-step' | 'exact-state' | 'route-capture' | 'none';

export type MatchedShot = {
  artifact: ReplayShotRef;
  quality: ShotMatchQuality;
  label: string;
};

export type AlignedDefect = {
  id: string;
  kind: 'step' | 'assertion' | 'exception' | 'silent-api' | 'temporal' | 'ui-health' | 'oracle' | 'ux';
  severity: 'P0' | 'P1' | 'P2' | 'P3';
  title: string;
  detail?: string;
  route?: string;
  incidentId?: string;
  scope: 'step' | 'screen' | 'run';
};

export type ScreenDimensions = {
  width: number;
  height: number;
};

export type TapMarker = {
  kind: string;
  label?: string;
  x: number;
  y: number;
  xPct: number;
  yPct: number;
};

export type AlignedReplayStep = {
  index: number;
  stepNumber: number;
  at?: string;
  source: string;
  fromRoute: string;
  toRoute: string;
  fromState?: string;
  toState?: string;
  routeChanged: boolean;
  changed: boolean;
  action: any;
  plainTitle: string;
  plainSummary: string;
  reason?: string;
  durationMs?: number;
  keyboardShown?: boolean;
  foregroundLost?: boolean;
  inputVia?: string;
  inputAccepted?: boolean;
  apiRequestsDelta?: number;
  cacheHit?: boolean;
  healed?: boolean;
  beforeShot: MatchedShot | null;
  afterShot: MatchedShot | null;
  tapMarker: TapMarker | null;
  defects: AlignedDefect[];
  hasDirectDefect: boolean;
  raw: any;
};

export type ReplayAlignmentResult = {
  steps: AlignedReplayStep[];
  runDefects: AlignedDefect[];
  screen: ScreenDimensions | null;
  stats: {
    totalSteps: number;
    stepsWithBeforeShot: number;
    stepsWithAfterShot: number;
    stepsWithDirectDefects: number;
    stepsWithAnyDefects: number;
    totalUniqueDefects: number;
  };
};

/** Mirrors the worker's route slug convention (notably '/' -> 'root'). */
export function routeToShotSlug(raw?: string | null): string {
  const clean = String(raw ?? '').trim();
  if (!clean || clean === '/') return 'root';
  const stripped = clean
    .replace(/^\/+/, '')
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();
  return stripped || 'root';
}

const SPECIAL_SHOT_RE = /-(?:som|adapt|health|stuck-loader|occlusion|nepali-digits|mission)-/i;

function isSpecialShotName(name: string): boolean {
  return SPECIAL_SHOT_RE.test(name) || /^(?:som|adapt|health|ux)-/i.test(name);
}

/**
 * Extracts the route slug segment from a standard exploration screenshot filename:
 * e.g. `shot-android-411x911dp-sign-in-with-user-id-3.png` -> `sign-in-with-user-id`.
 */
export function extractRouteSlugFromShotName(name: string): string | null {
  const lower = name.toLowerCase();
  if (isSpecialShotName(lower)) return null;
  // Matches shot-<profile>-<route-slug>-<counter>.png or shot-<profile>-<route-slug>.png
  const m = lower.match(/^shot-(?:android-\d+x\d+dp|small-phone-\d+|large-phone-\d+|foldable-\d+|tablet-\d+|desktop-\d+|mobile-\d+|[a-z0-9_]+)-(.+?)(?:-\d+)?\.(?:png|jpe?g|webp)$/);
  return m ? m[1] : null;
}

export function describeActionPlain(action: any): string {
  if (!action) return 'Observed screen';
  if (typeof action === 'string') return action;
  const kind = String(action.kind ?? 'action');
  const label = cleanTargetLabel(action.label || action.selector || action.actionId);
  if (kind === 'tap') return label ? `Tap "${label}"` : action.center ? `Tap screen at (${action.center[0]}, ${action.center[1]})` : 'Tap screen';
  if (kind === 'double-tap') return label ? `Double-tap "${label}"` : 'Double-tap screen';
  if (kind === 'long-press') return label ? `Long-press "${label}"` : 'Long-press screen';
  if (kind === 'type') {
    const field = label || 'text field';
    if (action.isSecret) return `Enter secret into "${field}"`;
    const val = action.redactedText || action.text;
    return val && val !== '[REDACTED]' ? `Type "${String(val).slice(0, 32)}" into "${field}"` : `Enter text into "${field}"`;
  }
  if (kind === 'scroll') return `Scroll ${String(action.direction ?? 'down').toLowerCase()}`;
  if (kind === 'swipe' || kind === 'swipe-left' || kind === 'swipe-right') return `Swipe ${kind.replace('swipe-', '') || action.direction || ''}`.trim();
  if (kind === 'pull-to-refresh') return 'Pull down to refresh';
  if (kind === 'back') return action.count && action.count > 1 ? `Press Back (${action.count}×)` : 'Press Back';
  if (kind === 'hide-keyboard') return 'Dismiss keyboard';
  if (kind === 'ime-submit') return 'Submit via keyboard';
  if (kind === 'open-link' || kind === 'navigate') return `Open ${action.url || action.route || 'link'}`;
  if (kind === 'relaunch') return 'Relaunch app';
  if (kind === 'visit' || kind === 'check') return label ? `Check ${label}` : 'Check page';
  return label ? `${kind}: "${label}"` : kind;
}

function cleanTargetLabel(raw?: unknown): string {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  // Make coordinate-only synthetic labels friendlier for junior QA
  if (/^(?:tap|button|textField)@\(\d+,\d+\)$/.test(s)) {
    const kind = s.startsWith('textField') ? 'unlabeled field' : 'unlabeled button';
    return `${kind} (${s.slice(s.indexOf('@'))})`;
  }
  return s.length > 56 ? s.slice(0, 53) + '…' : s;
}

export function describeStepOutcome(step: {
  action: any;
  fromRoute: string;
  toRoute: string;
  changed: boolean;
  foregroundLost?: boolean;
}): string {
  const act = describeActionPlain(step.action);
  if (step.foregroundLost) return `${act} on ${step.fromRoute} — app left the foreground.`;
  if (step.fromRoute && step.toRoute && step.fromRoute !== step.toRoute) {
    return `${act} on ${step.fromRoute} → navigated to ${step.toRoute}.`;
  }
  if (step.changed) return `${act} on ${step.fromRoute || '/'} — screen updated.`;
  return `${act} on ${step.fromRoute || '/'} — no visible change.`;
}

/**
 * Projects a device-space tap coordinate [cx, cy] onto a rendered screenshot percentage [xPct, yPct],
 * automatically compensating for physical-device top status-bar crops when the saved PNG height is
 * slightly shorter than the reported full display height.
 */
export function projectTapToImagePercent(
  center: [number, number] | number[],
  screen: ScreenDimensions,
  imgNaturalWidth?: number,
  imgNaturalHeight?: number,
): {xPct: number; yPct: number; clipped: boolean} {
  const cx = Number(center[0]);
  const cy = Number(center[1]);
  const sw = Math.max(1, Number(screen.width));
  const sh = Math.max(1, Number(screen.height));

  let cropTop = 0;
  let effectiveHeight = sh;
  if (
    imgNaturalWidth &&
    imgNaturalHeight &&
    imgNaturalWidth > 0 &&
    imgNaturalHeight > 0 &&
    Math.abs(imgNaturalWidth - sw) <= 4 &&
    imgNaturalHeight < sh
  ) {
    const diff = sh - imgNaturalHeight;
    if (diff > 0 && diff <= sh * 0.18) {
      cropTop = diff;
      effectiveHeight = imgNaturalHeight;
    }
  }

  const rawX = (cx / sw) * 100;
  const rawY = ((cy - cropTop) / effectiveHeight) * 100;
  const clipped = rawX < 0 || rawX > 100 || rawY < 0 || rawY > 100;
  return {
    xPct: Math.min(99, Math.max(1, Number(rawX.toFixed(2)))),
    yPct: Math.min(99, Math.max(1, Number(rawY.toFixed(2)))),
    clipped,
  };
}

function normalizeSeverity(raw?: unknown): 'P0' | 'P1' | 'P2' | 'P3' {
  const s = String(raw ?? '').toUpperCase();
  if (s === 'P0' || s === 'CRITICAL') return 'P0';
  if (s === 'P1' || s === 'HIGH') return 'P1';
  if (s === 'P3' || s === 'LOW') return 'P3';
  return 'P2';
}

function normalizeRoute(raw?: unknown): string {
  const s = String(raw ?? '').trim();
  if (!s) return '/';
  return s.startsWith('/') ? s : '/' + s;
}

/**
 * Deterministically aligns trace steps with their true Before & After screenshots and defects.
 * Never fabricates a screenshot using proportional array indexing.
 */
export function alignReplaySteps(input: {
  trace?: any[] | null;
  screenshots?: ReplayShotRef[] | null;
  artifacts?: any[] | null;
  exploreReport?: any;
  assertions?: any[] | null;
  temporalInvariants?: any;
}): ReplayAlignmentResult {
  const rawTrace = Array.isArray(input.trace) ? input.trace : [];
  const report = input.exploreReport ?? null;

  // Build normalized image inventory (screenshots + image artifacts, deduped by id)
  const images: ReplayShotRef[] = [];
  const seenIds = new Set<string>();
  const byId = new Map<string, ReplayShotRef>();
  const byName = new Map<string, ReplayShotRef>();

  const register = (s: any) => {
    if (!s?.id || seenIds.has(s.id)) return;
    const name = String(s.name ?? s.id);
    const isImage = s.mime?.startsWith('image/') || /\.(png|jpe?g|webp)$/i.test(name);
    if (!isImage) return;
    if (s.status && s.status !== 'available') return;
    seenIds.add(s.id);
    const ref: ReplayShotRef = {
      id: s.id,
      name,
      url: s.url || `/api/v1/artifacts/${s.id}`,
      mime: s.mime,
      size: typeof s.size === 'number' ? s.size : undefined,
    };
    images.push(ref);
    byId.set(ref.id, ref);
    byName.set(ref.name, ref);
  };

  for (const s of Array.isArray(input.screenshots) ? input.screenshots : []) register(s);
  for (const a of Array.isArray(input.artifacts) ? input.artifacts : []) register(a);

  // Map exact stateId -> shot AND primary route -> shot from exploreReport.graph.nodes & capturedScreens
  const stateToShot = new Map<string, ReplayShotRef>();
  const routeToShot = new Map<string, ReplayShotRef>();

  const graphNodes: any[] = Array.isArray(report?.graph?.nodes)
    ? report.graph.nodes
    : Array.isArray(report?.nodes)
      ? report.nodes
      : [];

  for (const n of graphNodes) {
    if (!n?.screenshotRef) continue;
    const hit = byName.get(String(n.screenshotRef));
    if (!hit) continue;
    if (n.stateId && !stateToShot.has(String(n.stateId))) {
      stateToShot.set(String(n.stateId), hit);
    }
    if (n.route && !routeToShot.has(normalizeRoute(n.route))) {
      routeToShot.set(normalizeRoute(n.route), hit);
    }
  }

  // Supplement routeToShot from capturedScreens (prefer primary non-adaptability shots first)
  const capturedScreens: any[] = Array.isArray(report?.capturedScreens) ? report.capturedScreens : [];
  for (const cs of capturedScreens) {
    if (!cs?.name || !cs?.route) continue;
    const hit = byName.get(String(cs.name));
    if (!hit) continue;
    const r = normalizeRoute(cs.route);
    if (!routeToShot.has(r) && !isSpecialShotName(hit.name)) {
      routeToShot.set(r, hit);
    }
  }

  // Supplement routeToShot from standard filename slug matching (strictly excluding som-/adapt-/health-)
  const primarySlugMap = new Map<string, ReplayShotRef>();
  for (const img of images) {
    if (isSpecialShotName(img.name)) continue;
    const extracted = extractRouteSlugFromShotName(img.name);
    if (extracted && !primarySlugMap.has(extracted)) {
      primarySlugMap.set(extracted, img);
    }
  }

  const resolveShot = (opts: {
    explicitId?: string;
    explicitRef?: string;
    stateId?: string;
    route?: string;
  }): MatchedShot | null => {
    if (opts.explicitId && byId.has(opts.explicitId)) {
      return {artifact: byId.get(opts.explicitId)!, quality: 'exact-step', label: 'Exact step capture'};
    }
    if (opts.explicitRef && byName.has(opts.explicitRef)) {
      return {artifact: byName.get(opts.explicitRef)!, quality: 'exact-step', label: 'Exact step capture'};
    }
    if (opts.stateId && stateToShot.has(opts.stateId)) {
      return {artifact: stateToShot.get(opts.stateId)!, quality: 'exact-state', label: 'Exact screen state'};
    }
    if (opts.route) {
      const norm = normalizeRoute(opts.route);
      if (routeToShot.has(norm)) {
        return {artifact: routeToShot.get(norm)!, quality: 'route-capture', label: `Screen capture (${norm})`};
      }
      const slug = routeToShotSlug(norm);
      if (primarySlugMap.has(slug)) {
        return {artifact: primarySlugMap.get(slug)!, quality: 'route-capture', label: `Screen capture (${norm})`};
      }
      // Last strict check: web matrix naming `shot-<viewport>-<slug>.png`
      const suffixHit = images.find(img => {
        if (isSpecialShotName(img.name)) return false;
        const lower = img.name.toLowerCase();
        return lower.endsWith(`-${slug}.png`) || lower.endsWith(`-${slug}.jpg`) || lower.endsWith(`-${slug}.jpeg`);
      });
      if (suffixHit) {
        return {artifact: suffixHit, quality: 'route-capture', label: `Screen capture (${norm})`};
      }
    }
    return null;
  };

  // Screen dimensions for tap pin projection
  const screen: ScreenDimensions | null =
    report?.screen?.width > 0 && report?.screen?.height > 0
      ? {width: Number(report.screen.width), height: Number(report.screen.height)}
      : null;

  // Gather all run-level & route-level defects so steps and defects align honestly
  const routeDefects = new Map<string, AlignedDefect[]>();
  const stepIndexedDefects = new Map<number, AlignedDefect[]>();
  const runDefects: AlignedDefect[] = [];
  const seenDefectKeys = new Set<string>();

  const addRouteDefect = (route: string, d: AlignedDefect) => {
    const r = normalizeRoute(route);
    const key = `route:${r}:${d.kind}:${d.title}`;
    if (seenDefectKeys.has(key)) return;
    seenDefectKeys.add(key);
    const list = routeDefects.get(r) ?? [];
    list.push(d);
    routeDefects.set(r, list);
  };

  const addStepDefect = (stepIdx: number, d: AlignedDefect) => {
    const key = `step:${stepIdx}:${d.kind}:${d.title}`;
    if (seenDefectKeys.has(key)) return;
    seenDefectKeys.add(key);
    const list = stepIndexedDefects.get(stepIdx) ?? [];
    list.push(d);
    stepIndexedDefects.set(stepIdx, list);
  };

  const addRunDefect = (d: AlignedDefect) => {
    const key = `run:${d.kind}:${d.title}`;
    if (seenDefectKeys.has(key)) return;
    seenDefectKeys.add(key);
    runDefects.push(d);
  };

  // 1. Temporal invariant violations (have exact violatingStepIndex!)
  const temporalViolations: any[] = Array.isArray(input.temporalInvariants?.violations)
    ? input.temporalInvariants.violations
    : Array.isArray(report?.temporalInvariants?.violations)
      ? report.temporalInvariants.violations
      : [];
  for (const v of temporalViolations) {
    const d: AlignedDefect = {
      id: `temporal:${v.propertyId}:${v.violatingStepIndex ?? 0}`,
      kind: 'temporal',
      severity: normalizeSeverity(v.severity ?? 'P1'),
      title: `Invariant failed: ${v.propertyId}`,
      detail: v.evidence || v.formula,
      route: v.route,
      scope: 'step',
    };
    if (typeof v.violatingStepIndex === 'number' && v.violatingStepIndex >= 0 && v.violatingStepIndex < rawTrace.length) {
      addStepDefect(v.violatingStepIndex, d);
    } else if (v.route) {
      addRouteDefect(v.route, {...d, scope: 'screen'});
    } else {
      addRunDefect({...d, scope: 'run'});
    }
  }

  // 2. Silent API failures
  const silentApi: any[] = Array.isArray(report?.silentApiFailures) ? report.silentApiFailures : [];
  for (const sf of silentApi) {
    const d: AlignedDefect = {
      id: `silent-api:${sf.method ?? 'GET'}:${sf.path ?? sf.route}`,
      kind: 'silent-api',
      severity: Number(sf.status) >= 500 ? 'P1' : 'P2',
      title: `Silent HTTP ${sf.status ?? 'error'} after tapping "${sf.actionLabel || 'control'}"`,
      detail: `${sf.method ?? 'GET'} ${sf.path ?? ''} returned ${sf.status ?? 'error'} with no user-facing error message`,
      route: sf.route,
      scope: typeof sf.stepIndex === 'number' ? 'step' : 'screen',
    };
    if (typeof sf.stepIndex === 'number' && sf.stepIndex >= 0 && sf.stepIndex < rawTrace.length) {
      addStepDefect(sf.stepIndex, d);
    } else if (sf.route) {
      addRouteDefect(sf.route, d);
    } else {
      addRunDefect({...d, scope: 'run'});
    }
  }

  // 3. Attributed Flutter/runtime exceptions
  const exceptions: any[] = Array.isArray(report?.attributedExceptions) ? report.attributedExceptions : [];
  for (let i = 0; i < exceptions.length; i++) {
    const ex = exceptions[i];
    const title = ex.rootCause ? String(ex.rootCause).slice(0, 140) : `Runtime error (${ex.defectClass ?? 'exception'})`;
    const d: AlignedDefect = {
      id: `exception:${i}:${ex.route ?? ''}`,
      kind: 'exception',
      severity: 'P1',
      title: `App error on ${ex.route || 'screen'}`,
      detail: title,
      route: ex.route,
      scope: 'screen',
    };
    if (ex.route) addRouteDefect(ex.route, d);
    else addRunDefect({...d, scope: 'run'});
  }

  // 4. Failed job assertions (with clickable incidentId!)
  const assertions: any[] = Array.isArray(input.assertions) ? input.assertions : [];
  for (let i = 0; i < assertions.length; i++) {
    const a = assertions[i];
    if (a?.status !== 'failed') continue;
    const probe = a.details?.probe ?? {};
    const loc = String(probe.location ?? '');
    const defectClass = String(probe.defectClass ?? 'defect');
    const surface = String(probe.surface ?? '');
    const isRouteLoc = loc.startsWith('/') && !loc.startsWith('/api/') && !/^(GET|POST|PUT|PATCH|DELETE)\s/.test(loc);
    const d: AlignedDefect = {
      id: `assertion:${a.fingerprint ?? i}`,
      kind: 'assertion',
      severity: defectClass.includes('crash') || defectClass.includes('exception') || defectClass.includes('vat') ? 'P1' : 'P2',
      title: `${defectClass.replace(/-/g, ' ')}${loc ? ` on ${loc}` : ''}`,
      detail: probe.deviceProfile ? `${surface || 'app'} · ${probe.deviceProfile}` : surface || undefined,
      route: isRouteLoc ? loc : undefined,
      incidentId: a.details?.incidentId,
      scope: isRouteLoc ? 'screen' : 'run',
    };
    if (isRouteLoc) addRouteDefect(loc, d);
    else addRunDefect(d);
  }

  // 5. Failed backend/BRD oracles from exploreReport.oracles
  const oracles: any[] = Array.isArray(report?.oracles) ? report.oracles : [];
  for (const o of oracles) {
    if (o?.status !== 'failed') continue;
    addRunDefect({
      id: `oracle:${o.id ?? o.summary}`,
      kind: 'oracle',
      severity: 'P1',
      title: `${o.id ? `${o.id}: ` : ''}${o.summary || 'Business rule check failed'}`,
      detail: o.kind,
      scope: 'run',
    });
  }

  // Track which routes appear in trace so unvisited-route defects still appear in runDefects
  const visitedInTrace = new Set<string>();
  for (const s of rawTrace) {
    if (s?.fromRoute) visitedInTrace.add(normalizeRoute(s.fromRoute));
    if (s?.toRoute) visitedInTrace.add(normalizeRoute(s.toRoute));
  }
  for (const [route, defs] of routeDefects.entries()) {
    if (!visitedInTrace.has(route)) {
      for (const d of defs) addRunDefect({...d, scope: 'run'});
    }
  }

  // Build aligned steps
  let stepsWithBeforeShot = 0;
  let stepsWithAfterShot = 0;
  let stepsWithDirectDefects = 0;
  let stepsWithAnyDefects = 0;
  const uniqueDefectIds = new Set<string>(runDefects.map(d => d.id));

  const steps: AlignedReplayStep[] = rawTrace.map((s: any, idx: number) => {
    const fromRoute = normalizeRoute(s?.fromRoute ?? s?.route ?? '/');
    const toRoute = normalizeRoute(s?.toRoute ?? s?.fromRoute ?? s?.route ?? '/');
    const routeChanged = fromRoute !== toRoute;

    const beforeShot = resolveShot({
      explicitId: s?.beforeScreenshotId,
      explicitRef: s?.beforeScreenshotRef,
      stateId: s?.fromState,
      route: fromRoute,
    });
    const afterShot = resolveShot({
      explicitId: s?.screenshotId ?? s?.afterScreenshotId,
      explicitRef: s?.screenshotRef ?? s?.afterScreenshotRef,
      stateId: s?.toState,
      route: toRoute,
    });

    if (beforeShot) stepsWithBeforeShot++;
    if (afterShot) stepsWithAfterShot++;

    // Tap marker applies to the BEFORE screen where the user tapped/typed!
    let tapMarker: TapMarker | null = null;
    const center = s?.action?.center;
    if (Array.isArray(center) && center.length >= 2 && Number.isFinite(Number(center[0])) && Number.isFinite(Number(center[1]))) {
      const dims = screen ?? {width: 1080, height: 2400};
      const proj = projectTapToImagePercent(center, dims);
      tapMarker = {
        kind: String(s?.action?.kind ?? 'tap'),
        label: cleanTargetLabel(s?.action?.label || s?.action?.selector) || undefined,
        x: Number(center[0]),
        y: Number(center[1]),
        xPct: proj.xPct,
        yPct: proj.yPct,
      };
    }

    // Combine direct step defects + indexed temporal/silent-api defects + destination route defects
    const defects: AlignedDefect[] = [];
    const localSeen = new Set<string>();
    const pushDef = (d: AlignedDefect) => {
      if (localSeen.has(d.id)) return;
      localSeen.add(d.id);
      defects.push(d);
      uniqueDefectIds.add(d.id);
    };

    if (Array.isArray(s?.defects)) {
      for (let di = 0; di < s.defects.length; di++) {
        const rawDef = s.defects[di];
        const title = typeof rawDef === 'string' ? rawDef : String(rawDef?.title ?? rawDef?.message ?? JSON.stringify(rawDef));
        pushDef({
          id: `step-raw:${idx}:${di}:${title}`,
          kind: 'step',
          severity: 'P1',
          title,
          route: toRoute,
          scope: 'step',
        });
      }
    }
    if (s?.foregroundLost) {
      pushDef({
        id: `fg-lost:${idx}`,
        kind: 'step',
        severity: 'P1',
        title: 'App left foreground unexpectedly',
        route: toRoute,
        scope: 'step',
      });
    }
    for (const d of stepIndexedDefects.get(idx) ?? []) pushDef(d);
    const hasDirectDefect = defects.length > 0;

    // Attach screen-level defects for the resulting screen (and fromRoute on step 0)
    for (const d of routeDefects.get(toRoute) ?? []) pushDef(d);
    if (idx === 0 && fromRoute !== toRoute) {
      for (const d of routeDefects.get(fromRoute) ?? []) pushDef(d);
    }

    if (hasDirectDefect) stepsWithDirectDefects++;
    if (defects.length > 0) stepsWithAnyDefects++;

    const changed = s?.changed !== false;
    return {
      index: idx,
      stepNumber: typeof s?.step === 'number' ? s.step : idx + 1,
      at: s?.at,
      source: String(s?.source ?? 'rule'),
      fromRoute,
      toRoute,
      fromState: s?.fromState,
      toState: s?.toState,
      routeChanged,
      changed,
      action: s?.action ?? null,
      plainTitle: describeActionPlain(s?.action),
      plainSummary: describeStepOutcome({
        action: s?.action,
        fromRoute,
        toRoute,
        changed,
        foregroundLost: Boolean(s?.foregroundLost),
      }),
      reason: s?.reason,
      durationMs: typeof s?.durationMs === 'number' ? s.durationMs : undefined,
      keyboardShown: typeof s?.keyboardShown === 'boolean' ? s.keyboardShown : undefined,
      foregroundLost: Boolean(s?.foregroundLost),
      inputVia: s?.inputVia,
      inputAccepted: typeof s?.inputAccepted === 'boolean' ? s.inputAccepted : undefined,
      apiRequestsDelta: typeof s?.apiRequestsDelta === 'number' ? s.apiRequestsDelta : undefined,
      cacheHit: Boolean(s?.cacheHit),
      healed: Boolean(s?.healed),
      beforeShot,
      afterShot,
      tapMarker,
      defects,
      hasDirectDefect,
      raw: s,
    };
  });

  return {
    steps,
    runDefects,
    screen,
    stats: {
      totalSteps: steps.length,
      stepsWithBeforeShot,
      stepsWithAfterShot,
      stepsWithDirectDefects,
      stepsWithAnyDefects,
      totalUniqueDefects: uniqueDefectIds.size,
    },
  };
}
