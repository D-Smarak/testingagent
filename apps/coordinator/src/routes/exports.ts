import crypto from 'node:crypto';
import type {FastifyInstance, FastifyReply} from 'fastify';
import {z} from 'zod';
import {config, digest} from '../config.ts';
import {admin} from '../auth/guards.ts';
import {audit} from '../services/audit.ts';
import {
  archiveEntries, buildFindingItem, buildRunItem, evidenceJobIds, exportStamp, resolveSelection, s3Reader, selectionDataClass, tarGzStream,
  type ObjectReader, type Resolved,
} from '../services/export-bundle.ts';
import {
  assertShareDirReady, listHandoffs, newShareToken, onHostRequest, readHandoff, removeShareLinkFile, shareDir, shareForToken, syncHandoffs,
  writeDrop, writeShareLinkFile, type ShareRow,
} from '../services/shares.ts';
import {exportRedact, exportSelectionSchema, safeName, scopeAllows, shareCreateSchema, shareStatus, type ShareScope} from '../../../../packages/contracts/src/export-bundle.ts';
import type {Deps} from './types.ts';

/**
 * D-42 export and share.
 *
 * Admin (dashboard): single finding / single run archives, batch archives (ids and/or filter), a shared-folder drop,
 * a handoffs mirror, and share tokens (create, list, revoke).
 * Share holders (T3 Code on this host): /share/v1/<token>/… read-only, scoped, expiring, revocable, loopback only.
 * /share/v1 is outside /api/v1, so the admin/worker/developer auth hook does not apply; these handlers authenticate the
 * share token themselves and never accept a cookie.
 */

const IMAGE = /\.(png|jpe?g|webp)$/i;
const flag = (v: unknown, dflt = true) => (v === undefined ? dflt : !['0', 'false', 'no'].includes(String(v).toLowerCase()));
const localBase = () => `http://127.0.0.1:${config.port}`;

function sendArchive(reply: FastifyReply, fileName: string, stream: NodeJS.ReadableStream) {
  reply
    .header('Content-Disposition', `attachment; filename="${fileName}"`)
    .header('X-Content-Type-Options', 'nosniff')
    .header('Cache-Control', 'no-store')
    .type('application/gzip');
  return reply.send(stream);
}

export async function exportRoutes(app: FastifyInstance, deps: Deps) {
  const {db} = deps;
  const read: ObjectReader = s3Reader(deps.s3, deps.bucket);

  /* ---------- admin: single exports ---------- */

  app.get('/api/v1/exports/incidents/:id', async (req: any, reply) => {
    admin(req);
    const id = z.uuid().parse(req.params.id);
    const opts = {includeScreenshots: flag(req.query?.screenshots), includeLogs: flag(req.query?.logs)};
    if (String(req.query?.format ?? '') === 'md') {
      const item = await buildFindingItem(db, read, id, {...opts, budget: {remaining: Infinity}, listOnly: true});
      return reply.type('text/markdown; charset=utf-8').header('Cache-Control', 'no-store').send(item.entries[0].data.toString('utf8'));
    }
    const exists = (await db.query('SELECT 1 FROM incidents WHERE id=$1', [id])).rowCount;
    if (!exists) return reply.code(404).send({error: 'Unknown finding'});
    const root = `testingagent-finding-${id.slice(0, 8)}-${exportStamp()}`;
    await audit(db, 'admin', 'export.finding', id, opts);
    return sendArchive(reply, `${root}.tar.gz`, tarGzStream(archiveEntries(db, read, {incidentIds: [id], jobIds: [], truncated: 0}, {...opts, root})));
  });

  app.get('/api/v1/exports/jobs/:id', async (req: any, reply) => {
    admin(req);
    const id = z.uuid().parse(req.params.id);
    const opts = {includeScreenshots: flag(req.query?.screenshots), includeLogs: flag(req.query?.logs)};
    if (String(req.query?.format ?? '') === 'md') {
      const item = await buildRunItem(db, read, id, {...opts, budget: {remaining: Infinity}, listOnly: true});
      return reply.type('text/markdown; charset=utf-8').header('Cache-Control', 'no-store').send(item.entries[0].data.toString('utf8'));
    }
    const exists = (await db.query('SELECT 1 FROM jobs WHERE id=$1', [id])).rowCount;
    if (!exists) return reply.code(404).send({error: 'Unknown run'});
    // A run bundle also carries the run's findings, so one click gives the whole story.
    const incidentIds = (await db.query('SELECT id FROM incidents WHERE job_id=$1 OR last_job_id=$1 ORDER BY severity NULLS LAST LIMIT 50', [id])).rows.map(r => r.id);
    const root = `testingagent-run-${id.slice(0, 8)}-${exportStamp()}`;
    await audit(db, 'admin', 'export.run', id, {...opts, findings: incidentIds.length});
    return sendArchive(reply, `${root}.tar.gz`, tarGzStream(archiveEntries(db, read, {incidentIds, jobIds: [id], truncated: 0}, {...opts, root})));
  });

  /* ---------- admin: batch ---------- */

  const resolveBody = async (body: unknown) => {
    const sel = exportSelectionSchema.parse(body ?? {});
    return {sel, resolved: await resolveSelection(db, sel)};
  };

  app.post('/api/v1/exports/preview', async (req: any) => {
    admin(req);
    const {resolved} = await resolveBody(req.body);
    const [incidents, jobs] = await Promise.all([
      resolved.incidentIds.length ? db.query('SELECT id,title,severity,status,location,COALESCE(last_job_id,job_id) AS job_id FROM incidents WHERE id=ANY($1::uuid[])', [resolved.incidentIds]) : {rows: []},
      resolved.jobIds.length ? db.query('SELECT id,engine,status,created_at FROM jobs WHERE id=ANY($1::uuid[])', [resolved.jobIds]) : {rows: []},
    ]);
    const dataClass = await selectionDataClass(db, await evidenceJobIds(db, resolved));
    return {
      incidents: incidents.rows.map((r: any) => ({...r, title: exportRedact(r.title)})), jobs: jobs.rows, truncated: resolved.truncated, dataClass,
      shareDir: shareDir(),
    };
  });

  app.post('/api/v1/exports/batch', async (req: any, reply) => {
    admin(req);
    const {sel, resolved} = await resolveBody(req.body);
    const root = `testingagent-export-${sel.label ? safeName(sel.label, 30) + '-' : ''}${exportStamp()}`;
    await audit(db, 'admin', 'export.batch', null, {findings: resolved.incidentIds.length, runs: resolved.jobIds.length, truncated: resolved.truncated});
    return sendArchive(reply, `${root}.tar.gz`, tarGzStream(archiveEntries(db, read, resolved, {...sel, root})));
  });

  /** Write the same bundle as plain files into the shared folder T3 Code reads. Also refreshes the handoffs mirror. */
  app.post('/api/v1/exports/drop', async (req: any) => {
    admin(req);
    assertShareDirReady();
    const {sel, resolved} = await resolveBody(req.body);
    const root = `${exportStamp()}-${safeName(sel.label ?? 'export', 30)}`;
    const result = await writeDrop(archiveEntries(db, read, resolved, {...sel, root}));
    let handoffs = 0;
    try { handoffs = syncHandoffs().files; } catch { /* the drop itself succeeded */ }
    await audit(db, 'admin', 'export.drop', null, {folder: result.folder, files: result.files, findings: resolved.incidentIds.length, runs: resolved.jobIds.length});
    return {...result, handoffs, truncated: resolved.truncated};
  });

  app.post('/api/v1/exports/handoffs-sync', async (req: any) => {
    admin(req);
    const r = syncHandoffs();
    await audit(db, 'admin', 'export.handoffs-sync', null, r);
    return r;
  });

  app.get('/api/v1/exports/status', async (req: any) => {
    admin(req);
    let ready = true, problem = '';
    try { assertShareDirReady(); } catch (e: any) { ready = false; problem = e.message; }
    return {shareDir: shareDir(), ready, problem, handoffs: listHandoffs().length, shareBaseUrl: `${localBase()}/share/v1/<token>`};
  });

  /* ---------- admin: share tokens ---------- */

  app.post('/api/v1/shares', async (req: any) => {
    admin(req);
    const b = shareCreateSchema.parse(req.body ?? {});
    const resolved: Resolved = b.selection.incidentIds.length || b.selection.jobIds.length || b.selection.filter
      ? await resolveSelection(db, b.selection) : {incidentIds: [], jobIds: [], truncated: 0};
    const evidence = await evidenceJobIds(db, resolved);
    const dataClass = await selectionDataClass(db, evidence);
    const scope: ShareScope & {evidenceJobIds: string[]} = {
      incidentIds: resolved.incidentIds, jobIds: resolved.jobIds, handoffs: b.handoffs,
      includeScreenshots: b.selection.includeScreenshots, includeLogs: b.selection.includeLogs, evidenceJobIds: evidence,
    };
    const id = crypto.randomUUID(), token = newShareToken();
    const row = (await db.query(
      `INSERT INTO export_shares(id,label,token_hash,scope,data_class,created_by,expires_at)
       VALUES($1,$2,$3,$4,$5,'admin',now() + make_interval(hours => $6::int)) RETURNING id,label,data_class,created_at,expires_at`,
      [id, b.label, digest(token), scope, dataClass, b.expiresInHours])).rows[0];
    const url = `${localBase()}/share/v1/${token}`;
    let linkFile: string | undefined;
    if (b.writeToSharedFolder) {
      linkFile = writeShareLinkFile(id, [
        `# TestingAgent share: ${exportRedact(b.label)}`, '',
        `Expires: ${new Date(row.expires_at).toISOString()}${dataClass === 1 ? '  (Class 1: stays on this host)' : ''}`, '',
        `Index:    curl -s ${url}`, `Markdown: curl -s '${url}?format=md'`, `Archive:  curl -s -o share.tar.gz ${url}/bundle.tar.gz`,
        ...(b.handoffs ? [`Handoffs: curl -s ${url}/handoffs`] : []), '',
        'Works only from this host (loopback). Revoked or expired links answer 410.', '',
      ].join('\n'));
    }
    await audit(db, 'admin', 'share.created', id, {label: b.label, findings: scope.incidentIds.length, runs: scope.jobIds.length, handoffs: b.handoffs, dataClass, expiresInHours: b.expiresInHours, linkFile: Boolean(linkFile)});
    return {...row, token, url, linkFile, scope: {findings: scope.incidentIds.length, runs: scope.jobIds.length, handoffs: scope.handoffs}, truncated: resolved.truncated,
      note: 'Shown once. Readable only from this host (127.0.0.1); T3 Code runs on the same host.'};
  });

  app.get('/api/v1/shares', async (req: any) => {
    admin(req);
    const rows = (await db.query('SELECT id,label,scope,data_class,created_by,created_at,expires_at,revoked_at,last_read_at,read_count FROM export_shares ORDER BY created_at DESC LIMIT 200')).rows;
    return rows.map(r => ({
      id: r.id, label: r.label, dataClass: r.data_class, createdAt: r.created_at, expiresAt: r.expires_at, revokedAt: r.revoked_at, lastReadAt: r.last_read_at, reads: r.read_count,
      status: shareStatus(r), findings: r.scope?.incidentIds?.length ?? 0, runs: r.scope?.jobIds?.length ?? 0, handoffs: Boolean(r.scope?.handoffs),
    }));
  });

  app.post('/api/v1/shares/:id/revoke', async (req: any, reply) => {
    admin(req);
    const id = z.uuid().parse(req.params.id);
    const r = await db.query('UPDATE export_shares SET revoked_at=now() WHERE id=$1 AND revoked_at IS NULL RETURNING id,label,revoked_at', [id]);
    if (!r.rowCount) return reply.code(404).send({error: 'Unknown or already revoked share'});
    removeShareLinkFile(id);
    await audit(db, 'admin', 'share.revoked', id, {label: r.rows[0].label});
    return r.rows[0];
  });

  /* ---------- share holders (T3 Code, same host) ---------- */

  /** Resolve the share for a request or send the refusal. Order: on-host first, then token. */
  const gate = async (req: any, reply: FastifyReply): Promise<ShareRow | undefined> => {
    reply.header('Cache-Control', 'no-store').header('X-Content-Type-Options', 'nosniff').header('Referrer-Policy', 'no-referrer');
    // A share link is its own credential: requests that also carry an admin, worker or developer credential are refused,
    // so no other role can reach data through these routes and no handler work runs for them.
    if (req.headers.authorization || /\bta_session=/.test(String(req.headers.cookie ?? ''))) { reply.code(403).send({error: 'Share links take no Authorization header or session cookie'}); return; }
    if (!onHostRequest(req)) { reply.code(403).send({error: 'Shares are readable only from this host (loopback), never through a proxy or the tailnet'}); return; }
    const {share, status} = await shareForToken(db, String(req.params.token ?? ''));
    if (!share) { reply.code(status === 'unknown' ? 404 : 410).send({error: status === 'unknown' ? 'Unknown share' : `Share ${status}`}); return; }
    await db.query('UPDATE export_shares SET read_count=read_count+1, last_read_at=now() WHERE id=$1', [share.id]);
    return share;
  };
  const scopeOf = (s: ShareRow) => ({
    incidentIds: s.scope?.incidentIds ?? [], jobIds: s.scope?.jobIds ?? [], handoffs: s.scope?.handoffs === true,
    includeScreenshots: s.scope?.includeScreenshots !== false, includeLogs: s.scope?.includeLogs !== false, evidenceJobIds: s.scope?.evidenceJobIds ?? [],
  });

  app.get('/share/v1/:token', async (req: any, reply) => {
    const share = await gate(req, reply);
    if (!share) return reply;
    const sc = scopeOf(share), base = `${localBase()}/share/v1/${req.params.token}`;
    const [incidents, jobs] = await Promise.all([
      sc.incidentIds.length ? db.query('SELECT id,title,severity,status,location FROM incidents WHERE id=ANY($1::uuid[])', [sc.incidentIds]) : {rows: []},
      sc.jobIds.length ? db.query('SELECT id,engine,status,created_at FROM jobs WHERE id=ANY($1::uuid[])', [sc.jobIds]) : {rows: []},
    ]);
    const index = {
      label: share.label, dataClass: share.data_class, expiresAt: share.expires_at,
      note: share.data_class === 1 ? 'Class 1 (staging/live): stays on this host; never commit, PR, hand off or paste into a hosted model other than CONTRACTS.md §6 allows.' : 'Class 0 (synthetic).',
      bundle: `${base}/bundle.tar.gz`,
      findings: incidents.rows.map((i: any) => ({id: i.id, title: exportRedact(i.title), severity: i.severity, status: i.status, location: exportRedact(i.location ?? ''),
        summary: `${base}/findings/${i.id}/summary.md`, bundle: `${base}/findings/${i.id}/bundle.tar.gz`})),
      runs: jobs.rows.map((j: any) => ({id: j.id, engine: j.engine, status: j.status, createdAt: j.created_at, summary: `${base}/runs/${j.id}/summary.md`, bundle: `${base}/runs/${j.id}/bundle.tar.gz`})),
      handoffs: sc.handoffs ? `${base}/handoffs` : null,
    };
    if (String(req.query?.format ?? '') !== 'md') return index;
    const md = [`# TestingAgent share: ${exportRedact(share.label)}`, '', `Expires ${new Date(share.expires_at).toISOString()}. ${index.note}`, '',
      `Everything: \`curl -s -o share.tar.gz ${index.bundle}\``, '',
      ...(index.findings.length ? ['## Findings', '', ...index.findings.map(f => `- [${f.severity ?? '—'}] ${f.title}: ${f.summary}`), ''] : []),
      ...(index.runs.length ? ['## Runs', '', ...index.runs.map(r => `- ${r.engine} ${r.status} (${r.id.slice(0, 8)}): ${r.summary}`), ''] : []),
      ...(index.handoffs ? ['## Handoffs', '', `${index.handoffs} (list), ${index.handoffs}/<name>.md (one file)`, ''] : [])].join('\n');
    return reply.type('text/markdown; charset=utf-8').send(md);
  });

  app.get('/share/v1/:token/bundle.tar.gz', async (req: any, reply) => {
    const share = await gate(req, reply);
    if (!share) return reply;
    const sc = scopeOf(share);
    if (!sc.incidentIds.length && !sc.jobIds.length) return reply.code(404).send({error: 'This share has no findings or runs'});
    const root = `testingagent-share-${safeName(share.label, 30)}-${exportStamp()}`;
    return sendArchive(reply, `${root}.tar.gz`, tarGzStream(archiveEntries(db, read, {incidentIds: sc.incidentIds, jobIds: sc.jobIds, truncated: 0},
      {includeScreenshots: sc.includeScreenshots, includeLogs: sc.includeLogs, label: share.label, root})));
  });

  for (const kind of ['findings', 'runs'] as const) {
    app.get(`/share/v1/:token/${kind}/:id/:file`, async (req: any, reply) => {
      const share = await gate(req, reply);
      if (!share) return reply;
      const sc = scopeOf(share), id = String(req.params.id), file = String(req.params.file);
      if (!scopeAllows(sc, kind === 'findings' ? 'incident' : 'job', id)) return reply.code(404).send({error: 'Not in this share'});
      const opts = {includeScreenshots: sc.includeScreenshots, includeLogs: sc.includeLogs};
      if (file === 'summary.md') {
        const item = kind === 'findings'
          ? await buildFindingItem(db, read, id, {...opts, budget: {remaining: Infinity}, listOnly: true})
          : await buildRunItem(db, read, id, {...opts, budget: {remaining: Infinity}, listOnly: true});
        return reply.type('text/markdown; charset=utf-8').send(item.entries[0].data.toString('utf8'));
      }
      if (file !== 'bundle.tar.gz') return reply.code(404).send({error: 'Use summary.md or bundle.tar.gz'});
      const root = `testingagent-${kind === 'findings' ? 'finding' : 'run'}-${id.slice(0, 8)}-${exportStamp()}`;
      const r = kind === 'findings' ? {incidentIds: [id], jobIds: [], truncated: 0} : {incidentIds: [], jobIds: [id], truncated: 0};
      return sendArchive(reply, `${root}.tar.gz`, tarGzStream(archiveEntries(db, read, r, {...opts, label: share.label, root})));
    });
  }

  /** One screenshot of a shared finding or run (images only; logs are served only as redacted excerpts in bundles). */
  app.get('/share/v1/:token/artifacts/:id', async (req: any, reply) => {
    const share = await gate(req, reply);
    if (!share) return reply;
    const sc = scopeOf(share);
    if (!sc.includeScreenshots) return reply.code(404).send({error: 'Screenshots are not part of this share'});
    const a = (await db.query("SELECT id,job_id,name,mime,size,object_key FROM artifacts WHERE id=$1 AND status='available'", [z.uuid().parse(req.params.id)])).rows[0];
    if (!a || !sc.evidenceJobIds.includes(a.job_id) || !IMAGE.test(String(a.name))) return reply.code(404).send({error: 'Not in this share'});
    const buf = await read(a.object_key, {maxBytes: 16 * 1024 ** 2});
    if (!buf) return reply.code(404).send({error: 'Artifact unavailable'});
    return reply.header('Content-Security-Policy', "default-src 'none'; sandbox").header('Content-Disposition', `inline; filename="${safeName(a.name, 80)}"`).type(String(a.mime)).send(buf);
  });

  app.get('/share/v1/:token/handoffs', async (req: any, reply) => {
    const share = await gate(req, reply);
    if (!share) return reply;
    if (!scopeAllows(scopeOf(share), 'handoffs')) return reply.code(404).send({error: 'Handoffs are not part of this share'});
    const base = `${localBase()}/share/v1/${req.params.token}/handoffs`;
    return listHandoffs().map(h => ({...h, url: `${base}/${h.name}`}));
  });

  app.get('/share/v1/:token/handoffs/:name', async (req: any, reply) => {
    const share = await gate(req, reply);
    if (!share) return reply;
    if (!scopeAllows(scopeOf(share), 'handoffs')) return reply.code(404).send({error: 'Handoffs are not part of this share'});
    const text = readHandoff(String(req.params.name));
    if (text == null) return reply.code(404).send({error: 'Unknown handoff'});
    return reply.type('text/markdown; charset=utf-8').send(text);
  });
}
