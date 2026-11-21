import {spawn, type ChildProcessWithoutNullStreams} from 'node:child_process';
import path from 'node:path';
import readline from 'node:readline';
import {root} from '../../runtime.ts';

/**
 * Minimal JSON-RPC client for the project-owned job MCP server (packages/integrations/src/job-mcp.mjs). The
 * diagnose loop reuses exactly the read-only tool boundary Pi repair uses: declared repositories only, env and
 * secret files refused, every result wrapped as untrusted evidence. The child gets no credentials in its env.
 */
export class JobMcp {
  private child: ChildProcessWithoutNullStreams;
  private pending = new Map<number, {resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout}>();
  private next = 1;

  constructor(contextFile: string) {
    this.child = spawn(process.execPath, [path.join(root, 'packages/integrations/src/job-mcp.mjs'), contextFile], {
      stdio: ['pipe', 'pipe', 'pipe'], env: {PATH: process.env.PATH ?? '/usr/bin:/bin', LANG: 'C.UTF-8'},
    });
    readline.createInterface({input: this.child.stdout}).on('line', line => {
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      const p = this.pending.get(msg.id);
      if (!p) return;
      clearTimeout(p.timer);
      this.pending.delete(msg.id);
      if (msg.error) p.reject(Error(String(msg.error.message ?? 'MCP error').slice(0, 200)));
      else p.resolve(msg.result);
    });
    this.child.stderr.resume();
    this.child.on('exit', () => {
      for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        p.reject(Error('Job MCP server exited'));
      }
      this.pending.clear();
    });
  }

  private request(method: string, params: unknown, timeoutMs = 20_000) {
    const id = this.next++;
    return new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(Error('Job MCP call timed out'));
      }, timeoutMs);
      this.pending.set(id, {resolve, reject, timer});
      this.child.stdin.write(JSON.stringify({jsonrpc: '2.0', id, method, params}) + '\n');
    });
  }

  async start() {
    await this.request('initialize', {protocolVersion: '2024-11-05', capabilities: {}, clientInfo: {name: 'testingagent-diagnose', version: '0.3.0'}});
    return (await this.request('tools/list', {})).tools as {name: string; description: string; inputSchema: any}[];
  }

  /** Tool text, or an error string the model can read (never throws for tool-level refusals). */
  async call(name: string, args: unknown): Promise<{text: string; isError: boolean}> {
    try {
      const result = await this.request('tools/call', {name, arguments: args ?? {}});
      return {text: (result?.content ?? []).map((c: any) => c?.text ?? '').join('\n'), isError: !!result?.isError};
    } catch (e: any) {
      return {text: 'Tool error: ' + String(e?.message ?? e).slice(0, 200), isError: true};
    }
  }

  close() {
    this.child.stdin.end();
    this.child.kill('SIGTERM');
  }
}
