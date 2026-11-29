// W10 X8.1 — evidence for proof packets: checks, commands, manifest (sha256 of every file) and summary.
//
// One `PacketRun` per packet invocation writes `<outRoot>/<packet>/<run-id>/` with `manifest.json`, `summary.md`,
// `checks.json` and whatever files the checks add. Device serials only ever appear as their last 4 characters: every
// text file in the run directory is scrubbed of the full serials, the repository path and the home folder before the
// manifest is hashed.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';

export const CHECK_STATUSES = ['PASS', 'FAIL', 'BLOCKED', 'PLAN', 'SKIP'] as const;
export type CheckStatus = typeof CHECK_STATUSES[number];

export type Check = {
  id: string;
  title: string;
  status: CheckStatus;
  /** Named reason: a short machine-readable code (`fixture-compile`, `lane-refused`, `driver-unavailable` ...). */
  reason: string;
  detail?: string;
  /** For BLOCKED: the exact missing step (owner, device or code). */
  missing?: string;
  /** A safety refusal (lane, package): the packet stops before any device step. */
  refused?: boolean;
  /** Which G10 bar(s) this check feeds. */
  bars?: string[];
  data?: unknown;
  ms?: number;
};

export type CommandRecord = {cmd: string; args: string[]; cwd?: string; code: number | null; ms: number; log?: string};
export type DeviceRecord = {serial: string; kind: string; model?: string; state?: string};
export type PacketVerdict = 'PASS' | 'FAIL' | 'BLOCKED' | 'PLAN' | 'REFUSED';

export const last4 = (serial: string) => '…' + String(serial).replace(/[^A-Za-z0-9]/g, '').slice(-4);

export function newRunId(now = new Date()): string {
  return now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z') + '-' + crypto.randomBytes(2).toString('hex');
}

export function sha256File(file: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

export function listFiles(dir: string, base = dir): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, {withFileTypes: true}).flatMap(e => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return listFiles(p, base);
    return e.isFile() ? [path.relative(base, p).split(path.sep).join('/')] : [];
  }).sort();
}

/** Binary files are left alone; every other file is treated as text and scrubbed. */
const BINARY_FILE = /\.(png|jpe?g|webp|gif|mp4|webm|gz|tgz|zip|apk|aab|ipa|bin)$/i;

/** Replace full serials, the repo path and the home folder in every text file under `dir`. */
export function scrubDir(dir: string, serials: readonly string[], repoRoot: string) {
  const home = os.homedir();
  const subs: [string, string][] = [
    ...serials.filter(s => s && s.length > 4).sort((a, b) => b.length - a.length).map(s => [s, last4(s)] as [string, string]),
    ...(repoRoot && repoRoot.length > 1 ? [[repoRoot, '<repo>'] as [string, string]] : []),
    ...(home && home.length > 1 ? [[home, '~'] as [string, string]] : []),
  ];
  for (const rel of listFiles(dir)) {
    if (BINARY_FILE.test(rel)) continue;
    const file = path.join(dir, rel);
    const raw = fs.readFileSync(file);
    if (raw.length > 32 * 1024 ** 2 || raw.includes(0)) continue;
    const before = raw.toString('utf8');
    let after = before;
    for (const [from, to] of subs) after = after.split(from).join(to);
    if (after !== before) fs.writeFileSync(file, after);
  }
}

export function packetVerdict(checks: readonly Check[]): PacketVerdict {
  if (checks.some(c => c.refused)) return 'REFUSED';
  if (checks.some(c => c.status === 'FAIL')) return 'FAIL';
  if (checks.some(c => c.status === 'BLOCKED')) return 'BLOCKED';
  if (checks.some(c => c.status === 'PLAN')) return 'PLAN';
  return 'PASS';
}

export const VERDICT_EXIT: Record<PacketVerdict, number> = {PASS: 0, PLAN: 0, FAIL: 1, BLOCKED: 2, REFUSED: 3};

export type RunOptions = {packet: string; outRoot: string; repoRoot: string; dryRun: boolean; argv: string[]; quiet?: boolean; runId?: string};

export class PacketRun {
  readonly id: string;
  readonly dir: string;
  readonly checks: Check[] = [];
  readonly commands: CommandRecord[] = [];
  readonly devices: DeviceRecord[] = [];
  readonly tools: Record<string, string | null> = {};
  readonly notes: string[] = [];
  readonly startedAt = new Date();
  gitSha: string | null = null;
  plan: string[] = [];
  private finished = false;

  constructor(readonly o: RunOptions) {
    this.id = o.runId ?? newRunId(this.startedAt);
    this.dir = path.join(o.outRoot, o.packet, this.id);
    fs.mkdirSync(this.dir, {recursive: true});
  }

  get dryRun() { return this.o.dryRun; }

  add(c: Check): Check {
    this.checks.push(c);
    if (!this.o.quiet) {
      const tail = [c.reason, c.missing ? `missing: ${c.missing}` : '', c.detail ?? ''].filter(Boolean).join(' — ');
      console.log(`${c.status.padEnd(7)} ${c.id}  ${c.title}${tail ? '  [' + tail + ']' : ''}`);
    }
    return c;
  }

  /** Run `fn` as one check; a thrown error becomes FAIL with the message (never a crash of the packet). */
  async check(id: string, title: string, bars: string[] | undefined, fn: () => Promise<Omit<Check, 'id' | 'title'>> | Omit<Check, 'id' | 'title'>): Promise<Check> {
    const t0 = Date.now();
    try {
      const r = await fn();
      return this.add({id, title, bars, ...r, ms: Date.now() - t0});
    } catch (e: any) {
      return this.add({id, title, bars, status: 'FAIL', reason: e?.code ?? 'exception', detail: String(e?.message ?? e).slice(0, 600), ms: Date.now() - t0});
    }
  }

  has(status: CheckStatus | 'REFUSED') {
    return status === 'REFUSED' ? this.checks.some(c => c.refused) : this.checks.some(c => c.status === status);
  }

  /** Write a file into the run directory; returns the absolute path. */
  write(rel: string, content: string | Buffer | object): string {
    const file = path.join(this.dir, rel);
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, typeof content === 'string' || Buffer.isBuffer(content) ? content : JSON.stringify(content, null, 2) + '\n');
    return file;
  }

  /** Run a host command (never a device command: those go through DeviceBroker). Output goes to `logs/<name>.log`. */
  async sh(cmd: string, args: string[], opts: {cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; log?: string; input?: string} = {}): Promise<{code: number | null; stdout: string; stderr: string}> {
    const t0 = Date.now();
    const res = await new Promise<{code: number | null; stdout: string; stderr: string}>(resolve => {
      let stdout = '', stderr = '';
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(cmd, args, {cwd: opts.cwd, env: opts.env ?? process.env, stdio: ['pipe', 'pipe', 'pipe']});
      } catch (e: any) {
        resolve({code: null, stdout: '', stderr: String(e?.message ?? e)});
        return;
      }
      const timer = opts.timeoutMs ? setTimeout(() => child.kill('SIGTERM'), opts.timeoutMs) : undefined;
      child.stdout?.on('data', d => { stdout += d; if (stdout.length > 8_000_000) stdout = stdout.slice(-4_000_000); });
      child.stderr?.on('data', d => { stderr += d; if (stderr.length > 8_000_000) stderr = stderr.slice(-4_000_000); });
      child.on('error', e => { if (timer) clearTimeout(timer); resolve({code: null, stdout, stderr: stderr + String(e.message)}); });
      child.on('close', code => { if (timer) clearTimeout(timer); resolve({code, stdout, stderr}); });
      if (opts.input !== undefined) child.stdin?.end(opts.input); else child.stdin?.end();
    });
    const rec: CommandRecord = {cmd: path.basename(cmd), args, cwd: opts.cwd, code: res.code, ms: Date.now() - t0};
    if (opts.log) {
      rec.log = `logs/${opts.log}.log`;
      this.write(rec.log, `$ ${rec.cmd} ${args.join(' ')}\n# exit ${res.code} in ${rec.ms} ms\n\n--- stdout ---\n${res.stdout}\n--- stderr ---\n${res.stderr}\n`);
    }
    this.commands.push(rec);
    return res;
  }

  /** Finish: scrub, hash every file, write manifest.json, checks.json and summary.md. Idempotent. */
  finish(): {verdict: PacketVerdict; manifest: string; summary: string} {
    const verdict = packetVerdict(this.checks);
    const manifestFile = path.join(this.dir, 'manifest.json');
    const summaryFile = path.join(this.dir, 'summary.md');
    if (this.finished) return {verdict, manifest: manifestFile, summary: summaryFile};
    this.finished = true;
    const endedAt = new Date();
    const serials = this.devices.map(d => d.serial);
    const safeDevices = this.devices.map(d => ({serial: last4(d.serial), kind: d.kind, model: d.model, state: d.state}));
    this.write('checks.json', this.checks);
    this.write('summary.md', summaryMarkdown(this, verdict, safeDevices, endedAt));
    scrubDir(this.dir, serials, this.o.repoRoot);
    const files = listFiles(this.dir).filter(f => f !== 'manifest.json').map(f => {
      const abs = path.join(this.dir, f);
      return {path: f, bytes: fs.statSync(abs).size, sha256: sha256File(abs)};
    });
    const manifest = {
      schema: 'ta-x10-packet/v1',
      packet: this.o.packet,
      runId: this.id,
      verdict,
      dryRun: this.o.dryRun,
      gitSha: this.gitSha,
      argv: this.o.argv,
      host: {platform: process.platform, arch: process.arch, node: process.version, cpus: os.cpus().length, memGiB: Math.round(os.totalmem() / 1024 ** 3)},
      tools: this.tools,
      devices: safeDevices,
      timings: {startedAt: this.startedAt.toISOString(), endedAt: endedAt.toISOString(), ms: endedAt.getTime() - this.startedAt.getTime(),
        checks: this.checks.map(c => ({id: c.id, ms: c.ms ?? 0}))},
      commands: this.commands,
      checks: this.checks.map(c => ({id: c.id, status: c.status, reason: c.reason, refused: c.refused ?? false, bars: c.bars ?? []})),
      files,
    };
    fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2) + '\n');
    // The manifest itself is scrubbed too (argv may carry a serial).
    scrubDir(this.dir, serials, this.o.repoRoot);
    return {verdict, manifest: manifestFile, summary: summaryFile};
  }
}

function summaryMarkdown(run: PacketRun, verdict: PacketVerdict, devices: {serial: string; kind: string; model?: string}[], endedAt: Date): string {
  const count = (s: CheckStatus) => run.checks.filter(c => c.status === s).length;
  const esc = (s: string) => s.replace(/\|/g, '\\|').replace(/\n/g, ' ');
  const lines = [
    `# W10 X8.1 packet ${run.o.packet} — ${verdict}`,
    '',
    `- Run: \`${run.id}\`${run.o.dryRun ? ' (dry run: plan and static checks only)' : ''}`,
    `- Commit: \`${run.gitSha ?? 'unknown'}\``,
    `- Host: ${process.platform}/${process.arch}, Node ${process.version}`,
    `- Devices: ${devices.length ? devices.map(d => `${d.serial} (${d.kind}${d.model ? ', ' + d.model : ''})`).join(', ') : 'none'}`,
    `- Duration: ${Math.round((endedAt.getTime() - run.startedAt.getTime()) / 1000)} s`,
    `- Checks: ${count('PASS')} PASS, ${count('FAIL')} FAIL, ${count('BLOCKED')} BLOCKED, ${count('PLAN')} PLAN, ${count('SKIP')} SKIP`,
    '',
    '| Check | Status | Reason | Bars | Detail / missing step |',
    '|---|---|---|---|---|',
    ...run.checks.map(c => `| ${c.id} ${esc(c.title)} | ${c.status}${c.refused ? ' (refused)' : ''} | ${esc(c.reason)} | ${(c.bars ?? []).join(', ')} | ${esc([c.detail, c.missing ? 'missing: ' + c.missing : ''].filter(Boolean).join(' — ')).slice(0, 400)} |`),
  ];
  if (run.plan.length) lines.push('', '## Plan', '', ...run.plan.map(p => `- ${p}`));
  if (run.notes.length) lines.push('', '## Notes', '', ...run.notes.map(n => `- ${n}`));
  lines.push('', 'Send back: the bundle sha256 printed by `packet.ts bundle` and this summary. Never paste raw logs into a handoff.', '');
  return lines.join('\n');
}
