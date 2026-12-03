import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type ViteDevServer } from 'vite';
import { BrowserSession, findBrowser } from '../../core/src/tools/browser';
import { dedupeNotes, parseNotes, writeNotes } from '../src/lib/notes';
import type { SessionListItem } from '../src/lib/types';

const mock = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock('../src/lib/api', () => ({ api: mock.api, connectEvents: () => () => {} }));
vi.mock('../src/lib/notify', () => ({ notifyAway: () => {} }));

const web = fileURLToPath(new URL('../', import.meta.url));

const item = (id: string, cwd: string, updated: number): SessionListItem => ({ id, cwd, title: `Title ${id}`, created: updated, updated, live: null }) as SessionListItem;
/** An error as the api module throws one: a status, and the words. */
const refused = (status: number) => Object.assign(new Error(String(status)), { status });

// ── the store: one patch for many changes, a batch delete, stars ──────────────

describe('the window’s kept state and batch changes in the store', () => {
  let local: Map<string, string>;
  let patchStatus: number;
  const rows = [item('a1', '/work/alpha', 900), item('a2', '/work/alpha', 800), item('a3', '/work/alpha', 700), item('a4', '/work/alpha', 600), item('b1', '/work/beta', 500)];
  let listed: SessionListItem[];
  let batchStatus: number;

  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    local = new Map();
    patchStatus = 200;
    batchStatus = 200;
    listed = rows;
    vi.stubGlobal('localStorage', { getItem: (k: string) => local.get(k) ?? null, setItem: (k: string, v: string) => local.set(k, v) });
    vi.stubGlobal('window', { matchMedia: () => ({ matches: true }) });
    mock.api.mockReset().mockImplementation(async (route: string, opts?: { method?: string; body?: Record<string, unknown> }) => {
      if (route === '/info') return { cwd: '/work/alpha', config: {}, ui: { favoriteModels: ['p/m1'] } };
      if (route === '/providers') return [];
      if (route.startsWith('/sessions?')) return listed;
      if (route === '/ui-state' && opts?.method === 'PATCH' && patchStatus !== 200) throw refused(patchStatus);
      if (route === '/ui-state') return {};
      if (route === '/sessions/batch-delete') {
        if (batchStatus !== 200) throw refused(batchStatus);
        const gone = new Set(opts!.body!.ids as string[]);
        listed = listed.filter((s) => !gone.has(s.id));
        return { deleted: [...gone] };
      }
      if (/^\/sessions\/[a-z0-9]+$/.test(route) && opts?.method === 'DELETE') {
        listed = listed.filter((s) => s.id !== route.split('/').at(-1));
        return { ok: true };
      }
      if (route.startsWith('/sessions/')) return { meta: { id: route.split('/').at(-1) }, messages: [], status: 'idle' };
      return {};
    });
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const boot = async () => {
    const store = await import('../src/lib/store');
    await store.actions.boot();
    await store.flushUiState();
    mock.api.mockClear();
    return store;
  };
  const uiCalls = () => mock.api.mock.calls.filter(([route]) => route === '/ui-state').map(([, o]) => ({ method: o.method as string, body: o.body as Record<string, unknown> }));

  it('merges rapid changes into one PATCH after a pause, the later value of a key winning, and none before it', async () => {
    const { actions, getState } = await boot();
    expect(getState().favoriteModels).toEqual(['p/m1']);
    actions.pin('a1', true);
    actions.pin('a2', true);
    actions.toggleFavoriteModel('p/m2');
    actions.fold('/work/beta', true);
    actions.toggleFavoriteModel('p/m1');
    await vi.advanceTimersByTimeAsync(40);
    expect(uiCalls()).toEqual([]);
    await vi.advanceTimersByTimeAsync(60);
    expect(uiCalls()).toEqual([{ method: 'PATCH', body: { pinned: ['a2', 'a1'], favoriteModels: ['p/m2'], collapsed: ['/work/beta'] } }]);
    expect(getState().favoriteModels).toEqual(['p/m2']);
    expect(JSON.parse(local.get('favilla.favoriteModels')!)).toEqual(['p/m2']);
  });

  it('sends patches made while one is on its way after it, in order, and falls back to PUT on a server without PATCH', async () => {
    const { actions, saveUi, flushUiState } = await boot();
    patchStatus = 405;
    saveUi({ pinned: ['a1'] });
    const first = flushUiState();
    // Made while the first is on its way: it waits, and goes on its own.
    actions.fold('/work/alpha', true);
    await first;
    await vi.advanceTimersByTimeAsync(100);
    await flushUiState();
    expect(uiCalls()).toEqual([
      { method: 'PATCH', body: { pinned: ['a1'] } },
      { method: 'PUT', body: { pinned: ['a1'] } },
      // Once the server has said it has no PATCH, the page stops asking.
      { method: 'PUT', body: { collapsed: ['/work/alpha'] } },
    ]);
  });

  it('deletes a batch in one request: gone from the list, the pins and the groups at once, the open one closed', async () => {
    const { actions, getState, flushUiState } = await boot();
    actions.groupSessions(['a1', 'a2', 'a3']);
    actions.groupSessions(['a4', 'b1'], { title: 'Kept' });
    actions.pin('a1', true);
    actions.pin('b1', true);
    await actions.open('a2');
    expect(getState().activeId).toBe('a2');
    const done = actions.deleteSessions(['a1', 'a2']);
    // Before the server has answered.
    expect(getState().sessions.map((s) => s.id)).toEqual(['a3', 'a4', 'b1']);
    expect(getState().pinned).toEqual(['b1']);
    expect(getState().activeId).toBeNull();
    // A group left with one session comes apart; the other, untouched, stays as it was.
    expect(getState().sessionGroups.map((g) => [g.title, g.sessionIds])).toEqual([['Kept', ['a4']], ['Kept', ['b1']]]);
    await done;
    expect(mock.api.mock.calls.filter(([r]) => r === '/sessions/batch-delete').map(([, o]) => o.body)).toEqual([{ ids: ['a1', 'a2'] }]);
    expect(mock.api.mock.calls.some(([r, o]) => r.startsWith('/sessions/a') && o?.method === 'DELETE')).toBe(false);
    expect(getState().sessions.map((s) => s.id)).toEqual(['a3', 'a4', 'b1']);
    await flushUiState();
    expect(uiCalls().at(-1)!.body).toMatchObject({ pinned: ['b1'] });
  });

  it('deletes one by one on a server without the batch request, and takes several pins off at once', async () => {
    const { actions, getState } = await boot();
    batchStatus = 404;
    actions.pin('a3', true);
    actions.pin('a4', true);
    actions.pin('b1', true);
    actions.unpinSessions(['a3', 'b1', 'nope']);
    expect(getState().pinned).toEqual(['a4']);
    await actions.deleteSessions(['a3', 'a4']);
    const deletes = mock.api.mock.calls.filter(([, o]) => o?.method === 'DELETE').map(([r]) => r).sort();
    expect(deletes).toEqual(['/sessions/a3', '/sessions/a4']);
    expect(getState().sessions.map((s) => s.id)).toEqual(['a1', 'a2', 'b1']);
    expect(getState().pinned).toEqual([]);
  });

  it('takes several folders off the sidebar in one change', async () => {
    const { actions, getState, flushUiState } = await boot();
    await actions.setFolder('/work/beta');
    await actions.setFolder('/gone/one');
    await actions.setFolder('/work/alpha');
    await flushUiState();
    mock.api.mockClear();
    actions.forgetFolders(['/gone/one', '/work/beta/']);
    expect(getState().recent).toEqual(['/work/alpha']);
    await flushUiState();
    expect(uiCalls()).toEqual([{ method: 'PATCH', body: { recent: ['/work/alpha'] } }]);
  });
});

// ── the notes, read as a list and written back ───────────────────────────────

describe('a notes file as its notes', () => {
  it('reads the remember tool’s lines, a note’s indented lines its own, and says when the file has more than notes', () => {
    expect(parseNotes('- one\n* two\n  and more of two\n\n- three\n')).toEqual({ notes: ['one', 'two\nand more of two', 'three'], clean: true });
    expect(parseNotes('')).toEqual({ notes: [], clean: true });
    expect(parseNotes('# Notes\n- one\n')).toEqual({ notes: ['one'], clean: false });
    expect(parseNotes('I like short answers.\n- one')).toEqual({ notes: ['one'], clean: false });
  });

  it('writes them back as the tool keeps them, and drops repeats whatever their case and spacing', () => {
    expect(writeNotes(['one', 'two\nand more of two', '  '])).toBe('- one\n- two\n  and more of two\n');
    expect(writeNotes([])).toBe('');
    expect(parseNotes(writeNotes(['a', 'b\nc'])).notes).toEqual(['a', 'b\nc']);
    expect(dedupeNotes(['Run the tests', 'Other', 'run  the TESTS ', 'other'])).toEqual({ notes: ['Run the tests', 'Other'], removed: 2 });
  });
});

// ── in the window ────────────────────────────────────────────────────────────

const executable = findBrowser();

describe.runIf(!!executable)('managing sessions, notes and models in the window', () => {
  let home: string;
  let vite: ViteDevServer;
  let browser: BrowserSession;
  let url: string;
  let n = 0;
  const js = <T,>(source: string) => browser.evaluate<T>(source);
  const send = (method: string, params: object = {}) => (browser as unknown as { send: (m: string, p: object) => Promise<unknown> }).send(method, params);
  const wait = (source: string, timeout = 4000) => vi.waitFor(async () => expect(await js(source), source).toBeTruthy(), { timeout, interval: 20 });
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const mouse = (type: string, x: number, y: number, buttons: number) =>
    send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' && !buttons ? 'none' : 'left', buttons, clickCount: type === 'mouseMoved' ? 0 : 1 });
  const centre = (selector: string) =>
    // Read once it holds still (a plate that has just opened is still being placed and coming in), and brought into
    // view only then, and only when it is under or over the window: a sheet's foot can be below it.
    js<{ x: number; y: number }>(`(async () => {
      const e = document.querySelector(${JSON.stringify(selector)});
      const tick = () => new Promise((r) => setTimeout(r, 16));
      const hitOk = (r) => {
        if (r.width <= 0 || r.height <= 0 || r.left < 0 || r.top < 0 || r.right > innerWidth || r.bottom > innerHeight) return false;
        const h = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return !!h && (e === h || e.contains(h) || h.contains(e));
      };
      const still = async () => {
        let r = e.getBoundingClientRect();
        for (let i = 0; i < 40; i++) {
          await tick();
          const now = e.getBoundingClientRect();
          if (getComputedStyle(e).visibility !== 'hidden' && now.width > 0 && now.left >= 0 && now.left === r.left && now.top === r.top && now.width === r.width && now.height === r.height) return now;
          r = now;
        }
        return r;
      };
      let r = await still();
      if (!hitOk(r)) {
        e.scrollIntoView({ block: 'center', inline: 'nearest' });
        for (let i = 0; i < 10; i++) {
          r = await still();
          if (hitOk(r)) break;
          await tick();
        }
        if (!hitOk(r)) {
          const h = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          throw new Error('UNHITTABLE ' + ${JSON.stringify(selector)} + ' rect=' + JSON.stringify(r) + ' vis=' + getComputedStyle(e).visibility + ' hit=' + (h ? h.tagName + '.' + h.className : 'null') + ' settingsClass=' + document.querySelector('.settings')?.className);
        }
      }
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
  /** A real click: the pointer pressed and let go over the element's middle. */
  const clickOn = async (selector: string) => {
    const b = await centre(selector);
    await mouse('mouseMoved', b.x, b.y, 0);
    await mouse('mousePressed', b.x, b.y, 1);
    await mouse('mouseReleased', b.x, b.y, 0);
  };
  const key = async (k: string, code: string, vk: number) => {
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code, windowsVirtualKeyCode: vk });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk });
  };
  const type = (text: string) => send('Input.insertText', { text });
  const text = (selector: string) => js<string | null>(`document.querySelector(${JSON.stringify(selector)})?.textContent ?? null`);
  const asked = (prefix: string, method?: string) =>
    js<{ path: string; method: string; body: unknown }[]>(`fixture.asked.filter((a) => a.path.startsWith(${JSON.stringify(prefix)})${method ? ` && a.method === ${JSON.stringify(method)}` : ''})`);
  const shots = process.env.VITEST_V38_SHOTS;
  const shoot = async (name: string, w: number, h: number) => {
    if (!shots) return;
    fs.mkdirSync(shots, { recursive: true });
    fs.writeFileSync(path.join(shots, `${name}.png`), await browser.exportPng(w, h));
  };
  /** Anything under `scope` past its box's sides, or a part of it that scrolls sideways. */
  const overflow = (scope: string, parts: string) =>
    js<string[]>(`(() => {
      const box = document.querySelector(${JSON.stringify(scope)}).getBoundingClientRect();
      const out = [];
      for (const el of document.querySelectorAll(${JSON.stringify(parts)})) {
        const r = el.getBoundingClientRect();
        if (r.width && (r.right > box.right + 0.5 || r.left < box.left - 0.5)) out.push(el.className + ' ' + Math.round(r.left) + '..' + Math.round(r.right));
        if (el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflowX !== 'visible' && !el.matches('textarea, input, .side-title, .side-hint, .side-snippet, .model-name, .model-from, .model-id')) out.push(el.className + ' scrolls');
      }
      return out;
    })()`);
  const start = async (w = 1280, h = 800, lang = 'en', theme = 'kiln', extra = '') => {
    await browser.viewport(w, h, w > 600);
    await mouse('mouseMoved', 1, 1, 0);
    await browser.open(`${url}?theme=${theme}&lang=${lang}&test=${++n}${extra}`);
    await wait('!!window.fixture && !!document.querySelector(".app")', 15_000);
    if (w < 860) await js('fixture.setUi({ sidebar: true })');
    await wait('document.querySelectorAll(".side-list .side-item").length >= 2', 8000);
    await js('Promise.all(document.getAnimations().map((a) => a.finished)).then(() => true)');
  };

  beforeAll(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-v38-'));
    vite = await createServer({
      root: web,
      configFile: false,
      cacheDir: path.join(home, 'vite'),
      oxc: { jsx: { runtime: 'automatic' } },
      server: { host: '127.0.0.1', port: 0, hmr: false },
      plugins: [
        {
          name: 'test page',
          configureServer(server) {
            server.middlewares.use((req, res, next) => {
              if (!req.url?.startsWith('/fixture?')) return next();
              res.setHeader('Content-Type', 'text/html');
              const many = req.url.includes('many=1');
              const recent = many ? Array.from({ length: 15 }, (_, k) => `/work/f${String(k).padStart(2, '0')}`) : ['/project', '/work/beta', '/gone'];
              res.end(
                `<!doctype html><html lang="en"><meta name="viewport" content="width=device-width, initial-scale=1"><div id="root"></div><script>localStorage.clear(); localStorage.setItem("favilla.narrow-layout", "full"); localStorage.setItem("favilla.recent", ${JSON.stringify(JSON.stringify(recent))})</script><script type="module" src="/test/v38.fixture.ts"></script>`,
              );
            });
          },
        },
      ],
    });
    await vite.listen();
    url = `http://127.0.0.1:${(vite.httpServer!.address() as AddressInfo).port}/fixture`;
    browser = new BrowserSession(executable!, false, { visible: false, downloadDir: home });
    await browser.start();
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  }, 30_000);

  afterAll(async () => {
    const child = browser && (Reflect.get(browser, 'child') as ChildProcess | null);
    const closed = child && child.exitCode === null ? once(child as unknown as NodeJS.EventEmitter, 'close') : null;
    browser?.close();
    await closed;
    await vite?.close();
    if (home) fs.rmSync(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  });

  for (const [w, h, lang, theme] of [
    [1280, 800, 'zh-CN', 'kiln'],
    [1280, 800, 'en', 'kiln-night'],
    [390, 844, 'en', 'kiln'],
  ] as const) {
    it(`deletes the chosen sessions after one question in the selection line, and unpins them, in its width (${w}×${h}, ${lang}, ${theme})`, async () => {
      await start(w, h, lang, theme);
      await js('fixture.actions.pin("s02", true)');
      await js('fixture.beginSelection("s02", "/project"); fixture.toggleSelected("s03", "/project"); fixture.toggleSelected("s04", "/project")');
      await wait('!!document.querySelector(".side-select")');
      // Unpin is offered while a pinned session is among the chosen.
      await wait('!!document.querySelector(".side-select-btn[aria-label=' + (lang === 'zh-CN' ? '取消置顶' : 'Unpin') + ']")');
      expect(await overflow('.sidebar', '.side-select, .side-select *')).toEqual([]);
      expect(await js('(() => { const c = document.querySelector(".side-select-count"); return c.scrollWidth <= c.clientWidth + 1; })()')).toBe(true);
      const bar = await js<{ h: number; foot: number; bottom: number; btn: number[] }>(`(() => {
        const b = document.querySelector('.side-select').getBoundingClientRect();
        const f = document.querySelector('.side-foot').getBoundingClientRect();
        return { h: b.height, foot: f.top, bottom: b.bottom, btn: [...document.querySelectorAll('.side-select button')].map((e) => e.getBoundingClientRect().height) };
      })()`);
      expect(bar.h).toBeGreaterThanOrEqual(38);
      expect(Math.abs(bar.bottom - bar.foot)).toBeLessThan(1);
      if (w <= 720) for (const b of bar.btn) expect(b).toBeGreaterThanOrEqual(32);
      await shoot(`${w}-${lang}-${theme}-select`, w, h);

      await clickOn('.side-select-btn[aria-label=' + (lang === 'zh-CN' ? '取消置顶' : 'Unpin') + ']');
      await wait('fixture.getState().pinned.length === 0');
      await wait('!document.querySelector(".side-group.is-pinned")');

      // Delete asks in the line itself; Escape takes the question back and keeps the choice.
      await clickOn('.side-select-btn.is-delete');
      await wait('!!document.querySelector(".side-select.is-asking")');
      expect(await text('.side-select.is-asking .side-select-count')).toBe(lang === 'zh-CN' ? '删除 3 项？' : 'Delete 3 sessions?');
      expect(await overflow('.sidebar', '.side-select, .side-select *')).toEqual([]);
      await shoot(`${w}-${lang}-${theme}-ask`, w, h);
      await key('Escape', 'Escape', 27);
      await wait('!document.querySelector(".side-select.is-asking") && !!document.querySelector(".side-select")');
      expect(await js('fixture.getSelection().ids.size')).toBe(3);

      await clickOn('.side-select-btn.is-delete');
      await wait('!!document.querySelector(".side-select-btn.is-danger")');
      await clickOn('.side-select-btn.is-danger');
      await wait('!document.querySelector(".side-select")');
      await wait('!document.querySelector(".side-item[data-id=s03]")');
      expect((await asked('/sessions/batch-delete')).map((a) => a.body)).toEqual([{ ids: ['s02', 's03', 's04'] }]);
      expect(await js('fixture.getState().sessions.map((s) => s.id).filter((id) => ["s02", "s03", "s04"].includes(id))')).toEqual([]);
      expect(await js('fixture.confirms')).toEqual([]);
    }, 40_000);
  }

  it('finds a session by its folder’s name at once, and by its messages once typing rests, its line in the row', async () => {
    await start();
    const before = await js<number>('document.querySelector(".side-item[data-id=s03]").getBoundingClientRect().height');
    await clickOn('.side-search input');
    await type('beta');
    // The folder's name matches with no wait: its two sessions, titles that do not say it.
    await wait('document.querySelectorAll(".side-group.is-folder .side-item").length === 2', 150);
    expect(await js('[...document.querySelectorAll(".side-group.is-folder .side-item")].map((e) => e.dataset.id)')).toEqual(['b1', 'b2']);
    await js('(() => { const i = document.querySelector(".side-search input"); i.select(); return true; })()');
    await key('Backspace', 'Backspace', 8);
    await js('fixture.asked.length = 0');
    for (const ch of 'zebra') {
      await type(ch);
      await pause(30);
    }
    await wait('!!document.querySelector(".side-item[data-id=s03] .side-snippet")', 2000);
    expect(await text('.side-item[data-id=s03] .side-snippet')).toBe('the zebra crossing in the tokenizer test');
    // One request for the words typed, none for each letter on the way.
    const searches = (await asked('/sessions/search')).map((a) => a.path);
    expect(searches).toEqual(['/sessions/search?q=zebra&limit=100']);
    // The found line sits under the title at the row's full text width, and the row grows by that one line only.
    const row = await js<{ h: number; below: boolean; wide: boolean; oneLine: boolean }>(`(() => {
      const r = document.querySelector('.side-item[data-id=s03]');
      const title = r.querySelector('.side-title').getBoundingClientRect();
      const snip = r.querySelector('.side-snippet');
      const s = snip.getBoundingClientRect();
      const text = r.querySelector('.side-text').getBoundingClientRect();
      return { h: r.getBoundingClientRect().height, below: s.top >= title.bottom - 1, wide: Math.abs(s.width - text.width) < 1, oneLine: s.height < 2 * parseFloat(getComputedStyle(snip).lineHeight) };
    })()`);
    expect(row.h).toBeGreaterThan(before);
    expect(row.h).toBeLessThan(before * 2);
    expect(row.below).toBe(true);
    expect(row.wide).toBe(true);
    expect(row.oneLine).toBe(true);
    expect(await overflow('.sidebar', '.side-item, .side-item *')).toEqual([]);
    await shoot('1280-search', 1280, 800);
    // Cleared, the list is back and no answer that comes late brings the match back.
    await clickOn('.side-search .icon-btn');
    await wait('!document.querySelector(".side-snippet") && document.querySelectorAll(".side-group.is-folder").length >= 2');
  }, 40_000);

  it('takes folders the disk no longer has off the sidebar in one click, and says so', async () => {
    await start();
    await wait('!!document.querySelector(".side-clean")');
    expect(await text('.side-clean')).toBe('Clean missing (1)');
    expect((await asked('/folders/check')).at(-1)!.body).toEqual({ paths: ['/work/beta', '/gone'] });
    expect(await overflow('.sidebar', '.side-folders-head, .side-folders-head *')).toEqual([]);
    await clickOn('.side-clean');
    await wait('!document.querySelector(".side-clean")');
    expect(await js('fixture.getState().recent')).toEqual(['/project', '/work/beta']);
    await wait('[...document.querySelectorAll(".toast")].some((t) => t.textContent.includes("Removed 1 missing folder"))');
  }, 40_000);

  for (const [w, h, lang] of [
    [1280, 800, 'zh-CN'],
    [390, 844, 'en'],
  ] as const) {
    it(`stars models in the picker without picking them or closing it, the starred first until a search (${w}×${h}, ${lang})`, async () => {
      await start(w, h, lang);
      if (w < 860) await js('fixture.setUi({ sidebar: false })');
      await wait('!!document.querySelector(".model-select")', 4000);
      await clickOn('.model-select');
      await wait('!!document.querySelector(".model-pop")');
      expect(await js('!!document.querySelector(".model-group.is-favorites")')).toBe(false);
      // The rail shows a provider's models: Beta's, then its second one starred.
      await js('[...document.querySelectorAll(".model-rail-item")].find((b) => b.textContent.includes("Beta")).click()');
      await wait('[...document.querySelectorAll(".model-row")].some((r) => r.textContent.includes("Beta Small"))');
      const star = '.model-line:nth-child(2) .model-star';
      expect(await js(`document.querySelector(${JSON.stringify(star)}).closest(".model-line").textContent.includes("Beta Small")`)).toBe(true);
      await js(`document.querySelector(${JSON.stringify(star)}).focus()`);
      await clickOn(star);
      await wait('fixture.getState().favoriteModels.join() === "beta/small"');
      expect(await js('!!document.querySelector(".model-pop")')).toBe(true);
      expect(await js('fixture.getState().draft.model ?? null')).not.toBe('beta/small');
      await wait('!!document.querySelector(".model-group.is-favorites")');
      expect(await js('[...document.querySelectorAll(".model-group.is-favorites .model-row")].map((r) => r.querySelector(".model-name").textContent)')).toEqual(['Beta Small']);
      // First in the list, naming its provider, starred.
      expect(await js('document.querySelector(".model-list").firstElementChild.classList.contains("is-favorites")')).toBe(true);
      expect(await js('document.querySelector(".model-group.is-favorites .model-from")?.textContent ?? null')).toBe('Beta');
      expect(await js('document.querySelector(".model-group.is-favorites .model-star").getAttribute("aria-pressed")')).toBe('true');
      // Kept on the server, in one patch.
      await wait('fixture.asked.some((a) => a.path === "/ui-state" && a.body && "favoriteModels" in a.body)', 1000);
      expect((await asked('/ui-state')).filter((a) => a.body && 'favoriteModels' in (a.body as object)).map((a) => [a.method, a.body])).toEqual([['PATCH', { favoriteModels: ['beta/small'] }]]);
      expect(await js('(() => { const p = document.querySelector(".model-pop").getBoundingClientRect(); return p.left >= 0 && p.right <= innerWidth && p.top >= 0 && p.bottom <= innerHeight; })()')).toBe(true);
      expect(await overflow('.model-pop', '.model-line, .model-line > *')).toEqual([]);
      await shoot(`${w}-${lang}-picker`, w, h);
      // A search reads every provider and leaves the group out.
      await clickOn('.model-pop .pop-search input');
      await type('alpha');
      await wait('!document.querySelector(".model-group.is-favorites")');
      // Taken off again from the list.
      await js('(() => { const i = document.querySelector(".model-pop .pop-search input"); i.select(); return true; })()');
      await key('Backspace', 'Backspace', 8);
      await wait('!!document.querySelector(".model-group.is-favorites")');
      await clickOn('.model-group.is-favorites .model-star');
      await wait('fixture.getState().favoriteModels.length === 0 && !document.querySelector(".model-group.is-favorites")');
      expect(await js('!!document.querySelector(".model-pop")')).toBe(true);
    }, 40_000);
  }

  for (const [w, h, lang] of [
    [1280, 800, 'zh-CN'],
    [390, 844, 'en'],
  ] as const) {
    it(`lists the notes one per line, edits, deletes, adds and drops repeats in place, and keeps text with more than notes as text (${w}×${h}, ${lang})`, async () => {
      await start(w, h, lang);
      await js('fixture.setUi({ settings: "rules" })');
      await wait('document.querySelectorAll("#setting-notes-project .note-row").length === 3', 8000);
      // The settings' styles came with their code.
      expect(await js('getComputedStyle(document.querySelector(".set-row")).display')).toBe('grid');
      const zh = lang === 'zh-CN';
      const project = '#setting-notes-project';
      expect(await js(`[...document.querySelectorAll("${project} .rule-views button")].map((b) => [b.textContent, b.getAttribute("aria-pressed")])`)).toEqual(
        zh ? [['列表', 'true'], ['原文', 'false']] : [['List', 'true'], ['Raw', 'false']],
      );
      // The user's notes have a paragraph: text, the list not offered.
      expect(await js('!!document.querySelector("#setting-notes-user textarea.rule-text")')).toBe(true);
      expect(await js('document.querySelector("#setting-notes-user .rule-views button").disabled')).toBe(true);
      expect(await text(`${project} .note-dedupe`)).toBe(zh ? '去重 (1)' : 'Dedupe (1)');
      expect(await overflow('.settings', `${project}, ${project} *`)).toEqual([]);
      await shoot(`${w}-${lang}-notes`, w, h);

      const puts = () => js<string[]>('fixture.asked.filter((a) => a.path === "/rules" && a.method === "PUT").map((a) => a.body.content)');
      await clickOn(`${project} .note-dedupe`);
      await wait(`document.querySelectorAll("${project} .note-row").length === 2 && !document.querySelector("${project} .note-dedupe")`);
      expect((await puts()).at(-1)).toBe('- Run the tests with pnpm test\n- The parser lives in src/parse\n');

      // Edited in place: Enter keeps it.
      await clickOn(`${project} .note-row:nth-child(2) .note-text`);
      await js(`document.querySelector("${project} .note-row:nth-child(2) .note-text").select()`);
      await type('The parser lives in src/parser');
      await key('Enter', 'Enter', 13);
      await wait(`fixture.asked.filter((a) => a.path === "/rules" && a.method === "PUT").length === 2`);
      expect((await puts()).at(-1)).toBe('- Run the tests with pnpm test\n- The parser lives in src/parser\n');

      // Added at the foot.
      await clickOn(`${project} .note-add-input`);
      await type('Use tabs');
      await key('Enter', 'Enter', 13);
      await wait(`document.querySelectorAll("${project} .note-row").length === 3`);
      expect((await puts()).at(-1)).toBe('- Run the tests with pnpm test\n- The parser lives in src/parser\n- Use tabs\n');

      // Deleted with its cross.
      await js(`document.querySelector("${project} .note-row:nth-child(1) .note-remove").focus()`);
      await clickOn(`${project} .note-row:nth-child(1) .note-remove`);
      await wait(`document.querySelectorAll("${project} .note-row").length === 2`);
      expect((await puts()).at(-1)).toBe('- The parser lives in src/parser\n- Use tabs\n');
      expect(await js('fixture.rules.memory')).toBe('- The parser lives in src/parser\n- Use tabs\n');

      // The same file as text, and back.
      await clickOn(`${project} .rule-views button:last-of-type`);
      await wait(`!!document.querySelector("${project} textarea.rule-text")`);
      expect(await js(`document.querySelector("${project} textarea.rule-text").value`)).toBe('- The parser lives in src/parser\n- Use tabs\n');
      await clickOn(`${project} .rule-views button:first-of-type`);
      await wait(`document.querySelectorAll("${project} .note-row").length === 2`);
      expect(await js('fixture.confirms')).toEqual([]);
    }, 40_000);
  }

  it('draws only the folder whose session changed: one row’s change costs a small part of a whole new list', async () => {
    await start(1280, 800, 'en', 'kiln', '&many=1');
    // The sidebar keeps 16 folders: the 15 opened before and the one open now.
    await wait('document.querySelectorAll(".side-group.is-folder").length >= 16', 8000);
    const time = async (call: string) =>
      js<number>(`(async () => {
        const frame = () => new Promise((r) => requestAnimationFrame(() => r()));
        await frame();
        const runs = [];
        for (let i = 0; i < 30; i++) {
          fixture.commits.length = 0;
          ${call};
          await frame();
          runs.push(fixture.commits.reduce((a, b) => a + b, 0));
        }
        runs.sort((a, b) => a - b);
        return runs[15];
      })()`);
    const one = await time('fixture.touch("m5")');
    const all = await time('fixture.renew()');
    console.log(`sidebar of 15 folders × 20 sessions, median React render per change: one session ${one.toFixed(2)} ms, whole list ${all.toFixed(2)} ms`);
    expect(one).toBeLessThan(all * 0.45);
  }, 60_000);
});
