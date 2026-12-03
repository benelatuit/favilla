import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createServer, type ViteDevServer } from 'vite';
import { BrowserSession, findBrowser } from '../../core/src/tools/browser';

const executable = findBrowser();
const web = fileURLToPath(new URL('../', import.meta.url));

// The reasoning effort in the composer, worked as a person works it: pressed, dragged, keyed and scrolled in a real
// browser, around the real window (effort.fixture.ts), and saved through the session's settings route.
describe.runIf(!!executable)('the reasoning effort control', () => {
  let home: string;
  let vite: ViteDevServer;
  let browser: BrowserSession;
  let url: string;
  let n = 0;
  const js = <T,>(source: string) => browser.evaluate<T>(source);
  const send = (method: string, params: object = {}) => (browser as unknown as { send: (m: string, p: object) => Promise<unknown> }).send(method, params);
  const wait = (source: string, timeout = 4000) => vi.waitFor(async () => expect(await js(source), source).toBeTruthy(), { timeout, interval: 25 });
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  type Box = { x: number; y: number; w: number; h: number; cx: number; cy: number };
  const box = (selector: string) =>
    js<Box>(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height, cx: r.left + r.width / 2, cy: r.top + r.height / 2 }; })()`);
  const mouse = (type: 'mousePressed' | 'mouseMoved' | 'mouseReleased', x: number, y: number, held = true) =>
    send('Input.dispatchMouseEvent', { type, x, y, button: held || type !== 'mouseMoved' ? 'left' : 'none', buttons: held ? 1 : 0, clickCount: type === 'mouseMoved' ? 0 : 1 });
  const click = async (selector: string) => {
    const b = await box(selector);
    await mouse('mousePressed', b.cx, b.cy);
    await mouse('mouseReleased', b.cx, b.cy);
  };
  const key = async (k: string, code = k, keyCode = 0) => {
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code, windowsVirtualKeyCode: keyCode });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: keyCode });
  };
  const keys = { right: ['ArrowRight', 'ArrowRight', 39], left: ['ArrowLeft', 'ArrowLeft', 37], home: ['Home', 'Home', 36], end: ['End', 'End', 35], esc: ['Escape', 'Escape', 27], enter: ['Enter', 'Enter', 13] } as const;
  const press = (name: keyof typeof keys) => key(...(keys[name] as unknown as [string, string, number]));
  /** The control's state as a person and a screen reader get it. */
  const control = () =>
    js<{ role: string; text: string; valuetext: string | null; checked: string | null; tab: number; open: boolean }>(`(() => {
      const el = document.querySelector('.composer .effort');
      return { role: el.getAttribute('role'), text: el.textContent, valuetext: el.getAttribute('aria-valuetext'), checked: el.getAttribute('aria-checked'), tab: el.tabIndex, open: !!document.querySelector('.effort-strip') };
    })()`);
  const saved = () => js<string[]>('fixture.saved.slice()');
  /** The strip's level marked as under the flame. */
  const marked = () => js<string | null>('document.querySelector(".effort-stop[data-on]")?.textContent ?? null');
  /** How much ink a canvas holds: the sum of its alpha, so a flame that grows holds more. */
  const ink = (selector: string) =>
    js<number>(`(() => { const c = document.querySelector(${JSON.stringify(selector)}); const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let s = 0; for (let i = 3; i < d.length; i += 4) s += d[i]; return s; })()`);
  /** Ink in the strip's rows above the flame's highest picture: only sparks reach there. */
  const sparkInk = () =>
    js<number>(`(() => { const c = document.querySelector('.effort-field'); const h = Math.round(c.height * 4 / 17); const d = c.getContext('2d').getImageData(0, 0, c.width, h).data; let s = 0; for (let i = 3; i < d.length; i += 4) s += d[i]; return s; })()`);
  /** The middle of level i's place on the strip. */
  const stop = async (i: number) => {
    const f = await box('.effort-field');
    return { x: f.x + 25.5 + 51 * i, y: f.y + f.h * 0.7 };
  };
  /**
   * The open strip and the control, and where the strip belongs: centred over the control, but no nearer the composer's
   * edge than the row's own controls stand.
   */
  const placement = async () => {
    const [strip, ctl] = [await box('.effort-strip'), await box('.composer .effort')];
    const row = await js<{ from: number; to: number }>(`(() => {
      const b = document.querySelector('.composer-bar');
      const r = b.getBoundingClientRect();
      const s = getComputedStyle(b);
      return { from: r.left + parseFloat(s.paddingLeft), to: r.right - parseFloat(s.paddingRight) };
    })()`);
    const centred = ctl.cx - strip.w / 2;
    return { strip, ctl, row, centred, left: Math.min(Math.max(centred, row.from), row.to - strip.w) };
  };
  /**
   * How many different pictures a person sees in the composer's picture over `n` looks 140 ms apart: screenshots of its
   * window, so the browser's own stepping through the sheet counts as the canvas's contents would not.
   */
  const looks = async (n = 6) => {
    const b = await box('.composer .effort-frame');
    const seen = new Set<string>();
    for (let i = 0; i < n; i++) {
      const shot = (await send('Page.captureScreenshot', { format: 'png', clip: { x: b.x, y: b.y, width: b.w, height: b.h, scale: 2 } })) as { data: string };
      seen.add(shot.data);
      await sleep(140);
    }
    return seen.size;
  };
  /** The strip is open, placed, and done coming in. */
  const opened = async () => {
    await wait('!!document.querySelector(".effort-strip[data-side]")');
    await js('Promise.all(document.querySelector(".effort-strip").getAnimations().map((a) => a.finished)).then(() => true)');
  };
  /** A model with these levels and this saved level, once the control shows its levels (not the last model's). */
  const ready = async (efforts: string[], effort: string) => {
    await wait('fixture.settled()');
    await js(`fixture.model(${JSON.stringify(efforts)}, ${JSON.stringify(effort)})`);
    const role = efforts.length < 2 ? 'img' : efforts.length === 2 && efforts[0] === 'off' ? 'switch' : 'slider';
    const max = role === 'slider' ? String(efforts.length - 1) : null;
    await wait(`(() => {
      const e = document.querySelector('.composer .effort');
      return !!e && e.getAttribute('role') === ${JSON.stringify(role)} && e.getAttribute('aria-valuemax') === ${JSON.stringify(max)}
        && e.textContent === ${JSON.stringify(efforts.length < 2 ? efforts[0] : effort)};
    })()`);
  };

  beforeAll(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-effort-'));
    process.env.FAVILLA_HOME = home;
    vite = await createServer({
      root: web, configFile: false, cacheDir: path.join(home, 'vite'),
      oxc: { jsx: { runtime: 'automatic' } },
      server: { host: '127.0.0.1', port: 0, hmr: false },
      plugins: [{
        name: 'test page',
        configureServer(server) {
          server.middlewares.use((req, res, next) => {
            if (!req.url?.startsWith('/fixture?')) return next();
            res.setHeader('Content-Type', 'text/html');
            res.end('<!doctype html><html lang="en"><meta name="viewport" content="width=device-width, initial-scale=1"><div id="root"></div><script type="module" src="/test/effort.fixture.ts"></script>');
          });
        },
      }],
    });
    await vite.listen();
    url = `http://127.0.0.1:${(vite.httpServer!.address() as AddressInfo).port}/fixture`;
    browser = new BrowserSession(executable!, false, { visible: false, downloadDir: home });
    await browser.start();
    await browser.viewport(1280, 800, true);
  }, 30_000);

  afterAll(async () => {
    const child = browser && (Reflect.get(browser, 'child') as ChildProcess | null);
    const closed = child && child.exitCode === null ? once(child, 'close') : null;
    browser?.close();
    await closed;
    await vite?.close();
    if (home) fs.rmSync(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  });

  beforeEach(async () => {
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
    await browser.open(`${url}?test=${++n}`);
    // The window is drawn and its launch is over (components/LaunchIntro.tsx): what is measured and seen is the window at rest.
    await wait('!!window.fixture && !!document.querySelector(".app:not(.is-launching)")', 15_000);
    await js('fixture.open()');
    await wait('!!document.querySelector(".composer .effort")', 8000);
  }, 30_000);

  it('opens on a click centred over the control, and saves the level a drag lets go on', async () => {
    expect(await control()).toMatchObject({ role: 'slider', text: 'high', valuetext: 'high', tab: 0, open: false });
    expect(await ink('.composer .effort-pic')).toBeGreaterThan(0);
    await click('.composer .effort');
    await opened();
    expect(await js('document.querySelector(".effort-strip").dataset.side')).toBe('top');
    expect(await js('[...document.querySelectorAll(".effort-stop")].map((s) => s.textContent)')).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(await marked()).toBe('high');
    // The strip opens right above the control, centred over it as far as the row allows.
    const { strip, ctl, left } = await placement();
    // Placed from its full height, not from a field that had no size yet.
    const gap = ctl.y - (strip.y + strip.h);
    expect(gap).toBeGreaterThanOrEqual(0);
    expect(gap).toBeLessThan(12);
    expect(Math.abs(strip.x - left)).toBeLessThan(1.5);

    // Taken by the flame and dragged right: the flame grows as it goes and marks each level it reaches, and nothing is
    // saved until it is let go.
    const from = await stop(2);
    const to = await stop(4);
    const before = await ink('.effort-field');
    await mouse('mousePressed', from.x, from.y);
    for (let x = from.x; x <= to.x; x += 6) {
      await mouse('mouseMoved', x, from.y);
      await sleep(10);
    }
    await wait('document.querySelector(".effort-stop[data-on]")?.textContent === "max"');
    expect(await saved()).toEqual([]);
    expect(await ink('.effort-field')).toBeGreaterThan(before);
    await mouse('mouseReleased', to.x, from.y);
    await wait('fixture.saved.length === 1');
    expect(await saved()).toEqual(['max']);
    await wait('document.querySelector(".composer .effort").getAttribute("aria-valuetext") === "max"');
    // Let go on the strip, the strip stays open for another choice; Escape closes it.
    expect((await control()).open).toBe(true);
    await press('esc');
    await wait('!document.querySelector(".effort-strip")');
  });

  it('lays the flame on the level nearest where a drag between two is let go, and a press beside it moves it there', async () => {
    await click('.composer .effort');
    await opened();
    const at = await stop(2);
    const between = await stop(0.6);
    await mouse('mousePressed', at.x, at.y);
    for (let x = at.x; x >= between.x; x -= 5) await mouse('mouseMoved', x, at.y);
    await mouse('mouseReleased', between.x, at.y);
    await wait('fixture.saved.length === 1');
    expect(await saved()).toEqual(['medium']);
    // A press on another level, away from the flame, sends the flame there.
    const far = await stop(4);
    await mouse('mousePressed', far.x, far.y);
    await mouse('mouseReleased', far.x, far.y);
    await wait('fixture.saved.length === 2');
    expect(await saved()).toEqual(['medium', 'max']);
  });

  it('opens and drags in one go from the closed control, and closes once the flame settles', async () => {
    const c = await box('.composer .effort');
    await mouse('mousePressed', c.cx, c.cy);
    await mouse('mouseMoved', c.cx + 6, c.cy);
    // Open at once, with no opening movement under the pointer.
    expect(await js('document.querySelector(".effort-strip")?.classList.contains("is-instant")')).toBe(true);
    for (let x = c.cx + 6; x >= c.cx - 51 * 2; x -= 6) await mouse('mouseMoved', x, c.cy);
    await wait('document.querySelector(".effort-stop[data-on]")?.textContent === "low"');
    await mouse('mouseReleased', c.cx - 51 * 2, c.cy);
    await wait('fixture.saved.length === 1');
    expect(await saved()).toEqual(['low']);
    await wait('!document.querySelector(".effort-strip")', 2000);
    expect(await control()).toMatchObject({ text: 'low', valuetext: 'low' });
  });

  it('steps with the keys and the wheel, shows each step at once and saves once they stop', async () => {
    await js('document.querySelector(".composer .effort").focus()');
    await press('right');
    await press('right');
    expect((await control()).valuetext).toBe('max');
    expect(await saved()).toEqual([]);
    await wait('fixture.saved.length === 1', 2000);
    await sleep(400);
    expect(await saved()).toEqual(['max']);
    await press('home');
    await wait('fixture.saved.length === 2', 2000);
    expect(await saved()).toEqual(['max', 'low']);
    await press('end');
    await press('left');
    await wait('fixture.saved.length === 3', 2000);
    expect(await saved()).toEqual(['max', 'low', 'xhigh']);
    // Two keys that come back to the saved level save nothing.
    await press('left');
    await press('right');
    await sleep(500);
    expect(await saved()).toHaveLength(3);
    // A mouse notch up is one level up; down, one down.
    const c = await box('.composer .effort');
    await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: c.cx, y: c.cy, deltaX: 0, deltaY: -100 });
    expect((await control()).valuetext).toBe('max');
    await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: c.cx, y: c.cy, deltaX: 0, deltaY: 100 });
    await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: c.cx + 1, y: c.cy, deltaX: 0, deltaY: 100 });
    // Two notches inside 400 ms are two levels, not more.
    expect((await control()).valuetext).toBe('high');
    await wait('fixture.saved.length === 4', 2000);
    expect(await saved()).toEqual(['max', 'low', 'xhigh', 'high']);
    // Enter opens the strip, Escape closes it and the keys stay with the control.
    await press('enter');
    await wait('!!document.querySelector(".effort-strip")');
    await press('esc');
    await wait('!document.querySelector(".effort-strip")');
    expect(await js('document.activeElement === document.querySelector(".composer .effort")')).toBe(true);
  });

  it('is a switch for a model with off and one level, and only shows a model with one level', async () => {
    await ready(['off', 'high'], 'high');
    expect(await control()).toMatchObject({ role: 'switch', checked: 'true', tab: 0 });
    await click('.composer .effort');
    await wait('fixture.saved.length === 1');
    expect(await control()).toMatchObject({ text: 'off', checked: 'false', open: false });
    await click('.composer .effort');
    await wait('fixture.saved.length === 2');
    expect(await saved()).toEqual(['off', 'high']);
    expect((await control()).open).toBe(false);

    await ready(['high'], 'high');
    expect(await control()).toMatchObject({ role: 'img', text: 'high', tab: -1 });
    expect(await js('document.querySelector(".composer .effort").getAttribute("aria-label")')).toBe('Reasoning effort: high');
    await click('.composer .effort');
    await sleep(300);
    expect(await control()).toMatchObject({ open: false });
    expect(await saved()).toEqual(['off', 'high']);
  });

  it('lays out every kind of model’s levels, and shows a saved level a model lacks as its closest', async () => {
    const ladders: [string[], string, string][] = [
      [['low', 'medium', 'high', 'xhigh', 'max'], 'medium', 'medium'],
      [['off', 'low', 'medium', 'high'], 'max', 'high'],
      [['minimal', 'low', 'medium', 'high'], 'minimal', 'minimal'],
      [['off', 'low', 'medium', 'high', 'xhigh', 'max'], 'off', 'off'],
      [['off', 'low', 'high', 'max'], 'medium', 'low'],
      [['low', 'high'], 'xhigh', 'high'],
      [['low', 'high', 'max'], 'xhigh', 'high'],
    ];
    await wait('fixture.settled()');
    for (const [efforts, effort, shows] of ladders) {
      await js(`fixture.model(${JSON.stringify(efforts)}, ${JSON.stringify(effort)})`);
      await wait(`document.querySelector('.composer .effort')?.textContent === ${JSON.stringify(shows)}`);
      expect(await control()).toMatchObject({ role: 'slider', valuetext: shows });
      await click('.composer .effort');
      await opened();
      expect(await js('[...document.querySelectorAll(".effort-stop")].map((s) => s.textContent)')).toEqual(efforts);
      expect(await marked()).toBe(shows);
      expect(await js('document.querySelector(".effort-field").offsetWidth')).toBe(51 * efforts.length);
      await press('esc');
      await wait('!document.querySelector(".effort-strip")');
    }
    // Shown is not saved: nothing went to the server.
    expect(await saved()).toEqual([]);
  });

  it('burns while the model works, at every level, and only then; and can be changed meanwhile', async () => {
    const ladder = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
    await ready(ladder, 'off');
    // Between turns, and while a turn waits for the user, nothing is at work: it stands.
    expect(await looks(4)).toBe(1);
    await js('fixture.status("waiting")');
    expect(await looks(4)).toBe(1);
    // At work it moves at every level, off's ash and low's small flame as plainly as the rest.
    await js('fixture.status("running")');
    for (const level of ladder) {
      await ready(ladder, level);
      expect(await looks(), level).toBeGreaterThanOrEqual(4);
    }
    // A compaction is work too.
    await js('fixture.status("compacting")');
    expect(await looks()).toBeGreaterThanOrEqual(4);
    await js('fixture.status("running")');
    // Changed with a key while it works, the flame springs to the level and burns there again.
    await js('document.querySelector(".composer .effort").focus()');
    await press('left');
    await wait('fixture.saved.length === 1', 2000);
    expect(await saved()).toEqual(['xhigh']);
    await wait('fixture.settled()');
    await wait('document.querySelector(".composer .effort-pic").hasAttribute("data-burning")', 3000);
    expect(await looks()).toBeGreaterThanOrEqual(4);
    // Opened and closed again while it works, it burns once the strip is gone.
    await click('.composer .effort');
    await opened();
    await press('esc');
    await wait('!document.querySelector(".effort-strip")');
    await wait('document.querySelector(".composer .effort-pic").hasAttribute("data-burning")', 3000);
    expect(await looks()).toBeGreaterThanOrEqual(4);
    // Idle again, it stands on the flame at rest.
    await js('fixture.status("idle")');
    await wait('!document.querySelector(".composer .effort-pic").hasAttribute("data-burning")');
    expect(await looks(4)).toBe(1);
  });

  it('burns at once in a window opened on a session at work', async () => {
    await browser.open(`${url}?test=${++n}&status=running`);
    await wait('!!window.fixture && !!document.querySelector(".app:not(.is-launching)")', 15_000);
    await js('fixture.open()');
    await wait('!!document.querySelector(".composer .effort")', 8000);
    expect(await looks()).toBeGreaterThanOrEqual(4);
  });

  it('goes back to the saved level when the save is refused, and shows a level changed elsewhere at once', async () => {
    await js('fixture.refuse(true)');
    await js('document.querySelector(".composer .effort").focus()');
    await press('right');
    expect((await control()).valuetext).toBe('xhigh');
    await wait('document.querySelector(".composer .effort").getAttribute("aria-valuetext") === "high"', 3000);
    await wait('[...document.querySelectorAll(".toast")].some((t) => t.textContent.includes("Refused by the fixture"))', 3000);
    await js('fixture.refuse(false)');
    // Set from the palette or another window while the strip is open.
    await click('.composer .effort');
    await opened();
    await js('fixture.model(["low", "medium", "high", "xhigh", "max"], "low")');
    await wait('document.querySelector(".composer .effort").textContent === "low"');
    expect(await marked()).toBe('low');
    // A save that takes a while shows the chosen level all along.
    const release = await js('window.release = fixture.hold(), true');
    expect(release).toBe(true);
    await press('end');
    await sleep(700);
    expect((await control()).valuetext).toBe('max');
    await js('window.release()');
    await wait('fixture.saved.length === 1');
    expect((await control()).valuetext).toBe('max');
  });

  it('with less motion moves the flame and the level only: no sparks, no flicker, no swing', async () => {
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await ready(['low', 'medium', 'high', 'xhigh', 'max'], 'xhigh');
    await click('.composer .effort');
    await opened();
    const at = await stop(3);
    const to = await stop(4);
    await mouse('mousePressed', at.x, at.y);
    for (let x = at.x; x <= to.x; x += 6) await mouse('mouseMoved', x, at.y);
    await sleep(100);
    expect(await sparkInk()).toBe(0);
    const held = await js<string>('document.querySelector(".effort-field").toDataURL()');
    await sleep(250);
    expect(await js<string>('document.querySelector(".effort-field").toDataURL()')).toBe(held);
    await mouse('mouseReleased', to.x, at.y);
    await wait('fixture.saved.length === 1');
    expect(await saved()).toEqual(['max']);
    // While the model works it stands on the flame at rest, and burns as soon as more motion is allowed again, with
    // nothing else changed.
    await press('esc');
    await wait('!document.querySelector(".effort-strip")');
    // The save's answer carries the session as it was: let it land before the turn starts.
    await wait('fixture.settled()');
    await js('fixture.status("running")');
    await wait('document.querySelector(".composer .effort-pic").hasAttribute("data-burning")');
    expect(await looks(4)).toBe(1);
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
    expect(await looks()).toBeGreaterThanOrEqual(4);
  });

  it('throws sparks at max while open, and lays out nothing while the flame is dragged', async () => {
    await ready(['low', 'medium', 'high', 'xhigh', 'max'], 'max');
    await click('.composer .effort');
    await opened();
    await vi.waitFor(async () => expect(await sparkInk()).toBeGreaterThan(0), { timeout: 3000, interval: 50 });
    await send('Performance.enable');
    const layouts = async () => ((await send('Performance.getMetrics')) as { metrics: { name: string; value: number }[] }).metrics.find((m) => m.name === 'LayoutCount')!.value;
    const at = await stop(4);
    const to = await stop(0);
    await mouse('mousePressed', at.x, at.y);
    await mouse('mouseMoved', at.x - 3, at.y);
    await sleep(50);
    const start = await layouts();
    for (let x = at.x - 3; x >= to.x; x -= 4) {
      await mouse('mouseMoved', x, at.y);
      await sleep(4);
    }
    await wait('document.querySelector(".effort-stop[data-on]")?.textContent === "low"');
    expect((await layouts()) - start).toBe(0);
    await mouse('mouseReleased', to.x, at.y);
    await wait('fixture.saved.length === 1');
    expect(await saved()).toEqual(['low']);
  });

  it.each([1280, 390])('fits the composer and the window at %i px, and drags under a finger on a phone', async (width) => {
    const [w, h] = await js<[number, number]>('[innerWidth, innerHeight]');
    await browser.viewport(width, width === 390 ? 844 : 800, width > 600);
    onTestFinished(() => browser.viewport(w, h, true));
    await ready(['off', 'low', 'medium', 'high', 'xhigh', 'max'], 'medium');
    // The page lays itself out again for the new width over a frame or two (the side columns, the phone layout); then
    // the bar fits.
    await wait('(() => { const b = document.querySelector(".composer-bar"); return b.scrollWidth - b.clientWidth <= 0; })()');
    const c = await box('.composer .effort');
    if (width < 600) {
      await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: c.cx, y: c.cy }] });
      for (let x = c.cx; x <= c.cx + 51 * 2; x += 8) await send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: c.cy }] });
      await wait('!!document.querySelector(".effort-strip")');
      await wait('document.querySelector(".effort-stop[data-on]")?.textContent === "xhigh"');
      const strip = await box('.effort-strip');
      expect(strip.x).toBeGreaterThanOrEqual(0);
      expect(strip.x + strip.w).toBeLessThanOrEqual(width);
      await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await wait('fixture.saved.length === 1');
      expect(await saved()).toEqual(['xhigh']);
    } else {
      await click('.composer .effort');
      await opened();
      const strip = await box('.effort-strip');
      expect(strip.x).toBeGreaterThanOrEqual(0);
      expect(strip.x + strip.w).toBeLessThanOrEqual(width);
    }
  });

  it.each([1280, 390])('opens centred over the control and, at either end of its row, stays over the row at %i px', async (width) => {
    const [w, h] = await js<[number, number]>('[innerWidth, innerHeight]');
    await browser.viewport(width, width === 390 ? 844 : 800, width > 600);
    onTestFinished(() => browser.viewport(w, h, true));
    await ready(['low', 'medium', 'high', 'xhigh'], 'xhigh');
    await wait('(() => { const b = document.querySelector(".composer-bar"); return b.scrollWidth - b.clientWidth <= 0; })()');
    for (const end of ['', 'start', 'end'] as const) {
      // The control where the row puts it, then moved to either end of the row, as another row would have it.
      await js(`document.querySelector('.composer .effort').style.order = ${JSON.stringify(end === 'start' ? '-1' : end === 'end' ? '99' : '')}`);
      await js('document.querySelector(".composer .effort").focus()');
      await press('enter');
      await opened();
      const { strip, ctl, row, centred, left } = await placement();
      // At an end, centred it would reach past the row's controls: there it stops where they do.
      if (end === 'start') expect(centred).toBeLessThan(row.from);
      if (end === 'end') expect(centred + strip.w).toBeGreaterThan(row.to);
      expect(Math.abs(strip.x - left)).toBeLessThan(1.5);
      // Above the control and over the whole of it.
      expect(strip.y + strip.h).toBeLessThanOrEqual(ctl.y);
      expect(strip.x).toBeLessThanOrEqual(ctl.x + 0.5);
      expect(strip.x + strip.w).toBeGreaterThanOrEqual(ctl.x + ctl.w - 0.5);
      await press('esc');
      await wait('!document.querySelector(".effort-strip")');
    }
  });
});
