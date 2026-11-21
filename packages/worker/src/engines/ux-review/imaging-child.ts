// Offline image operations for ux-review, run as an isolated child (allowlisted env, private HOME). Screenshots come
// from the system under test, so they are rendered in a Chromium page with JavaScript disabled and every network
// request aborted; the only inputs are local PNG files named in the spec, the only outputs are PNG files.
import fs from 'node:fs';
import {chromium} from 'playwright';
import {pngSize} from './png.ts';

type Box = {x: number; y: number; w: number; h: number};
type Op =
  | {op: 'prepare'; in: string; out: string; maxDim: number; keyboard?: {fromY: number}}
  | {op: 'crop'; in: string; out: string; box: Box; pad: number; minPx: number}
  | {op: 'annotate'; in: string; out: string; boxes: (Box & {label: string})[]; keyboard?: {fromY: number}};

const spec: {ops: Op[]} = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const browser = await chromium.launch({headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined});
const results: {out: string; ok: boolean; w?: number; h?: number; error?: string}[] = [];
try {
  const context = await browser.newContext({javaScriptEnabled: false, offline: true, deviceScaleFactor: 1});
  await context.route('**/*', route => route.abort());
  const page = await context.newPage();
  const esc = (s: string) => s.replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'})[c]!);
  for (const op of spec.ops) {
    try {
      const buf = fs.readFileSync(op.in);
      const {w, h} = pngSize(buf);
      if (w * h > 40_000_000) throw Error('Image too large');
      const scale = op.op === 'prepare' ? Math.min(1, op.maxDim / Math.max(w, h)) : 1;
      const W = Math.max(1, Math.round(w * scale)), H = Math.max(1, Math.round(h * scale));
      // Coordinates arrive on a 0–1000 grid relative to the image.
      const px = (b: Box) => ({x: Math.round(b.x / 1000 * W), y: Math.round(b.y / 1000 * H), w: Math.max(2, Math.round(b.w / 1000 * W)), h: Math.max(2, Math.round(b.h / 1000 * H))});
      const keyboard = 'keyboard' in op && op.keyboard ? `<div style="position:absolute;left:0;top:${Math.round(op.keyboard.fromY / 1000 * H)}px;width:${W}px;bottom:0;background:rgba(90,90,90,.82);color:#fff;font:bold ${Math.max(12, Math.round(W / 28))}px sans-serif;display:flex;align-items:center;justify-content:center">SIMULATED KEYBOARD (not part of the app)</div>` : '';
      const boxes = op.op === 'annotate' ? op.boxes.map(b => {
        const p = px(b);
        return `<div style="position:absolute;left:${p.x}px;top:${p.y}px;width:${p.w}px;height:${p.h}px;outline:4px solid #e0115f;outline-offset:2px"></div><div style="position:absolute;left:${p.x}px;top:${Math.max(0, p.y - 22)}px;background:#e0115f;color:#fff;font:bold 13px sans-serif;padding:1px 4px">${esc(b.label)}</div>`;
      }).join('') : '';
      await page.setViewportSize({width: W, height: H});
      await page.setContent(`<!doctype html><html><body style="margin:0;background:#fff"><div style="position:relative;width:${W}px;height:${H}px;overflow:hidden"><img alt="" src="data:image/png;base64,${buf.toString('base64')}" style="display:block;width:${W}px;height:${H}px">${keyboard}${boxes}</div></body></html>`);
      if (op.op === 'crop') {
        const p = px(op.box);
        const padX = Math.max(Math.round(p.w * op.pad), Math.round((op.minPx - p.w) / 2), 0), padY = Math.max(Math.round(p.h * op.pad), Math.round((op.minPx - p.h) / 2), 0);
        const x = Math.max(0, p.x - padX), y = Math.max(0, p.y - padY);
        const clip = {x, y, width: Math.max(1, Math.min(W - x, p.w + 2 * padX)), height: Math.max(1, Math.min(H - y, p.h + 2 * padY))};
        await page.screenshot({path: op.out, clip});
        results.push({out: op.out, ok: true, w: clip.width, h: clip.height});
      } else {
        await page.screenshot({path: op.out, clip: {x: 0, y: 0, width: W, height: H}});
        results.push({out: op.out, ok: true, w: W, h: H});
      }
    } catch (e) {
      results.push({out: op.out, ok: false, error: String((e as Error).message ?? e).slice(0, 200)});
    }
  }
} finally {
  await browser.close();
}
process.stdout.write(JSON.stringify({results}) + '\n');
