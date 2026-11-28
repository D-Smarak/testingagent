import React, {useEffect, useId, useMemo, useState} from 'react';
import {
  buildExploreStatechart,
  type ExploreStatechart,
  type StatechartEdge,
  type StatechartMode,
  type StatechartNode,
} from '../../../../packages/contracts/src/statechart.ts';
import {downloadText} from '../agent-export.ts';
import {Badge, CopyButton} from '../components.tsx';
import {IconCode, IconDownload, IconMap} from '../icons.tsx';

/**
 * Interactive zero-dependency SVG Statechart view for ReplayInspector.
 *
 * Uses theme CSS variables so both light and dark themes stay legible, clips/truncates long
 * route labels inside node boundaries, and lets QA click any screen or transition to scrub.
 */

const STATUS_STYLE: Record<StatechartNode['status'], {fill: string; stroke: string; text: string; badgeLabel: string; chipClass: string}> = {
  clean: {
    fill: 'var(--ok-bg)',
    stroke: 'var(--ok-border)',
    text: 'var(--ok)',
    badgeLabel: 'Healthy',
    chipClass: 'chip-ok',
  },
  warning: {
    fill: 'var(--warn-bg)',
    stroke: 'var(--warn-border)',
    text: 'var(--warn)',
    badgeLabel: 'Needs Review',
    chipClass: 'chip-warn',
  },
  defect: {
    fill: 'var(--bad-bg)',
    stroke: 'var(--bad-border)',
    text: 'var(--bad)',
    badgeLabel: 'Has Issues',
    chipClass: 'chip-bad',
  },
};

function truncateForWidth(raw: string, maxPx: number, charPx = 7.1): string {
  const s = String(raw ?? '');
  const maxChars = Math.max(10, Math.floor(maxPx / charPx));
  return s.length > maxChars ? s.slice(0, maxChars - 1) + '…' : s;
}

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
}: {
  replay: any;
  activeRoute?: string;
  activeStateId?: string;
  onJumpStep: (idx: number) => void;
  onCopy?: (text: string) => void | Promise<void>;
  onDownload?: (text: string) => void;
  copied?: boolean;
}) {
  const [mode, setMode] = useState<StatechartMode>('route');
  const [showRepeatActions, setShowRepeatActions] = useState(false);
  const [showMermaid, setShowMermaid] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const clipId = `ta-node-clip-${uid}`;
  const arrowId = `ta-arrow-${uid}`;
  const arrowBadId = `ta-arrow-bad-${uid}`;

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
    () => (showRepeatActions ? chart.edges : chart.edges.filter(e => !e.selfLoop)),
    [chart.edges, showRepeatActions],
  );
  const selectedNode = (selectedId ? nodeById.get(selectedId) : null) ?? chart.nodes[0] ?? null;

  if (!chart.nodes.length) {
    return (
      <div className="card-subtle">
        <p className="muted small-copy">No navigation map was recorded for this run.</p>
      </div>
    );
  }

  const {width, height, nodeWidth, nodeHeight} = chart.layout;
  const jobShort = String(replay?.job?.id ?? 'run').slice(0, 8);

  return (
    <div className="stack">
      <div className="row-between">
        <div className="row-gap">
          <button
            type="button"
            className={`btn btn-sm ${mode === 'route' ? 'btn-primary' : 'btn-secondary'}`}
            onClick={() => {
              setMode('route');
              setSelectedId(null);
            }}
          >
            <IconMap size={14} />
            <span>Screens (Route Flow)</span>
          </button>
          <button
            type="button"
            className={`btn btn-sm ${mode === 'state' ? 'btn-primary' : 'btn-secondary'}`}
            onClick={() => {
              setMode('state');
              setSelectedId(null);
            }}
          >
            <span>Detailed States (Abstract States)</span>
          </button>
          <label className="checkbox-row" style={{marginLeft: '4px'}}>
            <input
              type="checkbox"
              checked={showRepeatActions}
              onChange={e => setShowRepeatActions(e.target.checked)}
            />
            <span>Show repeat actions ({chart.stats.selfLoops})</span>
          </label>
        </div>

        <div className="row-gap">
          <button type="button" className="btn btn-sm btn-secondary" onClick={() => setShowMermaid(v => !v)}>
            <IconCode size={14} />
            <span>{showMermaid ? 'Hide Mermaid' : 'Mermaid Source'}</span>
          </button>
          <CopyButton
            label="Copy .mmd"
            size="sm"
            variant="secondary"
            text={chart.mermaid}
            onClick={onCopy ? async () => {
              await onCopy(chart.mermaid);
              return chart.mermaid;
            } : undefined}
          />
          <button
            type="button"
            className="btn btn-sm btn-primary"
            onClick={() => {
              if (onDownload) onDownload(chart.mermaid);
              else downloadText(chart.mermaid, `statechart-${jobShort}.mmd`, 'text/plain;charset=utf-8');
            }}
          >
            <IconDownload size={14} />
            <span>Download .mmd</span>
          </button>
        </div>
      </div>

      <div className="row-gap">
        <span className="chip">{chart.stats.totalNodes} screen{chart.stats.totalNodes === 1 ? '' : 's'}</span>
        <span className="chip">{chart.stats.totalEdges} transition{chart.stats.totalEdges === 1 ? '' : 's'}</span>
        <span className={`chip ${chart.stats.defectNodes > 0 ? 'chip-bad' : 'chip-ok'}`}>
          {chart.stats.defectNodes} with issues
        </span>
        {chart.stats.warningNodes > 0 && (
          <span className="chip chip-warn">{chart.stats.warningNodes} need review</span>
        )}
        <span className="chip">{chart.stats.deadEndNodes} end screen{chart.stats.deadEndNodes === 1 ? '' : 's'}</span>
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
          aria-label={`Discovered ${mode === 'route' ? 'screen flow' : 'detailed state'} map with ${chart.nodes.length} nodes and ${visibleEdges.length} transitions`}
        >
          <defs>
            <clipPath id="ta-node-clip">
              <rect x={0} y={0} width={Math.max(40, nodeWidth - 10)} height={nodeHeight} rx={10} />
            </clipPath>
            <clipPath id={clipId}>
              <rect x={0} y={0} width={Math.max(40, nodeWidth - 10)} height={nodeHeight} rx={10} />
            </clipPath>
            <marker id={arrowId} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
              <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--ink-muted)" />
            </marker>
            <marker id={arrowBadId} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
              <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--bad)" />
            </marker>
          </defs>

          {visibleEdges.map((edge: StatechartEdge, idx: number) => {
            const from = nodeById.get(edge.from);
            const to = nodeById.get(edge.to);
            if (!from || !to) return null;
            const geom = edgePath(from, to, nodeWidth, nodeHeight, idx);
            const stroke = edge.hasDefect ? 'var(--bad)' : edge.changed ? 'var(--ink-muted)' : 'var(--border-strong)';
            return (
              <g
                key={edge.id}
                className="statechart-edge"
                onClick={() => onJumpStep(edge.firstStepIndex)}
              >
                <title>{`${edge.from} → ${edge.to}: ${edge.label} (${edge.count}×) — click to jump to step #${edge.firstStepIndex + 1}`}</title>
                <path
                  d={geom.d}
                  fill="none"
                  stroke={stroke}
                  strokeWidth={edge.hasDefect ? 2.2 : 1.5}
                  strokeDasharray={edge.changed ? undefined : '4 3'}
                  markerEnd={edge.hasDefect ? `url(#${arrowBadId})` : `url(#${arrowId})`}
                />
                {visibleEdges.length <= 45 && (
                  <text
                    x={geom.lx}
                    y={geom.ly - 4}
                    textAnchor="middle"
                    style={{
                      fontFamily: 'var(--font-sans)',
                      fontSize: '10.5px',
                      fontWeight: 550,
                      fill: 'var(--ink-muted)',
                      paintOrder: 'stroke',
                      stroke: 'var(--bg-subtle)',
                      strokeWidth: '3px',
                    }}
                  >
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
            const titleX = isEntry ? 24 : 12;
            const clippedTitle = truncateForWidth(n.label, nodeWidth - titleX - 10, 7.2);
            const subText = n.featureName
              ? truncateForWidth(n.featureName, nodeWidth - 24, 6.2)
              : `${n.visits} visit${n.visits === 1 ? '' : 's'}`;
            const metaText = truncateForWidth(
              n.badges.length ? n.badges.slice(0, 2).join(' · ') : `step #${n.firstStepIndex + 1} · ${n.visits}×`,
              nodeWidth - 24,
              6.0,
            );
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
                {/* Solid base layer prevents background edges showing through semi-transparent dark-mode tints */}
                <rect width={nodeWidth} height={nodeHeight} rx={10} fill="var(--bg-elev)" />
                <rect
                  width={nodeWidth}
                  height={nodeHeight}
                  rx={10}
                  fill={st.fill}
                  stroke={isActive ? 'var(--accent)' : st.stroke}
                  strokeWidth={isActive ? 2.8 : isSelected ? 2.2 : 1.5}
                />
                <g clipPath={`url(#${clipId})`}>
                  {isEntry && <circle cx={13} cy={17} r={4.5} fill="var(--accent)" />}
                  <text
                    x={titleX}
                    y={21}
                    style={{
                      fontFamily: 'var(--font-mono)',
                      fontSize: '11.5px',
                      fontWeight: 700,
                      fill: 'var(--ink)',
                    }}
                  >
                    {clippedTitle}
                  </text>
                  <text
                    x={12}
                    y={40}
                    style={{
                      fontFamily: 'var(--font-sans)',
                      fontSize: '11px',
                      fill: 'var(--ink-secondary)',
                    }}
                  >
                    {subText}
                  </text>
                  <text
                    x={12}
                    y={58}
                    style={{
                      fontFamily: 'var(--font-sans)',
                      fontSize: '10.5px',
                      fontWeight: 600,
                      fill: st.text,
                    }}
                  >
                    {metaText}
                  </text>
                </g>
              </g>
            );
          })}
        </svg>
      </div>

      {selectedNode && (
        <div className="card-subtle stack-sm">
          <div className="row-between">
            <div className="row-gap">
              <code className="mono">{selectedNode.route}</code>
              {selectedNode.featureName && <span className="chip chip-info">{selectedNode.featureName}</span>}
              <span className={`chip ${STATUS_STYLE[selectedNode.status].chipClass}`}>
                {STATUS_STYLE[selectedNode.status].badgeLabel}
              </span>
              <span className="chip">{selectedNode.visits} visit{selectedNode.visits === 1 ? '' : 's'}</span>
              {selectedNode.totalActions != null && (
                <span className="chip">
                  {selectedNode.triedActions ?? 0}/{selectedNode.totalActions} controls tried
                </span>
              )}
            </div>
            <div className="row-gap">
              <button
                type="button"
                className="btn btn-xs btn-secondary"
                onClick={() => onJumpStep(selectedNode.firstStepIndex)}
              >
                First visit (#{selectedNode.firstStepIndex + 1})
              </button>
              {selectedNode.lastStepIndex !== selectedNode.firstStepIndex && (
                <button
                  type="button"
                  className="btn btn-xs btn-secondary"
                  onClick={() => onJumpStep(selectedNode.lastStepIndex)}
                >
                  Last visit (#{selectedNode.lastStepIndex + 1})
                </button>
              )}
            </div>
          </div>
          {selectedNode.badges.length > 0 && (
            <div className="row-gap">
              {selectedNode.badges.map((b, i) => (
                <Badge key={i} value={selectedNode.status === 'defect' ? 'failed' : 'warning'} label={b} />
              ))}
            </div>
          )}
        </div>
      )}

      {showMermaid && <pre>{chart.mermaid}</pre>}
    </div>
  );
}
