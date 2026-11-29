import {inflateSync} from 'node:zlib';

/**
 * W10 X3.2 (pure parts) — signals the reward ledger needs that drivers can compute without a model:
 *  - `pathShape(method, url)`: an API operation's identity, method plus path with ids collapsed, never query values,
 *    headers or bodies;
 *  - a perceptual hash of a screenshot (dHash and aHash, 64 bits each, on a downscaled grayscale image), with a
 *    PNG decoder for 8-bit non-interlaced grayscale/RGB/RGBA PNGs (`node:zlib` only), and Hamming distance;
 *  - `NoveltyIndex`: per route + display mode, whether a shot is far from every stored shot.
 * The device-side parts (companion network tap at `dart:io`, Android app exit and elapsed time) are not here.
 */

// ---------------------------------------------------------------------------------------------------------------
// API path shapes.
// ---------------------------------------------------------------------------------------------------------------

const UUID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;
const NUMERIC = /^[+-]?[\d०-९]+(?:[.,][\d०-९]+)*$/;
const HEXLIKE = /^(?=.*\d)[0-9a-f]{12,}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}(?:[tT ][\d:.]+[zZ]?)?$/;
const EMAIL = /^[^@\s]+@[^@\s]+$/;
/** A long opaque token: base64url-ish with digits and letters mixed (Mongo ids, Firebase keys, JWTs...). */
const OPAQUE = /^(?=.*\d)(?=.*[a-zA-Z])[A-Za-z0-9_\-.=~]{16,}$/;
const MIXED_ID = /^(?=(?:.*\d){3,})[A-Za-z0-9_-]{8,}$/;
const VERSION = /^v\d+(?:\.\d+)*$/i;

export function isIdSegment(seg: string): boolean {
  if (!seg) return false;
  if (VERSION.test(seg)) return false;
  return UUID.test(seg) || NUMERIC.test(seg) || HEXLIKE.test(seg) || DATE.test(seg) || EMAIL.test(seg) || OPAQUE.test(seg) || MIXED_ID.test(seg);
}

/**
 * `GET https://api.x/v1/users/42/posts?page=2#top` → `GET /v1/users/:id/posts`. Scheme, host, port, query, fragment,
 * user info, matrix params and trailing slashes are dropped; ids (numbers incl. Devanagari digits, UUIDs, long hex,
 * dates, e-mails, opaque tokens) become `:id`; percent-encoded segments are decoded first. With `queryKeys: true`
 * the sorted, distinct query *names* are kept (`?page&size`), never their values.
 */
export function pathShape(method: string, url: string, opts: {queryKeys?: boolean} = {}): string {
  const m = (method || 'GET').trim().toUpperCase().replace(/[^A-Z]/g, '').slice(0, 10) || 'GET';
  let rest = String(url ?? '').trim();
  const hashAt = rest.indexOf('#');
  if (hashAt >= 0) rest = rest.slice(0, hashAt);
  let query = '';
  const qAt = rest.indexOf('?');
  if (qAt >= 0) { query = rest.slice(qAt + 1); rest = rest.slice(0, qAt); }
  rest = rest.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, '').replace(/^\/\/[^/]*/, '');
  if (!rest.startsWith('/')) rest = '/' + rest.replace(/^[^/]*(?=\/|$)/, (host) => (host.includes('.') || host.includes(':') ? '' : host));
  const segments = rest.split('/').filter(Boolean).map((raw) => {
    let seg = raw.split(';', 1)[0];
    try { seg = decodeURIComponent(seg); } catch {}
    return isIdSegment(seg) ? ':id' : seg.slice(0, 64);
  });
  let shape = `${m} /${segments.join('/')}`.slice(0, 240);
  if (opts.queryKeys && query) {
    const names = [...new Set(query.split('&').map((p) => p.split('=', 1)[0]).filter((n) => /^[A-Za-z0-9_.[\]-]{1,40}$/.test(n)))].sort();
    if (names.length) shape += '?' + names.join('&');
  }
  return shape;
}

// ---------------------------------------------------------------------------------------------------------------
// PNG decode (8-bit, non-interlaced; grayscale, gray+alpha, RGB, RGBA).
// ---------------------------------------------------------------------------------------------------------------

export type RgbaImage = {width: number; height: number; data: Uint8Array};

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CHANNELS: Record<number, number> = {0: 1, 2: 3, 4: 2, 6: 4};
export const PNG_MAX_PIXELS = 40_000_000;

export function decodePng(png: Uint8Array): RgbaImage {
  const buf = Buffer.from(png.buffer, png.byteOffset, png.byteLength);
  if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIG)) throw Error('decodePng: not a PNG');
  let off = 8;
  let width = 0, height = 0, bitDepth = 0, colorType = -1, interlace = 0;
  const idat: Buffer[] = [];
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('latin1', off + 4, off + 8);
    const start = off + 8, end = start + len;
    if (end + 4 > buf.length) throw Error('decodePng: truncated chunk ' + type);
    if (type === 'IHDR') {
      width = buf.readUInt32BE(start); height = buf.readUInt32BE(start + 4);
      bitDepth = buf[start + 8]; colorType = buf[start + 9]; interlace = buf[start + 12];
    } else if (type === 'IDAT') idat.push(buf.subarray(start, end));
    else if (type === 'IEND') break;
    off = end + 4;
  }
  if (!width || !height) throw Error('decodePng: missing IHDR');
  if (width * height > PNG_MAX_PIXELS) throw Error('decodePng: image too large');
  if (bitDepth !== 8) throw Error(`decodePng: unsupported bit depth ${bitDepth}`);
  const ch = CHANNELS[colorType];
  if (!ch) throw Error(`decodePng: unsupported color type ${colorType}`);
  if (interlace !== 0) throw Error('decodePng: interlaced PNGs are not supported');
  const stride = width * ch;
  const expected = (stride + 1) * height;
  const raw = inflateSync(Buffer.concat(idat), {maxOutputLength: expected});
  if (raw.length < expected) throw Error('decodePng: short image data');
  const out = new Uint8Array(width * height * 4);
  let prev = new Uint8Array(stride), cur = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    const filter = raw[rowStart];
    for (let i = 0; i < stride; i++) {
      const x = raw[rowStart + 1 + i];
      const a = i >= ch ? cur[i - ch] : 0;
      const b = prev[i];
      const c = i >= ch ? prev[i - ch] : 0;
      let v: number;
      switch (filter) {
        case 0: v = x; break;
        case 1: v = x + a; break;
        case 2: v = x + b; break;
        case 3: v = x + ((a + b) >> 1); break;
        case 4: {
          const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
          v = x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
          break;
        }
        default: throw Error(`decodePng: bad filter ${filter} at row ${y}`);
      }
      cur[i] = v & 0xff;
    }
    for (let px = 0; px < width; px++) {
      const o = (y * width + px) * 4, s = px * ch;
      if (ch === 1 || ch === 2) { out[o] = out[o + 1] = out[o + 2] = cur[s]; out[o + 3] = ch === 2 ? cur[s + 1] : 255; }
      else { out[o] = cur[s]; out[o + 1] = cur[s + 1]; out[o + 2] = cur[s + 2]; out[o + 3] = ch === 4 ? cur[s + 3] : 255; }
    }
    [prev, cur] = [cur, prev];
  }
  return {width, height, data: out};
}

// ---------------------------------------------------------------------------------------------------------------
// Perceptual hashes.
// ---------------------------------------------------------------------------------------------------------------

/** Area-averaged grayscale downscale (Rec. 601 luma, alpha composited on white). */
export function grayDownscale(img: RgbaImage, w: number, h: number): Float64Array {
  if (img.data.length < img.width * img.height * 4) throw Error('grayDownscale: buffer shorter than width*height*4');
  const out = new Float64Array(w * h);
  for (let ty = 0; ty < h; ty++) {
    const y0 = Math.floor((ty * img.height) / h), y1 = Math.max(y0 + 1, Math.floor(((ty + 1) * img.height) / h));
    for (let tx = 0; tx < w; tx++) {
      const x0 = Math.floor((tx * img.width) / w), x1 = Math.max(x0 + 1, Math.floor(((tx + 1) * img.width) / w));
      let sum = 0, n = 0;
      for (let y = y0; y < Math.min(y1, img.height); y++) for (let x = x0; x < Math.min(x1, img.width); x++) {
        const o = (y * img.width + x) * 4;
        const alpha = img.data[o + 3] / 255;
        const luma = 0.299 * img.data[o] + 0.587 * img.data[o + 1] + 0.114 * img.data[o + 2];
        sum += luma * alpha + 255 * (1 - alpha);
        n++;
      }
      out[ty * w + tx] = n ? sum / n : 255;
    }
  }
  return out;
}

const toHex = (bits: number[]) => {
  let s = '';
  for (let i = 0; i < bits.length; i += 4) s += ((bits[i] << 3) | (bits[i + 1] << 2) | (bits[i + 2] << 1) | bits[i + 3]).toString(16);
  return s;
};

/**
 * Luma levels a left cell must exceed its right neighbour by. Plain dHash compares with `>`, so in flat regions
 * (most of an app screen) exact ties flip on any noise (status-bar clock, cursor blink, JPEG-like dithering).
 */
export const DHASH_TOLERANCE = 2;

/** Difference hash: 9×8 grayscale, one bit per horizontal neighbour pair (left brighter than right). 16 hex chars. */
export function dHash(img: RgbaImage): string {
  const g = grayDownscale(img, 9, 8);
  const bits: number[] = [];
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) bits.push(g[y * 9 + x] > g[y * 9 + x + 1] + DHASH_TOLERANCE ? 1 : 0);
  return toHex(bits);
}

/** Average hash: 8×8 grayscale, one bit per pixel above the mean. 16 hex chars. */
export function aHash(img: RgbaImage): string {
  const g = grayDownscale(img, 8, 8);
  const mean = g.reduce((a, b) => a + b, 0) / g.length;
  return toHex([...g].map((v) => (v > mean ? 1 : 0)));
}

/** Combined 128-bit perceptual hash (dHash ‖ aHash). A flat screen has a zero dHash, so aHash disambiguates. */
export function perceptualHash(input: Uint8Array | RgbaImage): string {
  const img = input instanceof Uint8Array ? decodePng(input) : input;
  return dHash(img) + aHash(img);
}

export function hammingDistance(a: string, b: string): number {
  if (a.length !== b.length || !/^[0-9a-f]*$/i.test(a + b)) throw Error('hammingDistance: hashes must be hex strings of equal length');
  let d = 0;
  for (let i = 0; i < a.length; i++) {
    let x = parseInt(a[i], 16) ^ parseInt(b[i], 16);
    while (x) { d += x & 1; x >>= 1; }
  }
  return d;
}

export type DisplayMode = string; // e.g. 'light', 'dark', 'light-large-text', 'landscape'

/**
 * Stores hashes per route + display mode and answers "is this shot far from every stored shot of that bucket".
 * Threshold is in bits on the 128-bit combined hash (default 12, about 9%). Each bucket keeps at most `perBucket`
 * hashes (oldest dropped). Plain JSON in and out.
 */
export class NoveltyIndex {
  private readonly buckets = new Map<string, string[]>();
  constructor(readonly threshold = 12, readonly perBucket = 64) {}

  private bucket(route: string, mode: DisplayMode) { return `${route}|${mode}`; }

  minDistance(route: string, mode: DisplayMode, hash: string): number {
    const list = this.buckets.get(this.bucket(route, mode)) ?? [];
    let min = Infinity;
    for (const h of list) if (h.length === hash.length) min = Math.min(min, hammingDistance(h, hash));
    return min;
  }

  /** Records the hash and reports whether it was novel (strictly more than `threshold` bits from every stored one). */
  observe(route: string, mode: DisplayMode, hash: string): {novel: boolean; minDistance: number} {
    const minDistance = this.minDistance(route, mode, hash);
    const novel = minDistance > this.threshold;
    const k = this.bucket(route, mode);
    const list = this.buckets.get(k) ?? [];
    if (novel) {
      list.push(hash);
      if (list.length > this.perBucket) list.shift();
      this.buckets.set(k, list);
    }
    return {novel, minDistance};
  }

  size(route?: string, mode?: DisplayMode): number {
    if (route !== undefined && mode !== undefined) return this.buckets.get(this.bucket(route, mode))?.length ?? 0;
    let n = 0;
    for (const l of this.buckets.values()) n += l.length;
    return n;
  }

  toJSON(): {threshold: number; buckets: Record<string, string[]>} {
    return {threshold: this.threshold, buckets: Object.fromEntries(this.buckets)};
  }

  static fromJSON(json: unknown, perBucket = 64): NoveltyIndex {
    const j = json as {threshold?: number; buckets?: Record<string, unknown>} | null;
    const idx = new NoveltyIndex(Number.isFinite(j?.threshold) ? Number(j!.threshold) : 12, perBucket);
    for (const [k, v] of Object.entries(j?.buckets ?? {})) {
      if (Array.isArray(v)) idx.buckets.set(k, v.filter((h): h is string => typeof h === 'string' && /^[0-9a-f]+$/i.test(h)).slice(-perBucket));
    }
    return idx;
  }
}
