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
import type { SessionFoldGroup, SessionListItem } from '../src/lib/types';

const mock = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock('../src/lib/api', () => ({ api: mock.api, connectEvents: () => () => {} }));
vi.mock('../src/lib/notify', () => ({ notifyAway: () => {} }));

const web = fileURLToPath(new URL('../', import.meta.url));

const item = (id: string, cwd: string, updated: number, over: Partial<SessionListItem> = {}): SessionListItem =>
  ({ id, cwd, title: `Title ${id}`, created: updated, updated, live: null, ...over }) as SessionListItem;

// ── the store: groups made, changed, taken apart, kept ─────────────────────────

describe('fold-groups in the store', () => {
  let local: Map<string, string>;
  let serverUi: Record<string, unknown>;
  const rows = [
    item('a1', 'C:\\work\\alpha', 900),
    item('a2', 'C:\\work\\alpha', 800),
    item('a3', 'C:/Work/Alpha/', 700),
    item('a4', 'C:\\work\\alpha', 600),
    item('b1', 'C:/work/beta', 500),
    item('b2', 'C:/work/beta', 400),
  ];

  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    local = new Map();
    serverUi = {};
    vi.stubGlobal('localStorage', { getItem: (k: string) => local.get(k) ?? null, setItem: (k: string, v: string) => local.set(k, v) });
    vi.stubGlobal('window', { matchMedia: () => ({ matches: true }) });
    mock.api.mockReset().mockImplementation(async (route: string, opts?: { method?: string; body?: Record<string, unknown> }) => {
      if (route === '/info') return { cwd: 'C:\\work\\alpha', config: {}, ui: serverUi };
      if (route === '/providers') return [];
      if (route.startsWith('/sessions?')) return rows;
      if (route === '/ui-state' && (opts?.method === 'PUT' || opts?.method === 'PATCH')) {
        serverUi = { ...serverUi, ...opts.body };
        return serverUi;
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
    return store;
  };
  const puts = () => mock.api.mock.calls.filter(([route, o]) => route === '/ui-state' && (o?.method === 'PUT' || o?.method === 'PATCH')).map(([, o]) => o.body);

  it('folds two or more sessions of a folder into one folded group, in the list’s order, and keeps it on the server too', async () => {
    const { actions, getState } = await boot();
    const id = actions.groupSessions(['a3', 'a1', 'a1', 'gone', 'a2'])!;
    expect(id).toMatch(/^sg_[0-9a-z]+_[0-9a-z]{1,4}$/);
    const [g] = getState().sessionGroups;
    expect(g).toMatchObject({ id, folder: 'c:/work/alpha', sessionIds: ['a1', 'a2', 'a3'], folded: true });
    expect(g.title).toBeUndefined();
    expect(JSON.parse(local.get('favilla.sessionGroups')!)).toEqual(getState().sessionGroups);
    await vi.advanceTimersByTimeAsync(350);
    expect(puts().at(-1)!.sessionGroups).toEqual(getState().sessionGroups);
    // One session alone folds nothing, unless the group is named.
    expect(actions.groupSessions(['b1'])).toBeNull();
    const named = actions.groupSessions(['b1'], { title: '  Release  ' })!;
    expect(getState().sessionGroups.find((x) => x.id === named)).toMatchObject({ title: 'Release', sessionIds: ['b1'], folder: 'c:/work/beta' });
  });

  it('makes a group in each folder of a choice spread over folders, and takes sessions out of the groups they were in', async () => {
    const { actions, getState } = await boot();
    const first = actions.groupSessions(['a1', 'a2'])!;
    actions.groupSessions(['a2', 'a3', 'b1', 'b2']);
    const groups = getState().sessionGroups;
    // a1 was left alone in an unnamed group, which folds nothing and went.
    expect(groups.some((g) => g.id === first)).toBe(false);
    expect(groups.map((g) => [g.folder, g.sessionIds])).toEqual([
      ['c:/work/alpha', ['a2', 'a3']],
      ['c:/work/beta', ['b1', 'b2']],
    ]);
  });

  it('moves sessions into a group of their folder only, leaving those of another folder where they were', async () => {
    const { actions, getState } = await boot();
    const target = actions.groupSessions(['a1', 'a2'])!;
    const other = actions.groupSessions(['a3', 'a4'], { title: 'Kept' })!;
    expect(actions.groupSessions(['a4', 'b1'], { groupId: target })).toBe(target);
    const byId = new Map(getState().sessionGroups.map((g) => [g.id, g]));
    expect(byId.get(target)!.sessionIds).toEqual(['a1', 'a2', 'a4']);
    // A named group left with one session keeps it.
    expect(byId.get(other)!.sessionIds).toEqual(['a3']);
    expect(getState().sessionGroups.flatMap((g) => g.sessionIds)).not.toContain('b1');
    expect(actions.groupSessions(['b1'], { groupId: 'sg_nope' })).toBeNull();
  });

  it('folds, names, unnames, takes one out of and takes apart a group, and drops a deleted session from it', async () => {
    const { actions, getState } = await boot();
    const id = actions.groupSessions(['a1', 'a2', 'a3'])!;
    const group = () => getState().sessionGroups.find((g) => g.id === id);
    actions.foldSessionGroup(id, false);
    expect(group()!.folded).toBe(false);
    actions.renameSessionGroup(id, '  Parser work ');
    expect(group()!.title).toBe('Parser work');
    actions.renameSessionGroup(id, '   ');
    expect('title' in group()!).toBe(false);
    actions.removeFromSessionGroup('a2');
    expect(group()!.sessionIds).toEqual(['a1', 'a3']);
    await actions.remove('a3');
    // Down to one, unnamed: the group goes, and its sessions stay listed.
    expect(group()).toBeUndefined();
    expect(getState().sessions.map((s) => s.id)).toContain('a1');
    const again = actions.groupSessions(['a1', 'a4'])!;
    actions.ungroupSessions(again);
    expect(getState().sessionGroups).toEqual([]);
    expect(JSON.parse(local.get('favilla.sessionGroups')!)).toEqual([]);
  });

  it('starts from the server’s groups in a new window, made safe: folders by key, each session once, empty groups gone', async () => {
    serverUi = {
      sessionGroups: [
        { id: 'sg_1', folder: 'C:\\Work\\Alpha\\', sessionIds: ['a1', 'a2', 'a1'], folded: true, created: 1 },
        { id: 'sg_2', folder: 'c:/work/alpha', sessionIds: ['a2', 'a3'], folded: false, created: 2, title: ' Two ' },
        { id: 'sg_3', folder: 'c:/work/beta', sessionIds: [], folded: true, created: 3 },
      ] satisfies SessionFoldGroup[],
    };
    const { getState } = await boot();
    expect(getState().sessionGroups).toEqual([
      { id: 'sg_1', folder: 'c:/work/alpha', sessionIds: ['a1', 'a2'], folded: true, created: 1 },
      { id: 'sg_2', folder: 'c:/work/alpha', sessionIds: ['a3'], folded: false, created: 2, title: 'Two' },
    ]);
  });

  it('round-trips through the page’s storage and the server: what one window saves, the next one starts with', async () => {
    let store = await boot();
    const id = store.actions.groupSessions(['b1', 'b2'], { title: 'Beta' })!;
    store.actions.foldSessionGroup(id, false);
    await vi.advanceTimersByTimeAsync(350);
    const saved = store.getState().sessionGroups;
    // A window at a new address: its own storage is empty, the server has what the last one saved.
    local.clear();
    vi.resetModules();
    store = await boot();
    expect(store.getState().sessionGroups).toEqual(saved);
    // A window that saved later than the server heard keeps its own.
    local.set('favilla.sessionGroups', JSON.stringify([]));
    vi.resetModules();
    store = await boot();
    expect(store.getState().sessionGroups).toEqual([]);
  });
});

// ── the folder's rows: groups among families ─────────────────────────────────

describe('a folder’s rows with fold-groups', () => {
  const now = 10_000;
  const items = Array.from({ length: 16 }, (_, k) =>
    item(`s${String(k + 1).padStart(2, '0')}`, '/p', now - k * 10, k === 13 ? { branchOf: { id: 's13', title: 'Title s13' } } : {}),
  );
  const ids = (from: number, to: number) => items.slice(from - 1, to).map((s) => s.id);
  const group = (over: Partial<SessionFoldGroup> = {}): SessionFoldGroup => ({ id: 'sg_a', folder: '/p', sessionIds: ['s03', ...ids(8, 16)], folded: true, created: 1, ...over });

  it('takes one of the six places for ten folded sessions, at the place of its newest', async () => {
    const { folderEntries, shownEntries, SHOWN } = await import('../src/lib/sidebar-groups');
    const entries = folderEntries(items, [group()], null);
    const label = (e: (typeof entries)[number]) => (e.kind === 'bundle' ? `[${e.items.length}]` : e.family.root.id);
    expect(entries.map(label)).toEqual(['s01', 's02', '[10]', 's04', 's05', 's06', 's07']);
    const { shown, hidden } = shownEntries(entries, false, null);
    expect(SHOWN).toBe(6);
    expect(shown.map(label)).toEqual(['s01', 's02', '[10]', 's04', 's05', 's06']);
    expect(hidden).toBe(1);
    const bundle = entries[2];
    expect(bundle.kind === 'bundle' && bundle.updated).toBe(items[2].updated);
  });

  it('keeps a group with the open session or one at work in view past the first six, and says what its sessions do', async () => {
    const { folderEntries, shownEntries } = await import('../src/lib/sidebar-groups');
    const late = group({ sessionIds: ids(10, 16) });
    const quiet = folderEntries(items, [late], null);
    expect(shownEntries(quiet, false, null).shown.some((e) => e.kind === 'bundle')).toBe(false);
    const open = folderEntries(items, [late], 's12');
    const b = open.find((e) => e.kind === 'bundle')!;
    expect(b.kind === 'bundle' && b.hasActive).toBe(true);
    expect(shownEntries(open, false, 's12').shown).toContain(b);
    const waiting = items.map((s) => (s.id === 's15' ? { ...s, live: 'waiting' } : s.id === 's11' ? { ...s, live: 'running' } : s));
    const busy = folderEntries(waiting, [late], null).find((e) => e.kind === 'bundle')!;
    expect(busy.kind === 'bundle' && busy.liveState).toBe('waiting');
    expect(shownEntries(folderEntries(waiting, [late], null), false, null).shown).toContainEqual(busy);
  });

  it('threads a group’s sessions into their branch families, and lists everything flat for a search', async () => {
    const { folderEntries } = await import('../src/lib/sidebar-groups');
    const b = folderEntries(items, [group()], null).find((e) => e.kind === 'bundle')!;
    if (b.kind !== 'bundle') throw new Error('no group');
    const fam = b.families.find((f) => f.root.id === 's13')!;
    expect(fam.totalBranches).toBe(1);
    expect(fam.nodes[1]).toMatchObject({ item: { id: 's14' }, depth: 1, rails: ['elbow'] });
    const found = folderEntries(items, [group()], null, 'parser');
    expect(found.every((e) => e.kind === 'family')).toBe(true);
    expect(found.length).toBe(15);
  });
});

// ── the real sidebar in a browser: pressing, sweeping, folding ─────────────────

const executable = findBrowser();

describe.runIf(!!executable)('choosing sessions in the sidebar with the pointer', () => {
  let home: string;
  let vite: ViteDevServer;
  let browser: BrowserSession;
  let url: string;
  let n = 0;
  const js = <T,>(source: string) => browser.evaluate<T>(source);
  const send = (method: string, params: object = {}) => (browser as unknown as { send: (m: string, p: object) => Promise<unknown> }).send(method, params);
  const wait = (source: string, timeout = 4000) => vi.waitFor(async () => expect(await js(source), source).toBeTruthy(), { timeout, interval: 20 });
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
  type Row = { id: string; x: number; y: number; h: number; selected: boolean };
  const rows = () => js<Row[]>('fixture.rows()');
  const row = async (id: string) => (await rows()).find((r) => r.id === id)!;
  const selected = async () => (await rows()).filter((r) => r.selected).map((r) => r.id);
  const mouse = (type: string, x: number, y: number, buttons: number, modifiers = 0) =>
    send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' && !buttons ? 'none' : 'left', buttons, clickCount: type === 'mouseMoved' ? 0 : 1, modifiers });
  const click = async (x: number, y: number, modifiers = 0) => {
    await mouse('mousePressed', x, y, 1, modifiers);
    await mouse('mouseReleased', x, y, 0, modifiers);
  };
  const clickOn = async (selector: string) => {
    const b = await js<{ x: number; y: number }>(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    await click(b.x, b.y);
  };
  /** A press held `hold` ms on one row, dragged to each of the others in turn, and let go there. */
  const sweep = async (from: string, to: string[], hold = 240) => {
    const a = await row(from);
    await mouse('mousePressed', a.x, a.y, 1);
    await pause(hold);
    for (const id of to) {
      const b = await row(id);
      // Off to the right, past the sidebar's edge: only the height counts.
      await mouse('mouseMoved', b.x + 300, b.y, 1);
      await pause(16);
    }
    const last = await row(to.at(-1) ?? from);
    await mouse('mouseReleased', last.x + 300, last.y, 0);
  };
  const key = async (k: string, code: string, vk: number) => {
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code, windowsVirtualKeyCode: vk });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk });
  };
  const shots = process.env.VITEST_V37_SHOTS;
  const shoot = async (name: string, w: number, h: number) => {
    if (!shots) return;
    fs.mkdirSync(shots, { recursive: true });
    fs.writeFileSync(path.join(shots, `${name}.png`), await browser.exportPng(w, h));
  };
  /** Anything in the sidebar wider than it, or a line in it that scrolls sideways. */
  const overflow = () =>
    js<string[]>(`(() => {
      const side = document.querySelector('.sidebar').getBoundingClientRect();
      const out = [];
      for (const el of document.querySelectorAll('.side-select, .side-select *, .side-bundle, .side-bundle *')) {
        const r = el.getBoundingClientRect();
        if (r.width && (r.right > side.right + 0.5 || r.left < side.left - 0.5)) out.push(el.className + ' ' + Math.round(r.left) + '..' + Math.round(r.right));
      }
      for (const el of document.querySelectorAll('.side-select, .side-list, .side-bundle-head')) if (el.scrollWidth > el.clientWidth + 1) out.push(el.className + ' scrolls');
      return out;
    })()`);
  const start = async (w = 1280, h = 800, theme = 'kiln', lang = 'en') => {
    await browser.viewport(w, h, w > 600);
    await browser.open(`${url}?theme=${theme}&lang=${lang}&test=${++n}`);
    await wait('!!window.fixture && !!document.querySelector(".app")', 15_000);
    // Below 860 px the sidebar is a drawer over the page.
    if (w < 860) await js('fixture.setUi({ sidebar: true })');
    await wait('document.querySelectorAll(".side-list [data-select-id]").length >= 6', 8000);
    // Two frames first, so a drawer's slide has begun and is among the animations waited for; one cancelled on the
    // way (its finished promise rejects) is over as well. On a busy machine the rows had been read mid-slide.
    await js('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))).then(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => null)))).then(() => true)');
  };

  beforeAll(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-v37-'));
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
              res.end('<!doctype html><html lang="en"><meta name="viewport" content="width=device-width, initial-scale=1"><div id="root"></div><script>localStorage.clear(); localStorage.setItem("favilla.narrow-layout", "full")</script><script type="module" src="/test/v37.fixture.ts"></script>');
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
    const closed = child && child.exitCode === null ? once(child, 'close') : null;
    browser?.close();
    await closed;
    await vite?.close();
    if (home) fs.rmSync(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  });

  it('opens a session on a short click at once, choosing nothing', async () => {
    await start();
    const r = await row('s03');
    const before = await js<number>('performance.now()');
    await click(r.x, r.y);
    await wait('fixture.getState().activeId === "s03"', 1000);
    const at = await js<{ id: string; at: number }[]>('fixture.opened');
    expect(at.map((o) => o.id)).toEqual(['s03']);
    // The press warmed the session and the release opened it: no hold timer stood in the way.
    expect(at[0].at - before).toBeLessThan(150);
    expect(await js('fixture.getSelection().selecting')).toBe(false);
    expect(await js('!!document.querySelector(".side-select")')).toBe(false);
    expect(await selected()).toEqual([]);
  }, 30_000);

  it('sweeps rows chosen as a held press moves over them, opens nothing on release, adds with a second sweep and lets go with one that starts on a chosen row', async () => {
    await start();
    const a = await row('s02');
    await mouse('mousePressed', a.x, a.y, 1);
    await pause(240);
    // Chosen as the pointer goes: each row the moment it is reached.
    for (const [id, want] of [
      ['s03', ['s02', 's03']],
      ['s04', ['s02', 's03', 's04']],
      ['s05', ['s02', 's03', 's04', 's05']],
    ] as const) {
      const b = await row(id);
      await mouse('mouseMoved', b.x + 320, b.y, 1);
      await wait(`JSON.stringify(fixture.rows().filter((r) => r.selected).map((r) => r.id)) === ${JSON.stringify(JSON.stringify(want))}`, 1000);
    }
    const end = await row('s05');
    await mouse('mouseReleased', end.x, end.y, 0);
    await pause(80);
    expect(await js('fixture.opened.length')).toBe(0);
    expect(await js('fixture.getState().activeId')).toBeNull();
    expect(await selected()).toEqual(['s02', 's03', 's04', 's05']);
    expect(await js('document.querySelector(".side-select-count").textContent')).toBe('4 selected');

    // Show more opens the rest of the folder and the choice stays; a second sweep there adds to it.
    await clickOn('.side-show');
    await wait('document.querySelectorAll(".side-list [data-select-id]").length === 16');
    expect(await js('fixture.getSelection().ids.size')).toBe(4);
    await sweep('s07', ['s08']);
    expect(await selected()).toEqual(['s02', 's03', 's04', 's05', 's07', 's08']);
    await sweep('s04', ['s05']);
    expect(await selected()).toEqual(['s02', 's03', 's07', 's08']);
    // While choosing, a plain click toggles rather than opens.
    const s06 = await row('s06');
    await click(s06.x, s06.y);
    await pause(30);
    expect(await selected()).toEqual(['s02', 's03', 's06', 's07', 's08']);
    expect(await js('fixture.opened.length')).toBe(0);
    await shoot('1280-kiln-chosen', 1280, 800);
    await key('Escape', 'Escape', 27);
    await wait('!document.querySelector(".side-select")');
    expect(await selected()).toEqual([]);
  }, 40_000);

  it('starts a sweep sooner when a held mouse already reaches the next row, and never on a click that slips', async () => {
    await start();
    const a = await row('s01');
    const b = await row('s02');
    // A sloppy click: down, a little drift onto the next row, up, all inside 110 ms.
    await mouse('mousePressed', a.x, a.y, 1);
    await mouse('mouseMoved', a.x, b.y, 1);
    await mouse('mouseReleased', a.x, b.y, 0);
    await pause(250);
    expect(await js('fixture.getSelection().selecting')).toBe(false);
    // Held past 110 ms and on the next row: choosing at once, before the 200 ms rest.
    await mouse('mousePressed', a.x, a.y, 1);
    await pause(130);
    await mouse('mouseMoved', a.x, b.y, 1);
    await wait('fixture.getSelection().ids.size === 2', 60);
    await mouse('mouseReleased', a.x, b.y, 0);
    expect(await selected()).toEqual(['s01', 's02']);
    // Immediately clicking Fold right after releasing a sweep (< 600ms) is never swallowed.
    await clickOn('.side-select-btn.is-primary');
    await wait('!!document.querySelector(".side-bundle")', 500);
    expect(await js('fixture.getState().sessionGroups.length')).toBe(1);
  }, 30_000);

  it('toggles with Ctrl, takes a run with Shift, and folds the chosen four into one folded group', async () => {
    await start();
    const r = Object.fromEntries((await rows()).map((x) => [x.id, x]));
    await click(r.s02.x, r.s02.y, 2);
    await pause(30);
    expect(await selected()).toEqual(['s02']);
    expect(await js('fixture.opened.length')).toBe(0);
    await click(r.s05.x, r.s05.y, 8);
    await pause(30);
    expect(await selected()).toEqual(['s02', 's03', 's04', 's05']);
    await click(r.s03.x, r.s03.y, 2);
    await pause(30);
    expect(await selected()).toEqual(['s02', 's04', 's05']);
    await click(r.s03.x, r.s03.y, 2);
    await pause(30);
    expect(await js('document.querySelector(".side-select-btn.is-primary").textContent')).toBe('Fold (4)');
    expect(await overflow()).toEqual([]);
    await clickOn('.side-select-btn.is-primary');
    await wait('!!document.querySelector(".side-bundle")');
    expect(await js('fixture.entries()')).toEqual(['s01', '[group 4]', 's06', 's07', 's08', 's09']);
    expect(await js('document.querySelector(".side-bundle").classList.contains("is-folded")')).toBe(true);
    expect(await js('document.querySelector(".side-bundle-title").textContent')).toBe('Session 02 about the parser');
    expect(await js('!!document.querySelector(".side-select")')).toBe(false);
    expect(await js('fixture.opened.length')).toBe(0);
    await shoot('1280-kiln-folded', 1280, 800);

    // Opened by its head, its sessions are rows again, and can be chosen with the others.
    await clickOn('.side-bundle-toggle');
    await wait('document.querySelectorAll(".side-bundle-body .side-item").length === 4');
    expect(await overflow()).toEqual([]);
    expect(await js('document.querySelector(".side-bundle-head").getBoundingClientRect().height')).toBe(30);
  }, 40_000);

  it('keeps a group folded with the open session in it, marked, with its live state, its branches threaded when opened, and flat for a search', async () => {
    await start();
    await js('fixture.actions.groupSessions(["s03", "s08", "s09", "s10", "s11", "s12", "s13", "s14", "s15", "s16"])');
    await wait('!!document.querySelector(".side-bundle")');
    // Ten sessions, one place: six entries before Show more, the group third, where its newest session was.
    expect(await js('fixture.entries()')).toEqual(['s01', 's02', '[group 10]', 's04', 's05', 's06']);
    expect(await js('document.querySelector(".side-show").textContent')).toBe('Show 1 more');
    await js('fixture.actions.open("s10")');
    await wait('fixture.getState().activeId === "s10"');
    expect(await js('document.querySelector(".side-bundle").className')).toMatch(/is-folded.*is-has-active|is-has-active.*is-folded/);
    expect(await js('!!document.querySelector(".side-item.is-active")')).toBe(false);
    await js('fixture.live("s12", "waiting")');
    await wait('!!document.querySelector(".side-bundle-head .side-live.is-waiting")');
    await js('fixture.live("s12", null); fixture.live("s15", "running")');
    await wait('!!document.querySelector(".side-bundle-head .side-live:not(.is-waiting)")');
    await shoot('1280-kiln-active-group', 1280, 800);
    await clickOn('.side-bundle-toggle');
    await wait('document.querySelectorAll(".side-bundle-body .side-item").length === 10');
    expect(await js('document.querySelector(".side-bundle-body .side-item.is-active").dataset.id')).toBe('s10');
    expect(await js('!!document.querySelector(".side-bundle-body .side-item[data-id=s14] .side-rails")')).toBe(true);
    // A search finds the sessions inside the group, flat.
    await js('document.querySelector(".side-search input").focus()');
    await send('Input.insertText', { text: 'parser' });
    await wait('!document.querySelector(".side-bundle") && document.querySelectorAll(".side-group.is-folder .side-item").length >= 6');
    expect(await js('!!document.querySelector(".side-group.is-folder .side-item[data-id=s12]") || document.querySelector(".side-show") !== null')).toBe(true);
  }, 40_000);

  for (const [w, h, theme, lang] of [
    [1280, 800, 'kiln-night', 'en'],
    [1280, 800, 'kiln', 'zh-CN'],
    [390, 844, 'kiln', 'en'],
  ] as const) {
    it(`lays the choice's line and the group in the sidebar's width (${w}×${h}, ${theme}, ${lang})`, async () => {
      await start(w, h, theme, lang);
      await js('fixture.actions.groupSessions(["s05", "s06", "s07"])');
      await wait('!!document.querySelector(".side-bundle")');
      await sweep('s01', ['s02', 's03']);
      await wait('!!document.querySelector(".side-select")');
      expect(await overflow()).toEqual([]);
      const bar = await js<{ h: number; foot: number; bottom: number; btn: number[] }>(`(() => {
        const b = document.querySelector('.side-select').getBoundingClientRect();
        const f = document.querySelector('.side-foot').getBoundingClientRect();
        return { h: b.height, foot: f.top, bottom: b.bottom, btn: [...document.querySelectorAll('.side-select button')].map((e) => e.getBoundingClientRect().height) };
      })()`);
      expect(bar.h).toBeGreaterThanOrEqual(38);
      expect(Math.abs(bar.bottom - bar.foot)).toBeLessThan(1);
      if (w <= 720) for (const b of bar.btn) expect(b).toBeGreaterThanOrEqual(32);
      if (lang === 'zh-CN') {
        expect(await js('document.querySelector(".side-select-count").textContent')).toBe('已选 3 项');
        expect(await js('document.querySelector(".side-select-btn.is-primary").textContent')).toBe('折叠 (3)');
      }
      // Count not cut short by the buttons beside it.
      expect(await js('(() => { const c = document.querySelector(".side-select-count"); return c.scrollWidth <= c.clientWidth + 1; })()')).toBe(true);
      await shoot(`${w}-${theme}-${lang}-bar`, w, h);
    }, 40_000);
  }
});
