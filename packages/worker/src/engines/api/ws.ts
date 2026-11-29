import {Agent, WebSocket} from 'undici';
import type {EngineContext} from '../types.ts';
import {apiSetup, finish} from './common.ts';
import {isLoopbackKind} from '../../../../contracts/src/environment.ts';

/** Open a socket and report whether the server keeps the session open for `holdMs`. */
function holds(url: string, dispatcher: Agent, holdMs = 2500): Promise<{opened: boolean; closeCode?: number}> {
  return new Promise(resolve => {
    let opened = false, settled = false;
    const ws = new WebSocket(url, {dispatcher} as any);
    const done = (r: {opened: boolean; closeCode?: number}) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {}
      resolve(r);
    };
    const timer = setTimeout(() => done({opened}), holdMs + 5000);
    ws.addEventListener('open', () => {
      opened = true;
      setTimeout(() => done({opened: ws.readyState === WebSocket.OPEN}), holdMs);
    });
    ws.addEventListener('close', e => done({opened: false, closeCode: (e as any).code}));
    ws.addEventListener('error', () => done({opened: false}));
  });
}

/** WebSocket authentication: anonymous and invalid-token sessions must be rejected on private endpoints. */
export async function wsAuth(job: any, signal?: AbortSignal, ctx: EngineContext = {}) {
  const {env, target, client, dir, assertions, pass, fail} = apiSetup(job, signal, ctx);
  const endpoints = target.wsAuthEndpoints ?? [];
  const insecure = isLoopbackKind(env.kind) && env.config.tls?.allowSelfSigned === true;
  const dispatcher = new Agent({connect: {rejectUnauthorized: !insecure}});
  const base = env.config.origin.replace(/^http/, 'ws');
  const report: any[] = [];
  for (const e of endpoints) {
    ctx.guard?.assertValid();
    const anon = await holds(base + e.path, dispatcher);
    const bad = await holds(base + e.path + (e.path.includes('?') ? '&' : '?') + 'token=invalid.testingagent.token', dispatcher);
    report.push({endpoint: e.name, path: e.path, anonymousHeldOpen: anon.opened, anonClose: anon.closeCode ?? null, invalidTokenHeldOpen: bad.opened, invalidClose: bad.closeCode ?? null});
    const loc = 'WS ' + e.path;
    const anonProbe = {surface: 'websocket' as const, location: loc, deviceProfile: 'anon', defectClass: 'ws-unauthenticated'};
    const badProbe = {surface: 'websocket' as const, location: loc, deviceProfile: 'invalid-token', defectClass: 'ws-invalid-token'};
    if (anon.opened) fail(anonProbe, 'P1', 'anonymous session held open', `${e.name} accepts unauthenticated WebSocket sessions`);
    else pass(anonProbe);
    if (bad.opened) fail(badProbe, 'P1', 'invalid token session held open', `${e.name} accepts an invalid token`);
    else pass(badProbe);
  }
  await dispatcher.close();
  return finish(dir, 'ws-auth-report.json', report, client, assertions, 'WebSocket authentication', {target: target.id}, !endpoints.length ? 'No WebSocket endpoints configured' : undefined);
}
