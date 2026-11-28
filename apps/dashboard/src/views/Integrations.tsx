import React, {useState} from 'react';
import {Badge, CopyButton, EmptyState, StatCard} from '../components.tsx';
import {IconCode, IconPlug} from '../icons.tsx';

const MCP_CLIENTS = [
  {
    id: 'claude-code',
    name: 'Claude Code',
    cmd: (proj: string) => `claude mcp add testingagent -- bin/testingagent mcp --project ${proj || '<project>'}`,
    skillsCmd: 'bin/testingagent skills --target claude-code',
  },
  {
    id: 'cursor',
    name: 'Cursor / Antigravity MCP JSON',
    cmd: (proj: string) =>
      JSON.stringify(
        {
          mcpServers: {
            testingagent: {
              command: 'bin/testingagent',
              args: ['mcp', '--project', proj || '<project>'],
            },
          },
        },
        null,
        2,
      ),
    skillsCmd: 'bin/testingagent skills --target cursor',
  },
  {
    id: 'codex',
    name: 'Codex CLI',
    cmd: (proj: string) => `codex mcp add testingagent -- bin/testingagent mcp --project ${proj || '<project>'}`,
    skillsCmd: 'bin/testingagent skills --target codex',
  },
];

export function Integrations({data, projectName}: {data: any; projectName?: string}) {
  const [filter, setFilter] = useState<'all' | 'pass' | 'other'>('all');
  const [mcpClient, setMcpClient] = useState(MCP_CLIENTS[0].id);

  const items: any[] = Array.isArray(data.integrations) ? data.integrations : [];
  const passed = items.filter(i => i.status === 'pass').length;
  const failed = items.filter(i => i.status !== 'pass').length;
  const shown = items.filter(i => (filter === 'all' ? true : filter === 'pass' ? i.status === 'pass' : i.status !== 'pass'));
  const activeClient = MCP_CLIENTS.find(c => c.id === mcpClient) ?? MCP_CLIENTS[0];

  return (
    <div className="stack-lg">
      <div className="page-head">
        <div>
          <h1>Integration readiness</h1>
          <p className="page-subtitle">
            Verified local testing tools and one-click MCP setup for connecting coding agents directly to TestingAgent.
          </p>
        </div>
      </div>

      {/* Coding Agent MCP Integration Card */}
      <div className="card">
        <div className="card-header">
          <div className="row-gap">
            <IconCode size={18} />
            <div>
              <h2>Connect Your Coding Agent (MCP)</h2>
              <p className="small-copy muted">
                Let Claude Code, Cursor, Codex, or Antigravity query open bugs, preview steps live, and verify fixes against full-stack checks.
              </p>
            </div>
          </div>
          <div className="row-gap">
            {MCP_CLIENTS.map(c => (
              <button
                key={c.id}
                type="button"
                className={`btn btn-xs ${mcpClient === c.id ? 'btn-primary' : 'btn-secondary'}`}
                onClick={() => setMcpClient(c.id)}
              >
                {c.name}
              </button>
            ))}
          </div>
        </div>
        <div className="card-body stack">
          <div className="stack-sm">
            <div className="row-between">
              <span className="eyebrow" style={{margin: 0}}>1. Register local MCP server</span>
              <CopyButton text={activeClient.cmd(projectName || '')} label="Copy command" size="xs" variant="primary" />
            </div>
            <pre>{activeClient.cmd(projectName || '')}</pre>
          </div>
          <div className="stack-sm">
            <div className="row-between">
              <span className="eyebrow" style={{margin: 0}}>2. Install verification playbooks (optional)</span>
              <CopyButton text={activeClient.skillsCmd} label="Copy skills install" size="xs" />
            </div>
            <pre>{activeClient.skillsCmd}</pre>
          </div>
        </div>
      </div>

      <div className="stat-grid">
        <StatCard label="Verified Tools" value={passed} meta={`of ${items.length} registered`} tone={passed > 0 ? 'ok' : 'default'} />
        <StatCard label="Needs Attention" value={failed} meta="Not yet exercised or failing" tone={failed > 0 ? 'warn' : 'ok'} />
      </div>

      <div className="stack">
        <div className="row-between">
          <h2>Local Tool Checks</h2>
          <div className="row-gap">
            <button type="button" className={`btn btn-xs ${filter === 'all' ? 'btn-primary' : 'btn-secondary'}`} onClick={() => setFilter('all')}>
              All ({items.length})
            </button>
            <button type="button" className={`btn btn-xs ${filter === 'pass' ? 'btn-primary' : 'btn-secondary'}`} onClick={() => setFilter('pass')}>
              Verified ({passed})
            </button>
            <button type="button" className={`btn btn-xs ${filter === 'other' ? 'btn-primary' : 'btn-secondary'}`} onClick={() => setFilter('other')}>
              Other ({failed})
            </button>
          </div>
        </div>

        {!shown.length ? (
          <EmptyState icon={<IconPlug size={24} />} title="No tool checks in this view" body="Tool verification results appear here after running local checks." />
        ) : (
          <div className="grid-3">
            {shown.map((i: any) => (
              <div key={i.tool} className="card">
                <div className="card-body stack-sm">
                  <div className="row-between">
                    <strong>{i.tool}</strong>
                    <Badge value={i.status} label={i.status === 'pass' ? 'Verified' : i.status} />
                  </div>
                  <p className="small-copy">
                    {i.result?.summary || i.result?.reason || (i.status === 'pass' ? 'Live exercise passed on local stack.' : 'No live check recorded yet.')}
                  </p>
                  <details className="small-copy">
                    <summary className="muted" style={{cursor: 'pointer'}}>Technical output</summary>
                    <pre style={{marginTop: 6, maxHeight: 180}}>{JSON.stringify(i.result, null, 2)}</pre>
                  </details>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
