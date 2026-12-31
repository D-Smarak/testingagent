import assert from 'node:assert/strict';
import test from 'node:test';
import {approve, pictureNames} from '../../packages/cli/src/commands/visual.ts';
import {pictureName, webCompareSchema} from '../../packages/contracts/src/index.ts';
import {browserDifferences, ignoresLanguage, languageProblems, pictureChange, readPng, textsOf, writePng, type PageRead, type Picture} from '../../packages/worker/src/engines/web/compare-rules.ts';
import {insideApp} from '../../packages/worker/src/engines/web/page-content.ts';
import {visionThroughSubscription} from '../../packages/worker/src/engines/ux-review/subscription-vision.ts';

const plain = (w: number, h: number): Picture => ({w, h, rgba: Buffer.alloc(w * h * 4, 255)});
const paint = (p: Picture, x: number, y: number, w: number, h: number, v = 0) => {
  const out = {...p, rgba: Buffer.from(p.rgba)};
  for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) out.rgba.fill(v, (j * p.w + i) * 4, (j * p.w + i) * 4 + 3);
  return out;
};

test('a picture survives writing and reading', () => {
  const p = paint(plain(31, 17), 3, 4, 9, 5, 77);
  assert.deepEqual(readPng(writePng(p)), p);
  assert.throws(() => readPng(Buffer.alloc(64)), /Not a PNG/);
});

test('a moved or recoloured block is a change; smoothing seams and tiny colour steps are not', () => {
  const before = paint(plain(300, 300), 20, 20, 60, 30);
  const moved = pictureChange(before, paint(plain(300, 300), 40, 20, 60, 30));
  assert.equal(moved?.cell, 'r0c0');
  assert.ok(moved!.pixels >= 1200);
  assert.equal(pictureChange(before, before), undefined);
  assert.equal(pictureChange(before, paint(before, 100, 0, 1, 300)), undefined);
  assert.equal(pictureChange(before, paint(before, 0, 0, 300, 10, 240)), undefined);
  assert.match(pictureChange(plain(300, 300), plain(300, 400))!.size!, /300x300 became 300x400/);
});

const read = (o: Partial<PageRead> = {}): PageRead => ({errors: [], text: 'Pay now\nTotal 12', lines: ['Pay now', 'Total 12'], controls: ['button Pay now'], overflow: 0, ...o});
test('only what another browser does worse than Chromium counts', () => {
  assert.deepEqual(browserDifferences(read(), read({text: 'Pay  now Total 13'})), []);
  assert.match(browserDifferences(read(), read({errors: ['userAgentData is undefined']}))[0].signature, /userAgentData/);
  assert.deepEqual(browserDifferences(read({errors: ['x']}), read({errors: ['x in other words']})), []);
  assert.deepEqual(browserDifferences(read(), read({controls: [], text: 'Total 12'})).map(d => d.signature), ['missing control: button Pay now']);
  assert.deepEqual(browserDifferences(read(), read({controls: [], text: 'Total 12'}), ['Pay now']), []);
  assert.equal(browserDifferences(read(), read({overflow: 40}))[0].signature, 'wider than the window');
  assert.deepEqual(browserDifferences(read({overflow: 40}), read({overflow: 40})), []);
  assert.deepEqual(browserDifferences(read({failed: 'x'}), read()), []);
});

test('keys, holes, garbled letters and untranslated sentences are found', () => {
  const ne = (line: string, o = {}) => languageProblems([line], {code: 'ne', keep: ['NamasteShop', 'Gift Card'], ...o}).map(p => p.defectClass);
  assert.deepEqual(ne('cart.free_delivery'), ['untranslated-text']);
  assert.deepEqual(ne('Gifts for every festival'), ['untranslated-text']);
  assert.deepEqual(ne('कुल {{count}} वटा'), ['unfilled-placeholder']);
  assert.deepEqual(ne('à¤¨à¤®'), ['garbled-text']);
  assert.deepEqual(ne('यो पृष्ठ this page could not be opened'), ['untranslated-text']);
  for (const fine of ['निःशुल्क डेलिभरी', 'NamasteShop Gift Card', 'help@shop.example.com', 'www.shop.example.com', 'NamasteShop को Gift Card किन्नुहोस्', 'Rs 1,200', 'PDF', 'गोप्य QR code र PIN']) assert.deepEqual(ne(fine), [], fine);
  assert.deepEqual(ne('Thamel Books Gift', {data: textsOf({items: [{name: 'Thamel  Books Gift'}]})}), []);
  const names = {data: textsOf(['Thamel Reading Room Gift Card'])};
  assert.deepEqual(ne('आफ्नै बनाउनुहोस् Thamel Reading Room Gift Card', {...names, keep: []}), []);
  assert.deepEqual(ne('यो पृष्ठ this page could not be opened', names), ['untranslated-text']);
  const people = {data: textsOf([{name: 'Sita Adhikari', shop: 'Patan Kitchen', card: 'Patan Kitchen Meal Card'}])};
  assert.deepEqual(ne('Patan Kitchen Patan Kitchen Meal Card २०८३-०९-१० BS', people), []);
  assert.deepEqual(languageProblems(['Sita Adhikari · Person', 'Sita Adhikari'], {code: 'ne', keep: [], ...people}).map(p => p.signature), ['Person']);
  assert.deepEqual(languageProblems(['The new owner must accept first.', 'Spring sale · SCHEDULED'], {code: 'ne', keep: [], data: textsOf(['owner', 'SCHEDULED', 'Spring sale'])}).map(p => p.signature), ['The new owner must accept first.', 'SCHEDULED']);
  assert.ok(ignoresLanguage(['Skip to content', 'English', 'नेपाली'], 'ne'));
  assert.ok(!ignoresLanguage(['Our shop', 'हाम्रो पसलमा स्वागत छ'], 'ne') && !ignoresLanguage(['Our shop'], 'en'));
  // An English page: no script to compare with, but keys and holes still count.
  assert.deepEqual(languageProblems(['Free delivery for you', 'Total: NaN', 'errors.payment.declined', 'e.g. this'], {code: 'en', keep: []}).map(p => p.defectClass), ['unfilled-placeholder', 'untranslated-text']);
});

test('links: only pages of the app, never one that may end the session', () => {
  const app = {origin: 'http://a.test', basePath: '/shop'};
  assert.deepEqual(insideApp(['http://a.test/shop/x?y#z', 'http://a.test/shop/x', 'http://a.test/other', 'http://b.test/shop/x', 'mailto:a@b.c', 'http://a.test/shop/logout', 'nonsense'], app), ['/x']);
});

test('approving keeps earlier pictures of the same browser only', () => {
  const sha = 'a'.repeat(64), first = approve(undefined, 'chromium 1', [{name: 'a.png', sha256: sha}], 'j1', 't');
  assert.deepEqual(Object.keys(approve(first, 'chromium 1', [{name: 'b.png', sha256: sha}], 'j2', 't').pictures), ['a.png', 'b.png']);
  assert.deepEqual(Object.keys(approve(first, 'chromium 2', [{name: 'b.png', sha256: sha}], 'j2', 't').pictures), ['b.png']);
  assert.equal(pictureName('web-mobile', '/'), 'web-mobile-root.png');
  assert.deepEqual([...pictureNames(['/orders/123', '/cart?step=2'], ['web-mobile'])], ['web-mobile-orders-123.png', 'web-mobile-cart-step-2.png']);
  assert.deepEqual([...pictureNames(['/', '/cart'], ['web-mobile'], ['/cart'])], ['web-mobile-cart.png']);
  assert.throws(() => webCompareSchema.parse({visual: {baselines: '../secret', pages: ['/']}}));
});

test('a picture question goes to the subscription CLI only when the gateway has no model', async () => {
  const body = {messages: [{role: 'system', content: 'rules'}, {role: 'user', content: [{type: 'text', text: 'look'}, {type: 'image_url', image_url: {url: 'data:image/png;base64,QUJD'}}]}], tools: [{function: {name: 'report', parameters: {}}}]};
  let calls = 0, asked: any;
  const structured = async (_m: string, prompt: string, _s: unknown, opts: any) => { asked = {prompt, images: opts.images}; return {value: {findings: []}}; };
  const off = async () => (calls++, {ok: false as const, status: 503, unavailable: true, error: 'none'});
  const ask = visionThroughSubscription({}, {model: 'claude:x', gateway: off, structured});
  const answer: any = await ask({} as any, body);
  assert.equal(answer.message.tool_calls[0].function.arguments, '{"findings":[]}');
  assert.deepEqual(asked.images, ['QUJD']);
  assert.match(asked.prompt, /rules[\s\S]*look[\s\S]*report/);
  await ask({} as any, body);
  assert.equal(calls, 1);
  assert.equal((await visionThroughSubscription({}, {model: undefined, gateway: off, structured})({} as any, body)).ok, false);
});
