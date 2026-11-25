import {resolveFeaturesForRoute, type FeatureMapEntry} from './feature-map.ts';

/**
 * M8 Phase 8C: Deterministic User-Facing Statechart Builder (pure, browser- and Node-safe).
 *
 * Transforms `mobile-explore` `ScreenGraph` summaries and step traces into:
 *  - Route-level or Abstract-State-level state machines annotated with Feature Map labels,
 *    defect/warning badges, screenshot refs, and trace step indices (for click-to-scrub UI).
 *  - Layered SVG coordinates for zero-dependency offline visualization in `ReplayInspector`.
 *  - Sanitized Mermaid `stateDiagram-v2` text for docs, PRs, and handoff reports.
 */

export type StatechartMode = 'route' | 'state';
export type StatechartNodeStatus = 'clean' | 'warning' | 'defect';

export type StatechartNode = {
  id: string;
  label: string;
  route: string;
  featureName?: string;
  featureArea?: string;
  visits: number;
  firstStepIndex: number;
  lastStepIndex: number;
  status: StatechartNodeStatus;
  badges: string[];
  screenshotRef?: string;
  totalActions?: number;
  triedActions?: number;
  x: number;
  y: number;
  layer: number;
};

export type StatechartEdge = {
  id: string;
  from: string;
  to: string;
  label: string;
  kind: string;
  count: number;
  changed: boolean;
  hasDefect: boolean;
  firstStepIndex: number;
  selfLoop: boolean;
};

export type ExploreStatechart = {
  mode: StatechartMode;
  nodes: StatechartNode[];
  edges: StatechartEdge[];
  entryNodeId: string | null;
  stats: {
    totalNodes: number;
    totalEdges: number;
    defectNodes: number;
    warningNodes: number;
    selfLoops: number;
    deadEndNodes: number;
    featuresCovered: string[];
  };
  layout: {
    width: number;
    height: number;
    nodeWidth: number;
    nodeHeight: number;
  };
  mermaid: string;
};

export type StatechartBuildInput = {
  trace?: any[] | null;
  graph?: {
    nodes?: any[];
    transitions?: any[];
    deadControls?: any[];
  } | null;
  uiHealth?: {
    rawErrorFindings?: any[];
    stuckLoaderFindings?: any[];
    clippedTextFindings?: any[];
    brokenImageFindings?: any[];
  } | null;
  silentApiFailures?: any[] | null;
  temporalViolations?: any[] | null;
  featureMap?: FeatureMapEntry[] | null;
  mode?: StatechartMode;
};

function cleanShort(raw: unknown, max = 42): string {
  const s = String(raw ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

function actionLabel(action: any): {label: string; kind: string} {
  if (!action || typeof action !== 'object') return {label: cleanShort(action || 'step', 32), kind: 'step'};
  const kind = String(action.kind ?? 'step');
  if (kind === 'tap' || kind === 'double-tap' || kind === 'long-press') {
    const lbl = cleanShort(action.label || action.actionId || 'control', 26);
    return {label: `${kind} "${lbl}"`, kind};
  }
  if (kind === 'type') {
    const lbl = cleanShort(action.label || action.actionId || 'field', 22);
    return {label: `type "${lbl}"`, kind};
  }
  if (kind === 'scroll' || kind === 'swipe') return {label: `${kind} ${String(action.direction ?? '').toLowerCase()}`.trim(), kind};
  if (kind === 'back') return {label: action.count > 1 ? `back ×${action.count}` : 'back', kind};
  if (kind === 'pull-to-refresh') return {label: 'pull refresh', kind};
  if (kind === 'hide-keyboard') return {label: 'hide kb', kind};
  if (kind === 'ime-submit') return {label: 'ime submit', kind};
  if (kind === 'open-link') return {label: 'open link', kind};
  if (kind === 'relaunch') return {label: 'relaunch', kind};
  return {label: cleanShort(action.label ? `${kind} ${action.label}` : kind, 30), kind};
}

function mermaidSafe(raw: string, max = 44): string {
  return String(raw ?? '')
    .replace(/["`\\{}[\]<>|;:]/g, ' ')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max) || 'state';
}

function stateRoute(stateId: string): string {
  const idx = stateId.indexOf('#');
  return idx > 0 ? stateId.slice(0, idx) : stateId;
}

/** Build an interactive, layered SVG + Mermaid statechart from exploration trace & graph artifacts. */
export function buildExploreStatechart(input: StatechartBuildInput): ExploreStatechart {
  const mode: StatechartMode = input.mode === 'state' ? 'state' : 'route';
  const trace = Array.isArray(input.trace) ? input.trace : [];
  const graphNodes = Array.isArray(input.graph?.nodes) ? input.graph!.nodes! : [];
  const graphTransitions = Array.isArray(input.graph?.transitions) ? input.graph!.transitions! : [];
  const deadControls = Array.isArray(input.graph?.deadControls) ? input.graph!.deadControls! : [];
  const featureMap = Array.isArray(input.featureMap) ? input.featureMap : [];

  type MutNode = {
    id: string;
    route: string;
    visits: number;
    firstStepIndex: number;
    lastStepIndex: number;
    defectCount: number;
    badges: Set<string>;
    severityRank: number; // 0 clean, 1 warning, 2 defect
    screenshotRef?: string;
    totalActions?: number;
    triedActions?: number;
  };

  const nodeMap = new Map<string, MutNode>();
  const ensureNode = (id: string, route: string, stepIdx: number): MutNode => {
    const cleanId = String(id || route || '/unknown').slice(0, 180);
    const cleanRoute = String(route || stateRoute(cleanId) || '/unknown').slice(0, 180);
    let n = nodeMap.get(cleanId);
    if (!n) {
      n = {
        id: cleanId,
        route: cleanRoute,
        visits: 0,
        firstStepIndex: stepIdx,
        lastStepIndex: stepIdx,
        defectCount: 0,
        badges: new Set<string>(),
        severityRank: 0,
      };
      nodeMap.set(cleanId, n);
    }
    if (stepIdx >= 0) {
      if (n.firstStepIndex < 0 || stepIdx < n.firstStepIndex) n.firstStepIndex = stepIdx;
      if (stepIdx > n.lastStepIndex) n.lastStepIndex = stepIdx;
    }
    return n;
  };

  const markStatus = (n: MutNode, level: 1 | 2, badge: string) => {
    if (level > n.severityRank) n.severityRank = level;
    n.badges.add(badge);
  };

  // Seed from graph nodes (carries screenshotRef + action exploration ratios even if trace is shorter).
  for (const gn of graphNodes) {
    const route = String(gn?.route || stateRoute(String(gn?.stateId ?? '/unknown')));
    const id = mode === 'route' ? route : String(gn?.stateId || route);
    const n = ensureNode(id, route, -1);
    n.visits = Math.max(n.visits, Number(gn?.visits ?? 1));
    if (gn?.screenshotRef && !n.screenshotRef) n.screenshotRef = String(gn.screenshotRef);
    if (typeof gn?.totalActions === 'number') n.totalActions = Math.max(n.totalActions ?? 0, gn.totalActions);
    if (typeof gn?.triedActions === 'number') n.triedActions = Math.max(n.triedActions ?? 0, gn.triedActions);
  }

  type MutEdge = {
    from: string;
    to: string;
    label: string;
    kind: string;
    count: number;
    changed: boolean;
    hasDefect: boolean;
    firstStepIndex: number;
  };
  const edgeMap = new Map<string, MutEdge>();
  const addEdge = (from: string, to: string, label: string, kind: string, changed: boolean, hasDefect: boolean, stepIdx: number, countInc = 1) => {
    const key = `${from}\u0000${to}\u0000${label}`;
    const prev = edgeMap.get(key);
    if (prev) {
      prev.count += countInc;
      prev.changed = prev.changed || changed;
      prev.hasDefect = prev.hasDefect || hasDefect;
      if (stepIdx >= 0 && (prev.firstStepIndex < 0 || stepIdx < prev.firstStepIndex)) prev.firstStepIndex = stepIdx;
    } else {
      edgeMap.set(key, {from, to, label, kind, count: countInc, changed, hasDefect, firstStepIndex: stepIdx});
    }
  };

  let entryNodeId: string | null = null;
  for (let i = 0; i < trace.length; i++) {
    const s = trace[i];
    const fromRoute = String(s?.fromRoute || '/unknown');
    const toRoute = String(s?.toRoute || fromRoute);
    const fromId = mode === 'route' ? fromRoute : String(s?.fromState || fromRoute);
    const toId = mode === 'route' ? toRoute : String(s?.toState || toRoute);
    if (!entryNodeId) entryNodeId = fromId;
    const fromNode = ensureNode(fromId, fromRoute, i);
    const toNode = ensureNode(toId, toRoute, i);
    if (i === 0) fromNode.visits = Math.max(1, fromNode.visits);
    toNode.visits++;

    const defs: string[] = Array.isArray(s?.defects) ? s.defects : [];
    if (defs.length > 0) {
      toNode.defectCount += defs.length;
      markStatus(toNode, 2, `${toNode.defectCount} defect(s)`);
    }
    if (s?.foregroundLost) markStatus(toNode, 2, 'foreground lost');
    const act = actionLabel(s?.action);
    addEdge(fromId, toId, act.label, act.kind, s?.changed !== false, defs.length > 0 || Boolean(s?.foregroundLost), i, 1);
  }

  // Fallback to persisted ScreenGraph transitions when trace is absent.
  if (!trace.length && graphTransitions.length) {
    for (const tr of graphTransitions) {
      const fromId = mode === 'route' ? stateRoute(String(tr?.fromState ?? '/unknown')) : String(tr?.fromState ?? '/unknown');
      const toId = mode === 'route' ? stateRoute(String(tr?.toState ?? fromId)) : String(tr?.toState ?? fromId);
      if (!entryNodeId) entryNodeId = fromId;
      ensureNode(fromId, stateRoute(fromId), -1);
      ensureNode(toId, stateRoute(toId), -1);
      const lbl = cleanShort(`${tr?.kind ?? 'step'} ${tr?.label ? `"${tr.label}"` : ''}`, 32);
      addEdge(fromId, toId, lbl, String(tr?.kind ?? 'step'), Boolean(tr?.changed), false, -1, Math.max(1, Number(tr?.count ?? 1)));
    }
  }

  // Annotate nodes with dead controls, uiHealth findings, silent API failures, and temporal invariant violations.
  const matchNodesByRoute = (route: string) => [...nodeMap.values()].filter(n => n.route === route);
  for (const dc of deadControls) {
    for (const n of matchNodesByRoute(String(dc?.route ?? ''))) markStatus(n, 1, 'dead control');
  }
  for (const r of input.uiHealth?.rawErrorFindings ?? []) {
    for (const n of matchNodesByRoute(String(r?.route ?? ''))) markStatus(n, 2, 'raw error');
  }
  for (const r of input.uiHealth?.stuckLoaderFindings ?? []) {
    for (const n of matchNodesByRoute(String(r?.route ?? ''))) markStatus(n, 2, 'stuck loader');
  }
  for (const r of input.uiHealth?.brokenImageFindings ?? []) {
    for (const n of matchNodesByRoute(String(r?.route ?? ''))) markStatus(n, 1, 'broken media');
  }
  for (const r of input.uiHealth?.clippedTextFindings ?? []) {
    for (const n of matchNodesByRoute(String(r?.route ?? ''))) markStatus(n, 1, 'clipped text');
  }
  for (const sf of input.silentApiFailures ?? []) {
    for (const n of matchNodesByRoute(String(sf?.route ?? ''))) markStatus(n, 2, 'silent API error');
  }
  for (const tv of input.temporalViolations ?? []) {
    for (const n of matchNodesByRoute(String(tv?.route ?? ''))) markStatus(n, 2, `invariant: ${tv.propertyId ?? 'violated'}`);
  }

  // Collapse duplicate "N defect(s)" badges to only the latest total count per node.
  for (const n of nodeMap.values()) {
    const cleaned = new Set<string>();
    for (const b of n.badges) if (!/^\d+ defect\(s\)$/.test(b)) cleaned.add(b);
    if (n.defectCount > 0) cleaned.add(`${n.defectCount} defect(s)`);
    n.badges = cleaned;
  }

  const allNodes = [...nodeMap.values()].sort(
    (a, b) => (a.firstStepIndex < 0 ? 1e9 : a.firstStepIndex) - (b.firstStepIndex < 0 ? 1e9 : b.firstStepIndex) || a.id.localeCompare(b.id),
  );
  if (!entryNodeId && allNodes.length) entryNodeId = allNodes[0].id;

  // Assign deterministic BFS layers starting from entryNodeId.
  const outgoing = new Map<string, string[]>();
  for (const e of edgeMap.values()) {
    if (e.from === e.to) continue;
    const arr = outgoing.get(e.from) ?? [];
    if (!arr.includes(e.to)) arr.push(e.to);
    outgoing.set(e.from, arr);
  }
  const layerOf = new Map<string, number>();
  if (entryNodeId && nodeMap.has(entryNodeId)) {
    const queue: string[] = [entryNodeId];
    layerOf.set(entryNodeId, 0);
    while (queue.length) {
      const cur = queue.shift()!;
      const curL = layerOf.get(cur)!;
      for (const nxt of outgoing.get(cur) ?? []) {
        if (!layerOf.has(nxt)) {
          layerOf.set(nxt, curL + 1);
          queue.push(nxt);
        }
      }
    }
  }
  let maxLayer = layerOf.size ? Math.max(...layerOf.values()) : 0;
  for (const n of allNodes) {
    if (!layerOf.has(n.id)) layerOf.set(n.id, maxLayer + (layerOf.size ? 1 : 0));
  }

  // Group into visual rows (wrapping wide layers at maxPerRow = 4 so the SVG stays readable).
  const NODE_W = 196;
  const NODE_H = 74;
  const GAP_X = 44;
  const GAP_Y = 58;
  const PAD = 28;
  const MAX_PER_ROW = 4;

  const byLayer = new Map<number, MutNode[]>();
  for (const n of allNodes) {
    const l = layerOf.get(n.id) ?? 0;
    const list = byLayer.get(l) ?? [];
    list.push(n);
    byLayer.set(l, list);
  }
  const rows: {layer: number; items: MutNode[]}[] = [];
  for (const l of [...byLayer.keys()].sort((a, b) => a - b)) {
    const items = byLayer.get(l)!;
    for (let i = 0; i < items.length; i += MAX_PER_ROW) {
      rows.push({layer: l, items: items.slice(i, i + MAX_PER_ROW)});
    }
  }

  const maxCols = Math.max(1, ...rows.map(r => r.items.length));
  const layoutWidth = Math.max(540, PAD * 2 + maxCols * NODE_W + (maxCols - 1) * GAP_X);
  const layoutHeight = Math.max(200, PAD * 2 + rows.length * NODE_H + Math.max(0, rows.length - 1) * GAP_Y);

  const featuresCovered = new Set<string>();
  const finalNodes: StatechartNode[] = [];
  rows.forEach((row, rIdx) => {
    const rowWidth = row.items.length * NODE_W + (row.items.length - 1) * GAP_X;
    const startX = Math.round((layoutWidth - rowWidth) / 2);
    const y = PAD + rIdx * (NODE_H + GAP_Y);
    row.items.forEach((n, cIdx) => {
      const matchedFeat = resolveFeaturesForRoute(featureMap, n.route)[0];
      if (matchedFeat) featuresCovered.add(matchedFeat.name);
      const label = mode === 'route'
        ? cleanShort(n.route, 28)
        : cleanShort(`${n.route} #${n.id.includes('#') ? n.id.slice(n.id.lastIndexOf('#') + 1, n.id.lastIndexOf('#') + 7) : ''}`.trim(), 28);
      finalNodes.push({
        id: n.id,
        label,
        route: n.route,
        featureName: matchedFeat?.name,
        featureArea: matchedFeat?.area,
        visits: Math.max(1, n.visits),
        firstStepIndex: Math.max(0, n.firstStepIndex),
        lastStepIndex: Math.max(0, n.lastStepIndex),
        status: n.severityRank === 2 ? 'defect' : n.severityRank === 1 ? 'warning' : 'clean',
        badges: [...n.badges].slice(0, 5),
        screenshotRef: n.screenshotRef,
        totalActions: n.totalActions,
        triedActions: n.triedActions,
        x: startX + cIdx * (NODE_W + GAP_X),
        y,
        layer: row.layer,
      });
    });
  });

  const finalEdges: StatechartEdge[] = [...edgeMap.values()]
    .sort((a, b) => a.firstStepIndex - b.firstStepIndex || a.from.localeCompare(b.from) || a.to.localeCompare(b.to))
    .slice(0, 200)
    .map((e, idx) => ({
      id: `e${idx}`,
      from: e.from,
      to: e.to,
      label: e.label,
      kind: e.kind,
      count: e.count,
      changed: e.changed,
      hasDefect: e.hasDefect,
      firstStepIndex: Math.max(0, e.firstStepIndex),
      selfLoop: e.from === e.to,
    }));

  // Build sanitized Mermaid stateDiagram-v2 export.
  const idToAlias = new Map<string, string>();
  finalNodes.forEach((n, idx) => idToAlias.set(n.id, `S${idx}`));
  const mLines: string[] = ['stateDiagram-v2'];
  if (entryNodeId && idToAlias.has(entryNodeId)) {
    mLines.push(`  [*] --> ${idToAlias.get(entryNodeId)}`);
  }
  for (const n of finalNodes) {
    const alias = idToAlias.get(n.id)!;
    const tag = n.status === 'defect' ? ' [DEFECT]' : n.status === 'warning' ? ' [WARN]' : '';
    const feat = n.featureName ? ` (${mermaidSafe(n.featureName, 24)})` : '';
    mLines.push(`  state "${mermaidSafe(n.label, 34)}${feat}${tag}" as ${alias}`);
  }
  for (const e of finalEdges.slice(0, 120)) {
    const fromA = idToAlias.get(e.from);
    const toA = idToAlias.get(e.to);
    if (!fromA || !toA) continue;
    const suffix = e.count > 1 ? ` x${e.count}` : '';
    mLines.push(`  ${fromA} --> ${toA} : ${mermaidSafe(e.label, 32)}${suffix}`);
  }

  const outNonSelf = new Set(finalEdges.filter(e => !e.selfLoop).map(e => e.from));
  const deadEndNodes = finalNodes.filter(n => !outNonSelf.has(n.id)).length;

  return {
    mode,
    nodes: finalNodes,
    edges: finalEdges,
    entryNodeId,
    stats: {
      totalNodes: finalNodes.length,
      totalEdges: finalEdges.length,
      defectNodes: finalNodes.filter(n => n.status === 'defect').length,
      warningNodes: finalNodes.filter(n => n.status === 'warning').length,
      selfLoops: finalEdges.filter(e => e.selfLoop).length,
      deadEndNodes,
      featuresCovered: [...featuresCovered].sort(),
    },
    layout: {width: layoutWidth, height: layoutHeight, nodeWidth: NODE_W, nodeHeight: NODE_H},
    mermaid: mLines.join('\n') + '\n',
  };
}
