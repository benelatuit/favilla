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
import { ApiError, type ServerEvent } from '../src/lib/api';
import type { Message, SessionListItem, SessionView } from '../src/lib/types';

const mock = vi.hoisted(() => ({
  event: (_: unknown) => {},
  api: vi.fn(),
}));
vi.mock('../src/lib/api', async (original) => ({
  ...(await original<typeof import('../src/lib/api')>()),
  api: mock.api,
  connectEvents: (event: (e: unknown) => void) => {
    mock.event = event;
    return () => {};
  },
}));
vi.mock('../src/lib/notify', () => ({ notifyAway: () => {} }));

const said = (id: string, text: string, role: 'user' | 'assistant' = 'assistant', time = 1): Message =>
  ({ id, role, ...(role === 'user' ? { origin: 'user' } : {}), time, turn: `t-${id}`, parts: [{ type: 'text', text }] }) as Message;

const view = (id: string, messages: Message[] = [said(`${id}1`, `Hello from ${id}`, 'user'), said(`${id}2`, `Answer in ${id}`)], over: Partial<SessionView> = {}) =>
  ({
    meta: { id, cwd: '/project', title: `Session ${id}`, created: 1, updated: 2, provider: 'p', model: 'm', effort: 'medium', mode: 'build' },
    messages, status: 'idle', activeStart: 0, turns: [], todos: [], model: { ref: 'p/m', provider: 'p', id: 'm' },
    pending: { permissions: [], questions: [], plans: [] },
    live: { draft: null, turnStarted: null, running: [], children: [], background: [] },
    ...over,
  }) as unknown as SessionView;

const INFO = { cwd: '/project', home: '/home/me', config: {}, ui: {} };
const deferred = <T,>() => Promise.withResolvers<T>();

let store: typeof import('../src/lib/store');
let local: Map<string, string>;
const paths: string[] = [];
const views = new Map<string, SessionView>();
let rows: SessionListItem[];
/** Answers held back by route; a route without one answers at once. */
const held = new Map<string, Promise<unknown>>();
/** What /bootstrap answers: a server that has it, or the empty answer of a mock that does not (legacy). */
let bootstrapAnswer: () => unknown;

const hold = <T,>(route: string) => {
  const d = deferred<T>();
  held.set(route, d.promise);
  return d;
};
const viewsAsked = () => paths.filter((p) => p.startsWith('/sessions/'));
const asked = (prefix: string) => paths.filter((p) => p === prefix || p.startsWith(`${prefix}?`));

beforeEach(async () => {
  vi.resetModules();
  mock.api.mockReset();
  paths.length = 0;
  held.clear();
  views.clear();
  for (const id of ['s1', 's2', 's3', 's4']) views.set(id, view(id));
  rows = [...views.values()].map((v) => ({ ...v.meta, live: null }) as SessionListItem);
  local = new Map();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => local.get(key) ?? null,
    setItem: (key: string, value: string) => local.set(key, value),
    removeItem: (key: string) => local.delete(key),
  });
  vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) });
  bootstrapAnswer = () => ({});
  mock.api.mockImplementation(async (p: string, init?: { body?: unknown }) => {
    // The window saving its own layout, on timers of its own, is no part of what these tests count.
    if (p !== '/ui-state') paths.push(p);
    const wait = held.get(p);
    if (wait) await wait;
    if (p.startsWith('/bootstrap?')) return bootstrapAnswer();
    if (p === '/info') return INFO;
    if (p === '/providers') return [];
    if (p.startsWith('/sessions?')) return rows;
    if (p === '/sessions' && init?.body) return view('n1', [], { status: 'running' });
    if (p.endsWith('/send')) return { ok: true };
    const v = views.get(p.split('?')[0].split('/').at(-1)!);
    return v ?? {};
  });
  store = await import('../src/lib/store');
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const tick = () => new Promise((r) => setTimeout(r, 0));

describe('the start in one request', () => {
  it('takes the settings, providers, sessions and the reopened session from /bootstrap alone', async () => {
    local.set('favilla.session', JSON.stringify('s2'));
    bootstrapAnswer = () => ({ info: INFO, providers: [], sessions: rows, session: views.get('s2') });
    await store.actions.boot();
    const s = store.getState();
    expect(s.info?.cwd).toBe('/project');
    expect(s.sessions.map((r) => r.id)).toEqual(['s1', 's2', 's3', 's4']);
    expect(s.activeId).toBe('s2');
    expect(s.session?.messages.map((m) => m.id)).toEqual(['s21', 's22']);
    expect(s.reopening).toBe(false);
    // One request for all of it: nothing asked again for the settings, the list or the session's view.
    expect(paths.filter((p) => p !== '/update')).toEqual(['/bootstrap?limit=800&session=s2']);
  });

  it('asks for the view again when an event for the session came while the answer was on its way', async () => {
    local.set('favilla.session', JSON.stringify('s2'));
    bootstrapAnswer = () => ({ info: INFO, providers: [], sessions: rows, session: views.get('s2') });
    const answer = hold('/bootstrap?limit=800&session=s2');
    const booted = store.actions.boot();
    await tick();
    mock.event({ type: 'status', sessionId: 's2', status: 'running' } as ServerEvent);
    answer.resolve(undefined);
    await booted;
    expect(store.getState().activeId).toBe('s2');
    expect(asked('/sessions/s2')).toHaveLength(1);
    // The list may be behind the event too.
    expect(asked('/sessions')).toHaveLength(1);
  });

  it('falls back to /info, /providers and /sessions when /bootstrap answers what an older server or a mock does', async () => {
    local.set('favilla.session', JSON.stringify('s1'));
    await store.actions.boot();
    expect(store.getState().activeId).toBe('s1');
    expect(store.getState().sessions).toHaveLength(4);
    expect(paths[0]).toBe('/bootstrap?limit=800&session=s1');
    expect(asked('/info')).toHaveLength(1);
    expect(asked('/providers')).toHaveLength(1);
    expect(asked('/sessions')).toHaveLength(1);
    expect(asked('/sessions/s1')).toHaveLength(1);
  });

  it('opens the session the server kept when this window kept none, and none when it was cleared here', async () => {
    bootstrapAnswer = () => ({ info: { ...INFO, ui: { session: 's3' } }, providers: [], sessions: rows, session: null });
    await store.actions.boot();
    expect(paths[0]).toBe('/bootstrap?limit=800');
    expect(store.getState().activeId).toBe('s3');
    expect(asked('/sessions/s3')).toHaveLength(1);

    local.set('favilla.session', JSON.stringify(''));
    store.setState({ activeId: null, session: null });
    await store.actions.boot();
    expect(store.getState().activeId).toBeNull();
  });
});

describe('views fetched ahead of a click', () => {
  beforeEach(async () => {
    await store.actions.boot();
    paths.length = 0;
  });

  it('fetches a row rested on while another is on its way next, instead of dropping it', async () => {
    const first = hold<void>('/sessions/s1');
    store.warmSession('s1');
    store.warmSession('s2');
    expect(viewsAsked()).toEqual(['/sessions/s1']);
    first.resolve();
    await vi.waitFor(() => expect(viewsAsked()).toEqual(['/sessions/s1', '/sessions/s2']));
    await tick();
    // Both are in hand: opening either asks nothing more.
    await store.actions.open('s2');
    await store.actions.open('s1');
    expect(viewsAsked()).toEqual(['/sessions/s1', '/sessions/s2']);
  });

  it('fetches a pressed row at once, even while another is on its way', async () => {
    hold('/sessions/s1');
    store.warmSession('s1');
    store.warmSession('s3', true);
    expect(paths).toEqual(['/sessions/s1', '/sessions/s3']);
  });

  it('warms a row on press at once, and on rest or focus after a moment', async () => {
    vi.useFakeTimers();
    try {
      const { warmOn, WARM_DWELL_MS } = await import('../src/lib/warm');
      expect(WARM_DWELL_MS).toBe(45);
      warmOn('s4').onPointerDown({ button: 0 });
      expect(paths).toEqual(['/sessions/s4']);
      const row = warmOn('s3');
      row.onFocus();
      row.onBlur();
      await vi.advanceTimersByTimeAsync(100);
      expect(paths).toEqual(['/sessions/s4']);
      row.onPointerEnter({ pointerType: 'mouse' });
      await vi.advanceTimersByTimeAsync(44);
      expect(paths).toEqual(['/sessions/s4']);
      await vi.advanceTimersByTimeAsync(1);
      expect(paths).toEqual(['/sessions/s4', '/sessions/s3']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('builds a warmed session’s timeline and its last answers’ markdown ahead', async () => {
    const messages = Array.from({ length: 30 }, (_, i) => said(`w${i}`, i % 2 ? `**Answer** ${i}` : `Question ${i}`, i % 2 ? 'assistant' : 'user', i));
    const made = await store.warmRender('w', view('w', messages), new Map());
    expect(made).toBe(15);
    const { cachedTimeline } = await import('../src/lib/timeline');
    const { cachedTimeline: drawn } = await import('../src/components/timeline/Timeline');
    // The conversation draws from the same cache.
    expect(drawn).toBe(cachedTimeline);
  });
});

describe('a message shown the moment it is sent', () => {
  beforeEach(async () => {
    await store.actions.boot();
    await store.actions.open('s1');
    paths.length = 0;
  });

  it('draws the message and the turn at work in the same frame as the call, and the server’s message takes its place', async () => {
    const send = hold<void>('/sessions/s1/send');
    const sent = store.actions.send('Hello instant');
    // No await between the call and these: the same frame.
    expect(store.preparingOf(store.getState().session)?.text).toBe('Hello instant');
    expect(store.getState().session?.status).toBe('running');
    expect(store.getState().turnStarted).not.toBeNull();
    expect(store.getState().sessions.find((r) => r.id === 's1')?.live).toBe('running');
    send.resolve();
    await sent;
    expect(paths).toEqual(['/sessions/s1/send']);

    mock.event({ type: 'status', sessionId: 's1', status: 'running' } as ServerEvent);
    mock.event({ type: 'message.added', sessionId: 's1', message: said('u-new', 'Hello instant', 'user', 9) } as ServerEvent);
    const s = store.getState();
    expect(store.preparingOf(s.session)).toBeNull();
    expect(s.session?.messages.filter((m) => m.role === 'user' && m.parts.some((p) => p.type === 'text' && p.text === 'Hello instant'))).toHaveLength(1);
  });

  it('puts the session back as it was and the message in the composer when the send fails', async () => {
    const send = hold<void>('/sessions/s1/send');
    const sent = store.actions.send('Keep me', [{ mediaType: 'image/png', data: 'aW1n', name: 'a.png' }]);
    const shown = store.preparingOf(store.getState().session);
    expect(shown?.attachments?.[0].preview).toBe('data:image/png;base64,aW1n');
    send.reject(new ApiError(500, 'Server error'));
    await expect(sent).rejects.toThrow('Server error');
    const s = store.getState();
    expect(store.preparingOf(s.session)).toBeNull();
    expect(s.session?.status).toBe('idle');
    expect(s.turnStarted).toBeNull();
    expect(s.sessions.find((r) => r.id === 's1')?.live).toBeNull();
    expect(s.returned?.items).toEqual([{ text: 'Keep me', images: [{ mediaType: 'image/png', data: 'aW1n', name: 'a.png' }] }]);
  });

  it('leaves the message to the composer that sent it, so it comes back once', async () => {
    const send = hold<void>('/sessions/s1/send');
    const restore = vi.fn();
    const sent = store.actions.send('Mine', [], restore);
    expect(store.preparingOf(store.getState().session)?.text).toBe('Mine');
    send.reject(new ApiError(500, 'Server error'));
    await expect(sent).rejects.toThrow('Server error');
    // The composer's own draft takes it back when the send throws (submitComposerDraft): not a second copy here.
    expect(restore).not.toHaveBeenCalled();
    expect(store.getState().returned).toBeNull();
    expect(store.preparingOf(store.getState().session)).toBeNull();
  });

  it('queues a message sent while the session works, drawing nothing of its own', async () => {
    mock.event({ type: 'status', sessionId: 's1', status: 'running' } as ServerEvent);
    const session = store.getState().session;
    await store.actions.send('Later');
    expect(store.getState().session).toBe(session);
    expect(store.preparingOf(store.getState().session)).toBeNull();
  });
});

describe('the first message of a new session', () => {
  beforeEach(async () => {
    await store.actions.boot();
    store.actions.newSession();
    paths.length = 0;
  });

  it('moves to the session the server made, with the message still drawn until it is in the conversation', async () => {
    const answer = deferred<SessionView & { sent: boolean }>();
    hold('/sessions?limit=800');
    mock.api.mockImplementation(async (p: string, init?: { body?: Record<string, unknown> }) => {
      paths.push(p);
      if (p === '/sessions' && init?.body) {
        expect(init.body.send).toEqual({ text: 'Start fast', images: [] });
        return answer.promise;
      }
      if (p.startsWith('/sessions?')) return new Promise(() => {});
      return {};
    });
    const sent = store.actions.send('Start fast');
    // The conversation stands at once, with the message in it and the turn at work, before the session exists.
    const standing = store.getState();
    expect(standing.session).not.toBeNull();
    expect(standing.activeId).toBeNull();
    expect(standing.session?.meta.id).toBe('');
    expect(standing.session?.meta.cwd).toBe('/project');
    expect(standing.session?.status).toBe('running');
    expect(store.preparingOf(standing.session)?.text).toBe('Start fast');
    answer.resolve({ ...view('n1', [], { status: 'running' }), sent: true });
    await sent;
    const s = store.getState();
    expect(s.activeId).toBe('n1');
    expect(s.session?.meta.id).toBe('n1');
    expect(s.sessions[0].id).toBe('n1');
    expect(store.preparingOf(s.session)?.text).toBe('Start fast');
    expect(local.get('favilla.session')).toBe(JSON.stringify('n1'));
    // One request made the session and sent the message; the list goes on in the background.
    expect(paths.filter((p) => p === '/sessions')).toHaveLength(1);
    expect(paths.some((p) => p.endsWith('/send'))).toBe(false);

    mock.event({ type: 'message.added', sessionId: 'n1', message: said('n1u', 'Start fast', 'user', 5) } as ServerEvent);
    expect(store.preparingOf(store.getState().session)).toBeNull();
    expect(store.getState().session?.messages.map((m) => m.id)).toEqual(['n1u']);
  });

  it('sends after making the session when the server made it without sending', async () => {
    const sent = store.actions.send('Old server');
    await sent;
    expect(paths.filter((p) => p === '/sessions')).toHaveLength(1);
    expect(paths).toContain('/sessions/n1/send');
    const send = mock.api.mock.calls.find(([p]) => p === '/sessions/n1/send');
    expect(send?.[1].body).toEqual({ text: 'Old server', images: [] });
    expect(store.getState().activeId).toBe('n1');
  });

  it('brings the start page and the message back when the session cannot be made', async () => {
    mock.api.mockImplementation(async (p: string) => {
      paths.push(p);
      if (p === '/sessions') throw new ApiError(500, 'No room');
      return {};
    });
    await expect(store.actions.send('Try me')).rejects.toThrow('No room');
    const s = store.getState();
    expect(s.session).toBeNull();
    expect(s.activeId).toBeNull();
    expect(s.turnStarted).toBeNull();
    expect(s.returned?.items).toEqual([{ text: 'Try me', images: [] }]);
  });
});

// ── in the window ──────────────────────────────────────────────────────────

const executable = findBrowser();
const web = fileURLToPath(new URL('../', import.meta.url));

describe.runIf(!!executable)('the window', () => {
  let home: string;
  let vite: ViteDevServer;
  let browser: BrowserSession;
  let url: string;
  let n = 0;
  const js = <T,>(source: string) => browser.evaluate<T>(source);
  const send = (method: string, params: object = {}) => (browser as unknown as { send: (m: string, p: object) => Promise<unknown> }).send(method, params);
  const wait = (source: string, timeout = 4000) => vi.waitFor(async () => expect(await js(source), source).toBeTruthy(), { timeout, interval: 20 });
  const frames = () => js('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  const askedIn = (route: string) => js<number>(`fixture.asked.filter((a) => a.path === ${JSON.stringify(route)}).length`);
  const panel = (text: string) => `!!document.querySelector(".workpanel")?.textContent.includes(${JSON.stringify(text)})`;

  const start = async () => {
    await browser.viewport(1440, 900, true);
    await browser.open(`${url}?test=${++n}`);
    await wait('!!window.fixture && !!document.querySelector(".app") && fixture.getState().activeId === "A"', 15_000);
  };

  beforeAll(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-v50-'));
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
              res.end(
                `<!doctype html><html lang="en"><meta name="viewport" content="width=device-width, initial-scale=1"><div id="root"></div><script>localStorage.clear(); localStorage.setItem("favilla.session", '"A"'); localStorage.setItem("favilla.layout", '{"sidebar":true,"panel":true}')</script><script type="module" src="/test/v50.fixture.ts"></script>`,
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

  it('starts in one request, and the panel shows each session’s restore points, never the last one’s, kept for going back', async () => {
    await start();
    expect(await js('fixture.asked.filter((a) => a.path === "/info" || a.path === "/providers").length')).toBe(0);
    expect(await askedIn('/bootstrap?limit=800&session=A')).toBe(1);
    await wait(panel('Alpha task'));
    expect(await askedIn('/sessions/A/changes')).toBe(1);
    // The panel's request waits for the session's own view to go first.
    const order = await js<string[]>('fixture.asked.map((a) => a.path).filter((p) => p.startsWith("/bootstrap") || p === "/sessions/A/changes")');
    expect(order).toEqual(['/bootstrap?limit=800&session=A', '/sessions/A/changes']);

    // Another session: A's points go in the same frame, before B's come.
    await js('window.releaseB = fixture.hold("/sessions/B/changes"); fixture.actions.open("B")');
    await frames();
    expect(await js(panel('Alpha task'))).toBe(false);
    await wait('fixture.asked.some((a) => a.path === "/sessions/B/changes")');
    expect(await js(panel('Beta task'))).toBe(false);
    await js('window.releaseB()');
    await wait(panel('Beta task'));

    // Back to A: its points at once, from what was kept, with nothing asked again.
    await js('fixture.actions.open("A")');
    await frames();
    expect(await js(panel('Alpha task'))).toBe(true);
    await new Promise((r) => setTimeout(r, 250));
    expect(await askedIn('/sessions/A/changes')).toBe(1);
    expect(await askedIn('/sessions/B/changes')).toBe(1);
  });

  it('draws the end of a long conversation first, and the rest of its end in the next frame', async () => {
    await start();
    const first = js<number>('fixture.firstFrame("Answer 99")');
    await js('fixture.actions.open("C")');
    expect(await first).toBeLessThan(30);
    await wait('document.querySelector(".main .timeline").childElementCount > 50');
    await wait('document.querySelector(".main .timeline").textContent.includes("Question 75")');
    // Still at the end.
    expect(await js('(() => { const b = document.querySelector(".main .scroll"); return b.scrollHeight - b.scrollTop - b.clientHeight < 4; })()')).toBe(true);
  });

  it('shows the first message of a new session at once and asks nothing about a session that has no id yet', async () => {
    await start();
    await js('fixture.actions.newSession()');
    await wait('!!document.querySelector(".welcome, .simple-home")');
    await js('window.releaseNew = fixture.hold("POST /sessions"); void fixture.actions.send("Start fast").catch(() => {})');
    await frames();
    expect(await js('document.querySelector(".turn-user.is-preparing")?.textContent.includes("Start fast")')).toBe(true);
    expect(await js('fixture.getState().activeId')).toBe(null);
    await new Promise((r) => setTimeout(r, 200));
    expect(await js('fixture.asked.filter((a) => /^\\/sessions\\/(\\?|\\/|$)/.test(a.path)).length')).toBe(0);
    await js('window.releaseNew()');
    await wait('fixture.getState().activeId === "N3"');
    expect(await js('fixture.asked.filter((a) => a.path === "/sessions" && a.method === "POST").map((a) => a.body.send)')).toEqual([{ text: 'Start fast', images: [] }]);
    expect(await js('fixture.asked.some((a) => a.path === "/sessions/N3/send")')).toBe(false);
    await wait('document.querySelector(".main .timeline")?.textContent.includes("Start fast")');
  });
});
