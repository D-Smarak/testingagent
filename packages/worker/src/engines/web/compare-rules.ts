// What counts as a difference (`web-compare` engine). No browser here, so every rule has a unit test.
import zlib from 'node:zlib';

export type Picture = {w: number; h: number; rgba: Buffer};
const MAGIC = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

/** Reads the PNG files a browser writes: 8 bits per channel, RGB or RGBA, not interlaced. */
export function readPng(file: Buffer): Picture {
  if (!file.subarray(0, 8).equals(MAGIC)) throw Error('Not a PNG file');
  const w = file.readUInt32BE(16), h = file.readUInt32BE(20), kind = file[25];
  if (file[24] !== 8 || ![2, 6].includes(kind) || file[28] !== 0) throw Error('Unsupported PNG format');
  if (w * h > 20_000_000) throw Error('Picture too large');
  const parts: Buffer[] = [];
  for (let at = 8; at < file.length;) {
    const size = file.readUInt32BE(at);
    if (file.toString('latin1', at + 4, at + 8) === 'IDAT') parts.push(file.subarray(at + 8, at + 8 + size));
    at += size + 12;
  }
  const n = kind === 6 ? 4 : 3, line = w * n, raw = zlib.inflateSync(Buffer.concat(parts), {maxOutputLength: (line + 1) * h});
  const out = Buffer.alloc(w * h * 4, 255);
  let before = Buffer.alloc(line);
  for (let y = 0; y < h; y++) {
    const filter = raw[y * (line + 1)], row = Buffer.from(raw.subarray(y * (line + 1) + 1, (y + 1) * (line + 1)));
    for (let i = 0; i < line; i++) {
      const a = i >= n ? row[i - n] : 0, b = before[i], c = i >= n ? before[i - n] : 0;
      let add = 0;
      if (filter === 1) add = a;
      else if (filter === 2) add = b;
      else if (filter === 3) add = (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        add = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      row[i] = (row[i] + add) & 255;
    }
    for (let x = 0; x < w; x++) row.copy(out, (y * w + x) * 4, x * n, x * n + n);
    before = row;
  }
  return {w, h, rgba: out};
}

export function writePng({w, h, rgba}: Picture): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]), head = Buffer.alloc(4), crc = Buffer.alloc(4);
    head.writeUInt32BE(data.length);
    crc.writeUInt32BE(zlib.crc32(body));
    return Buffer.concat([head, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(w, 0);
  header.writeUInt32BE(h, 4);
  header.set([8, 6, 0, 0, 0], 8);
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  return Buffer.concat([MAGIC, chunk('IHDR', header), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

export type Change = {pixels: number; box: {x: number; y: number; w: number; h: number}; cell: string; size?: string; picture: Picture};
/** A channel may differ this much: rounding of colours is no change. */
const TOLERANCE = 32;
/** Fewer changed pixels than this are no change a person sees. */
const MIN_PIXELS = 40;
/**
 * Where two pictures differ, or undefined. A pixel counts only in a changed 2 by 2 block, so the one pixel wide seams
 * that smoothing of letters leaves are ignored; so is a change of a line that is one pixel thin.
 */
export function pictureChange(approved: Picture, now: Picture): Change | undefined {
  const w = Math.min(approved.w, now.w), h = Math.min(approved.h, now.h), differs = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * approved.w + x) * 4, j = (y * now.w + x) * 4;
    for (let c = 0; c < 3; c++) if (Math.abs(approved.rgba[i + c] - now.rgba[j + c]) > TOLERANCE) { differs[y * w + x] = 1; break; }
  }
  const changed = new Uint8Array(w * h);
  for (let y = 0; y + 1 < h; y++) for (let x = 0; x + 1 < w; x++) {
    const i = y * w + x;
    if (differs[i] && differs[i + 1] && differs[i + w] && differs[i + w + 1]) changed[i] = changed[i + 1] = changed[i + w] = changed[i + w + 1] = 1;
  }
  let pixels = 0, left = w, top = h, right = 0, bottom = 0;
  const picture: Picture = {w: now.w, h: now.h, rgba: Buffer.from(now.rgba)};
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (changed[y * w + x]) {
    pixels++;
    left = Math.min(left, x); right = Math.max(right, x); top = Math.min(top, y); bottom = Math.max(bottom, y);
    picture.rgba.set([255, 0, 90, 255], (y * now.w + x) * 4);
  }
  const size = approved.w !== now.w || Math.abs(approved.h - now.h) > 4 ? `${approved.w}x${approved.h} became ${now.w}x${now.h}` : undefined;
  if (pixels < MIN_PIXELS && !size) return undefined;
  const box = pixels ? {x: left, y: top, w: right - left + 1, h: bottom - top + 1} : {x: 0, y: h, w: now.w, h: Math.abs(approved.h - now.h)};
  const third = (at: number, all: number) => Math.min(2, Math.max(0, Math.floor(at / all * 3)));
  return {pixels, box, cell: `r${third(box.y + box.h / 2, now.h)}c${third(box.x + box.w / 2, now.w)}`, size, picture};
}

/** What one browser made of a page. */
export type PageRead = {errors: string[]; text: string; lines: string[]; controls: string[]; overflow: number; failed?: string};
const squash = (s: string) => s.normalize('NFKC').toLowerCase().replace(/\d+/g, '#').replace(/\s+/g, '');
export type Difference = {signature: string; title: string; severity: 'P1' | 'P2'};
/** What another browser does worse than Chromium. What is wrong in both is the business of the other page checks. */
export function browserDifferences(chromium: PageRead, other: PageRead, without: string[] = []): Difference[] {
  const expected = (s: string) => without.some(w => squash(s).includes(squash(w)));
  if (chromium.failed) return [];
  if (other.failed) return [{signature: 'page did not open', severity: 'P1', title: `the page does not open: ${other.failed}`}];
  const out: Difference[] = [];
  if (!chromium.errors.length) for (const e of new Set(other.errors)) out.push({signature: e.slice(0, 200), severity: 'P1', title: `script error that Chromium does not have: ${e.slice(0, 140)}`});
  const controls = new Set(other.controls.map(squash)), text = squash(other.text);
  const lostControls = [...new Set(chromium.controls)].filter(c => !controls.has(squash(c)) && !expected(c));
  const lostText = [...new Set(chromium.lines)].filter(l => l.trim().length >= 3 && !expected(l) && !text.includes(squash(l)) && !lostControls.some(c => squash(c).includes(squash(l))));
  for (const [what, lost] of [['control', lostControls], ['text', lostText]] as const)
    if (lost.length) out.push({signature: `missing ${what}: ${lost[0].slice(0, 80)}`, severity: 'P2', title: `${lost.length} ${what}(s) that Chromium shows are missing, first: "${lost[0].slice(0, 80)}"`});
  if (other.overflow > 2 && chromium.overflow <= 2) out.push({signature: 'wider than the window', severity: 'P2', title: `the page is ${other.overflow}px wider than the window; in Chromium it fits`});
  return out;
}

/** Unicode script a language is written in, when it is not Latin. */
const SCRIPTS: Record<string, RegExp> = {
  ne: /\p{Script=Devanagari}/u, hi: /\p{Script=Devanagari}/u, mr: /\p{Script=Devanagari}/u, bn: /\p{Script=Bengali}/u, ar: /\p{Script=Arabic}/u, fa: /\p{Script=Arabic}/u, ur: /\p{Script=Arabic}/u,
  he: /\p{Script=Hebrew}/u, ru: /\p{Script=Cyrillic}/u, uk: /\p{Script=Cyrillic}/u, el: /\p{Script=Greek}/u, th: /\p{Script=Thai}/u, ta: /\p{Script=Tamil}/u, zh: /\p{Script=Han}/u, ja: /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u, ko: /\p{Script=Hangul}/u,
};
const ADDRESS = /\S+@\S+|https?:\/\/\S+|\b(?:[a-z0-9-]+\.)+(?:com|org|net|np|io|dev|app|test|example|html?|pdf|png|jpe?g|svg|csv|json|xlsx?|js|ts)\b\S*/gi;
/** `cart.free_delivery`, `errors.payment.declined`: two parts are enough with an underscore or a capital inside, else three. */
const KEY = /(?<![\w./@-])[a-z][a-zA-Z0-9]*(?:[_-][a-zA-Z0-9]+)*(?:\.[a-z][a-zA-Z0-9]*(?:[_-][a-zA-Z0-9]+)*)+(?![\w/@-])/g;
const isKey = (s: string) => s.split('.').length >= 3 || /_|[a-z][A-Z]/.test(s);
/** The page took no notice of the chosen language: nothing on it is in the script of that language. */
export const ignoresLanguage = (lines: string[], code: string) => { const script = SCRIPTS[code.split('-')[0]]; return !!script && lines.length > 0 && !lines.some(l => l.length > 12 && script.test(l)); };
/** Cuts a text out of a line wherever it stands as whole words. `part` is in small letters. */
function without(line: string, part: string): string {
  for (let at = line.toLowerCase().indexOf(part); at >= 0; at = line.toLowerCase().indexOf(part, at + 1))
    if (!/[\p{L}\p{N}]/u.test(line[at - 1] ?? '') && !/[\p{L}\p{N}]/u.test(line[at + part.length] ?? '')) line = `${line.slice(0, at)} | ${line.slice(at + part.length)}`;
  return line;
}
export type LanguageProblem = {defectClass: 'untranslated-text' | 'unfilled-placeholder' | 'garbled-text'; signature: string; title: string};

/**
 * Text a reader of this language should not see. `data` is text that came from the server (names of shops, messages
 * people wrote); a person wrote it in some language, so it is not judged as missing translation.
 */
export function languageProblems(lines: string[], o: {code: string; keep: string[]; data?: ReadonlySet<string>}): LanguageProblem[] {
  const out = new Map<string, LanguageProblem>(), script = SCRIPTS[o.code.split('-')[0]];
  const add = (defectClass: LanguageProblem['defectClass'], signature: string, title: string) => void (out.has(defectClass + signature) || out.set(defectClass + signature, {defectClass, signature: signature.slice(0, 160), title}));
  const kept = [...o.keep].sort((a, b) => b.length - a.length).map(k => new RegExp(`(?<!\\p{L})${k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?!\\p{L})`, 'giu'));
  const data = script ? [...o.data ?? []].filter(d => /[a-z]/.test(d) && /\S[ -]\S/.test(d)).sort((a, b) => b.length - a.length) : [];
  for (const line of lines) {
    const text = line.replace(/\s+/g, ' ').trim(), plain = text.replace(ADDRESS, ' ');
    for (const key of plain.match(KEY) ?? []) if (isKey(key)) add('untranslated-text', key, `shows the internal text key "${key}"`);
    const hole = /\{\{?\s*[\w.]+\s*\}?\}|%\(\w+\)[sd]|%[sd](?!\w)|\bInvalid Date\b|\bNaN\b|(?<!\p{L})undefined(?!\p{L})/u.exec(text);
    if (hole) add('unfilled-placeholder', hole[0], `shows "${hole[0]}" where a value belongs: "${text.slice(0, 80)}"`);
    if (/\uFFFD|à¤|à¥|Ã[\u0080-\u00BF]|â€/.test(text)) add('garbled-text', 'garbled letters', `shows garbled letters: "${text.slice(0, 80)}"`);
    if (!script || o.data?.has(text.toLowerCase())) continue;
    // Words the page got from elsewhere are cut out (not single words: "owner" is a role in an answer and a word in a sentence); what is left was written by the people who made the page.
    let own = plain.replace(KEY, ' ');
    const before = own;
    for (const d of data) own = without(own, d);
    const mixed = own !== before;
    for (const k of kept) own = own.replace(k, ' ');
    const words = own.match(/(?<![\p{L}\p{N}])[A-Za-z][A-Za-z'’]{2,}(?![\p{L}\p{N}])/gu) ?? [];
    // A sentence in the right script may name something in Latin letters; four words in a row are a sentence of their own.
    // Next to a name from the server one word is enough: "Sita Adhikari · Person".
    const rest = mixed ? own.replace(/[^\p{L}\p{M}\p{N}'’ ]+/gu, ' ').replace(/\s+/g, ' ').trim() : text;
    if (script.test(own) ? /(?:[A-Za-z][A-Za-z'’]+[ ,]+){3}[A-Za-z][A-Za-z'’]+/.test(own) : words.length >= (mixed && !script.test(text) ? 1 : 2))
      add('untranslated-text', rest, `shows text that is not translated: "${(mixed ? `${rest}" in "${text}` : text).slice(0, 140)}"`);
  }
  return [...out.values()];
}

/** Every text in an answer of the server, in small letters, for `languageProblems`. */
export function textsOf(value: unknown, into: Set<string> = new Set()): Set<string> {
  if (into.size > 50_000) return into;
  if (typeof value === 'string') for (const l of value.split('\n')) into.add(l.replace(/\s+/g, ' ').trim().toLowerCase());
  else if (value && typeof value === 'object') for (const v of Object.values(value)) textsOf(v, into);
  return into;
}
