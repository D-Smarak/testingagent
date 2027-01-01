// The shop with one more page. It already has faults before the change: see OLD in scripts/ta-bench/change.ts.
import {start} from './shop/server.mjs';
import {storesPage} from './pages/stores.mjs';

const [port, ...defects] = process.argv.slice(2);
const {server} = await start(Number(port), '127.0.0.1', {defects});
const [shop] = server.listeners('request');
server.removeAllListeners('request');
server.on('request', (req, res) => {
  if (req.method === 'GET' && new URL(req.url, 'http://shop').pathname === '/stores') return res.writeHead(200, {'content-type': 'text/html; charset=utf-8'}).end(storesPage());
  return shop(req, res);
});
console.log('ready');
