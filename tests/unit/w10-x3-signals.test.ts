import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import fc from 'fast-check';
import {aHash, decodePng, dHash, hammingDistance, isIdSegment, NoveltyIndex, pathShape, perceptualHash, type RgbaImage} from '../../packages/contracts/src/reward-signals.ts';

// ---------------------------------------------------------------------------------------------------------------
// A tiny PNG encoder (test only) covering every filter type and colour type the decoder accepts.
// ---------------------------------------------------------------------------------------------------------------

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(td) >>> 0);
  return Buffer.concat([len, td, crc]);
}

function paeth(a: number, b: number, c: number) {
  const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

function encodePng(img: RgbaImage, colorType: 0 | 2 | 4 | 6, filterOf: (y: number) => number = (y) => y % 5): Buffer {
  const ch = {0: 1, 2: 3, 4: 2, 6: 4}[colorType];
  const stride = img.width * ch;
  const rows: Buffer[] = [];
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < img.height; y++) {
    const row = Buffer.alloc(stride);
    for (let x = 0; x < img.width; x++) {
      const o = (y * img.width + x) * 4, s = x * ch;
      if (ch <= 2) { row[s] = img.data[o]; if (ch === 2) row[s + 1] = img.data[o + 3]; }
      else { row[s] = img.data[o]; row[s + 1] = img.data[o + 1]; row[s + 2] = img.data[o + 2]; if (ch === 4) row[s + 3] = img.data[o + 3]; }
    }
    const f = filterOf(y);
    const out = Buffer.alloc(stride + 1);
    out[0] = f;
    for (let i = 0; i < stride; i++) {
      const a = i >= ch ? row[i - ch] : 0, b = prev[i], c = i >= ch ? prev[i - ch] : 0;
      const pred = f === 0 ? 0 : f === 1 ? a : f === 2 ? b : f === 3 ? (a + b) >> 1 : paeth(a, b, c);
      out[1 + i] = (row[i] - pred) & 0xff;
    }
    rows.push(out);
    prev = row;
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(img.width, 0); ihdr.writeUInt32BE(img.height, 4);
  ihdr[8] = 8; ihdr[9] = colorType; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))]);
}

function image(width: number, height: number, px: (x: number, y: number) => [number, number, number, number?]): RgbaImage {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const [r, g, b, a = 255] = px(x, y);
    data.set([r, g, b, a], (y * width + x) * 4);
  }
  return {width, height, data};
}

/** A synthetic "screen": header bar, a list of cards, a button — `variant` moves things around. */
const screen = (variant: number, w = 120, h = 240, dark = false) => image(w, h, (x, y) => {
  const bg = dark ? 20 : 240;
  if (y < 24) return [30, 90, 200];
  const card = Math.floor((y - 24 - variant * 7) / 40);
  if ((y - 24 - variant * 7) % 40 < 30 && x > 8 && x < w - 8 && card >= 0) return card % 2 ? [200, 60, 60] : [bg - 40, bg - 40, bg - 40];
  if (y > h - 30 && x > w / 4 && x < (3 * w) / 4) return [20, 160, 80];
  return [bg, bg, bg];
});

test('decodePng round-trips grayscale, gray+alpha, RGB and RGBA with all five filters', () => {
  const img = image(17, 11, (x, y) => [(x * 37 + y * 11) & 255, (x * 5 + y * 71) & 255, (x * y * 3) & 255, (x * 13 + y * 7) & 255]);
  for (const ct of [0, 2, 4, 6] as const) {
    const dec = decodePng(encodePng(img, ct));
    assert.equal(dec.width, 17); assert.equal(dec.height, 11);
    for (let i = 0; i < 17 * 11; i++) {
      const o = i * 4;
      if (ct === 2 || ct === 6) assert.deepEqual([...dec.data.slice(o, o + 3)], [...img.data.slice(o, o + 3)]);
      else assert.deepEqual([...dec.data.slice(o, o + 3)], [img.data[o], img.data[o], img.data[o]]);
      assert.equal(dec.data[o + 3], ct === 4 || ct === 6 ? img.data[o + 3] : 255);
    }
  }
});

test('decodePng refuses what it does not support, cleanly', () => {
  assert.throws(() => decodePng(Buffer.from('not a png at all, definitely not one')), /not a PNG/);
  const ok = encodePng(image(4, 4, () => [1, 2, 3]), 2);
  const bad16 = Buffer.from(ok); bad16[8 + 8 + 8] = 16; // IHDR bit depth
  assert.throws(() => decodePng(bad16), /bit depth/);
  const pal = Buffer.from(ok); pal[8 + 8 + 9] = 3;
  assert.throws(() => decodePng(pal), /color type/);
  const inter = Buffer.from(ok); inter[8 + 8 + 12] = 1;
  assert.throws(() => decodePng(inter), /interlaced/);
  assert.throws(() => decodePng(ok.subarray(0, ok.length - 20)), /truncated|short|unexpected end|incorrect/i);
});

test('perceptual hash: identical and near-identical screens are close; different screens are far', () => {
  const a = perceptualHash(encodePng(screen(0), 6));
  assert.equal(a.length, 32);
  assert.equal(a, perceptualHash(screen(0)), 'PNG and raw RGBA agree');
  // A few noisy pixels (status bar clock, cursor blink) hardly move the hash.
  const noisy = screen(0);
  for (let i = 0; i < 40; i++) noisy.data[(i * 997) % noisy.data.length] ^= 0x10;
  assert.ok(hammingDistance(a, perceptualHash(noisy)) <= 4);
  // Scaling (a denser display) keeps the hash close.
  const small = screen(0);
  const big = image(small.width * 3, small.height * 3, (x, y) => {
    const o = (Math.floor(y / 3) * small.width + Math.floor(x / 3)) * 4;
    return [small.data[o], small.data[o + 1], small.data[o + 2]];
  });
  assert.ok(hammingDistance(a, perceptualHash(big)) <= 6);
  // Scrolled list, dark mode: far.
  assert.ok(hammingDistance(a, perceptualHash(screen(3))) > 12);
  assert.ok(hammingDistance(a, perceptualHash(screen(0, 120, 240, true))) > 12);
  // Flat screens: dHash is all zeros, aHash still distinguishes layouts.
  const flat = image(32, 32, () => [128, 128, 128]);
  assert.equal(dHash(flat), '0000000000000000');
  assert.notEqual(aHash(image(32, 32, (x) => (x < 16 ? [0, 0, 0] : [255, 255, 255]))), aHash(image(32, 32, (_x, y) => (y < 16 ? [0, 0, 0] : [255, 255, 255]))));
});

test('hamming distance is a metric on equal-length hex hashes', () => {
  const h = fc.array(fc.constantFrom(...'0123456789abcdef'), {minLength: 32, maxLength: 32}).map((x) => x.join(''));
  fc.assert(fc.property(h, h, h, (a, b, c) =>
    hammingDistance(a, a) === 0 && hammingDistance(a, b) === hammingDistance(b, a) && hammingDistance(a, c) <= hammingDistance(a, b) + hammingDistance(b, c) && hammingDistance(a, b) <= 128,
  ), {numRuns: 200, seed: 11});
  assert.equal(hammingDistance('f0', '0f'), 8);
  assert.throws(() => hammingDistance('ab', 'abc'));
});

test('NoveltyIndex: per route and display mode; novel only when far from every stored shot', () => {
  const idx = new NoveltyIndex(12, 3);
  const noisy = screen(0);
  for (let i = 0; i < 40; i++) noisy.data[(i * 997) % noisy.data.length] ^= 0x10;
  const a = perceptualHash(screen(0)), aNoisy = perceptualHash(noisy), b = perceptualHash(screen(3));
  assert.equal(idx.observe('/feed', 'light', a).novel, true);
  assert.equal(idx.observe('/feed', 'light', aNoisy).novel, false, 'near-duplicate');
  assert.equal(idx.observe('/feed', 'light', b).novel, true);
  assert.equal(idx.observe('/feed', 'dark', a).novel, true, 'display mode is its own bucket');
  assert.equal(idx.observe('/other', 'light', a).novel, true, 'route is its own bucket');
  assert.equal(idx.size('/feed', 'light'), 2);
  for (let v = 4; v < 9; v++) idx.observe('/feed', 'light', perceptualHash(screen(v * 2)));
  assert.ok(idx.size('/feed', 'light') <= 3, 'bucket bounded');
  const back = NoveltyIndex.fromJSON(JSON.parse(JSON.stringify(idx.toJSON())), 3);
  assert.equal(back.size(), idx.size());
  assert.equal(back.observe('/feed', 'dark', a).novel, false);
});

test('pathShape: method + path with ids collapsed, never query values, host or fragment', () => {
  const cases: [string, string, string][] = [
    ['get', 'https://api.nepolive.invalid:8443/v1/users/42/posts?page=2&token=abc#top', 'GET /v1/users/:id/posts'],
    ['POST', '/api/v2/rooms/3f2b8c1e-9a4d-4b7e-8f00-1234567890ab/join', 'POST /api/v2/rooms/:id/join'],
    ['GET', '/media/5f8d0d55b54764421b7156c3/thumb', 'GET /media/:id/thumb'],
    ['GET', '/stats/2026-11-29', 'GET /stats/:id'],
    ['GET', '/users/a%40b.invalid/profile', 'GET /users/:id/profile'],
    ['GET', '/gift/१२३/send', 'GET /gift/:id/send'],
    ['GET', '//cdn.invalid/img/7/', 'GET /img/:id'],
    ['GET', 'api.invalid/feed', 'GET /feed'],
    ['delete', 'users/9', 'DELETE /users/:id'],
    ['GET', '/v1/live/streams;jsessionid=XYZ', 'GET /v1/live/streams'],
    ['GET', '/auth/oauth2/callback', 'GET /auth/oauth2/callback'],
    ['GET', '/u/AbCdEf1234567890xyz', 'GET /u/:id'],
  ];
  for (const [m, url, want] of cases) assert.equal(pathShape(m, url), want, url);
  assert.equal(pathShape('GET', '/search?q=secret+text&page=2&page=3', {queryKeys: true}), 'GET /search?page&q');
  assert.ok(!pathShape('GET', '/search?q=secret', {queryKeys: true}).includes('secret'));
  assert.equal(isIdSegment('v2'), false);
  fc.assert(fc.property(fc.string(), fc.string(), (m, u) => {
    const s = pathShape(m, u);
    return /^[A-Z]{1,10} \//.test(s) && s.length <= 240 && !s.includes('?') && !s.includes('#');
  }), {numRuns: 300, seed: 5});
  fc.assert(fc.property(fc.integer({min: 0}), fc.uuid(), (n, id) => pathShape('GET', `/a/${n}/b/${id}`) === 'GET /a/:id/b/:id'), {numRuns: 100, seed: 6});
});
