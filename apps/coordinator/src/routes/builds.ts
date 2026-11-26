import crypto from 'node:crypto';
import type {FastifyInstance} from 'fastify';
import type {Readable} from 'node:stream';
import {ownsJob, admin} from '../auth/guards.ts';
import {audit} from '../services/audit.ts';
import {createJob} from '../services/job-create.ts';
import {resolveProject} from '../services/qa-platform.ts';
import {deleteObject, getEvidence, putStreamHashed} from '../storage.ts';
import type {Deps} from './types.ts';

/** Largest accepted APK. The coordinator streams it (384 MB container); nothing here buffers the file. */
export const MAX_BUILD_BYTES = 1.5 * 1024 ** 3;
const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const fail = (message: string, statusCode = 400) => Object.assign(Error(message), {statusCode});

export function safeBuildName(raw: unknown) {
  const base = String(raw ?? '').split(/[\\/]/).pop()!.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '').slice(0, 120);
  if (!/\.apk$/i.test(base) || base.length < 5) throw fail('Only .apk files can be uploaded (fileName must end in .apk)');
  return base;
}

/** First-chunk guard: the file must start with the ZIP local-header magic, and never exceed the cap. Throws a 4xx. */
export function inspectBuildChunk(chunk: Buffer, seenBefore: number, head: {buf: Buffer}) {
  if (seenBefore + chunk.length > MAX_BUILD_BYTES) throw fail('Build is larger than the 1.5 GB limit', 413);
  if (head.buf.length < 4) {
    head.buf = Buffer.concat([head.buf, chunk.subarray(0, 4 - head.buf.length)]);
    if (head.buf.length >= 4 && !head.buf.equals(ZIP_MAGIC)) throw fail('This file is not an APK (it is not a ZIP archive)');
  }
}

/** Reflect finished apk-import jobs onto their upload rows (ready / rejected + plain-English reason). */
async function syncUploads(db: Deps['db'], projectId: string) {
  await db.query(
    `UPDATE build_uploads u SET status=CASE WHEN j.status='passed' THEN 'ready' ELSE 'rejected' END,
       reason=CASE WHEN j.status='passed' THEN NULL ELSE left(COALESCE(j.result->>'summary','The import did not complete'), 500) END
     FROM jobs j WHERE u.job_id=j.id AND u.project_id=$1 AND u.status='verifying' AND j.status IN ('passed','failed','blocked','cancelled')`, [projectId]);
}

export async function buildRoutes(app: FastifyInstance, deps: Deps) {
  const {db} = deps;

  // Streamed upload of an APK built elsewhere. Creates the apk-import job that verifies it on the worker.
  app.post('/api/v1/projects/:name/builds/upload', async (req: any, reply) => {
    admin(req);
    const body = req.body as Readable;
    const drain = () => body?.resume?.();
    try {
      if (typeof body?.pipe !== 'function') throw fail('Send the APK as application/octet-stream');
      const project = await resolveProject(db, req.params.name);
      const fileName = safeBuildName(req.query?.fileName);
      const envName = String(req.query?.environment ?? 'local');
      const env = (await db.query('SELECT id,name,kind FROM environments WHERE project_id=$1 AND name=$2', [project.id, envName])).rows[0];
      if (!env) throw fail('Unknown environment for this project');
      if (env.kind === 'production') throw fail('Builds cannot be uploaded to a production environment', 403);
      const declared = Number(req.headers['content-length']);
      if (Number.isFinite(declared) && declared > MAX_BUILD_BYTES) throw fail('Build is larger than the 1.5 GB limit', 413);
      const uploadId = crypto.randomUUID();
      const key = `builds/${uploadId}/${fileName}`;
      const head = {buf: Buffer.alloc(0)};
      const stored = await putStreamHashed({key, body, mime: 'application/vnd.android.package-archive', inspect: (c, seen) => inspectBuildChunk(c, seen, head), bucket: deps.bucket, client: deps.s3});
      if (stored.size < 4 || head.buf.length < 4) {
        await deleteObject(key, deps.bucket, deps.s3).catch(() => {});
        throw fail('This file is not an APK (it is empty or too short)');
      }
      await db.query('INSERT INTO build_uploads(id,project_id,file_name,size_bytes,sha256,object_key,status,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
        [uploadId, project.id, fileName, stored.size, stored.sha256, key, 'uploaded', 'admin']);
      const created = await createJob(db, {projectId: project.id, engine: 'apk-import', environment: env.name, maxAttempts: 1,
        input: {uploadId, sha256: stored.sha256, size: stored.size, fileName}}, 'admin');
      if (created.denied) {
        await deleteObject(key, deps.bucket, deps.s3).catch(() => {});
        await db.query('DELETE FROM build_uploads WHERE id=$1', [uploadId]);
        return reply.code(403).send(created.denied);
      }
      await db.query("UPDATE build_uploads SET job_id=$2, status='verifying' WHERE id=$1", [uploadId, created.job.id]);
      await audit(db, 'admin', 'build.upload', project.name, {uploadId, jobId: created.job.id, fileName, size: stored.size, sha256: stored.sha256, environment: env.name});
      return {uploadId, jobId: created.job.id, sha256: stored.sha256, size: stored.size};
    } catch (e: any) {
      drain();
      if (e.statusCode === 413) reply.header('Connection', 'close');
      throw e;
    }
  });

  // Upload status (the dashboard polls this after the bytes are in): verifying / ready / rejected with the reason.
  app.get('/api/v1/projects/:name/builds/uploads/:id', async (req: any) => {
    admin(req);
    const project = await resolveProject(db, req.params.name);
    await syncUploads(db, project.id);
    const u = (await db.query(
      `SELECT u.id,u.file_name,u.size_bytes,u.sha256,u.status,u.reason,u.job_id,u.created_at,j.status AS job_status,j.result->'details' AS details
       FROM build_uploads u LEFT JOIN jobs j ON j.id=u.job_id WHERE u.id=$1 AND u.project_id=$2`, [req.params.id, project.id])).rows[0];
    if (!u) throw fail('Unknown upload', 404);
    return {uploadId: u.id, jobId: u.job_id, fileName: u.file_name, size: Number(u.size_bytes), sha256: u.sha256, status: u.status, reason: u.reason, jobStatus: u.job_status,
      packageName: u.details?.packageName ?? null, versionName: u.details?.versionName ?? null, createdAt: u.created_at};
  });

  // Usable builds for the picker: passed local builds and passed (verified) uploads, newest first.
  app.get('/api/v1/projects/:name/builds', async (req: any) => {
    admin(req);
    const project = await resolveProject(db, req.params.name);
    await syncUploads(db, project.id);
    const rows = (await db.query(
      `SELECT j.id,j.engine,j.created_at,j.result->'details' AS d,e.name AS environment
       FROM jobs j LEFT JOIN environments e ON e.id=j.environment_id
       WHERE j.project_id=$1 AND j.engine IN ('flutter-build','apk-import') AND j.status='passed' AND j.result->'details'->>'sha256' IS NOT NULL
         AND ($2::text IS NULL OR e.name=$2)
         AND (j.engine<>'apk-import' OR EXISTS (SELECT 1 FROM build_uploads u WHERE u.id::text=j.input->>'uploadId'))
       ORDER BY j.created_at DESC LIMIT 50`, [project.id, req.query?.environment ?? null])).rows;
    return rows.map(r => ({jobId: r.id, source: r.engine === 'apk-import' ? 'uploaded' : 'built', fileName: r.d.fileName ?? r.d.apkFile ?? null, packageName: r.d.packageName ?? null,
      versionName: r.d.versionName ?? null, mode: r.d.mode ?? 'debug', sha256: r.d.sha256, abis: r.d.abis ?? [], environment: r.environment, createdAt: r.created_at}));
  });

  // Removes the stored object and the upload record. Worker spool copies are left to retention (nothing running is disturbed);
  // the build disappears from the picker and no new import can fetch it.
  app.delete('/api/v1/projects/:name/builds/uploads/:id', async (req: any) => {
    admin(req);
    const project = await resolveProject(db, req.params.name);
    const u = (await db.query('SELECT * FROM build_uploads WHERE id=$1 AND project_id=$2', [req.params.id, project.id])).rows[0];
    if (!u) throw fail('Unknown upload', 404);
    await deleteObject(u.object_key, deps.bucket, deps.s3).catch(() => {});
    await db.query('DELETE FROM build_uploads WHERE id=$1', [u.id]);
    await audit(db, 'admin', 'build.upload.delete', project.name, {uploadId: u.id, fileName: u.file_name, sha256: u.sha256});
    return {ok: true};
  });

  // Worker fetch for the apk-import job it currently holds (fenced). Streams the object; never buffered.
  app.get('/api/v1/jobs/:id/build-upload', async (req: any, reply) => {
    if (req.identity?.role !== 'worker') throw fail('Worker role required', 403);
    const job = await ownsJob(db, req, req.params.id);
    if (job.engine !== 'apk-import' || job.status !== 'running') throw fail('Job is not a running apk-import', 409);
    const u = (await db.query('SELECT * FROM build_uploads WHERE id::text=$1 AND project_id=$2', [String(job.input?.uploadId ?? ''), job.project_id])).rows[0];
    if (!u) throw fail('Upload no longer exists', 404);
    const object = await getEvidence(u.object_key);
    reply.header('Content-Length', String(u.size_bytes)).header('X-Content-Type-Options', 'nosniff').type('application/octet-stream');
    return reply.send(object.Body);
  });
}
