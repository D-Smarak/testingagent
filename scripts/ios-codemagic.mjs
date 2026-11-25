#!/usr/bin/env node
/**
 * Lightweight, temporary Codemagic REST helper for iOS `.ipa` builds on Linux
 * until the local Mac mini build host is ready (zero Coordinator/DB coupling).
 *
 * Token is loaded safely from OpenBao (`secret/data/providers/codemagic`),
 * `.secrets/codemagic.key`, or `CODEMAGIC_API_TOKEN` — never committed to Git or logged.
 *
 * Usage:
 *   node scripts/ios-codemagic.mjs apps
 *   node scripts/ios-codemagic.mjs trigger --app <appId> --workflow <workflowId> --branch <branch>
 *   node scripts/ios-codemagic.mjs status <buildId> [--wait]
 *   node scripts/ios-codemagic.mjs download <buildId> [--bundle-id <id>] [--flavor dev|stg] [--commit <sha>]
 *
 * M7 seam: `download` writes the producer-neutral v1 manifest (`packages/contracts/src/ios-build.ts`) into
 * `.state/ios-builds/<buildId>/`; verify with `npx tsx scripts/ios-build-verify.ts .state/ios-builds/<buildId>`.
 * RETIREMENT: delete this file, `targets/nepolive/flutter/codemagic.yaml.example`, OpenBao `providers/codemagic` and
 * the codemagic entries in `scripts/init-secrets.py` / `scripts/set-provider-key.py` once the local Mac mini writes
 * a `producer: "local-mac"` manifest that passes the verifier. Nothing in `apps/` or `packages/` references Codemagic.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const API_BASE = (process.env.CODEMAGIC_API_URL || 'https://api.codemagic.io').replace(/\/$/, '');
const BAO_URL = (process.env.BAO_ADDR || 'http://127.0.0.1:18200').replace(/\/$/, '');

async function loadToken() {
  if (process.env.CODEMAGIC_API_TOKEN?.trim()) return process.env.CODEMAGIC_API_TOKEN.trim();
  const baoTokenPath = path.join(ROOT, '.secrets', 'bao-app-token');
  if (fs.existsSync(baoTokenPath)) {
    try {
      const baoToken = fs.readFileSync(baoTokenPath, 'utf8').trim();
      const r = await fetch(`${BAO_URL}/v1/secret/data/providers/codemagic`, {
        headers: {'X-Vault-Token': baoToken},
        signal: AbortSignal.timeout(5000),
      });
      if (r.ok) {
        const j = await r.json();
        const k = String(j?.data?.data?.apiKey ?? '').trim();
        if (k) return k;
      }
    } catch {}
  }
  const keyFile = path.join(ROOT, '.secrets', 'codemagic.key');
  if (fs.existsSync(keyFile)) {
    const k = fs.readFileSync(keyFile, 'utf8').trim();
    if (k) return k;
  }
  throw new Error('Codemagic API token not found. Run: python3 -B scripts/set-provider-key.py codemagic');
}

async function cmFetch(endpoint, token, init = {}) {
  const r = await fetch(`${API_BASE}${endpoint}`, {
    ...init,
    headers: {
      'x-auth-token': token,
      ...(init.body ? {'Content-Type': 'application/json'} : {}),
      ...(init.headers ?? {}),
    },
    signal: AbortSignal.timeout(30_000),
  });
  const text = await r.text();
  let json;
  try { json = text ? JSON.parse(text) : {}; } catch { json = {raw: text.slice(0, 300)}; }
  if (!r.ok) {
    throw new Error(`Codemagic API ${r.status} on ${endpoint}: ${String(json?.message ?? json?.error ?? text).slice(0, 220)}`);
  }
  return json;
}

function parseFlags(args) {
  const out = {_pos: []};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = args[i + 1];
      if (!next || next.startsWith('--')) out[key] = true;
      else { out[key] = next; i++; }
    } else {
      out._pos.push(a);
    }
  }
  return out;
}

async function cmdApps(token) {
  const data = await cmFetch('/apps', token);
  const apps = (data.applications ?? []).map(a => ({
    id: a._id,
    name: a.appName,
    repo: a.repository?.htmlUrl ?? a.repository?.cloneUrl ?? null,
    defaultBranch: a.repository?.defaultBranch ?? null,
    workflows: Object.entries(a.workflows ?? {}).map(([id, w]) => ({id, name: w?.name ?? id})),
  }));
  console.log(JSON.stringify({count: apps.length, apps}, null, 2));
}

async function cmdTrigger(token, flags) {
  const appId = String(flags.app || '').trim();
  const workflowId = String(flags.workflow || '').trim();
  const branch = String(flags.branch || '').trim();
  if (!appId || !workflowId || !branch) {
    throw new Error('Usage: node scripts/ios-codemagic.mjs trigger --app <appId> --workflow <workflowId> --branch <branch>');
  }
  const res = await cmFetch('/builds', token, {
    method: 'POST',
    body: JSON.stringify({appId, workflowId, branch}),
  });
  console.log(JSON.stringify({buildId: res.buildId, appId, workflowId, branch}, null, 2));
}

async function getBuildSummary(token, buildId) {
  const data = await cmFetch(`/builds/${encodeURIComponent(buildId)}`, token);
  const b = data.build ?? data;
  const artefacts = (b.artefacts ?? []).map(a => ({
    name: a.name,
    type: a.type,
    size: a.size,
    url: a.url,
  }));
  return {
    buildId: b._id ?? buildId,
    status: b.status,
    branch: b.branch,
    workflowId: b.fileWorkflowId ?? b.workflowId,
    startedAt: b.startedAt,
    finishedAt: b.finishedAt,
    artefacts,
  };
}

async function cmdStatus(token, flags) {
  const buildId = flags._pos[0];
  if (!buildId) throw new Error('Usage: node scripts/ios-codemagic.mjs status <buildId> [--wait]');
  const terminal = new Set(['finished', 'failed', 'canceled', 'timeout', 'warning']);
  let summary = await getBuildSummary(token, buildId);
  if (flags.wait) {
    const maxPolls = 90;
    for (let i = 0; i < maxPolls && !terminal.has(summary.status); i++) {
      await new Promise(r => setTimeout(r, 15_000));
      summary = await getBuildSummary(token, buildId);
    }
  }
  console.log(JSON.stringify(summary, null, 2));
  if (summary.status === 'failed' || summary.status === 'canceled' || summary.status === 'timeout') process.exitCode = 1;
}

const BUILD_ID = /^[A-Za-z0-9_-]{6,64}$/;

async function cmdDownload(token, flags) {
  const buildId = flags._pos[0];
  if (!buildId) throw new Error('Usage: node scripts/ios-codemagic.mjs download <buildId> [--bundle-id <id>] [--flavor dev|stg] [--commit <sha>]');
  // The build id becomes a directory name: validate it so it can never traverse out of .state/ios-builds/.
  if (!BUILD_ID.test(buildId)) throw new Error('Invalid build id (expected 6-64 chars of A-Z a-z 0-9 _ -)');
  if (flags.out) throw new Error('--out is no longer supported: builds are always written to .state/ios-builds/<buildId>/');
  const flavor = flags.flavor ?? null;
  if (flavor !== null && !['dev', 'stg'].includes(flavor)) throw new Error('--flavor must be dev or stg');
  const summary = await getBuildSummary(token, buildId);
  const ipas = summary.artefacts.filter(a => /\.ipa$/i.test(String(a.name ?? '')) && a.url);
  if (!ipas.length) throw new Error(`No .ipa artifact found on build ${buildId} (status: ${summary.status})`);
  const buildsRoot = path.join(ROOT, '.state', 'ios-builds');
  const outDir = path.join(buildsRoot, buildId);
  fs.mkdirSync(outDir, {recursive: true, mode: 0o700});
  if (fs.lstatSync(outDir).isSymbolicLink() || !fs.realpathSync(outDir).startsWith(fs.realpathSync(buildsRoot) + path.sep)) {
    throw new Error('Refusing to write outside .state/ios-builds/');
  }
  const downloaded = [];
  for (const art of ipas) {
    const parsed = new URL(art.url);
    const expiresAt = Math.floor(Date.now() / 1000) + 600;
    const pub = await cmFetch(`${parsed.pathname}/public-url`, token, {
      method: 'POST',
      body: JSON.stringify({expiresAt}),
    });
    const downloadUrl = pub.url;
    if (!downloadUrl) throw new Error(`Missing public download URL for ${art.name}`);
    const r = await fetch(downloadUrl, {signal: AbortSignal.timeout(180_000)});
    if (!r.ok) throw new Error(`Artifact download failed (${r.status}) for ${art.name}`);
    const buf = Buffer.from(await r.arrayBuffer());
    const safeName = path.basename(art.name).replace(/[^a-zA-Z0-9._-]/g, '_');
    const dest = path.join(outDir, safeName);
    fs.writeFileSync(dest, buf, {flag: 'w', mode: 0o600});
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    downloaded.push({name: safeName, bytes: buf.length, sha256});
  }
  // Producer-neutral v1 manifest: basenames only (no absolute paths), same shape the Mac mini will write.
  const manifest = {
    schemaVersion: 1, producer: 'codemagic', buildId, bundleId: flags['bundle-id'] ?? null, flavor,
    status: summary.status, branch: summary.branch ?? null, sourceCommit: flags.commit ?? null,
    createdAt: new Date().toISOString(), files: downloaded,
  };
  fs.writeFileSync(path.join(outDir, 'build-artifact.json'), JSON.stringify(manifest, null, 2) + '\n');
  console.log(JSON.stringify(manifest, null, 2));
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === '--help' || cmd === '-h') {
    console.log('Usage: node scripts/ios-codemagic.mjs <apps|trigger|status|download> [options]');
    return;
  }
  const flags = parseFlags(rest);
  const token = await loadToken();
  if (cmd === 'apps') return cmdApps(token);
  if (cmd === 'trigger') return cmdTrigger(token, flags);
  if (cmd === 'status') return cmdStatus(token, flags);
  if (cmd === 'download') return cmdDownload(token, flags);
  throw new Error(`Unknown command "${cmd}". Choose: apps, trigger, status, download`);
}

main().catch(err => {
  console.error(err?.message ?? String(err));
  process.exit(1);
});
