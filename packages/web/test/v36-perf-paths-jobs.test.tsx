import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type ViteDevServer } from 'vite';
import { BrowserSession, findBrowser } from '../../core/src/tools/browser';
import type { ConnectionState, ServerEvent } from '../src/lib/api';
import type { Message, SessionListItem, SessionView } from '../src/lib/types';

const mock = vi.hoisted(() => ({
  event: (_: ServerEvent) => {},
  api: vi.fn(),
}));
vi.mock('../src/lib/api', async (original) => ({
  ...(await original<typeof import('../src/lib/api')>()),
  api: mock.api,
  connectEvents: (event: typeof mock.event, _connection: (state: ConnectionState) => void) => {
    mock.event = event;
    return () => {};
  },
}));
vi.mock('../src/lib/notify', () => ({ notifyAway: () => {} }));

const web = fileURLToPath(new URL('../', import.meta.url));

const msg = (id: string, text: string, role: 'user' | 'assistant' = 'assistant', time = 1): Message =>
  ({ id, role, ...(role === 'user' ? { origin: 'user' } : {}), time, turn: `t-${id}`, parts: [{ type: 'text', text }] }) as Message;
const view = (id: string, messages: Message[], over: Partial<SessionView> = {}) =>
  ({
    meta: { id, cwd: '/project', title: `Session ${id}`, updated: 123, model: 'm1' },
    messages, status: 'idle', activeStart: 0, turns: [], todos: [], model: { id: 'm1' },
    pending: { permissions: [], questions: [], plans: [] },
    live: { draft: null, turnStarted: null, running: [], children: [], background: [] },
    ...over,
  }) as unknown as SessionView;

describe('switching sessions', () => {
  let store: typeof import('../src/lib/store');
  const views = new Map<string, SessionView>();
  /** Answers the page has not had yet, by session: a test lets each one go. */
  const held = new Map<string, () => void>();
  let hold = false;
  const paths: string[] = [];

  beforeEach(async () => {
    vi.resetModules();
    mock.api.mockReset();
    views.clear();
    held.clear();
    paths.length = 0;
    hold = false;
    views.set('a', view('a', [msg('a1', 'Hello', 'user'), msg('a2', 'Hi there')]));
    views.set('b', view('b', [msg('b1', 'Second', 'user'), msg('b2', 'Answer')]));
    const rows = [...views.values()].map((v) => ({ ...v.meta, live: null }) as SessionListItem);
    mock.api.mockImplementation(async (p: string) => {
      paths.push(p);
      if (p === '/info') return { cwd: '/project', home: '/home/me', config: {} };
      if (p.startsWith('/sessions?')) return rows;
      const [route, query = ''] = p.split('?');
      const id = route.split('/').at(-1)!;
      const v = views.get(id);
      if (!v) return [];
      if (hold) await new Promise<void>((resolve) => held.set(id, resolve));
      const q = new URLSearchParams(query);
      const after = q.get('after');
      if (after === null) return v;
      const from = v.messages.findIndex((m) => m.id === after) + 1;
      // A delta the server cannot place (the message it is after is gone) is the whole view.
      if (from === 0) return v;
      return { ...v, messages: v.messages.slice(from), deltaFrom: from };
    });
    store = await import('../src/lib/store');
    await store.actions.boot();
    await store.actions.open('a');
  });

  it('shows a session not yet loaded in the same frame, with none of the last one’s messages, then its own', async () => {
    expect(store.getState().session?.meta.id).toBe('a');
    hold = true;
    const opened = store.actions.open('b');
    // Before any answer: the session is b's, drawn from its row, empty and marked as loading.
    const now = store.getState().session!;
    expect(now.meta.id).toBe('b');
    expect(now.meta.title).toBe('Session b');
    expect(now.messages).toEqual([]);
    expect(now.sessionLoading).toBe(true);
    await vi.waitFor(() => expect(held.has('b')).toBe(true));
    held.get('b')!();
    await opened;
    const loaded = store.getState().session!;
    expect(loaded.meta.id).toBe('b');
    expect(loaded.sessionLoading).toBeFalsy();
    expect(loaded.messages.map((m) => m.id)).toEqual(['b1', 'b2']);
  });

  it('opens a session it holds at once, from what it holds, and keeps up to 24 of them', async () => {
    await store.actions.open('b');
    hold = true;
    const opened = store.actions.open('a');
    // a was held when b opened: its messages are there before the server answers.
    expect(store.getState().session?.messages.map((m) => m.id)).toEqual(['a1', 'a2']);
    expect(store.getState().session?.sessionLoading).toBeFalsy();
    await vi.waitFor(() => expect(held.has('a')).toBe(true));
    held.get('a')!();
    await opened;
    expect(store.RECENT_VIEW_LIMIT).toBe(24);
  });

  it('asks for whole views until the server shows it answers ?after=, then only for what is new', async () => {
    // The first view has no deltaFrom: the server does not know the query, so each later ask is the whole view.
    expect(paths.filter((p) => p.startsWith('/sessions/a')).every((p) => !p.includes('?'))).toBe(true);
    const held = store.getState().session!.messages;
    // A server that answers with a delta from 0 says it knows the query.
    const merged = store.joinView('a', { ...views.get('a')!, messages: views.get('a')!.messages, deltaFrom: 0 });
    expect(merged.short).toBeFalsy();
    expect(merged.view.deltaFrom).toBeUndefined();
    // Nothing changed: the messages it held come back as they were, objects and array.
    expect(merged.view.messages).toBe(held);

    views.set('a', view('a', [...views.get('a')!.messages, msg('a3', 'More', 'user', 2), msg('a4', 'And more', 'assistant', 2)]));
    paths.length = 0;
    await store.actions.open('a');
    const ask = paths.find((p) => p.startsWith('/sessions/a'))!;
    expect(ask).toMatch(/^\/sessions\/a\?after=a2&count=2$/);
    const after = store.getState().session!.messages;
    expect(after.map((m) => m.id)).toEqual(['a1', 'a2', 'a3', 'a4']);
    // The messages it held are the same objects, so what was built from them stays valid.
    expect(after[0]).toBe(held[0]);
    expect(after[1]).toBe(held[1]);
  });

  it('falls back to the whole view when a delta starts past what it holds, and when the server sends a whole view', async () => {
    store.joinView('a', { ...views.get('a')!, deltaFrom: 0 });
    const short = store.joinView('a', { ...views.get('a')!, messages: [msg('a9', 'Far')], deltaFrom: 7 });
    expect(short.short).toBe(true);
    // The next ask for that session is a whole view.
    paths.length = 0;
    await store.actions.open('a');
    expect(paths.find((p) => p.startsWith('/sessions/a'))).toBe('/sessions/a');
    // A whole view (no deltaFrom) replaces what it held.
    const whole = store.joinView('a', view('a', [msg('x1', 'Fresh', 'user')]));
    expect(whole.short).toBeFalsy();
    expect(whole.view.messages.map((m) => m.id)).toEqual(['x1']);
  });

  it('warms a session on hover so its click opens with no wait', async () => {
    paths.length = 0;
    store.warmSession('b');
    // One warm at a time: another while it is out is dropped.
    store.warmSession('a');
    await vi.waitFor(() => expect(paths.filter((p) => p.startsWith('/sessions/b')).length).toBe(1));
    expect(paths.some((p) => p.startsWith('/sessions/a'))).toBe(false);
    await new Promise((r) => setTimeout(r, 0));
    hold = true;
    const opened = store.actions.open('b');
    // Warmed: the messages are there before any new answer, and the open takes the warm one instead of asking again.
    expect(store.getState().session?.messages.map((m) => m.id)).toEqual(['b1', 'b2']);
    await opened;
    expect(paths.filter((p) => p.startsWith('/sessions/b')).length).toBe(1);
  });
});

describe('the timeline kept for each session', () => {
  it('starts again from what it built for a session after another one was drawn (A → B → A)', async () => {
    const { cachedTimeline } = await import('../src/components/timeline/Timeline');
    const many = (id: string, n: number) => Array.from({ length: n }, (_, i) => msg(`${id}${i}`, `Message ${i} of ${id}`, i % 2 ? 'assistant' : 'user', i));
    const a = many('a', 400);
    const b = many('b', 400);
    const input = (sessionId: string, messages: Message[]) => ({ messages, results: new Map(), running: new Map(), drafts: new Map(), live: false, embedded: false, sessionId }) as never;
    const t0 = performance.now();
    const first = cachedTimeline(input('A', a));
    const cold = performance.now() - t0;
    cachedTimeline(input('B', b));
    const t1 = performance.now();
    const again = cachedTimeline(input('A', a));
    const warm = performance.now() - t1;
    // The same history and ledgers: nothing of A was built again.
    expect(again.history).toBe(first.history);
    expect(again.books).toBe(first.books);
    expect(again.items.length).toBe(first.items.length);
    expect(warm).toBeLessThan(cold);
    console.info(`timeline of 400 messages: built ${cold.toFixed(2)} ms, A→B→A ${warm.toFixed(3)} ms`);
  });
});

describe('paths as the interface says them', () => {
  it('cleans separators, the session folder, scratch, worktrees and home, and cuts long paths in the middle', async () => {
    const { cleanPath } = await import('../src/lib/paths');
    expect(cleanPath('C:\\proj\\src\\app.ts', 'C:\\proj')).toBe('src/app.ts');
    expect(cleanPath('/project/src/app.ts', '/project')).toBe('src/app.ts');
    expect(cleanPath('/project', '/project')).toBe('.');
    expect(cleanPath('src\\lib\\a.ts', '/project')).toBe('src/lib/a.ts');
    expect(cleanPath('C:\\Users\\me\\.favilla\\projects\\demo-0a1b\\scratch\\wt\\a.ts', '/elsewhere', 'C:\\Users\\me')).toBe('scratch/wt/a.ts');
    expect(cleanPath('/repo/.worktrees/fix-17/packages/web/a.ts', '/elsewhere')).toBe('worktree:fix-17/packages/web/a.ts');
    expect(cleanPath('/home/me/notes/todo.md', '/project', '/home/me')).toBe('~/notes/todo.md');
    const long = cleanPath('/opt/tools/very/long/folder/names/that/go/on/and/on/forever/file.ts', '/project');
    expect(long.length).toBeLessThanOrEqual(56);
    expect(long).toContain('…');
    expect(long.endsWith('file.ts')).toBe(true);
    expect(long.startsWith('/opt')).toBe(true);
    // Left whole when asked to.
    expect(cleanPath('/opt/tools/very/long/folder/names/that/go/on/and/on/forever/file.ts', '/project', '', Infinity)).not.toContain('…');
  });

  it('hangs no tip on a path the line already shows whole, and the cleaned path on one it cuts short', async () => {
    const { placePath } = await import('../src/lib/paths');
    const { pathTarget } = await import('../src/components/tools/PathTarget');
    const at = placePath('/project/src/app.ts', '/project', '/home/me');
    const whole = renderToStaticMarkup(<>{pathTarget([{ path: at.full, at } as never], 0)}</>);
    expect(whole).not.toMatch(/data-tip="/);
    // Still told when a narrow window cuts it: only then.
    expect(whole).toContain('data-tip-cut="src/app.ts"');
    const deep = placePath('/project/packages/web/src/components/timeline/deep/inner/folder/Timeline.tsx', '/project', '/home/me');
    const cut = renderToStaticMarkup(<>{pathTarget([{ path: deep.full, at: deep } as never], 0)}</>);
    if (deep.dir.includes('…')) expect(cut).toMatch(/data-tip="[^"]*Timeline\.tsx"/);
    else expect(cut).not.toMatch(/data-tip="/);
    expect(cut).not.toContain('C:\\');
  });

  it('leaves no browser title tip on any element in the app', () => {
    const found: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (p.endsWith('.tsx')) {
          const text = fs.readFileSync(p, 'utf8');
          // An attribute on a lowercase (DOM) element: `<a ... title=`. A component's own `title` prop is not a tip.
          for (const m of text.matchAll(/<([a-z][\w-]*)\b[^<>]*?\stitle=/g)) found.push(`${path.relative(web, p)}: <${m[1]}`);
        }
      }
    };
    walk(path.join(web, 'src'));
    expect(found).toEqual([]);
  });
});

const executable = findBrowser();

// The jobs line over the composer and its drawer in a real browser around the real window (v36.fixture.ts).
describe.runIf(!!executable)('the jobs line over the composer', () => {
  let home: string;
  let vite: ViteDevServer;
  let browser: BrowserSession;
  let url: string;
  let n = 0;
  const js = <T,>(source: string) => browser.evaluate<T>(source);
  const send = (method: string, params: object = {}) => (browser as unknown as { send: (m: string, p: object) => Promise<unknown> }).send(method, params);
  const wait = (source: string, timeout = 4000) => vi.waitFor(async () => expect(await js(source), source).toBeTruthy(), { timeout, interval: 25 });
  const box = (selector: string) =>
    js<{ x: number; y: number; w: number; h: number; cx: number; cy: number } | null>(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height, cx: r.left + r.width / 2, cy: r.top + r.height / 2 }; })()`);
  const click = async (selector: string) => {
    await js(`document.querySelector(${JSON.stringify(selector)})?.scrollIntoView({ block: 'nearest' })`);
    const b = (await box(selector))!;
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: b.cx, y: b.cy, button: 'left', buttons: 1, clickCount: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: b.cx, y: b.cy, button: 'left', buttons: 0, clickCount: 1 });
  };
  const asked = (prefix: string) => js<{ path: string; body: unknown }[]>(`fixture.asked.filter((a) => a.path.startsWith(${JSON.stringify(prefix)}))`);
  const shots = process.env.VITEST_V36_SHOTS;
  const shoot = async (name: string, w: number, h: number) => {
    if (!shots) return;
    fs.mkdirSync(shots, { recursive: true });
    fs.writeFileSync(path.join(shots, `${name}.png`), await browser.exportPng(w, h));
  };
  /** Nothing in the dock reaches past the window's right edge, or past its own box. */
  const overflow = () =>
    js<string[]>(`(() => {
      const out = [];
      for (const el of document.querySelectorAll('.jobs, .jobs *, .tooltip')) {
        const r = el.getBoundingClientRect();
        if (r.width && (r.right > innerWidth + 0.5 || r.left < -0.5)) out.push(el.className + ' ' + Math.round(r.left) + '..' + Math.round(r.right));
      }
      for (const el of document.querySelectorAll('.jobs-bar, .jobs-open')) if (el.scrollWidth > el.clientWidth + 1) out.push(el.className + ' scrolls');
      return out;
    })()`);
  const start = async (w: number, h: number, theme: string, many: boolean) => {
    await browser.viewport(w, h, w > 600);
    await browser.open(`${url}?theme=${theme}&test=${++n}`);
    await wait('!!window.fixture && !!document.querySelector(".app")', 15_000);
    await js('fixture.open()');
    await wait('!!document.querySelector(".composer")', 8000);
    await js(`fixture.jobs(${many})`);
    await wait('!!document.querySelector(".jobs-bar")');
  };

  beforeAll(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-v36-'));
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
            res.end('<!doctype html><html lang="en"><meta name="viewport" content="width=device-width, initial-scale=1"><div id="root"></div><script type="module" src="/test/v36.fixture.ts"></script>');
          });
        },
      }],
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

  for (const [w, h] of [[1280, 800], [390, 844]] as const) {
    for (const theme of ['kiln', 'kiln-night']) {
      it(`stays one line 32 px high with one job and with several, and opens its drawer (${w}×${h}, ${theme})`, async () => {
        await start(w, h, theme, false);
        expect((await box('.jobs-bar'))!.h).toBe(32);
        const one = await js<{ name: string; last: string; count: boolean; stop: boolean; tips: number }>(`(() => ({
          name: document.querySelector('.jobs-name').textContent,
          last: document.querySelector('.jobs-last')?.textContent ?? '',
          count: !!document.querySelector('.jobs-count'),
          stop: !!document.querySelector('.jobs-stop'),
          tips: document.querySelectorAll('.jobs-bar [data-tip], .jobs-bar [title]').length,
        }))()`);
        expect(one).toMatchObject({ count: false, stop: true, tips: 0 });
        expect(one.name).toMatch(/^pnpm/);
        // The latest line shows on a wide window; a phone keeps it for the drawer.
        expect(one.last).toContain('http://127.0.0.1:5173/');
        expect(await js<string>('getComputedStyle(document.querySelector(".jobs-last")).display') === 'none').toBe(w <= 520);
        // The composer under it is joined to it: no gap between the line's lower edge and the composer's top.
        const bar = (await box('.jobs-bar'))!;
        const composer = (await box('.composer'))!;
        expect(Math.abs(composer.y - (bar.y + bar.h))).toBeLessThan(1);
        expect(Math.abs(composer.w - bar.w)).toBeLessThan(1);
        expect(await overflow()).toEqual([]);
        await shoot(`${w}-${theme}-one`, w, h);

        await js('fixture.jobs(true)');
        await wait('!!document.querySelector(".jobs-count")');
        expect((await box('.jobs-bar'))!.h).toBe(32);
        expect(await js('document.querySelector(".jobs-count").textContent')).toBe('4 jobs');
        expect(await js('!!document.querySelector(".jobs-stop")')).toBe(false);
        expect(await overflow()).toEqual([]);
        await shoot(`${w}-${theme}-many`, w, h);

        // The drawer: the two running jobs and the failure not seen yet, scrolled inside its own height, the
        // sub-agent's tagged; the finished build folded into the history behind one strip.
        await click('.jobs-open');
        await wait('!!document.querySelector(".jobs-drawer")');
        await js('Promise.all(document.querySelector(".jobs-drawer").getAnimations().map((a) => a.finished)).then(() => true)');
        const drawer = (await box('.jobs-drawer'))!;
        expect(drawer.h).toBeLessThanOrEqual(Math.min(280, h * 0.42) + 0.5);
        expect(Math.abs(drawer.y + drawer.h - (await box('.jobs-bar'))!.y)).toBeLessThan(1);
        expect(await js('document.querySelectorAll(".jobs-drawer .jobs-active .job").length')).toBe(3);
        expect(await js('document.querySelectorAll(".jobs-drawer .job").length')).toBe(3);
        expect(await js('document.querySelectorAll(".jobs-drawer .job-from").length')).toBe(1);
        // Only running rows show their latest line; the failed one shows none.
        expect(await js('document.querySelectorAll(".jobs-active .job.is-running .job-last").length')).toBe(2);
        expect(await js('document.querySelectorAll(".jobs-active .job.is-failed .job-last").length')).toBe(0);
        // Running rows have a Stop, the failed one its room, so their times end in one column.
        const rights = await js<number[]>('[...document.querySelectorAll(".jobs-active .job-toggle .job-when")].map((e) => Math.round(e.getBoundingClientRect().right))');
        expect(rights).toHaveLength(3);
        expect(new Set(rights).size).toBe(1);
        const strip = await js<{ text: string; expanded: string | null; list: boolean; h: number }>(`(() => ({
          text: document.querySelector('.jobs-history-toggle').textContent,
          expanded: document.querySelector('.jobs-history-toggle').getAttribute('aria-expanded'),
          list: !!document.querySelector('.jobs-history-list'),
          h: document.querySelector('.jobs-history-bar').getBoundingClientRect().height,
        }))()`);
        expect(strip).toEqual({ text: '1 ended', expanded: 'false', list: false, h: 30 });
        expect(await overflow()).toEqual([]);

        // A row opened reads its output, shows the command with its paths cleaned, and follows the end.
        await js('[...document.querySelectorAll(".jobs-drawer .job")].find((r) => r.dataset.copy.includes("vitest")).dataset.probe = "vitest"');
        await click('.jobs-drawer .job[data-probe=vitest] .job-toggle');
        await wait('!!document.querySelector(".job-out:not(.is-loading)")');
        expect((await asked('/sessions/a/job-output?')).length).toBeGreaterThan(0);
        const full = await js<string>('document.querySelector(".job-full-text").textContent');
        expect(full).toContain('scratch/wt/node_modules/.bin/vitest');
        expect(full).not.toContain('\\');
        expect(await js('(() => { const p = document.querySelector(".job-out"); return p.scrollHeight - p.scrollTop - p.clientHeight < 2; })()')).toBe(true);
        expect(await overflow()).toEqual([]);
        await shoot(`${w}-${theme}-drawer`, w, h);

        // Stop on a running row asks the server to stop that job.
        await click('.jobs-drawer .job[data-probe=vitest] .job-stop');
        await vi.waitFor(async () => expect((await asked('/sessions/a/stop-job')).length).toBe(1));
        expect((await asked('/sessions/a/stop-job'))[0].body).toEqual({ jobId: 'job_2', ownerSessionId: 'child' });

        // The history unfolds into one-line rows: no latest line, no Stop's room, the time at the row's right edge.
        await click('.jobs-drawer .job[data-probe=vitest] .job-toggle');
        await click('.jobs-history-toggle');
        await wait('!!document.querySelector(".jobs-history-list .job")');
        expect(await js('document.querySelector(".jobs-history-toggle").getAttribute("aria-expanded")')).toBe('true');
        const past = await js<{ n: number; copy: string; last: number; stop: number; h: number; gap: number }>(`(() => {
          const rows = document.querySelectorAll('.jobs-history-list .job');
          const row = rows[0];
          const head = row.querySelector('.job-head').getBoundingClientRect();
          const when = row.querySelector('.job-when').getBoundingClientRect();
          return { n: rows.length, copy: row.dataset.copy, last: row.querySelectorAll('.job-last').length, stop: row.querySelectorAll('.job-stop').length, h: row.querySelector('.job-toggle').getBoundingClientRect().height, gap: head.right - when.right };
        })()`);
        expect(past).toMatchObject({ n: 1, copy: 'pnpm build', last: 0, stop: 0, h: 30 });
        // Only the caret the row opens with sits after the time.
        expect(past.gap).toBeLessThanOrEqual(21);
        expect(past.gap).toBeGreaterThanOrEqual(0);
        expect(await overflow()).toEqual([]);
        await shoot(`${w}-${theme}-history`, w, h);
        // A history row opens to its command and output as any row does.
        await click('.jobs-history-list .job-toggle');
        await wait('!!document.querySelector(".jobs-history-list .job-out:not(.is-loading)")');
        expect((await asked('/sessions/a/job-output?')).some((a) => a.path.includes('jobId=job_4'))).toBe(true);
        expect(await overflow()).toEqual([]);

        // Clear ended lets every ended job go, the failure too; the running ones stay.
        await click('.jobs-history-clear');
        await wait('!document.querySelector(".jobs-history")');
        expect(await js('document.querySelectorAll(".jobs-drawer .job").length')).toBe(2);
        expect(await js('[...document.querySelectorAll(".jobs-drawer .job")].every((r) => r.matches(".is-running, .is-stopping"))')).toBe(true);
        expect(await overflow()).toEqual([]);

        // Escape closes the drawer; the line stays.
        await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
        await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
        await wait('!document.querySelector(".jobs-drawer")');
        expect((await box('.jobs-bar'))!.h).toBe(32);
      }, 40_000);
    }
  }

  it('stops a job running alone from the line', async () => {
    await start(1280, 800, 'kiln', false);
    await click('.jobs-stop');
    await vi.waitFor(async () => expect((await asked('/sessions/a/stop-job')).length).toBe(1));
    expect((await asked('/sessions/a/stop-job'))[0].body).toEqual({ jobId: 'job_1', ownerSessionId: 'a' });
  }, 30_000);

  for (const theme of ['kiln', 'kiln-night']) {
    it(`shows a tip as a paper slip after a rest, and hides it on scroll (${theme})`, async () => {
      await start(1280, 800, theme, false);
      const target = '.composer [data-tip]';
      await wait(`!!document.querySelector(${JSON.stringify(target)})`);
      const b = (await box(target))!;
      const t0 = Date.now();
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: b.cx, y: b.cy, button: 'none', buttons: 0 });
      await wait('!!document.querySelector(".tooltip[role=tooltip]") && getComputedStyle(document.querySelector(".tooltip")).visibility !== "hidden"', 3000);
      expect(Date.now() - t0).toBeGreaterThanOrEqual(450);
      const look = await js<{ bg: string; sheet: string; border: string; radius: string; lines: number; maxW: number }>(`(() => {
        const t = document.querySelector('.tooltip');
        const s = getComputedStyle(t);
        const probe = document.createElement('div');
        probe.style.background = 'var(--sheet)';
        document.body.append(probe);
        const sheet = getComputedStyle(probe).backgroundColor;
        probe.remove();
        return { bg: s.backgroundColor, sheet, border: s.borderTopWidth, radius: s.borderTopLeftRadius, lines: Math.round(t.getBoundingClientRect().height / parseFloat(s.lineHeight)), maxW: t.getBoundingClientRect().width };
      })()`);
      expect(look.bg).toBe(look.sheet);
      expect(look.border).toBe('1px');
      expect(look.radius).toBe('6px');
      expect(look.maxW).toBeLessThanOrEqual(300);
      expect(await overflow()).toEqual([]);
      await shoot(`1280-${theme}-tip`, 1280, 800);
      await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: b.cx, y: b.cy, deltaX: 0, deltaY: 40 });
      await wait('!document.querySelector(".tooltip[role=tooltip]") || getComputedStyle(document.querySelector(".tooltip")).visibility === "hidden"', 2000);
    }, 30_000);
  }
});
