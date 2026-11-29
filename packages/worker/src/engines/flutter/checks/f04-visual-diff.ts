/**
 * Family 4 — visual change between builds: a screenshot baseline per cell, dynamic regions masked.
 * Compares a masked difference hash (dHash, 64 bits) and a grid of block statistics (mean and contrast), so a
 * moved/overlapping control or a missing image is found and anti-aliasing noise is not.
 * Plants: an overlapped button (block layout change); a missing image (a textured block turns flat).
 * Decoys: a change only inside a masked dynamic region (clock, carousel); ±small pixel noise; a different screen size
 * (not comparable against this baseline, so no finding).
 */
import zlib from 'node:zlib';
import type {CheckFinding} from '../explore-driver.ts';
import {finding, type CheckFamily} from './common.ts';

export const VISUAL_DIFF = 'visual-diff';

/** 8-bit luminance, row-major. */
export type GrayImage = {width: number; height: number; gray: Uint8Array};
export type Rect = {left: number; top: number; right: number; bottom: number};

export type VisualDiffInput = {
  baseline: {cellId: string; image: GrayImage; masks?: Rect[]};
  candidate: {cellId: string; image: GrayImage; route: string | null; step: number};
  /** Grid cells per side (default 8). */
  grid?: number;
  /** Mean luminance change (0..255) for a block to count as changed (default 24). */
  blockMeanDelta?: number;
  /** Contrast (std dev) change for a block to count as changed (default 18). */
  blockStdDelta?: number;
  /** dHash Hamming distance that counts as a whole-screen change (default 12 of 64). */
  hashDistance?: number;
};

/** Decode a non-interlaced 8-bit PNG (gray, gray+alpha, RGB, RGBA) to luminance. Returns undefined otherwise. */
export function decodePngGray(buf: Buffer): GrayImage | undefined {
  if (buf.length < 33 || buf.readUInt32BE(0) !== 0x89504e47) return undefined;
  let off = 8, width = 0, height = 0, depth = 0, color = 0, interlace = 0;
  const idat: Buffer[] = [];
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off), type = buf.toString('ascii', off + 4, off + 8), data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') { width = data.readUInt32BE(0); height = data.readUInt32BE(4); depth = data[8]; color = data[9]; interlace = data[12]; }
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  const channels = ({0: 1, 2: 3, 4: 2, 6: 4} as Record<number, number>)[color];
  if (!channels || depth !== 8 || interlace !== 0 || !width || !height || width * height > 40_000_000) return undefined;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  if (raw.length < height * (stride + 1)) return undefined;
  const cur = new Uint8Array(stride), prev = new Uint8Array(stride);
  const gray = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)], row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? cur[i - channels] : 0, b = prev[i], c = i >= channels ? prev[i - channels] : 0;
      const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
      const pred = ft === 0 ? 0 : ft === 1 ? a : ft === 2 ? b : ft === 3 ? (a + b) >> 1 : pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      cur[i] = (row[i] + pred) & 0xff;
    }
    for (let x = 0; x < width; x++) {
      const p = x * channels;
      gray[y * width + x] = channels >= 3 ? Math.round(0.299 * cur[p] + 0.587 * cur[p + 1] + 0.114 * cur[p + 2]) : cur[p];
    }
    prev.set(cur);
  }
  return {width, height, gray};
}

/** Copy the baseline's pixels into the candidate inside every mask, so masked regions can never differ. */
function applyMasks(base: GrayImage, cand: GrayImage, masks: Rect[]): GrayImage {
  if (!masks.length) return cand;
  const out = new Uint8Array(cand.gray);
  for (const m of masks) {
    for (let y = Math.max(0, Math.floor(m.top)); y < Math.min(cand.height, Math.ceil(m.bottom)); y++) {
      for (let x = Math.max(0, Math.floor(m.left)); x < Math.min(cand.width, Math.ceil(m.right)); x++) out[y * cand.width + x] = base.gray[y * base.width + x];
    }
  }
  return {...cand, gray: out};
}

function areaMean(img: GrayImage, x0: number, y0: number, x1: number, y1: number): {mean: number; std: number} {
  let sum = 0, sq = 0, n = 0;
  for (let y = Math.floor(y0); y < Math.max(Math.floor(y0) + 1, Math.floor(y1)); y++) {
    for (let x = Math.floor(x0); x < Math.max(Math.floor(x0) + 1, Math.floor(x1)); x++) {
      const v = img.gray[Math.min(img.height - 1, y) * img.width + Math.min(img.width - 1, x)];
      sum += v; sq += v * v; n++;
    }
  }
  const mean = sum / n;
  return {mean, std: Math.sqrt(Math.max(0, sq / n - mean * mean))};
}

/** 64-bit difference hash (9×8 area-averaged), as a bigint. */
export function dHash(img: GrayImage): bigint {
  let h = 0n;
  const cw = img.width / 9, ch = img.height / 8;
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      const l = areaMean(img, x * cw, y * ch, (x + 1) * cw, (y + 1) * ch).mean;
      const r = areaMean(img, (x + 1) * cw, y * ch, (x + 2) * cw, (y + 1) * ch).mean;
      h = (h << 1n) | (l > r ? 1n : 0n);
    }
  }
  return h;
}

export function hamming(a: bigint, b: bigint): number {
  let x = a ^ b, n = 0;
  while (x) { n += Number(x & 1n); x >>= 1n; }
  return n;
}

export function detectVisualDiff(input: VisualDiffInput): CheckFinding[] {
  const {baseline, candidate} = input;
  if (baseline.cellId !== candidate.cellId) return [];
  const base = baseline.image;
  if (base.width !== candidate.image.width || base.height !== candidate.image.height) return []; // not comparable
  const cand = applyMasks(base, candidate.image, baseline.masks ?? []);
  const grid = input.grid ?? 8, meanD = input.blockMeanDelta ?? 24, stdD = input.blockStdDelta ?? 18;
  const bw = base.width / grid, bh = base.height / grid;
  const changed: {x: number; y: number; kind: 'flat' | 'changed'}[] = [];
  for (let gy = 0; gy < grid; gy++) {
    for (let gx = 0; gx < grid; gx++) {
      const a = areaMean(base, gx * bw, gy * bh, (gx + 1) * bw, (gy + 1) * bh);
      const b = areaMean(cand, gx * bw, gy * bh, (gx + 1) * bw, (gy + 1) * bh);
      if (a.std >= stdD && b.std < a.std * 0.25) changed.push({x: gx, y: gy, kind: 'flat'}); // texture lost
      else if (Math.abs(a.mean - b.mean) > meanD || Math.abs(a.std - b.std) > stdD) changed.push({x: gx, y: gy, kind: 'changed'});
    }
  }
  const dist = hamming(dHash(base), dHash(cand));
  if (!changed.length && dist <= (input.hashDistance ?? 12)) return [];
  const xs = changed.map(c => c.x), ys = changed.map(c => c.y);
  const box = changed.length
    ? `[${Math.round(Math.min(...xs) * bw)},${Math.round(Math.min(...ys) * bh)}]-[${Math.round((Math.max(...xs) + 1) * bw)},${Math.round((Math.max(...ys) + 1) * bh)}]`
    : 'whole screen';
  const flat = changed.length > 0 && changed.every(c => c.kind === 'flat');
  const kind = flat ? 'missing-content' : 'layout-changed';
  return [finding(VISUAL_DIFF, kind, 'medium',
    `${flat ? 'Content missing (textured region turned flat)' : 'Unmasked region changed'} against the baseline for cell ${baseline.cellId}: ${changed.length} of ${grid * grid} blocks, dHash distance ${dist}, region ${box}`,
    candidate.route, candidate.step, `${baseline.cellId} ${kind}`)];
}

export const visualDiffFamily: CheckFamily<VisualDiffInput> = {
  n: 4, family: VISUAL_DIFF, title: 'Visual change between builds',
  analyze: detectVisualDiff,
  // Batch-only: screenshots and baselines are compared after the run (the per-step stream carries no pixels).
  createCheck: () => ({family: VISUAL_DIFF}),
};
