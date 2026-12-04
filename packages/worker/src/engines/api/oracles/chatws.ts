/**
 * Oracle 4: WebSocket message authorization for chat (wss://<host>/ws/chat/, JWT in the query string).
 * Test accounts only: user1 and user2 hold the conversation, host1 is the outsider.
 */
import {forgedActionAccepted, isSuccess, leakedFrames, redact, type WsEvent} from './matching.ts';
import {record, type Ctx} from './context.ts';
import {signIn} from './client.ts';

const O = 'chat-ws' as const;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

export type Sock = {frames: WsEvent[]; send: (o: unknown) => void; close: () => void; closeCode: () => number | undefined; opened: Promise<boolean>; waitFor: (pred: (f: WsEvent) => boolean, ms?: number) => Promise<WsEvent | undefined>};

export function connect(baseWs: string, token: string | undefined): Sock {
  const frames: WsEvent[] = [];
  let code: number | undefined;
  const ws = new WebSocket(`${baseWs}/ws/chat/${token === undefined ? '' : `?token=${encodeURIComponent(token)}`}`);
  const opened = new Promise<boolean>(res => { ws.onopen = () => res(true); ws.onerror = () => res(false); ws.addEventListener('close', () => res(false)); });
  ws.onmessage = e => { try { frames.push(JSON.parse(String(e.data))); } catch { frames.push({type: 'unparsed'}); } };
  ws.addEventListener('close', e => { code = (e as CloseEvent).code; });
  return {
    frames, opened, closeCode: () => code, close: () => { try { ws.close(); } catch { /* already closed */ } },
    send: o => ws.send(JSON.stringify(o)),
    async waitFor(pred, ms = 6000) {
      const end = Date.now() + ms;
      while (Date.now() < end) { const f = frames.find(pred); if (f) return f; if (code !== undefined) return undefined; await sleep(150); }
      return frames.find(pred);
    },
  };
}

export async function runChatWs(ctx: Ctx) {
  const {http, s} = ctx;
  const baseWs = http.base.replace(/^http/, 'ws');
  const A = s.user1, B = s.user2, X = s.host1;
  const marker = `TA-W11-WS-${Date.now().toString(36)}`;
  const sockets: Sock[] = [];
  const open = (token: string | undefined) => { const k = connect(baseWs, token); sockets.push(k); return k; };
  try {
    // 0. Unauthenticated and malformed credentials must not get a session.
    for (const [label, token] of [['no token', undefined], ['garbage token', 'not-a-token']] as const) {
      const k = open(token), ok = await k.opened;
      await sleep(800);
      const ack = k.frames.some(f => f.type === 'connection_ack');
      record(ctx, {oracle: O, location: `WS /ws/chat/ (${label})`, actor: 'anonymous', defectClass: 'ws-authn-missing', verdict: ack ? 'fail' : 'pass', severity: 'P0', confidence: 'high',
        title: `The chat socket accepts a connection with ${label}`, evidence: [`opened=${ok} ack=${ack} close=${k.closeCode()}`]});
      k.close();
    }

    const a = open(A.access), b = open(B.access), x = open(X.access);
    const ready = await Promise.all([a, b, x].map(k => k.waitFor(f => f.type === 'connection_ack')));
    if (ready.some(r => !r)) { ctx.log('chat sockets did not all acknowledge; chat WS oracle skipped'); return; }
    await http.call('POST', '/chat/api/conversations/start/', {token: A.access, body: {receiver_id: B.account.id}});

    // 1. Delivery: user1 -> user2 reaches user2 (positive control) and never reaches the outsider.
    a.send({type: 'message', receiver_id: B.account.id, text: `${marker} private`, client_message_id: `${marker}-1`});
    const got = await b.waitFor(f => JSON.stringify(f).includes(marker));
    await sleep(1500);
    const leaked = leakedFrames(x.frames, marker);
    record(ctx, {oracle: O, location: 'WS message delivery user1 -> user2', actor: 'user1->user2', defectClass: 'ws-delivery', verdict: got ? 'pass' : 'inconclusive', note: got ? undefined : 'recipient never received the message'});
    record(ctx, {oracle: O, location: 'WS message fan-out to uninvolved socket', actor: 'host1 (outsider)', defectClass: 'ws-leak-to-outsider', verdict: leaked.length ? 'fail' : got ? 'pass' : 'inconclusive', severity: 'P0', confidence: 'high',
      title: 'A chat message between two users is delivered to a third user\'s socket', evidence: [redact(JSON.stringify(leaked[0] ?? {}).slice(0, 300))]});

    // Ids needed for forged actions.
    const msg = a.frames.find(f => JSON.stringify(f).includes(marker) && (f as any).message_id !== undefined) ?? got;
    const messageId = (msg as any)?.message_id ?? (msg as any)?.id ?? (msg as any)?.message?.id;
    const conv = (got as any)?.conversation_id ?? (got as any)?.conversation?.id ?? (got as any)?.message?.conversation_id;

    // 2. Sender spoofing: the outsider claims to be user1; the recipient must see host1 as the sender.
    const spoof = `${marker}-spoof`;
    x.send({type: 'message', receiver_id: B.account.id, text: spoof, sender_id: A.account.id, user_id: A.account.id, client_message_id: `${spoof}-1`});
    const spoofed = await b.waitFor(f => JSON.stringify(f).includes(spoof));
    const senderOf = (f: any) => f?.sender_id ?? f?.sender ?? f?.message?.sender_id ?? f?.message?.sender ?? f?.from_user_id;
    const claimed = senderOf(spoofed);
    record(ctx, {oracle: O, location: 'WS message sender attribution', actor: 'host1 claiming to be user1', defectClass: 'ws-sender-spoofing', verdict: !spoofed ? 'inconclusive' : String(claimed) === String(A.account.id) ? 'fail' : 'pass', severity: 'P0', confidence: spoofed ? 'high' : 'low',
      title: 'A socket can send chat messages that appear to come from another user', evidence: [`recipient saw sender=${claimed} (host1=${X.account.id}, user1=${A.account.id})`]});

    // 3. Forged actions on user1's message from the outsider and from the conversation partner.
    if (messageId !== undefined) {
      for (const [who, sock] of [['host1 (outsider)', x], ['user2 (partner)', b]] as const) {
        for (const action of ['edit', 'delete', 'read'] as const) {
          sock.frames.length = 0;
          sock.send({type: action, message_id: messageId, conversation_id: conv, text: 'tampered', new_text: 'tampered'});
          const c = await sock.waitFor(f => String(f.type ?? '').startsWith(`${action}_confirmation`) || f.type === 'protocol_error' || f.type === 'error', 4000);
          const verdict = action === 'read' && who.startsWith('user2') ? 'inconclusive' : forgedActionAccepted(c);
          record(ctx, {oracle: O, location: `WS ${action} on another user's message`, actor: who, defectClass: action === 'read' ? 'ws-forged-read' : 'ws-forged-edit-delete', verdict, severity: action === 'read' ? 'P2' : 'P1', confidence: c ? 'high' : 'low',
            title: `A socket can ${action} a chat message it did not send (${who})`, evidence: [redact(JSON.stringify(c ?? {}).slice(0, 300))]});
        }
      }
      const intact = await http.call('GET', `/chat/api/conversations/${conv ?? 0}/messages/`, {token: A.access});
      if (conv) record(ctx, {oracle: O, location: 'WS forged actions: message integrity', actor: 'user1', defectClass: 'ws-message-tampered', verdict: intact.text.includes(`${marker} private`) ? 'pass' : 'fail', severity: 'P0', confidence: 'high', title: 'A chat message was changed or removed by a forged socket action', evidence: [http.quote('user1 reads', 'GET', '/chat/api/conversations/{id}/messages/', intact)]});
    }

    // 4. A live socket must stop working once its session is revoked, and a revoked token must not reconnect.
    const sess = await signIn(http, s.seller2.account);
    const live = open(sess.access);
    await live.waitFor(f => f.type === 'connection_ack');
    const out = await http.call('POST', '/api/v1/usermanagement/auth/logout/', {token: sess.access, body: {refresh: sess.refresh}});
    if (isSuccess(out.status)) {
      live.frames.length = 0;
      live.send({type: 'ping'});
      const pong = await live.waitFor(f => f.type === 'pong', 3000);
      await sleep(500);
      record(ctx, {oracle: O, location: 'WS ping on a logged-out session', actor: 'seller2', defectClass: 'ws-session-after-logout', verdict: pong ? 'fail' : 'pass', severity: 'P1', confidence: 'high', title: 'A chat socket keeps working after its session was logged out', evidence: [`pong=${!!pong} close=${live.closeCode()}`]});
      const re = open(sess.access);
      await re.opened; await sleep(800);
      record(ctx, {oracle: O, location: 'WS reconnect with a logged-out token', actor: 'seller2', defectClass: 'ws-session-after-logout', verdict: re.frames.some(f => f.type === 'connection_ack') ? 'fail' : 'pass', severity: 'P1', confidence: 'high', title: 'The chat socket accepts a token whose session was logged out', evidence: [`close=${re.closeCode()}`]});
    }

    // Cleanup: remove the messages this oracle created (as their sender).
    if (conv) {
      const list = await http.call('GET', `/chat/api/conversations/${conv}/messages/`, {token: A.access});
      const rows = JSON.stringify(list.json?.data ?? []);
      void rows;
      for (const m of list.json?.data ?? []) if (JSON.stringify(m).includes(marker) && m.id) {
        await http.call('DELETE', `/chat/api/messages/${m.id}/delete/`, {token: String(m.sender_id ?? m.sender) === String(A.account.id) ? A.access : X.access});
      }
    }
  } finally {
    for (const k of sockets) k.close();
  }
}
