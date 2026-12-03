import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createServer, type ViteDevServer } from 'vite';
import { BrowserSession, findBrowser } from '../../core/src/tools/browser';
import { GIVE_WAY, stepsToTake } from '../src/components/composerFit';

describe('the steps the composer row takes', () => {
  it('takes none while everything fits, a rounding within half a pixel too', () => {
    expect(stepsToTake(500, 500, [10, 20, 30])).toBe(0);
    expect(stepsToTake(500.4, 500, [10, 20, 30])).toBe(0);
  });

  it('takes the fewest that make room, in their order', () => {
    expect(stepsToTake(505, 500, [10, 20, 30])).toBe(1);
    expect(stepsToTake(515, 500, [10, 20, 30])).toBe(2);
    expect(stepsToTake(530, 500, [10, 20, 30])).toBe(2);
    expect(stepsToTake(531, 500, [10, 20, 30])).toBe(3);
  });

  it('passes a step that frees nothing, such as a word the row does not show', () => {
    expect(stepsToTake(525, 500, [10, 0, 20])).toBe(3);
  });

  it('takes them all when that is still not room, and only then is the name cut', () => {
    expect(stepsToTake(900, 500, [10, 20, 30])).toBe(3);
  });

  it('gives a step back only with half a pixel to spare, so a row on the edge stays as it is', () => {
    // Two steps leave exactly the room: taken from none, two; given back from three, not yet.
    expect(stepsToTake(530, 500, [10, 20, 30], 0)).toBe(2);
    expect(stepsToTake(530, 500, [10, 20, 30], 3)).toBe(3);
    expect(stepsToTake(529, 500, [10, 20, 30], 3)).toBe(2);
    // Short of room it takes more, whatever it had taken, and with room to spare it gives them all back.
    expect(stepsToTake(530, 500, [10, 20, 30], 1)).toBe(2);
    expect(stepsToTake(400, 500, [10, 20, 30], 3)).toBe(0);
  });

  it('has the stylesheet take out of the row what each step names', () => {
    const css = fs.readFileSync(new URL('../src/styles/composer.css', import.meta.url), 'utf8').replace(/\s+/g, ' ');
    for (const [step, selector] of GIVE_WAY) expect(css).toContain(`.composer-bar[data-give~='${step}'] ${selector}`);
  });
});

const executable = findBrowser();
const web = fileURLToPath(new URL('../', import.meta.url));
const STEPS = GIVE_WAY.map(([step]) => step);

describe.runIf(!!executable)('the composer row in a browser', () => {
  let home: string;
  let vite: ViteDevServer;
  let browser: BrowserSession;
  let url: string;
  const js = <T,>(source: string) => browser.evaluate<T>(source);
  const wait = (source: string, timeout = 4000) => vi.waitFor(async () => expect(await js(source), source).toBeTruthy(), { timeout, interval: 30 });
  const frames = () => js('new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))');

  beforeAll(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-composer-fit-'));
    process.env.FAVILLA_HOME = home;
    vite = await createServer({
      root: web, configFile: false, cacheDir: path.join(home, 'vite'),
      oxc: { jsx: { runtime: 'automatic' } },
      server: { host: '127.0.0.1', port: 0, hmr: false },
      plugins: [{
        name: 'test page',
        configureServer(server) {
          server.middlewares.use((req, res, next) => {
            if (!req.url?.startsWith('/fixture')) return next();
            res.setHeader('Content-Type', 'text/html');
            res.end('<!doctype html><html lang="en"><div id="root"></div><script type="module" src="/test/ui-work.fixture.ts"></script>');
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

  type Row = { give: string[]; whole: boolean; shown: number; cut: string[]; over: number };
  /** The row at a width: the steps taken, whether the model's name shows whole, words cut short, how far it runs past its end. */
  const at = async (width: number) => {
    await js(`document.querySelector('.composer').style.width = '${width}px'`);
    await frames();
    return js<Row>(`(() => {
      const bar = document.querySelector('.composer-bar');
      const name = bar.querySelector('.model-select .select-value');
      const end = bar.getBoundingClientRect().right - parseFloat(getComputedStyle(bar).paddingRight);
      const words = [...bar.querySelectorAll('.select-value, .effort-name, .gauge-value')].filter((e) => e !== name && e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden');
      return {
        give: bar.dataset.give ? bar.dataset.give.split(' ') : [],
        whole: name.scrollWidth <= name.clientWidth + 1,
        shown: name.getBoundingClientRect().width,
        cut: words.filter((e) => e.scrollWidth > e.clientWidth + 1).map((e) => e.textContent),
        over: bar.lastElementChild.getBoundingClientRect().right - end,
      };
    })()`);
  };

  it('keeps the model name whole while every other word gives way first, in order, and takes it all back', async () => {
    await browser.open(`${url}?fit`);
    await wait('!!document.querySelector(".composer .model-select")');
    await js(`(async () => {
      await Promise.all([import('/src/styles/base.css'), import('/src/styles/controls.css'), import('/src/styles/composer.css')]);
      addEventListener('error', (e) => { if (/ResizeObserver/.test(e.message)) (globalThis.loops = (globalThis.loops ?? 0) + 1); });
      const { getState, setState } = await import('/src/lib/store.ts');
      const s = getState();
      // A long real name, the widest effort word, plan mode and full access: every word the row can show.
      setState({
        info: { ...s.info, config: { ...s.info.config, guard: 'off' } },
        session: { ...s.session, meta: { ...s.session.meta, model: 'deepseek-v4.1-flash', effort: 'medium', mode: 'plan' }, model: { ...s.session.model, efforts: ['low', 'medium', 'high'] } },
      });
      return true;
    })()`);
    await wait('document.querySelector(".composer .model-select .select-value")?.textContent === "deepseek-v4.1-flash" && !!document.querySelector(".composer .guard-select.is-full") && !!document.querySelector(".composer .gauge")');

    const rows: Row[] = [];
    for (const width of [900, 640, 560, 500, 460, 420, 380, 340, 300]) rows.push(await at(width));
    expect(rows[0].give, 'room for every word').toEqual([]);
    expect(rows.at(-1)!.give, 'no room for any').toEqual(STEPS);
    let taken = 0;
    rows.forEach((row, i) => {
      const where = `row ${i}: ${JSON.stringify(row)}`;
      expect(row.give, where).toEqual(STEPS.slice(0, row.give.length));
      expect(row.give.length, where).toBeGreaterThanOrEqual(taken);
      taken = row.give.length;
      expect(row.over, where).toBeLessThanOrEqual(1);
      expect(row.cut, where).toEqual([]);
      if (row.give.length < STEPS.length) expect(row.whole, where).toBe(true);
    });
    // Narrower than the row holds with every word gone: the name is cut, and then by its end, not to a letter.
    expect(rows.at(-1)!.whole).toBe(false);
    expect(rows.at(-1)!.shown).toBeGreaterThan(40);

    // Another model's name is fitted afresh: a short one gives a word back.
    const narrow = await at(420);
    await js(`import('/src/lib/store.ts').then(({ getState, setState }) => { const s = getState(); setState({ session: { ...s.session, meta: { ...s.session.meta, model: 'm' } } }); return true; })`);
    await wait('document.querySelector(".composer .model-select .select-value")?.textContent === "m"');
    await frames();
    const short = await at(420);
    expect(short.give.length).toBeLessThan(narrow.give.length);

    // A word that comes and goes in a tight row, plan mode turned off and on, is fitted in the same frame.
    const set = (meta: string) =>
      js(`import('/src/lib/store.ts').then(({ getState, setState }) => { const s = getState(); setState({ session: { ...s.session, meta: { ...s.session.meta, ${meta} } } }); return true; })`);
    await set(`model: 'deepseek-v4.1-flash'`);
    await wait('document.querySelector(".composer .model-select .select-value")?.textContent === "deepseek-v4.1-flash"');
    for (const mode of ['build', 'plan', 'build', 'plan']) {
      await set(`mode: '${mode}'`);
      await wait(`!!document.querySelector(".composer .mode-select${mode === 'plan' ? '.is-on' : ':not(.is-on)'}")`);
      const row = await at(440);
      expect(row.give, mode).toEqual(STEPS.slice(0, row.give.length));
      expect(row.over, mode).toBeLessThanOrEqual(1);
      expect(row.whole, mode).toBe(true);
    }

    expect(await at(900)).toMatchObject({ give: [], whole: true, cut: [] });
    expect(await js('globalThis.loops ?? 0')).toBe(0);
  }, 30_000);
});
