// Content lost at the side of a box that hides its overflow is found; the usual look-alikes are not reported.
import assert from 'node:assert/strict';
import test from 'node:test';
import {chromium} from 'playwright';
import {contentCutOff} from '../../packages/worker/src/engines/web/content-cut-off.ts';

const wide = (text: string) => `<div style="width:600px;display:flex;justify-content:space-between"><span>start</span><span>${text}</span></div>`;
const LOST: Record<string, string> = {
  'column outside a clipped box': `<div style="overflow-x:clip">${wide('Lost price')}</div>`,
  'word that does not break': '<div style="overflow:hidden;width:200px"><p style="white-space:nowrap">Lost end of a long line that never wraps on a phone</p></div>',
  'text in its own clipped box': '<p style="overflow:hidden;width:200px;white-space:nowrap">Lost end of a long line that never wraps on a phone</p>',
  'button pushed out': '<div style="overflow:hidden;display:flex"><div style="flex:none;width:360px">Name</div><button style="flex:none;width:120px">Lost button</button></div>',
  'badge placed over a wide card': `<div style="overflow-x:hidden"><div style="position:relative;width:420px;height:40px"><b style="position:absolute;right:0">Lost badge text</b></div></div>`,
};
const FINE: Record<string, string> = {
  'box that scrolls': `<div style="overflow-x:clip"><div style="overflow-x:auto">${wide('Fine')}</div></div>`,
  'shortened with dots': '<p style="overflow:hidden;white-space:nowrap;text-overflow:ellipsis;width:200px">Fine: a long line that is shortened with dots</p>',
  'slides': `<div style="overflow:hidden"><div style="display:flex;transform:translateX(0)">${wide('Fine')}</div></div>`,
  'menu parked outside': '<div style="overflow:hidden;position:relative;height:40px"><nav style="position:absolute;left:100%;width:200px"><a href="/x">Fine</a></nav></div>',
  'screen reader text': '<span style="position:absolute;width:1px;height:1px;overflow:hidden;white-space:nowrap">Fine for screen readers only</span>',
  'screen reader heading in a clipped page': '<main style="overflow-x:clip"><h3 style="position:absolute;width:1px;height:1px;overflow:hidden;white-space:nowrap">Fine: a long heading for screen readers, wider than the whole phone when it is on one line</h3></main>',
  'decoration': `<div aria-hidden="true" style="overflow:hidden">${wide('Fine')}</div>`,
  'invisible': `<div style="overflow:hidden;visibility:hidden">${wide('Fine')}</div>`,
  'fits': '<div style="overflow:hidden"><p>Fine</p><button>Fine</button></div>',
  'too wide page without a hidden edge': wide('Fine, horizontal-overflow reports it'),
};

test('content cut off at the side at phone width', async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({viewport: {width: 390, height: 844}, isMobile: true, hasTouch: true});
  const page = await context.newPage();
  const look = async (html: string) => {
    await page.setContent(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><body>${html}</body>`);
    return contentCutOff(page);
  };
  for (const [name, html] of Object.entries(LOST)) {
    const found = await look(html);
    assert.ok(found.length === 1 && found[0].text.startsWith('Lost'), `${name}: ${JSON.stringify(found)}`);
  }
  for (const [name, html] of Object.entries(FINE)) assert.deepEqual(await look(html), [], name);
});
