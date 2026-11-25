import React, {useMemo, useState} from 'react';
import {buildExploreStatechart, type ExploreStatechart, type StatechartEdge, type StatechartMode, type StatechartNode} from '../../../../packages/contracts/src/statechart.ts';

/**
 * M8 Phase 8C: Interactive zero-dependency SVG Statechart view for ReplayInspector.
 *
 * Lets engineers and non-technical reviewers inspect the discovered user-facing state machine
 * alongside captured screenshots: click any state node or transition to jump the scrubber
 * directly to that step, switch between Route Flow and Abstract States, or copy/export Mermaid.
 */

const STATUS_STYLE: Record<StatechartNode['status'], {fill: string; stroke: string; text: string; pillBg: string}> = {
  clean: {fill: '#f1faf4', stroke: '#2b8a3e', text: '#144422', pillBg: '#d6f0df'},
  warning: {fill: '#fffaf0', stroke: '#d97706', text: '#78350f', pillBg: '#fde68a'},
  defect: {fill: '#fff5f5', stroke: '#c92a2a', text: '#7f1d1d', pillBg: '#fecaca'},
};

function edgePath(from: StatechartNode, to: StatechartNode, nw: number, nh: number, edgeIdx: number): {d: string; lx: number; ly: number} {
  if (from.id === to.id) {
    const sx = from.x + nw - 18;
    const sy = from.y + 8;
    const ex = from.x + nw;
    const ey = from.y + nh - 16;
    const cx = from.x + nw + 42 + (edgeIdx % 3) * 10;
    const cy = from.y + nh / 2;
    return {
      d: `M ${sx} ${sy} C ${cx} ${sy - 26}, ${cx} ${ey + 20}, ${ex} ${ey}`,
      lx: cx - 4,
      ly: cy,
    };
  }
  const fx = from.x + nw / 2;
  const fy = from.y + nh / 2;
  const tx = to.x + nw / 2;
  const ty = to.y + nh / 2;
  const goingDown = ty > fy + 8;
  const goingUp = ty < fy - 8;
  const sx = goingDown || goingUp ? fx : tx > fx ? from.x + nw : from.x;
  const sy = goingDown ? from.y + nh : goingUp ? from.y : fy;
  const ex = goingDown || goingUp ? tx : tx > fx ? to.x : to.x + nw;
  const ey = goingDown ? to.y : goingUp ? to.y + nh : ty;
  const dx = ex - sx;
  const dy = ey - sy;
  const bend = ((edgeIdx % 3) - 1) * 18 + (goingUp ? -28 : 14);
  const cx = (sx + ex) / 2 + (Math.abs(dy) > Math.abs(dx) ? bend : 0);
  const cy = (sy + ey) / 2 + (Math.abs(dx) >= Math.abs(dy) ? bend : 0);
  return {
    d: `M ${sx} ${sy} Q ${cx} ${cy} ${ex} ${ey}`,
    lx: Math.round((sx + 2 * cx + ex) / 4),
    ly: Math.round((sy + 2 * cy + ey) / 4),
  };
}

export function StatechartPanel({
  replay,
  activeRoute,
  activeStateId,
  onJumpStep,
  onCopy,
  onDownload,
  copied,
}: {
  replay: any;
  activeRoute?: string;
  activeStateId?: string;
  onJumpStep: (idx: number) => void;
  onCopy: (text: string) => void;
  onDownload: (text: string) => void;
  copied: boolean;
}) {
  const [mode, setMode] = useState<StatechartMode>('route');
  const [showSelfLoops, setShowSelfLoops] = useState(false);
  const [showMermaid, setShowMermaid] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const chart: ExploreStatechart = useMemo(() => {
    if (mode === 'route' && replay?.statechart?.nodes) {
      return replay.statechart as ExploreStatechart;
    }
    return buildExploreStatechart({
      trace: Array.isArray(replay?.trace) ? replay.trace : [],
      graph: replay?.exploreReport?.graph ?? null,
      uiHealth: replay?.exploreReport?.uiHealth ?? null,
      silentApiFailures: replay?.exploreReport?.silentApiFailures ?? replay?.job?.result?.details?.silentApiFailures ?? [],
      temporalViolations: replay?.temporalInvariants?.violations ?? replay?.exploreReport?.temporalInvariants?.violations ?? [],
      featureMap: Array.isArray(replay?.featureMap) ? replay.featureMap : [],
      mode,
    });
  }, [replay, mode]);

  const nodeById = useMemo(() => new Map(chart.nodes.map(n => [n.id, n])), [chart.nodes]);
  const visibleEdges = useMemo(
    () => (showSelfLoops ? chart.edges : chart.edges.filter(e => !e.selfLoop)),
    [chart.edges, showSelfLoops],
  );
  const selectedNode = (selectedId ? nodeById.get(selectedId) : null) ?? chart.nodes[0] ?? null;

  if (!chart.nodes.length) {
    return <p className="muted">No navigation states were recorded for this run.</p>;
  }

  const {width, height, nodeWidth, nodeHeight} = chart.layout;

  return (
    <div className="statechart-panel">
      <div className="code-toolbar">
        <div className="chip-row">
          <button type="button" className={'btn-sm ' + (mode === 'route' ? 'active' : '')} onClick={() => { setMode('route'); setSelectedId(null); }}>
            Route Flow ({mode === 'route' ? chart.stats.totalNodes : 'user view'})
          </button>
          <button type="button" className={'btn-sm ' + (mode === 'state' ? 'active' : '')} onClick={() => { setMode('state'); setSelectedId(null); }}>
            Abstract States ({mode === 'state' ? chart.stats.totalNodes : 'detailed'})
          </button>
          <label className="statechart-check">
            <input type="checkbox" checked={showSelfLoops} onChange={e => setShowSelfLoops(e.target.checked)} />
            Show self-loops ({chart.stats.selfLoops})
          </label>
        </div>
        <div className="chip-row">
          <button type="button" className="btn-sm" onClick={() => setShowMermaid(v => !v)}>
            {showMermaid ? 'Hide Mermaid' : 'Mermaid Source'}
          </button>
          <button type="button" className="btn-sm" onClick={() => onCopy(chart.mermaid)}>
            {copied ? 'Copied!' : 'Copy .mmd'}
          </button>
          <button type="button" className="btn-sm btn-primary" onClick={() => onDownload(chart.mermaid)}>
            Download .mmd
          </button>
        </div>
      </div>

      <div className="chip-row" style={{marginBottom: '10px'}}>
        <span className="chip">{chart.stats.totalNodes} state(s)</span>
        <span className="chip">{chart.stats.totalEdges} transition(s)</span>
        <span className={'chip ' + (chart.stats.defectNodes > 0 ? 'chip-bad' : 'chip-ok')}>
          {chart.stats.defectNodes} defect state(s)
        </span>
        {chart.stats.warningNodes > 0 && (
          <span className="chip chip-warn">{chart.stats.warningNodes} warning state(s)</span>
        )}
        <span className="chip">{chart.stats.deadEndNodes} terminal / dead-end</span>
        {chart.stats.featuresCovered.length > 0 && (
          <span className="chip chip-info">Features: {chart.stats.featuresCovered.join(', ')}</span>
        )}
      </div>

      <div className="statechart-canvas">
        <svg
          width={width}
          height={height}
          viewBox={`0 0 ${width} ${height}`}
          role="img"
          aria-label={`Discovered ${mode} statechart with ${chart.nodes.length} nodes and ${visibleEdges.length} transitions`}
        >
          <defs>
            <marker id="ta-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
              <path d="M 0 1 L 10 5 L 0 9 z" fill="#64748b" />
            </marker>
            <marker id="ta-arrow-bad" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
              <path d="M 0 1 L 10 5 L 0 9 z" fill="#c92a2a" />
            </marker>
          </defs>

          {visibleEdges.map((edge: StatechartEdge, idx: number) => {
            const from = nodeById.get(edge.from);
            const to = nodeById.get(edge.to);
            if (!from || !to) return null;
            const geom = edgePath(from, to, nodeWidth, nodeHeight, idx);
            const stroke = edge.hasDefect ? '#c92a2a' : edge.changed ? '#64748b' : '#94a3b8';
            return (
              <g
                key={edge.id}
                className="statechart-edge"
                onClick={() => onJumpStep(edge.firstStepIndex)}
              >
                <title>{`${edge.from} -> ${edge.to}: ${edge.label} (${edge.count}x) — click to jump to step #${edge.firstStepIndex + 1}`}</title>
                <path
                  d={geom.d}
                  fill="none"
                  stroke={stroke}
                  strokeWidth={edge.hasDefect ? 2.2 : 1.5}
                  strokeDasharray={edge.changed ? undefined : '4 3'}
                  markerEnd={edge.hasDefect ? 'url(#ta-arrow-bad)' : 'url(#ta-arrow)'}
                />
                {visibleEdges.length <= 45 && (
                  <text x={geom.lx} y={geom.ly - 4} textAnchor="middle" className="statechart-edge-label">
                    {edge.label.length > 20 ? edge.label.slice(0, 19) + '…' : edge.label}
                    {edge.count > 1 ? ` ×${edge.count}` : ''}
                  </text>
                )}
              </g>
            );
          })}

          {chart.nodes.map((n: StatechartNode) => {
            const st = STATUS_STYLE[n.status];
            const isActive = mode === 'route' ? n.route === activeRoute : n.id === activeStateId;
            const isSelected = selectedNode?.id === n.id;
            const isEntry = n.id === chart.entryNodeId;
            return (
              <g
                key={n.id}
                transform={`translate(${n.x}, ${n.y})`}
                className="statechart-node"
                onClick={() => {
                  setSelectedId(n.id);
                  onJumpStep(n.firstStepIndex);
                }}
              >
                <title>{`${n.route}${n.featureName ? ` (${n.featureName})` : ''} · ${n.visits} visit(s) · click to jump to step #${n.firstStepIndex + 1}`}</title>
                <rect
                  width={nodeWidth}
                  height={nodeHeight}
                  rx={10}
                  fill={st.fill}
                  stroke={isActive ? '#215cc1' : st.stroke}
                  strokeWidth={isActive ? 3 : isSelected ? 2.4 : 1.6}
                />
                {isEntry && (
                  <circle cx={12} cy={14} r={4.5} fill="#215cc1" />
                )}
                <text x={isEntry ? 22 : 12} y={20} fill={st.text} className="statechart-node-title">
                  {n.label}
                </text>
                <text x={12} y={38} fill="#526379" className="statechart-node-sub">
                  {n.featureName ? (n.featureName.length > 28 ? n.featureName.slice(0, 27) + '…' : n.featureName) : `${n.visits} visit(s)`}
                </text>
                <text x={12} y={58} fill={st.text} className="statechart-node-meta">
                  {n.badges.length ? n.badges.slice(0, 2).join(' · ').slice(0, 32) : `step #${n.firstStepIndex + 1} · ${n.visits}×`}
                </text>
              </g>
            );
          })}
        </svg>
      </div>

      {selectedNode && (
        <div className="statechart-detail">
          <div className="card-meta">
            <strong>{selectedNode.route}</strong>
            {selectedNode.featureName && <span className="chip chip-info">{selectedNode.featureName}</span>}
            <span className={'chip ' + (selectedNode.status === 'defect' ? 'chip-bad' : selectedNode.status === 'warning' ? 'chip-warn' : 'chip-ok')}>
              {selectedNode.status}
            </span>
            <span className="chip">{selectedNode.visits} visit(s)</span>
            {selectedNode.totalActions != null && (
              <span className="chip">{selectedNode.triedActions ?? 0}/{selectedNode.totalActions} controls tried</span>
            )}
            <button type="button" className="btn-sm" onClick={() => onJumpStep(selectedNode.firstStepIndex)}>
              Jump to first step (#{selectedNode.firstStepIndex + 1})
            </button>
            {selectedNode.lastStepIndex !== selectedNode.firstStepIndex && (
              <button type="button" className="btn-sm" onClick={() => onJumpStep(selectedNode.lastStepIndex)}>
                Last step (#{selectedNode.lastStepIndex + 1})
              </button>
            )}
          </div>
          {selectedNode.badges.length > 0 && (
            <div className="chip-row" style={{marginTop: '6px'}}>
              {selectedNode.badges.map((b, i) => <span key={i} className="badge failed">{b}</span>)}
            </div>
          )}
        </div>
      )}

      {showMermaid && (
        <pre className="code-preview code-preview-lg">{chart.mermaid}</pre>
      )}
    </div>
  );
}
