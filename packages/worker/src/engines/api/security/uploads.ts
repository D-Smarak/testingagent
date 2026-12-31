import {pick} from '../auth.ts';
import {conclusive, tokens, tryRequest} from '../common.ts';
import {KEPT, MARK, goodFile, jpegWithDetails, multipart, wrongFiles, type TestFile} from './files.ts';
import {isHtml, probeAt, succeeded, type Setup, type SuiteResult} from './context.ts';

/** Whether a browser that opens this answer would run a script in it. */
export function runsScripts(r: {status: number; headers: Record<string, string>; text: string}) {
  if (!succeeded(r.status) || /^\s*attachment\b/i.test(r.headers['content-disposition'] ?? '')) return false;
  if (/(^|;)\s*sandbox\s*(;|$)/i.test(r.headers['content-security-policy'] ?? '') || !/<script/i.test(r.text)) return false;
  const type = r.headers['content-type'] ?? '';
  return isHtml(r) || /^image\/svg\+xml\b/i.test(type) || !type; // Without a type the browser guesses.
}

/** Sends every declared upload a harmless file first, then files that must not get through. */
export async function uploadSuite(s: Setup): Promise<SuiteResult> {
  if (!s.security.uploads.length) return {report: {}, summary: '', blocked: 'The API target declares no `security.uploads`'};
  const roles = [...new Set(s.security.uploads.flatMap(u => [u.role, ...(u.private ? [u.private.stranger] : [])]))];
  const {tokens: sessions, missing} = await tokens(s.job, s.client, roles), rows: Record<string, unknown>[] = [];
  let tried = 0;
  for (const u of s.security.uploads) {
    const at = `${u.method} ${u.path}`, tries: Record<string, unknown>[] = [];
    rows.push({name: u.name, request: at, tries});
    if (!sessions[u.role]) { s.block(probeAt(at, 'dangerous-file-accepted'), `${u.name}: no session for ${u.role}`); continue; }
    const upload = async (file: TestFile) => {
      const form = u.field ? multipart(u.field, file, u.fields) : {body: file.data, type: file.type};
      const r = await tryRequest(s.client, u.method, u.path, {body: form.body, headers: {'content-type': form.type}, token: sessions[u.role], identity: u.role, timeoutMs: 60_000});
      return {status: r.status, view: succeeded(r.status) ? viewOf(r.json) : undefined};
    };
    // An address on another host, such as a file store, is outside the target and stays unopened.
    const own = (address: unknown) => {
      if (typeof address !== 'string' || !address) return undefined;
      const url = new URL(address, s.client.origin);
      return url.origin === new URL(s.client.origin).origin ? url.pathname + url.search : undefined;
    };
    const viewOf = (json: any) => {
      const value = pick(json, (u.urlField ?? u.idField)!);
      if (typeof value !== 'string' && typeof value !== 'number') return undefined;
      return u.view ? u.view.replace('{id}', encodeURIComponent(String(value))) : own(value);
    };
    const get = (view: string, role?: string) => tryRequest(s.client, 'GET', view, {token: role && sessions[role], identity: role ?? 'visitor', headers: {accept: '*/*'}});
    const open = async (view: string, role?: string) => {
      const r = await get(view, role), next = u.linkField && succeeded(r.status) ? own(pick(r.json, u.linkField)) : undefined;
      return next ? get(next, role) : r;
    };

    const good = await upload(goodFile(u.accepts)), shown = good.view ? await open(good.view, u.role) : undefined;
    tries.push({file: 'the right one', status: good.status, shown: shown?.status ?? null});
    if (!succeeded(good.status)) { s.block(probeAt(at, 'dangerous-file-accepted'), `${u.name}: the right file was refused (HTTP ${good.status})`); continue; }
    tried++;
    if (u.private) {
      const cls = probeAt(at, 'private-file-exposed');
      if (!good.view || !shown || !succeeded(shown.status)) s.block(cls, `${u.name}: the owner could not open the file (${shown?.status ?? 'no address'})`);
      else for (const who of [undefined, u.private.stranger]) {
        if (who && !sessions[who]) { s.block(cls, `${u.name}: no session for ${who}`); continue; }
        const r = await open(good.view, who);
        tries.push({file: 'the right one', openedBy: who ?? 'visitor', status: r.status});
        if (succeeded(r.status)) s.fail(cls, 'P1', who ?? 'visitor', `${u.name}: ${who ?? 'a visitor'} can open a private file`);
        else if (conclusive(r.status)) s.pass(cls);
        else s.block(cls, `${u.name}: no answer that says it (HTTP ${r.status})`);
      }
    }
    for (const file of wrongFiles(u.accepts)) {
      const sent = await upload(file), r = sent.view ? await open(sent.view, u.role) : undefined;
      const row = {file: file.what, status: sent.status, servedAs: r?.headers['content-type'] ?? null, opened: r?.status ?? null};
      tries.push(row);
      const danger = probeAt(at, 'dangerous-file-accepted'), unchecked = probeAt(at, 'file-content-not-checked');
      if (!conclusive(sent.status)) s.block(file.active ? danger : unchecked, `${u.name}, ${file.what}: no answer that says it (HTTP ${sent.status})`);
      else if (!succeeded(sent.status)) s.pass(file.active ? danger : unchecked);
      else if (r && runsScripts(r)) s.fail(danger, 'P1', file.what, `${u.name}: ${file.what} is accepted, and a browser that opens it runs its script`);
      else if (!r || !succeeded(r.status)) s.block(file.active ? danger : unchecked, `${u.name}: ${file.what} is accepted, but it could not be opened to see how it is served`);
      // Rebuilt pictures and downloads are safe; the untouched content under a false name is not what the app believes it to be.
      else if (!file.active && r.text.includes(MARK)) s.fail(unchecked, 'P3', file.what, `${u.name}: ${file.what} is accepted and kept as it is`);
      else s.pass(file.active ? danger : unchecked);
    }
    if (u.maxBytes) {
      const cls = probeAt(at, 'oversized-file-accepted'), file = goodFile(u.accepts);
      const r = await upload({...file, data: Buffer.concat([file.data, Buffer.alloc(u.maxBytes + 1 - file.data.length)])});
      tries.push({file: `${u.maxBytes + 1} bytes`, status: r.status});
      if (succeeded(r.status)) s.fail(cls, 'P2', `${u.maxBytes + 1} bytes`, `${u.name}: a file over the limit of ${u.maxBytes} bytes is accepted`);
      else if (conclusive(r.status)) s.pass(cls);
      else s.block(cls, `${u.name}: a file over the limit gets HTTP ${r.status}, not a clear refusal`);
    }
    if (u.accepts !== 'pdf') {
      const cls = probeAt(at, 'photo-details-kept'), sent = await upload({name: 'ta-photo.jpg', type: 'image/jpeg', data: jpegWithDetails()}), r = sent.view ? await open(sent.view, u.role) : undefined;
      tries.push({file: 'a photo that names its place', status: sent.status, opened: r?.status ?? null, kept: r ? r.text.includes(KEPT) : null});
      // An upload that takes no JPEG has no photo details to keep.
      if (r && succeeded(r.status)) r.text.includes(KEPT) ? s.fail(cls, 'P3', 'exif', `${u.name}: the hidden details of a photo, such as the place, stay in the file`) : s.pass(cls);
      else if (succeeded(sent.status) || !conclusive(sent.status)) s.block(cls, `${u.name}: the photo could not be looked at (upload HTTP ${sent.status}, opened ${r?.status ?? 'nowhere'})`);
    }
  }
  return {report: {uploads: rows, missingAccounts: missing}, summary: `Uploads: ${tried} of ${s.security.uploads.length} tried`, ...(tried ? {} : {blocked: 'No declared upload took its right file'})};
}
