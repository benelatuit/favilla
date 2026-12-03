import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { browserTool, BrowserSession, findBrowser, type BrowserAction } from '../src/tools/browser';
import type { ToolContext } from '../src/tools/types';

const exe = findBrowser();
// The sketchbook page lives with the design work, which a source export may leave out.
const sketchbook = new URL('../../../design/sketchbook/index.html', import.meta.url);

it.runIf(!!exe && fs.existsSync(sketchbook))('opens the sketchbook from disk, draws in color, erases and undoes one mark at a time', async () => {
  const b = new BrowserSession(exe!, false, { visible: false });
  const url = sketchbook;
  const ctx = { cwd: fileURLToPath(new URL('.', url)), browser: () => b, model: { vision: true }, signal: new AbortController().signal } as unknown as ToolContext;
  const act = async (actions: BrowserAction[]) => {
    const result = await browserTool.execute({ actions }, ctx);
    expect(result.isError, result.content).toBeFalsy();
  };
  // Read actual pixels at page coordinates, including when the browser uses a high DPI backing store.
  const pixel = (x: number, y: number) => b.evaluate<number[]>(`(() => {
    const c = document.querySelector('canvas'), r = c.getBoundingClientRect();
    return [...c.getContext('2d').getImageData((${x} - r.x) * c.width / r.width, (${y} - r.y) * c.height / r.height, 1, 1).data];
  })()`);
  try {
    const page = await browserTool.execute({ url: url.href, checkWidths: true }, ctx);
    expect(page.images).toHaveLength(2);
    expect(page.content).toContain('all bars met');
    expect(page.content).toContain('no overflow, clipping, contrast or tap-target');
    expect(await b.evaluate("document.querySelectorAll('.swatch').length")).toBe(6);
    await act([{ click: '.swatch:nth-of-type(2)' }, { select: '#width', option: '16' }, { stroke: [[200, 300], [400, 300]] }]);
    const ink = await pixel(300, 306), untouched = await pixel(250, 306);
    expect(ink[3]).toBe(255);
    expect(ink[2]).toBeGreaterThan(ink[0]);
    expect((await pixel(300, 310))[3]).toBe(0);
    await act([{ click: '#erase' }, { stroke: [[300, 280], [300, 320]] }]);
    expect((await pixel(300, 306))[3]).toBe(0);
    expect(await pixel(250, 306)).toEqual(untouched);
    await act([{ click: '#undo' }]);
    expect(await pixel(300, 306)).toEqual(ink);
    await act([{ press: 'ctrl+z' }]);
    expect((await pixel(250, 306))[3]).toBe(0);
    expect(await b.evaluate("document.querySelector('#undo').disabled")).toBe(true);
  } finally { b.close(); }
}, 45_000);
