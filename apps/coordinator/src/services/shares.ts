import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {digest, root} from '../config.ts';
import {shareStatus, type ShareScope} from '../../../../packages/contracts/src/export-bundle.ts';
import type {Entry} from './export-bundle.ts';

/**
 * D-42 shares for T3 Code (same host, its own Linux user).
 *
 * 1. Share tokens: `tas_…`, read-only, scoped to frozen ids, expiring (≤ 7 days), revocable, stored as sha256 only.
 *    Served under /share/v1/ and ONLY to callers on this host (loopback socket, loopback Host, no proxy headers), so
 *    `tailscale serve` (which forwards the tailnet to 127.0.0.1:18401) cannot reach them.
 * 2. Shared folder: exports written as plain files under TA_SHARE_DIR (default /srv/testingagent-share), a directory
 *    the host script scripts/host/ta-share-setup.sh creates with group `ta-share` (ta-svc writes, T3 Code reads).
 */

type Q = {query: (sql: string, params?: any[]) => Promise<{rows: any[]; rowCount?: number | null}>};

export const newShareToken = () => 'tas_' + crypto.randomBytes(32).toString('hex');
export const SHARE_TOKEN = /^tas_[0-9a-f]{64}$/;

export type ShareRow = {id: string; label: string; scope: ShareScope & {evidenceJobIds?: string[]}; data_class: number; created_at: Date | string; expires_at: Date | string; revoked_at: Date | string | null};

/** A live share for a token, or a reason it is not. Never says which part of a bad token was wrong. */
export async function shareForToken(db: Q, token: string): Promise<{share?: ShareRow; status: 'active' | 'expired' | 'revoked' | 'unknown'}> {
  if (!SHARE_TOKEN.test(token)) return {status: 'unknown'};
  const row = (await db.query('SELECT id,label,scope,data_class,created_at,expires_at,revoked_at FROM export_shares WHERE token_hash=$1', [digest(token)])).rows[0] as ShareRow | undefined;
  if (!row) return {status: 'unknown'};
  const status = shareStatus(row);
  return status === 'active' ? {share: row, status} : {status};
}

const LOOPBACK_ADDR = /^(127\.\d+\.\d+\.\d+|::1|::ffff:127\.\d+\.\d+\.\d+)$/;
/**
 * The coordinator runs in a rootless Podman container whose port is published on the host's 127.0.0.1 only; a request
 * from the host then arrives from the container network's private gateway, not from 127.0.0.1. So private (RFC 1918,
 * ULA, link-local) sources count as this host. Public and Tailscale CGNAT (100.64.0.0/10) sources never do.
 */
const PRIVATE_ADDR = /^(?:::ffff:)?(?:10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+|169\.254\.\d+\.\d+)$|^f[cd][0-9a-f]{2}:|^fe80:/i;
const LOOPBACK_HOST = /^(127\.\d+\.\d+\.\d+|localhost|\[::1\])(:\d+)?$/i;
const PROXY_HEADERS = ['x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'forwarded', 'x-real-ip', 'tailscale-user-login', 'tailscale-user-name', 'tailscale-user-profile-pic', 'tailscale-headers-info', 'cf-connecting-ip', 'via'];

/**
 * Whether a request comes from a process on this host and not through a proxy (tailscale serve, a tunnel): a loopback
 * or container-private source, a loopback Host header, and no forwarding headers. `tailscale serve` keeps the tailnet
 * Host and adds X-Forwarded-For, so tailnet callers are refused even though it connects to 127.0.0.1:18401.
 */
export function onHostRequest(req: {socket?: {remoteAddress?: string}; raw?: {socket?: {remoteAddress?: string}}; headers: Record<string, unknown>}): boolean {
  const addr = req.socket?.remoteAddress ?? req.raw?.socket?.remoteAddress ?? '';
  if (!LOOPBACK_ADDR.test(addr) && !PRIVATE_ADDR.test(addr)) return false;
  if (PROXY_HEADERS.some(h => req.headers[h] !== undefined)) return false;
  return LOOPBACK_HOST.test(String(req.headers.host ?? ''));
}

/* ---------- shared folder ---------- */

export const shareDir = () => path.resolve(process.env.TA_SHARE_DIR || process.env.SHARE_DIR || '/srv/testingagent-share');

/** The shared folder must exist and be writable by this process; it is created only by the host script. */
export function assertShareDirReady(dir = shareDir()) {
  try {
    if (!fs.statSync(dir).isDirectory()) throw Error();
    fs.accessSync(dir, fs.constants.W_OK);
  } catch {
    throw Object.assign(Error(`Shared folder ${dir} is not set up for TestingAgent. The fleet lead runs scripts/host/ta-share-setup.sh once (host change).`), {statusCode: 409});
  }
}

function inside(base: string, rel: string) {
  const p = path.resolve(base, rel);
  if (p !== base && !p.startsWith(base + path.sep)) throw Error('Path escapes the shared folder');
  return p;
}

/**
 * The gate is the top folder: <dir> is ta-svc:ta-share 2750, so only ta-svc and group ta-share (T3 Code) can enter it.
 * Inside it, folders are 0755 and files 0644. The coordinator runs in a rootless container without the ta-share group,
 * so group inheritance below the top cannot be relied on; "other" bits inside a closed folder reach only those who
 * could enter it. Existing folders (made by the host script) are never re-moded.
 */
function mkdirShared(dir: string) {
  if (fs.existsSync(dir)) return;
  mkdirShared(path.dirname(dir));
  fs.mkdirSync(dir, {mode: 0o755});
  fs.chmodSync(dir, 0o755);
}

function writeShared(file: string, data: Buffer | string) {
  mkdirShared(path.dirname(file));
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, data, {mode: 0o644});
  fs.chmodSync(tmp, 0o644);
  fs.renameSync(tmp, file);
}

/** Write archive entries as plain files under <dir>/exports/. Returns the folder written. */
export async function writeDrop(entries: AsyncIterable<Entry>, dir = shareDir()): Promise<{folder: string; files: number; bytes: number}> {
  assertShareDirReady(dir);
  const exportsDir = path.join(dir, 'exports');
  mkdirShared(exportsDir);
  let files = 0, bytes = 0, top = '';
  for await (const e of entries) {
    const p = inside(exportsDir, e.path);
    top ||= e.path.split('/')[0];
    writeShared(p, e.data);
    files++;
    bytes += e.data.length;
  }
  return {folder: path.join(exportsDir, top), files, bytes};
}

export const handoffsDir = () => path.join(root, 'docs/fleet/handoffs');
export const HANDOFF_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,150}\.md$/;

export function listHandoffs(src = handoffsDir()): {name: string; bytes: number; modified: string}[] {
  try {
    return fs.readdirSync(src).filter(n => HANDOFF_NAME.test(n)).sort().map(name => {
      const st = fs.statSync(path.join(src, name));
      return {name, bytes: st.size, modified: st.mtime.toISOString()};
    });
  } catch {
    return [];
  }
}

export function readHandoff(name: string, src = handoffsDir()): string | null {
  if (!HANDOFF_NAME.test(name)) return null;
  const p = path.join(src, name);
  try {
    const st = fs.lstatSync(p);
    if (!st.isFile() || st.size > 1024 ** 2) return null;
    return fs.readFileSync(p, 'utf8');
  } catch {
    return null;
  }
}

/** Mirror docs/fleet/handoffs/*.md into <dir>/handoffs/ (handoffs are public repository text, never Class 1). */
export function syncHandoffs(dir = shareDir(), src = handoffsDir()): {files: number; folder: string} {
  assertShareDirReady(dir);
  const out = path.join(dir, 'handoffs');
  mkdirShared(out);
  let files = 0;
  for (const h of listHandoffs(src)) {
    const text = readHandoff(h.name, src);
    if (text == null) continue;
    const target = path.join(out, h.name);
    try { if (fs.readFileSync(target, 'utf8') === text) { files++; continue; } } catch { /* new file */ }
    writeShared(target, text);
    files++;
  }
  return {files, folder: out};
}

/** The share link file T3 Code reads: <dir>/shares/<id>.txt. */
export function writeShareLinkFile(id: string, text: string, dir = shareDir()) {
  assertShareDirReady(dir);
  const p = inside(path.join(dir, 'shares'), `${id}.txt`);
  writeShared(p, text);
  return p;
}

export function removeShareLinkFile(id: string, dir = shareDir()) {
  try { fs.rmSync(inside(path.join(dir, 'shares'), `${id}.txt`), {force: true}); } catch { /* nothing to remove */ }
}
