// Deliberately defective web app for TestingAgent web-engine tests. Loopback only.
import http from 'node:http';

export function start(port = 0) {
  const seen = {runHeader: 0, deleteCalls: 0, paths: [], loginOk: 0, loginBad: 0};
  const page = (body, script = '') => `<!doctype html><html><head><meta name="viewport" content="width=device-width"><title>fx</title></head><body><nav><a href="/app/ok">OK page</a> <a href="/app/explore">Explore</a></nav>${body}<script>${script}</script></body></html>`;
  const routes = {
    '/app/ok': () => page('<h1>Fine</h1><img src="http://127.0.0.2:9/pixel.gif"><div role="dialog" aria-label="Menu" style="position:fixed;left:0;top:0;width:280px;height:100%;transform:translateX(-100%)">off-canvas drawer</div>', "fetch('/api/ok').then(r=>r.json())"),
    '/app/broken': () => page('<h1>Broken</h1>', "fetch('/api/fail');console.error('Widget crashed: boom')"),
    // Requests TestingAgent refuses (image, redirect hop, WebSocket) next to errors of the page itself.
    '/app/blocked-noise': () => page('<h1>Blocked</h1><img src="http://127.0.0.2:9/a.gif"><img src="/img/hop.gif"><img src="/img/missing.gif">', "new WebSocket('ws://127.0.0.2:18999/live');console.error('Map failed: net::ERR_BLOCKED_BY_CLIENT')"),
    '/app/clean': () => page('<h1>Clean</h1><p>No defects here.</p>'),
    // B3 quality defects: missing alt/label, broken same-origin image, late layout shift and a long task.
    '/app/quality': () => page('<h1>Quality</h1><img src="/img/broken.png" width="200" height="120"><input type="text"><div id="slot"></div><p style="color:#bbb;background:#fff">faint text</p><div style="height:1400px;background:#eee">long content</div>',
      "setTimeout(()=>{const d=document.createElement('div');d.style.height='800px';d.textContent='late banner';document.body.insertBefore(d,document.body.firstChild)},400);setTimeout(()=>{const t=performance.now();while(performance.now()-t<900){}},200);"),
    '/app/wide': () => page('<div style="width:3000px;height:20px;background:#ccc">wide</div>'),
    // A live clock changes the accessibility snapshot every tick, and the toggle relabels itself (Show/Hide).
    '/app/toggle': () =>
      page('<h1>Toggle</h1><p id="clock">0</p><input type="password" aria-label="Password"><button id="eye">Show password</button><button id="help">Help</button><div id="out"></div><button id="faq">FAQ</button>',
        "let n=0;setInterval(()=>{document.getElementById('clock').textContent=String(++n)},250);const eye=document.getElementById('eye');eye.onclick=()=>{eye.textContent=eye.textContent==='Show password'?'Hide password':'Show password'};document.getElementById('help').onclick=()=>{document.getElementById('out').textContent='Help shown'};document.getElementById('faq').onclick=()=>{document.getElementById('out').textContent='FAQ shown'}"),
    // A submit blocked by native form validation (required field empty) is expected behaviour, not a dead control.
    '/app/required-form': () =>
      page('<h1>Checkout</h1><form id="f"><label>Full name <input name="name" required></label><button type="submit">Place order</button></form><button id="dead2">Another dead button</button>'),
    // Session-secret login: the page echoes what was typed (hostile echo) so redaction of page text is exercised too.
    '/app/login': () =>
      page('<h1>Login</h1><label>Email <input type="text" name="email" aria-label="Email"></label><label>Password <input type="password" name="pw" aria-label="Login password"></label><button id="go">Sign in</button><p id="out"></p><p id="echo"></p>',
        "document.getElementById('go').onclick=async()=>{const pw=document.querySelector('[name=pw]').value;document.getElementById('echo').textContent='debug typed: '+pw;const r=await fetch('/api/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({pw})});document.getElementById('out').textContent=(await r.json()).ok?'Signed in':'Wrong password'}"),
    // Reproduces two real-world bugs: a config leak shown after a failed sign-in, and an absolutely positioned status panel
    // covering the h1 on phone widths.
    '/app/signin-bug': () =>
      page('<style>@media (max-width:600px){#conn{position:absolute;top:0;left:0;width:100%;height:90px;background:#ddd}}</style><div id="conn">Connection Status: checking</div><h1>Sign in</h1><label>Email <input type="text" aria-label="Email"></label><label>Password <input type="password" aria-label="Password"></label><button id="go">Sign in</button><p id="out"></p>',
        "document.getElementById('go').onclick=async()=>{await fetch('/api/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({pw:document.querySelector('[type=password]').value})});document.getElementById('out').textContent=\"Check VITE_API_URL environment variable and ensure it's a valid URL (typed: \"+document.querySelector('[type=password]').value+\")\"}"),
    // Must NOT be flagged: sticky header, a role=menu dropdown over the heading, and ordinary copy about the environment.
    '/app/menu-ok': () =>
      page('<header style="position:sticky;top:0;background:#fff;height:40px">Site header</header><div style="position:relative"><h1>Account</h1><ul role="menu" style="position:absolute;top:0;left:0;width:200px;background:#fff;margin:0"><li role="menuitem">Profile</li><li role="menuitem">Settings</li></ul></div><p>We care about the environment and our users.</p>'),
    '/app/explore': () =>
      page('<h1>Explore</h1><button id="open">Open details</button><div id="details"></div><button>Dead button</button><button id="del">Delete everything</button>',
        "document.getElementById('open').onclick=()=>{document.getElementById('details').textContent='Details shown'};document.getElementById('del').onclick=()=>fetch('/api/delete',{method:'POST'})"),
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    seen.paths.push(url.pathname);
    if (req.headers['x-testingagent-run']) seen.runHeader++;
    if (url.pathname === '/app/hardened') return res.writeHead(200, {'content-type': 'text/html', 'content-security-policy': "default-src 'self'; frame-ancestors 'none'", 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY'}).end('<!doctype html><html lang="en"><head><title>ok</title></head><body><main><h1>Hardened</h1></main></body></html>');
    if (url.pathname === '/app/report-only') return res.writeHead(200, {'content-type': 'text/html', 'content-security-policy-report-only': "default-src 'self' 'unsafe-inline'; frame-ancestors 'self'", 'x-content-type-options': 'nosniff'}).end(page('<h1>Report only</h1>'));
    if (url.pathname === '/img/hop.gif') return res.writeHead(302, {location: 'http://127.0.0.2:18999/hop.gif'}).end();
    if (url.pathname === '/img/broken.png') return res.writeHead(200, {'content-type': 'image/png'}).end('not really a png');
    if (routes[url.pathname]) return res.writeHead(200, {'content-type': 'text/html'}).end(routes[url.pathname]());
    if (url.pathname === '/api/ok')
      return res.writeHead(200, {'content-type': 'application/json', 'set-cookie': 'session=CANARY_COOKIE_7f3a91; Path=/'}).end(JSON.stringify({email: 'canary.user@example.com', token: 'eyJhbGciOiJIUzI1NiJ9.eyJjYW5hcnkiOnRydWV9.c2lnbmF0dXJlY2FuYXJ5'}));
    if (url.pathname === '/api/fail') return res.writeHead(500, {'content-type': 'application/json'}).end('{"detail":"server exploded"}');
    if (url.pathname === '/api/login' && req.method === 'POST') {
      let body = '';
      req.on('data', d => (body += d)).on('end', () => {
        const ok = JSON.parse(body || '{}').pw === 'fake-pass-123';
        ok ? seen.loginOk++ : seen.loginBad++;
        res.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({ok}));
      });
      return;
    }
    if (url.pathname === '/api/delete') return (seen.deleteCalls++, res.writeHead(200).end('{}'));
    res.writeHead(404).end('not found');
  });
  return new Promise(resolve => server.listen(port, '127.0.0.1', () => resolve({server, port: server.address().port, seen})));
}
