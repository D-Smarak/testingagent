import crypto from 'node:crypto';
import zlib from 'node:zlib';
import {setTimeout as delay} from 'node:timers/promises';
import type {DeviceBroker} from './broker.ts';
import {bounds, type Bounds} from './diagnostics.ts';

export class AndroidObservationError extends Error {}

export type UiNode = {
  box: Bounds;
  center: [number, number];
  text: string;
  contentDesc: string;
  hint: string;
  labels: string[];
  id: string;
  className: string;
  clickable: boolean;
  focusable: boolean;
  scrollable: boolean;
  checkable: boolean;
  checked: boolean;
  enabled: boolean;
  focused: boolean;
  selected: boolean;
  password: boolean;
};

export type InteractiveElement = {
  id: number;
  kind: 'input' | 'toggle' | 'button' | 'scroll' | 'view';
  label: string;
  hint: string;
  className: string;
  resourceId: string;
  box: Bounds;
  center: [number, number];
  focused: boolean;
  checked: boolean;
  password: boolean;
  clickable: boolean;
  scrollable: boolean;
};

export type ScreenState = {
  width: number;
  height: number;
  nodes: UiNode[];
  elements: InteractiveElement[];
  visibleText: string[];
  screenHash: string;
};

const decodeXml = (text: string) =>
  text.replace(/&(amp|quot|apos|lt|gt|#10|#13);/g, (_, name) =>
    ({amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', '#10': ' ', '#13': ' '})[name as 'amp'] ?? ' ');

const boxCenter = (box: Bounds): [number, number] => [Math.round((box.left + box.right) / 2), Math.round((box.top + box.bottom) / 2)];
const boxArea = (box: Bounds) => Math.max(0, box.right - box.left) * Math.max(0, box.bottom - box.top);
const cleanText = (s: string) => s.replace(/\s+/g, ' ').trim();

/** Parse UIAutomator XML and retain only nodes belonging to the granted package. */
export function parseHierarchy(xml: string, pkg: string): UiNode[] {
  const nodes: UiNode[] = [];
  for (const [, source] of xml.matchAll(/<node\s+([^>]+)>/g)) {
    const attrs = Object.fromEntries([...source.matchAll(/([\w-]+)="([^"]*)"/g)].map(([, key, value]) => [key, decodeXml(value)]));
    if (attrs.package !== pkg) continue;
    const box = bounds(attrs.bounds ?? '');
    if (!box) continue;
    const password = attrs.password === 'true';
    // Never retain typed password text from the accessibility tree.
    const text = password ? '' : cleanText(attrs.text ?? '');
    const contentDesc = cleanText(attrs['content-desc'] ?? '');
    const hint = cleanText(attrs.hint ?? '');
    const labels = [...new Set([text, contentDesc, hint].filter(Boolean))];
    nodes.push({
      box,
      center: boxCenter(box),
      text,
      contentDesc,
      hint,
      labels,
      id: attrs['resource-id'] ?? '',
      className: attrs.class ?? '',
      clickable: attrs.clickable === 'true',
      focusable: attrs.focusable === 'true',
      scrollable: attrs.scrollable === 'true',
      checkable: attrs.checkable === 'true',
      checked: attrs.checked === 'true',
      enabled: attrs.enabled !== 'false',
      focused: attrs.focused === 'true',
      selected: attrs.selected === 'true',
      password,
    });
  }
  return nodes;
}

/** Capture UIAutomator hierarchy from the granted foreground app with bounded retries. */
export async function captureHierarchy(broker: DeviceBroker, signal?: AbortSignal): Promise<UiNode[]> {
  if (!broker.pkg) throw new AndroidObservationError('Broker has no granted package');
  let xml = '';
  let reason = 'missing XML';
  for (let attempt = 0; attempt < 3; attempt++) {
    const dump = await broker.adb(['shell', '-tt', 'uiautomator', 'dump', '/dev/tty'], {timeout: 14000});
    if (dump.code === 0 && dump.stdout.includes('</hierarchy>')) {
      xml = dump.stdout;
      break;
    }
    const output = dump.stdout + dump.stderr;
    reason = /could not get idle state/i.test(output)
      ? 'Android UI remained busy'
      : /null root/i.test(output)
        ? 'Android accessibility root was absent'
        : dump.code
          ? `ADB exit ${dump.code}`
          : 'missing XML';
    if (attempt < 2) await delay(400, undefined, {signal});
  }
  if (!xml) throw new AndroidObservationError('Android app hierarchy is unavailable (' + reason + ')');
  return parseHierarchy(xml, broker.pkg);
}

function classify(node: UiNode): InteractiveElement['kind'] {
  if (node.className.includes('EditText') || node.password) return 'input';
  if (node.checkable || /CheckBox|Switch|Toggle|RadioButton/i.test(node.className)) return 'toggle';
  if (node.clickable || /Button|ImageButton|Tab/i.test(node.className)) return 'button';
  if (node.scrollable) return 'scroll';
  return 'view';
}

function priority(kind: InteractiveElement['kind'], label: string): number {
  const base = kind === 'input' ? 50 : kind === 'toggle' ? 40 : kind === 'button' ? 30 : kind === 'scroll' ? 10 : 5;
  return base + (label ? 5 : 0);
}

/** Maximum numbered Set-of-Mark targets offered to the model per screen. */
export const MAX_ELEMENTS = 45;

/** Width/height from a PNG IHDR header (the real screenshot frame), or undefined for non-PNG input. */
export function pngSize(buf: Buffer): {width: number; height: number} | undefined {
  if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47 || buf.toString('ascii', 12, 16) !== 'IHDR') return;
  const width = buf.readUInt32BE(16), height = buf.readUInt32BE(20);
  return width > 0 && height > 0 && width < 20000 && height < 20000 ? {width, height} : undefined;
}

/**
 * Extract deduplicated interactive targets, visible text and a stable screen fingerprint.
 * `frame` is the real screenshot size; without it the size is inferred from node bounds (vision-only fallback).
 */
export function extractScreenState(nodes: UiNode[], frame?: {width: number; height: number}): ScreenState {
  const width = frame?.width || nodes.reduce((m, n) => Math.max(m, n.box.right), 0) || 1080;
  const height = frame?.height || nodes.reduce((m, n) => Math.max(m, n.box.bottom), 0) || 2400;
  const viewportArea = width * height;

  const visibleText: string[] = [];
  const seenText = new Set<string>();
  for (const n of nodes) {
    for (const label of n.labels) {
      if (!label || seenText.has(label)) continue;
      seenText.add(label);
      visibleText.push(label.slice(0, 140));
    }
  }

  // Keep distinct interactive widgets, filtering out full-screen gesture wrappers (e.g. keyboard dismissers).
  const byBox = new Map<string, {node: UiNode; kind: InteractiveElement['kind']; label: string; score: number}>();
  for (const node of nodes) {
    if (!node.enabled) continue;
    // Ignore nodes entirely outside the visible frame (off-screen list items cannot be tapped).
    if (node.box.right <= 0 || node.box.bottom <= 0 || node.box.left >= width || node.box.top >= height) continue;
    const area = boxArea(node.box);
    if (area < 144) continue; // Ignore tiny invisible <12x12 px nodes
    const isInput = node.className.includes('EditText') || node.password;
    const isToggle = node.checkable || /CheckBox|Switch|Toggle|RadioButton/i.test(node.className);
    const isFullWrapper = area >= viewportArea * 0.78 && !isInput && !isToggle;
    if (isFullWrapper) continue;
    const interactive = isInput || isToggle || node.clickable || (node.focusable && Boolean(node.labels.length)) || (node.scrollable && area < viewportArea * 0.78);
    if (!interactive) continue;
    const kind = classify(node);
    const label = cleanText(node.contentDesc || node.text || node.hint).slice(0, 120);
    const key = `${Math.round(node.box.left / 8)},${Math.round(node.box.top / 8)},${Math.round(node.box.right / 8)},${Math.round(node.box.bottom / 8)}`;
    const score = priority(kind, label);
    const prev = byBox.get(key);
    if (!prev || score > prev.score) byBox.set(key, {node, kind, label, score});
  }

  // Cap by importance first, so long feeds never push the top app bar or bottom navigation out of the list, then
  // number the survivors in reading order. Navigation chrome (top 12% / bottom 14% of the frame) gets a bonus.
  const chrome = (box: Bounds) => box.bottom <= height * 0.12 || box.top >= height * 0.86;
  const ordered = [...byBox.values()]
    .map(item => ({...item, rank: item.score + (chrome(item.node.box) ? 25 : 0)}))
    .sort((a, b) => b.rank - a.rank || a.node.box.top - b.node.box.top)
    .slice(0, MAX_ELEMENTS)
    .sort((a, b) => (Math.abs(a.node.box.top - b.node.box.top) > 24 ? a.node.box.top - b.node.box.top : a.node.box.left - b.node.box.left));

  const elements: InteractiveElement[] = ordered.map((item, idx) => ({
    id: idx + 1,
    kind: item.kind,
    label: item.label,
    hint: item.node.hint.slice(0, 80),
    className: item.node.className.split('.').at(-1) || item.node.className,
    resourceId: item.node.id.includes(':id/') ? item.node.id.split(':id/')[1] : item.node.id,
    box: item.node.box,
    // Tap the centre of the VISIBLE part of the node (partially scrolled-off items keep a reachable tap point).
    center: boxCenter({left: Math.max(0, item.node.box.left), top: Math.max(0, item.node.box.top),
      right: Math.min(width, item.node.box.right), bottom: Math.min(height, item.node.box.bottom)}),
    focused: item.node.focused,
    checked: item.node.checked,
    password: item.node.password,
    clickable: item.node.clickable,
    scrollable: item.node.scrollable,
  }));

  // Stable fingerprint: visible text + rounded interactive boxes + kinds (ignores transient numbers/clocks slightly).
  const sig = JSON.stringify({
    text: visibleText.slice(0, 40).map(t => t.replace(/\d{2}:\d{2}(?::\d{2})?/g, 'TIME')),
    els: elements.map(e => [e.kind, e.label.slice(0, 40), Math.round(e.box.left / 20), Math.round(e.box.top / 20), Math.round(e.box.right / 20), Math.round(e.box.bottom / 20)]),
  });
  const screenHash = crypto.createHash('sha256').update(sig).digest('hex').slice(0, 16);
  return {width, height, nodes, elements, visibleText: visibleText.slice(0, 60), screenHash};
}

/** Compact textual map of elements + visible text (caller wraps with untrustedSnippet). */
export function formatElementSummary(state: ScreenState): string {
  const lines = [`Screen: ${state.width}x${state.height} (hash=${state.screenHash})`];
  if (state.elements.length) {
    lines.push('Interactive elements (numbered boxes on screenshot):');
    for (const e of state.elements) {
      const flags = [
        e.password ? 'password' : '',
        e.focused ? 'focused' : '',
        e.kind === 'toggle' ? (e.checked ? 'checked' : 'unchecked') : '',
        e.scrollable ? 'scrollable' : '',
      ].filter(Boolean).join(',');
      const nx = Math.round((e.center[0] / state.width) * 1000);
      const ny = Math.round((e.center[1] / state.height) * 1000);
      const desc = e.label || (e.hint ? `hint="${e.hint}"` : '(unlabeled icon/control)');
      lines.push(`  #${e.id} [${e.kind}${flags ? ':' + flags : ''}] ${desc} @(${nx},${ny}) [${e.box.left},${e.box.top}-${e.box.right},${e.box.bottom}]`);
    }
  } else {
    lines.push('Interactive elements: (none exposed in accessibility tree; use tap_xy with 0-1000 normalized coordinates)');
  }
  if (state.visibleText.length) {
    lines.push('Visible text: ' + state.visibleText.slice(0, 35).join(' | '));
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Minimal zero-dependency Set-of-Mark PNG annotator (supports 8-bit RGB/RGBA)
// ---------------------------------------------------------------------------

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Buffer) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const sum = Buffer.alloc(4);
  sum.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, sum]);
}

function paeth(a: number, b: number, c: number) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

function decodePng(buf: Buffer): {width: number; height: number; rgba: Uint8Array} | null {
  if (buf.length < 24 || !buf.subarray(0, 8).equals(PNG_SIG)) return null;
  let offset = 8, width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0;
  const idat: Buffer[] = [];
  while (offset + 12 <= buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    const data = buf.subarray(offset + 8, offset + 8 + len);
    offset += 12 + len;
    if (type === 'IHDR' && len >= 13) {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  if (!width || !height || bitDepth !== 8 || (colorType !== 2 && colorType !== 6) || interlace !== 0) return null;
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const inflated = zlib.inflateSync(Buffer.concat(idat));
  if (inflated.length < height * (stride + 1)) return null;
  const raw = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = inflated[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? raw[dst + x - bpp] : 0;
      const b = y > 0 ? raw[dst - stride + x] : 0;
      const c = y > 0 && x >= bpp ? raw[dst - stride + x - bpp] : 0;
      const v = inflated[src + x];
      raw[dst + x] = (filter === 0 ? v : filter === 1 ? v + a : filter === 2 ? v + b : filter === 3 ? v + ((a + b) >>> 1) : v + paeth(a, b, c)) & 0xff;
    }
  }
  if (bpp === 4) return {width, height, rgba: raw};
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, j = 0; i < raw.length; i += 3, j += 4) {
    rgba[j] = raw[i]; rgba[j + 1] = raw[i + 1]; rgba[j + 2] = raw[i + 2]; rgba[j + 3] = 255;
  }
  return {width, height, rgba};
}

function encodePngRgb(width: number, height: number, rgba: Uint8Array): Buffer {
  const rowLen = width * 3 + 1;
  const raw = Buffer.alloc(height * rowLen);
  for (let y = 0; y < height; y++) {
    const rowOff = y * rowLen;
    raw[rowOff] = 0; // Filter None
    for (let x = 0; x < width; x++) {
      const s = (y * width + x) * 4;
      const d = rowOff + 1 + x * 3;
      raw[d] = rgba[s]; raw[d + 1] = rgba[s + 1]; raw[d + 2] = rgba[s + 2];
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([PNG_SIG, pngChunk('IHDR', ihdr), pngChunk('IDAT', zlib.deflateSync(raw, {level: 6})), pngChunk('IEND', Buffer.alloc(0))]);
}

// 5x7 bitmap digits 0-9 (each string is 5 chars wide x 7 rows)
const DIGITS: Record<string, string[]> = {
  '0': ['01110', '10001', '10011', '10101', '11001', '10001', '01110'],
  '1': ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  '2': ['01110', '10001', '00001', '00110', '01000', '10000', '11111'],
  '3': ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
  '4': ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  '5': ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  '6': ['01110', '10000', '11110', '10001', '10001', '10001', '01110'],
  '7': ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  '8': ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  '9': ['01110', '10001', '10001', '01111', '00001', '00010', '11100'],
};

const COLORS: Record<InteractiveElement['kind'], [number, number, number]> = {
  input: [255, 200, 0],
  toggle: [255, 115, 0],
  button: [0, 220, 255],
  scroll: [215, 80, 255],
  view: [110, 255, 120],
};

/**
 * Render Set-of-Mark numbered bounding boxes onto a downscaled copy of a PNG screenshot.
 * Falls back to returning the original buffer if the input is not a standard 8-bit PNG.
 */
export function annotateScreenshot(rawPng: Buffer, elements: InteractiveElement[], opts: {maxWidth?: number} = {}): Buffer {
  const decoded = decodePng(rawPng);
  if (!decoded) return rawPng;
  const maxWidth = opts.maxWidth ?? 540;
  const scale = decoded.width > maxWidth ? Math.max(1, Math.round(decoded.width / maxWidth)) : 1;
  const w = Math.floor(decoded.width / scale);
  const h = Math.floor(decoded.height / scale);
  const out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const s = (y * scale * decoded.width + x * scale) * 4;
      const d = (y * w + x) * 4;
      out[d] = decoded.rgba[s]; out[d + 1] = decoded.rgba[s + 1]; out[d + 2] = decoded.rgba[s + 2]; out[d + 3] = 255;
    }
  }
  const setPx = (x: number, y: number, rgb: [number, number, number]) => {
    if (x < 0 || y < 0 || x >= w || y >= h) return;
    const i = (y * w + x) * 4;
    out[i] = rgb[0]; out[i + 1] = rgb[1]; out[i + 2] = rgb[2]; out[i + 3] = 255;
  };
  const fillRect = (x0: number, y0: number, x1: number, y1: number, rgb: [number, number, number]) => {
    for (let y = Math.max(0, y0); y <= Math.min(h - 1, y1); y++)
      for (let x = Math.max(0, x0); x <= Math.min(w - 1, x1); x++) setPx(x, y, rgb);
  };
  const strokeRect = (x0: number, y0: number, x1: number, y1: number, rgb: [number, number, number], thick = 2) => {
    fillRect(x0, y0, x1, y0 + thick - 1, rgb);
    fillRect(x0, y1 - thick + 1, x1, y1, rgb);
    fillRect(x0, y0, x0 + thick - 1, y1, rgb);
    fillRect(x1 - thick + 1, y0, x1, y1, rgb);
  };
  for (const el of elements) {
    const color = COLORS[el.kind];
    const x0 = Math.max(0, Math.min(w - 2, Math.floor(el.box.left / scale)));
    const y0 = Math.max(0, Math.min(h - 2, Math.floor(el.box.top / scale)));
    const x1 = Math.max(x0 + 1, Math.min(w - 1, Math.ceil(el.box.right / scale)));
    const y1 = Math.max(y0 + 1, Math.min(h - 1, Math.ceil(el.box.bottom / scale)));
    strokeRect(x0, y0, x1, y1, color, 2);
    // Draw high-contrast numbered badge at top-left corner of the bounding box.
    const label = String(el.id);
    const glyphScale = 2;
    const bw = label.length * 6 * glyphScale + 4;
    const bh = 7 * glyphScale + 4;
    const bx = Math.min(x0, Math.max(0, w - bw - 1));
    const by = Math.min(y0, Math.max(0, h - bh - 1));
    fillRect(bx, by, bx + bw, by + bh, [15, 15, 18]);
    strokeRect(bx, by, bx + bw, by + bh, color, 1);
    for (let ci = 0; ci < label.length; ci++) {
      const glyph = DIGITS[label[ci]];
      if (!glyph) continue;
      const gx = bx + 3 + ci * 6 * glyphScale;
      const gy = by + 2;
      for (let ry = 0; ry < 7; ry++)
        for (let rx = 0; rx < 5; rx++)
          if (glyph[ry][rx] === '1') fillRect(gx + rx * glyphScale, gy + ry * glyphScale, gx + (rx + 1) * glyphScale - 1, gy + (ry + 1) * glyphScale - 1, [255, 255, 255]);
    }
  }
  return encodePngRgb(w, h, out);
}
