// Deliberately vulnerable API for TestingAgent API/security engine tests. Loopback only.
import http from 'node:http';
import crypto from 'node:crypto';

function jsonFrames(socket, receive) {
  let pending = Buffer.alloc(0);
  socket.on('data', next => {
    pending = Buffer.concat([pending, next]);
    while (pending.length >= 6) {
      const opcode = pending[0] & 15;
      const isMasked = (pending[1] & 128) !== 0;
      let size = pending[1] & 127, offset = 2;
      if (!isMasked || size === 127) { socket.destroy(); return; }
      if (size === 126) { size = pending.readUInt16BE(2); offset += 2; }
      if (pending.length < offset + 4 + size) return;
      const mask = pending.subarray(offset, offset + 4);
      const body = pending.subarray(offset + 4, offset + 4 + size).map((b, i) => b ^ mask[i % 4]);
      pending = pending.subarray(offset + 4 + size);
      if (opcode === 8) { socket.end(Buffer.from([0x88, 0])); return; }
      if (opcode === 1) receive(JSON.parse(body.toString()));
    }
  });
  return data => {
    const body = Buffer.from(JSON.stringify(data));
    const header = body.length <= 125 ? Buffer.from([0x81, body.length])
      : Buffer.from([0x81, 126, body.length >> 8, body.length & 255]);
    socket.write(Buffer.concat([header, body]));
  };
}

export function start() {
  const users = {'a@ta.test': {pw: 'pa', id: 1}, 'b@ta.test': {pw: 'pb', id: 2}, 'admin@ta.test': {pw: 'padmin', id: 3, admin: true}, 'brute@ta.test': {pw: 'pbrute', id: 4}};
  const tokens = new Map();
  const notes = {101: {id: 101, owner: 1, text: 'A private'}, 201: {id: 201, owner: 2, text: 'B private'}};
  const connections = new Map();
  let scenarioMessages = 0;
  const handshake = (req, socket) => {
    const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.on('error', () => {});
  };
  let coins = 0;
  let excludedReads = 0;
  const op = (security, extra = {}) => ({security, responses: {200: {description: 'ok'}}, ...extra});
  const auth = [{jwtAuth: []}];
  const spec = {openapi: '3.0.3', info: {title: 'fx', version: '1'}, components: {securitySchemes: {jwtAuth: {type: 'http', scheme: 'bearer'}}}, paths: {
    '/api/v1/usermanagement/auth/signin/': {post: op([{}])},
    '/api/v1/administrator/stats/': {get: op(auth)},
    '/api/v1/administrator/users/': {get: op(auth)},
    '/api/v1/me/notes/': {get: op(auth)},
    '/api/v1/me/notes/{id}/': {get: op(auth), patch: op(auth)},
    '/api/v1/public/feed/': {get: op([{}])},
    '/api/v1/public/verify/': {get: op([{}])},
    '/api/v1/leaky/': {get: op(auth)},
    '/api/v1/coins/claim/': {post: op(auth)},
    '/api/v1/flaky/': {get: op(auth)},
    '/api/v1/administrator/limited/': {get: op(auth)},
    '/api/v1/me/drafts/': {get: op(auth)},
    '/api/v1/me/drafts/{id}/': {get: op(auth), patch: op(auth)},
  }};
  const who = req => tokens.get((req.headers.authorization || '').replace('Bearer ', ''));
  const json = (res, status, body, headers = {}) => res.writeHead(status, {'content-type': 'application/json', ...headers}).end(JSON.stringify(body));
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    const origin = req.headers.origin;
    const cors = origin ? {'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true'} : {};
    // Like django-cors-headers misconfigured to reflect any origin: headers on every response (bug).
    for (const [k, v] of Object.entries(cors)) res.setHeader(k, v);
    let body = '';
    for await (const c of req) body += c;
    const u = who(req);
    if (p === '/api/schema/') return json(res, 200, spec);
    if (p === '/docs/' || p === '/api/schema/') return res.writeHead(200).end('docs');
    if ((p === '/api/v1/usermanagement/auth/signin/' || p === '/fixture/signin/') && req.method === 'POST') {
      const {email, password} = JSON.parse(body || '{}');
      if (!users[email]) return json(res, 404, {error: 'Please signup first to continue.'}, cors);
      if (users[email].pw !== password) return json(res, 401, {error: 'Invalid credentials'}, cors);
      const key = crypto.randomBytes(16).toString('hex');
      const t = p === '/fixture/signin/' ? `fixture.${Buffer.from(JSON.stringify({user_id: users[email].id})).toString('base64url')}.${key}` : key;
      tokens.set(t, users[email]);
      return json(res, 200, {tokens: {access: t}}, cors);
    }
    if (p === '/api/v1/administrator/stats/') return u ? json(res, 200, {users: 4}) : json(res, 401, {}); // bug: any user
    if (p === '/api/v1/administrator/users/') return !u ? json(res, 401, {}) : u.admin ? json(res, 200, []) : json(res, 403, {});
    if (p === '/api/v1/me/notes/') return u ? json(res, 200, {results: Object.values(notes).filter(n => n.owner === u.id)}) : json(res, 401, {});
    const m = p.match(/^\/api\/v1\/me\/notes\/(\d+)\/$/);
    if (m) {
      if (!u) return json(res, 401, {});
      const n = notes[m[1]];
      if (!n) return json(res, 404, {});
      return req.method === 'PATCH' ? json(res, 200, n) : json(res, 200, n); // bug: no ownership check
    }
    if (p === '/api/v1/public/feed/') return json(res, 200, []);
    if (p === '/api/v1/public/verify/') { excludedReads++; return json(res, 200, []); }
    // Inconclusive answers: none of these proves an authorization decision.
    if (p === '/api/v1/flaky/') return json(res, 503, {error: 'upstream unavailable'});
    if (p === '/api/v1/administrator/limited/') return json(res, 429, {error: 'slow down'});
    if (p === '/api/v1/me/drafts/') return u ? json(res, 200, {results: [{id: 7}]}) : json(res, 401, {});
    if (/^\/api\/v1\/me\/drafts\/\d+\/$/.test(p)) return !u ? json(res, 401, {}) : u.id === 1 ? json(res, 500, {}) : json(res, 404, {}); // owner baseline fails
    if (p === '/api/v1/leaky/') return json(res, 200, {secret: 'leak'}); // bug: no auth
    if (p === '/fixture/coins/balance/') return u ? json(res, 200, {balance: String(coins)}) : json(res, 401, {});
    if (p === '/api/v1/coins/claim/' && req.method === 'POST') {
      if (!u) return json(res, 401, {});
      if (coins >= 1) return json(res, 409, {error: 'already claimed'});
      await new Promise(r => setTimeout(r, 30)); // bug: check-then-act race
      coins++;
      return json(res, 200, {coins});
    }
    if (p.startsWith('/api/v1/')) return res.writeHead(404, {'content-type': 'text/html'}).end("<h1>Page not found</h1>You're seeing this error because you have DEBUG = True"); // bug
    if (p === '/media/' && url.searchParams.get('list-type')) return res.writeHead(200).end('<ListBucketResult></ListBucketResult>'); // bug
    if (p.startsWith('/media/') && req.method === 'PUT') return res.writeHead(403).end('denied');
    if (p === '/superadmin/') return res.writeHead(200, {'content-type': 'text/html', 'x-frame-options': 'DENY'}).end('<script src="/superadmin/app.js"></script>');
    if (p === '/superadmin/app.js') return res.writeHead(200).end('console.log(1)\n//# sourceMappingURL=app.js.map');
    if (p === '/superadmin/app.js.map') return res.writeHead(200).end('{}'); // bug
    res.writeHead(404).end();
  });
  const upgraded = new Set();
  server.on('upgrade', (req, socket) => {
    upgraded.add(socket);
    if (req.url.startsWith('/ws/private/')) {
      handshake(req, socket); // bug: no auth
      return;
    }
    const owner = who(req);
    if (req.url === '/ws/scenario/' && owner) {
      handshake(req, socket);
      const send = jsonFrames(socket, data => {
        if (data.type === 'ping') send({type: 'pong', nonce: data.nonce});
        if (data.type === 'send' && connections.has(data.recipient)) {
          const frame = {mid: ++scenarioMessages, trace: data.trace, status: 'sent'};
          send({type: 'ack', ...frame});
          connections.get(data.recipient)({type: 'message', ...frame});
          send({type: 'receipt', mid: frame.mid, status: 'delivered'});
          send({type: 'message', ...frame}); // A stale echo arrives after delivery.
        }
      });
      connections.set(owner.id, send);
      socket.on('close', () => { if (connections.get(owner.id) === send) connections.delete(owner.id); });
      return;
    }
    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
  });
  // close() also destroys keep-alive and upgraded sockets so test processes can exit.
  const close = () => {
    for (const s of upgraded) s.destroy();
    server.closeAllConnections();
    server.close();
  };
  return new Promise(r => server.listen(0, '127.0.0.1', () => r({server, close, port: server.address().port, coins: () => coins, scenarioMessages: () => scenarioMessages, excludedReads: () => excludedReads})));
}
