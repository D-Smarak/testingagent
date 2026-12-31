import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {state} from '../../packages/worker/src/config.ts';
import {startSubscriptionRelay} from '../../packages/worker/src/engines/web/subscription-relay.ts';
import {SYNTHETIC_ACCESS} from '../../packages/worker/src/repair/codex-review.ts';
import {runNodeChild} from '../../packages/worker/src/runners/process-runner.ts';
import {redactText} from '../../packages/worker/src/shared/redact.ts';

const child = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../packages/worker/src/engines/web/matrix-child.ts');
const FORM = `<!doctype html><title>Buy</title><h1>Buy a card</h1><label>Recipient email <input id="n"></label>
<button onclick="if(n.value)location.href='/done?to='+n.value;else m.textContent='Enter an email'">Buy now</button><p id="m"></p>`;
const listen = (server: http.Server) => new Promise<number>(r => server.listen(0, '127.0.0.1', () => r((server.address() as any).port)));

/** Found on a real order form: "Buy now" pressed before the form was filled was never offered again. */
test('explorer: a button pressed too early can be pressed again after a field was filled, and only then', async () => {
  const offered: string[][] = [];
  const systems: string[] = [];
  const wanted = [/^button:Buy now:/, /^textbox:Recipient email:/, /^textbox:Recipient email:/, /^button:Buy now:/];
  // The first answer is what the privacy filter makes of a real address; it must never reach the page.
  const texts = ['', '[REDACTED-EMAIL]', '{{test:email}}', ''];
  let paidFor = '';
  const site = http.createServer((req, res) => (paidFor ||= new URL(req.url!, 'http://x').searchParams.get('to') ?? '', res).writeHead(200, {'content-type': 'text/html'}).end(req.url!.startsWith('/done') ? '<!doctype html><title>Done</title><h1>Paid</h1>' : FORM));
  const gateway = http.createServer((req, res) => {
    let body = '';
    req.on('data', d => (body += d)).on('end', () => {
      const request = JSON.parse(body);
      const ids: string[] = request.tools[0].function.parameters.properties.actionId.enum;
      systems.push(request.messages[0].content);
      const id = ids.find(i => wanted[offered.length]?.test(i)) ?? ids[0];
      const text = texts[offered.length] ?? '';
      offered.push(ids);
      res.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({choices: [{message: {tool_calls: [{function: {name: 'choose_action', arguments: JSON.stringify({actionId: id, reason: 'test', text})}}]}}]}));
    });
  });
  const [port, gatewayPort] = await Promise.all([listen(site), listen(gateway)]);
  const id = crypto.randomUUID();
  const dir = path.join(state, 'spool', id);
  fs.mkdirSync(dir, {recursive: true});
  try {
    const specPath = path.join(dir, 'web-spec.json');
    fs.writeFileSync(specPath, JSON.stringify({
      jobId: id, mode: 'explore', origin: `http://127.0.0.1:${port}`, basePath: '/', routes: ['/buy'], viewports: ['web-desktop'], ignoreHTTPSErrors: false,
      allowedThirdParty: [], forbiddenExternalHosts: [], outDir: dir, maxMinutes: 2, settleMs: 300, storageTtlMinutes: 25, maxParallelViewports: 1,
      quality: {axe: 'off', vitals: false, headers: false},
      explorer: {maxSteps: 3, startRoutes: ['/buy'], allowedPathPrefixes: ['/'], denyActionPattern: 'delete', model: 'test-model'},
    }));
    await runNodeChild(child, [specPath], {jobDir: dir, timeoutMs: 100_000, stdin: JSON.stringify({modelToken: 'fake-token', gatewayUrl: `http://127.0.0.1:${gatewayPort}`}), nodeArgs: ['--import', 'tsx']});
    const {explorer} = JSON.parse(fs.readFileSync(path.join(dir, 'outcome.json'), 'utf8'));
    assert.ok(!offered[1].some(i => i.startsWith('button:Buy now:')), 'not offered again while nothing was filled in');
    assert.ok(!offered[2]?.some(i => i.startsWith('button:Buy now:')), 'a refused text fills nothing in');
    assert.ok(offered[3]?.some(i => i.startsWith('button:Buy now:')), 'offered again after typing');
    assert.ok(!offered[3].some(i => i.startsWith('textbox:')), 'a filled field is not offered again');
    assert.equal(paidFor, 'qa.tester@example.com');
    assert.deepEqual(explorer.trace.map((t: any) => t.typed), [undefined, '[refused]', '[test email]', undefined]);
    assert.match(explorer.trace.at(-1).landed, /^\/done/);
    assert.deepEqual(explorer.trace.map((t: any) => [t.by, t.reason]), Array(4).fill(['model', 'test']));
    assert.match(systems[0], /\{\{test:email\}\}/, 'the model has a harmless address for ordinary contact fields');
  } finally {
    site.close(); gateway.close();
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

/** A terms checkbox, a radio choice and a list are part of most web forms; without them the explorer could never send one. */
test('explorer: a model can tick a checkbox, choose a radio button and pick from a list, and a tick is no evidence about the app', async () => {
  const TERMS = `<!doctype html><title>Join</title><h1>Join</h1><form action="/done"><label><input type="checkbox" name="terms" value="yes" required> I accept the terms</label>
    <label><input type="radio" name="kind" value="person" checked> Person</label><label><input type="radio" name="kind" value="shop"> Shop</label>
    <label>City <select name="city" required><option value="">Choose</option><option value="ktm">Kathmandu</option></select></label><button>Join now</button></form>`;
  const wanted = [/^button:Join now:/, /^checkbox-field:I accept the terms:/, /^radio-field:Shop:/, /^select-field:City/, /^button:Join now:/];
  const offered: string[][] = [];
  let sent = '';
  const site = http.createServer((req, res) => {
    if (req.url!.startsWith('/done')) sent ||= req.url!;
    res.writeHead(200, {'content-type': 'text/html'}).end(req.url!.startsWith('/done') ? '<!doctype html><title>Done</title><h1>Welcome</h1>' : TERMS);
  });
  const gateway = http.createServer((req, res) => {
    let body = '';
    req.on('data', d => (body += d)).on('end', () => {
      const ids: string[] = JSON.parse(body).tools[0].function.parameters.properties.actionId.enum;
      const id = ids.find(i => wanted[offered.length]?.test(i)) ?? ids[0];
      offered.push(ids);
      res.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({choices: [{message: {tool_calls: [{function: {name: 'choose_action', arguments: JSON.stringify({actionId: id, reason: 'test'})}}]}}]}));
    });
  });
  const [port, gatewayPort] = await Promise.all([listen(site), listen(gateway)]);
  const id = crypto.randomUUID();
  const dir = path.join(state, 'spool', id);
  fs.mkdirSync(dir, {recursive: true});
  try {
    const specPath = path.join(dir, 'web-spec.json');
    fs.writeFileSync(specPath, JSON.stringify({
      jobId: id, mode: 'explore', origin: `http://127.0.0.1:${port}`, basePath: '/', routes: ['/join'], viewports: ['web-desktop'], ignoreHTTPSErrors: false,
      allowedThirdParty: [], forbiddenExternalHosts: [], outDir: dir, maxMinutes: 2, settleMs: 300, storageTtlMinutes: 25, maxParallelViewports: 1,
      quality: {axe: 'off', vitals: false, headers: false},
      explorer: {maxSteps: 5, startRoutes: ['/join'], allowedPathPrefixes: ['/'], denyActionPattern: 'delete', model: 'test-model'},
    }));
    await runNodeChild(child, [specPath], {jobDir: dir, timeoutMs: 100_000, stdin: JSON.stringify({modelToken: 'fake-token', gatewayUrl: `http://127.0.0.1:${gatewayPort}`}), nodeArgs: ['--import', 'tsx']});
    const outcome = JSON.parse(fs.readFileSync(path.join(dir, 'outcome.json'), 'utf8'));
    assert.ok(!offered[0]!.some(i => i.startsWith('radio-field:Person:')), 'the chosen radio button is not offered');
    assert.equal(sent, '/done?terms=yes&kind=shop&city=ktm', JSON.stringify(outcome.explorer.trace));
    const dead = outcome.assertions.filter((a: any) => a.probe.defectClass === 'dead-control');
    assert.ok(!dead.some((a: any) => a.status === 'failed' || /-field/.test(a.probe.location)), JSON.stringify(dead));
  } finally {
    site.close(); gateway.close();
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

/** The privacy filter cleans every model answer: the model must still be able to fill a phone field and press "Write to <address>". */
test('explorer: a model fills a phone field with harmless data and chooses controls whose names hold an address or a number', async () => {
  const mail = 'help.desk@shop-test.example', phone = '9812345678';
  const PAGE = `<!doctype html><title>Contact</title><h1>Contact</h1><label>Mobile number <input type="tel" id="p"></label>
    <button onclick="location.href='/mail?phone='+encodeURIComponent(p.value)">Write to ${mail} now</button>`;
  const MAIL = `<!doctype html><title>Mail</title><h1>Mail</h1><button onclick="location.href='/called'">Call ${phone} today</button><button onclick="location.href='/basic'">Basic plan</button>`;
  const steps: [RegExp, string | null][] = [[/Mobile number/, '+9779812345678'], [/Mobile number/, '{{test:phone}}'], [/^Write to/, null], [/^Call/, null]];
  const asked: {text: string; ids: string[]}[] = [], seen: string[] = [];
  const site = http.createServer((req, res) => {
    if (req.url !== '/favicon.ico') seen.push(req.url!);
    res.writeHead(200, {'content-type': 'text/html'}).end(req.url!.startsWith('/mail') ? MAIL : req.url === '/contact' ? PAGE : '<!doctype html><title>Done</title><h1>Done</h1>');
  });
  // The real relay; only the CLI is a stand-in, and its answer is cleaned the way codex-review.ts cleans every answer.
  const relay = await startSubscriptionRelay({model: 'claude:claude-haiku-5-5', access: SYNTHETIC_ACCESS, structured: async (_model, prompt, schema) => {
    const ids: string[] = (schema as any).properties.actionId.enum;
    const list: {id: string; name: string}[] = JSON.parse(prompt.match(/source="dom:actions"[^>]*>\n(.*)\n<\/untrusted_evidence>/)![1]!);
    const [name, text] = steps[asked.length] ?? [/^/, null];
    asked.push({text: prompt + JSON.stringify(schema), ids});
    const value = JSON.parse(redactText(JSON.stringify({actionId: list.find(a => name.test(a.name))?.id ?? 'none', reason: 'test', text})));
    if (!ids.includes(value.actionId)) throw Error('Answer is not one of the candidates: ' + value.actionId);
    return {value};
  }});
  const port = await listen(site);
  const id = crypto.randomUUID();
  const dir = path.join(state, 'spool', id);
  fs.mkdirSync(dir, {recursive: true});
  try {
    const specPath = path.join(dir, 'web-spec.json');
    fs.writeFileSync(specPath, JSON.stringify({
      jobId: id, mode: 'explore', origin: `http://127.0.0.1:${port}`, basePath: '/', routes: ['/contact'], viewports: ['web-desktop'], ignoreHTTPSErrors: false,
      allowedThirdParty: [], forbiddenExternalHosts: [], outDir: dir, maxMinutes: 2, settleMs: 300, storageTtlMinutes: 25, maxParallelViewports: 1,
      quality: {axe: 'off', vitals: false, headers: false},
      explorer: {maxSteps: 3, startRoutes: ['/contact'], allowedPathPrefixes: ['/'], denyActionPattern: 'delete', model: 'claude:claude-haiku-5-5'},
    }));
    await runNodeChild(child, [specPath], {jobDir: dir, timeoutMs: 100_000, stdin: JSON.stringify({modelToken: relay.token, gatewayUrl: relay.gatewayUrl}), nodeArgs: ['--import', 'tsx']});
    const {explorer} = JSON.parse(fs.readFileSync(path.join(dir, 'outcome.json'), 'utf8'));
    assert.deepEqual(explorer.trace.map((t: any) => t.typed), ['[refused]', '[test phone]', undefined, undefined], JSON.stringify(explorer.trace));
    assert.deepEqual(explorer.trace.map((t: any) => t.by), Array(4).fill('model'));
    assert.deepEqual(seen.slice(1), ['/mail?phone=%2B12025550123', '/called']);
    assert.equal(relay.stats.failed, 0, relay.stats.lastError);
    for (const a of asked) assert.ok(!a.text.includes(mail) && !a.text.includes(phone), 'neither prompt nor answer schema holds the address or the number');
    assert.ok(asked[0]!.ids.some(i => i.startsWith('textbox:Mobile number:')), 'an ordinary name stays readable in its id');
  } finally {
    await relay.close(); site.close();
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

/** Goal-driven runs: the model closed every dialog it opened, forgot its own steps and could not say what it saw. */
test('explorer: a model finishes a form in a dialog, knows its earlier steps, reports what looks wrong as a lead and stops at the goal', async () => {
  const PAGE = `<!doctype html><title>Team</title><nav><a href="/other">Other page</a></nav><main><h1>Team</h1><details><summary>More</summary><label>Secret note <input id="x"></label><button>Hidden button</button></details><button onclick="d.hidden=false">Invite a person</button></main>
    <div id="d" role="dialog" aria-modal="true" hidden><h2>Invite</h2><label>Name <input id="n"></label><button onclick="location.href='/sent?name='+n.value">Send invitation</button></div>`;
  const SENT = '<!doctype html><title>Sent</title><main><h1>Invitation sent</h1><p>Total people: -1</p><button onclick="this.textContent+=1">Again</button></main>';
  const steps = [{name: /^Invite a person/}, {name: /^Name/, text: 'Asha'}, {name: /^Send invitation/}, {name: /^Again/, suspicion: 'The page says "Total people: -1"'}, {name: /^/, suspicion: 'A count below zero: "Total people: -1"', goalReached: true}];
  const asked: {prompt: string; names: string[]}[] = [], seen: string[] = [];
  const site = http.createServer((req, res) => {
    if (req.url !== '/favicon.ico') seen.push(req.url!);
    res.writeHead(200, {'content-type': 'text/html'}).end(req.url!.startsWith('/sent') ? SENT : PAGE);
  });
  const relay = await startSubscriptionRelay({model: 'claude:claude-haiku-5-5', access: SYNTHETIC_ACCESS, structured: async (_model, prompt) => {
    const list: {id: string; name: string}[] = JSON.parse(prompt.match(/source="dom:actions"[^>]*>\n(.*)\n<\/untrusted_evidence>/)![1]!);
    const {name, text = null, suspicion = null, goalReached = false} = steps[asked.length] ?? {name: /^/};
    asked.push({prompt, names: list.map(a => a.name)});
    return {value: {actionId: list.find(a => name.test(a.name))?.id ?? 'none', reason: 'test', text, suspicion, goalReached}};
  }});
  const port = await listen(site);
  const id = crypto.randomUUID();
  const dir = path.join(state, 'spool', id);
  fs.mkdirSync(dir, {recursive: true});
  try {
    const specPath = path.join(dir, 'web-spec.json');
    fs.writeFileSync(specPath, JSON.stringify({
      jobId: id, mode: 'explore', origin: `http://127.0.0.1:${port}`, basePath: '/', routes: ['/team'], viewports: ['web-desktop'], ignoreHTTPSErrors: false,
      allowedThirdParty: [], forbiddenExternalHosts: [], outDir: dir, maxMinutes: 2, settleMs: 300, storageTtlMinutes: 25, maxParallelViewports: 1,
      quality: {axe: 'off', vitals: false, headers: false},
      explorer: {maxSteps: 8, startRoutes: ['/team'], allowedPathPrefixes: ['/'], denyActionPattern: 'delete', model: 'claude:claude-haiku-5-5', goal: 'Invite a person'},
    }));
    await runNodeChild(child, [specPath], {jobDir: dir, timeoutMs: 100_000, stdin: JSON.stringify({modelToken: relay.token, gatewayUrl: relay.gatewayUrl}), nodeArgs: ['--import', 'tsx']});
    const {explorer, assertions} = JSON.parse(fs.readFileSync(path.join(dir, 'outcome.json'), 'utf8'));
    assert.deepEqual(seen, ['/team', '/sent?name=Asha'], JSON.stringify(explorer.trace));
    assert.deepEqual(asked[0]!.names, ['More', 'Invite a person', 'Other page'], 'a closed section offers its summary, not what is inside');
    assert.deepEqual(asked[1]!.names, ['Send invitation', 'Name'], 'only the open modal dialog can be used');
    assert.ok(!asked[0]!.prompt.includes('Your last steps'));
    assert.match(asked[3]!.prompt, /Invite a person" -> page changed\n.*textbox "Name" typed Asha -> done\n.*Send invitation" -> went to \/sent/);
    assert.match(asked[4]!.prompt, /Already noted as wrong[^]*Total people: -1/);
    assert.equal(explorer.suspicions.length, 1, 'the same words of the page are one lead');
    assert.equal(asked.length, 5, 'no further question after the goal');
    assert.equal(explorer.steps, 4);
    assert.deepEqual([explorer.goalReached.route, explorer.goalReached.step], [explorer.suspicions[0].route, 4]);
    assert.equal(explorer.suspicions[0].text, 'The page says "Total people: -1"');
    assert.ok(fs.existsSync(path.join(dir, explorer.suspicions[0].screenshot)));
    assert.ok(!assertions.some((a: any) => a.status === 'failed'), 'a lead is never a finding by itself');
  } finally {
    await relay.close(); site.close();
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

/** Campaign, offer and application forms ask for dates, pictures and options of a drawn list; without them no such form could be sent. */
test('explorer: a model fills a date, uploads a test picture and picks from a drawn list', async () => {
  const PAGE = `<!doctype html><title>Offer</title><main><h1>Offer</h1><form onsubmit="event.preventDefault();location.href='/sent?d='+d.value+'&t='+t.value+'&f='+f.files[0].name+'&c='+c.textContent+'&s='+s.value">
    <label>Starts <input type="date" id="d" required></label><label>Ends <input type="datetime-local" id="t" required></label>
    <label>Topic <select id="s"><option>Order</option><option>Account</option><option>Payment</option><option selected>Something else</option></select></label>
    <label>Card picture <input type="file" id="f" style="display:none" required></label>
    <button type="button" role="combobox" id="c" aria-label="City" onclick="l.hidden=false">none</button><div role="listbox" id="l" hidden><div role="option" onclick="c.textContent='Pokhara';l.hidden=true">Pokhara</div></div>
    <button>Save offer</button></form></main>`;
  const steps = [{name: /^Starts/, text: '3'}, {name: /^Ends/, text: 'next week'}, {name: /^Topic/, text: 'account'}, {name: /^Card picture/}, {name: /^City/}, {name: /^Pokhara/}, {name: /^Save offer/}];
  let asked = 0, sent = '';
  const site = http.createServer((req, res) => {
    if (req.url!.startsWith('/sent')) sent = req.url!;
    res.writeHead(200, {'content-type': 'text/html'}).end(req.url!.startsWith('/sent') ? '<!doctype html><title>Sent</title><main><h1>Saved</h1></main>' : PAGE);
  });
  const relay = await startSubscriptionRelay({model: 'claude:claude-haiku-5-5', access: SYNTHETIC_ACCESS, structured: async (_model, prompt) => {
    const list: {id: string; name: string}[] = JSON.parse(prompt.match(/source="dom:actions"[^>]*>\n(.*)\n<\/untrusted_evidence>/)![1]!);
    const {name, text = null} = steps[asked++] ?? {name: /^/};
    return {value: {actionId: list.find(a => name.test(a.name))?.id ?? 'none', reason: 'test', text, suspicion: null, goalReached: false}};
  }});
  const port = await listen(site);
  const id = crypto.randomUUID();
  const dir = path.join(state, 'spool', id);
  fs.mkdirSync(dir, {recursive: true});
  try {
    const specPath = path.join(dir, 'web-spec.json');
    fs.writeFileSync(specPath, JSON.stringify({
      jobId: id, mode: 'explore', origin: `http://127.0.0.1:${port}`, basePath: '/', routes: ['/offer'], viewports: ['web-desktop'], ignoreHTTPSErrors: false,
      allowedThirdParty: [], forbiddenExternalHosts: [], outDir: dir, maxMinutes: 2, settleMs: 300, storageTtlMinutes: 25, maxParallelViewports: 1,
      quality: {axe: 'off', vitals: false, headers: false},
      explorer: {maxSteps: 7, startRoutes: ['/offer'], allowedPathPrefixes: ['/'], denyActionPattern: 'delete', model: 'claude:claude-haiku-5-5'},
    }));
    await runNodeChild(child, [specPath], {jobDir: dir, timeoutMs: 100_000, stdin: JSON.stringify({modelToken: relay.token, gatewayUrl: relay.gatewayUrl}), nodeArgs: ['--import', 'tsx']});
    const {explorer} = JSON.parse(fs.readFileSync(path.join(dir, 'outcome.json'), 'utf8'));
    const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
    assert.equal(sent, `/sent?d=${day(3)}&t=${day(7)}T10:00&f=ta-check.png&c=Pokhara&s=Account`, JSON.stringify(explorer.trace));
    assert.deepEqual(explorer.trace.slice(0, 3).map((t: any) => t.typed), ['3 days from today', '7 days from today', 'Account']);
  } finally {
    await relay.close(); site.close();
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

/** Some apps draw a page first without its texts and again when these arrive. */
test('explorer: a steered step waits for the texts of the page and finds a field again that was drawn anew', async () => {
  const PAGE = `<!doctype html><title>Gift</title><main id="m"></main><script>
    const draw = text => m.innerHTML = '<label for="r1">' + text + '</label><input id="r1"><button onclick="location.href=\\'/sent?m=\\'+r1.value">Save</button>';
    draw(''); setTimeout(() => draw('Message'), 600); window.again = () => draw('Message');</script>`;
  const names: string[][] = [];
  let sent = '';
  const site = http.createServer((req, res) => {
    if (req.url!.startsWith('/sent')) sent = req.url!;
    res.writeHead(200, {'content-type': 'text/html'}).end(req.url!.startsWith('/sent') ? '<!doctype html><title>Sent</title><main><h1>Saved</h1></main>' : PAGE.replace('window.again', 'setTimeout(() => draw("Message"), 4000); window.again'));
  });
  const relay = await startSubscriptionRelay({model: 'claude:claude-haiku-5-5', access: SYNTHETIC_ACCESS, structured: async (_model, prompt) => {
    const list: {id: string; name: string}[] = JSON.parse(prompt.match(/source="dom:actions"[^>]*>\n(.*)\n<\/untrusted_evidence>/)![1]!);
    names.push(list.map(a => a.name));
    if (names.length === 1) await new Promise(r => setTimeout(r, 5000));
    return {value: {actionId: list.find(a => (names.length === 1 ? /^Message/ : /^Save/).test(a.name))?.id ?? 'none', reason: 'test', text: names.length === 1 ? 'Hello' : null, suspicion: null, goalReached: false}};
  }});
  const port = await listen(site);
  const id = crypto.randomUUID();
  const dir = path.join(state, 'spool', id);
  fs.mkdirSync(dir, {recursive: true});
  try {
    const specPath = path.join(dir, 'web-spec.json');
    fs.writeFileSync(specPath, JSON.stringify({
      jobId: id, mode: 'explore', origin: `http://127.0.0.1:${port}`, basePath: '/', routes: ['/gift'], viewports: ['web-desktop'], ignoreHTTPSErrors: false,
      allowedThirdParty: [], forbiddenExternalHosts: [], outDir: dir, maxMinutes: 2, settleMs: 0, storageTtlMinutes: 25, maxParallelViewports: 1,
      quality: {axe: 'off', vitals: false, headers: false},
      explorer: {maxSteps: 2, startRoutes: ['/gift'], allowedPathPrefixes: ['/'], denyActionPattern: 'delete', model: 'claude:claude-haiku-5-5'},
    }));
    await runNodeChild(child, [specPath], {jobDir: dir, timeoutMs: 100_000, stdin: JSON.stringify({modelToken: relay.token, gatewayUrl: relay.gatewayUrl}), nodeArgs: ['--import', 'tsx']});
    const {explorer} = JSON.parse(fs.readFileSync(path.join(dir, 'outcome.json'), 'utf8'));
    assert.ok(names[0]!.includes('Message'), JSON.stringify(names));
    assert.equal(sent, '/sent?m=Hello', JSON.stringify(explorer.trace));
  } finally {
    await relay.close(); site.close();
    fs.rmSync(dir, {recursive: true, force: true});
  }
});
