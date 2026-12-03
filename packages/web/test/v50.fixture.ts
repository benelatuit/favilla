import { createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource/ibm-plex-sans/400.css';
import '@fontsource/ibm-plex-mono/400.css';
import '../src/themes/kiln.css';
import '../src/styles/base.css';
import '../src/styles/controls.css';
import '../src/styles/shell.css';
import '../src/styles/timeline.css';
import '../src/styles/composer.css';
import '../src/styles/changes.css';
import { App } from '../src/App';
import { actions, getState, setState, setUi } from '../src/lib/store';
import type { Message, ModelView, ProviderView, SessionListItem, SessionView, TurnChanges } from '../src/lib/types';

// The whole window over three sessions: A and B each made one turn that changed one file, C is a long conversation.
// The page starts with A open and the panel on its restore points, through the one /bootstrap request.
document.documentElement.dataset.theme = 'kiln';

const now = Date.now();
const row = (id: string, title: string): SessionListItem =>
  ({ id, title, cwd: '/project', created: now - 60_000, updated: now, provider: 'alpha', model: 'one', effort: 'medium', mode: 'build', live: null }) as SessionListItem;
const rows: SessionListItem[] = [row('A', 'Alpha'), row('B', 'Beta'), row('C', 'Long')];
const model = { ref: 'alpha/one', provider: 'alpha', id: 'one', name: 'Alpha One', family: 'one', contextWindow: 200_000, maxOutput: 8000, efforts: [], vision: true } as unknown as ModelView;
const providers = [
  { id: 'alpha', name: 'Alpha', api: 'openai', auth: 'key', local: false, serial: false, baseUrl: '', configured: true, keys: 1, enabled: true, lists: false, fetching: false, state: 'ready', models: [model] },
] as unknown as ProviderView[];

const said = (id: string, role: 'user' | 'assistant', text: string, turn: string, time: number): Message =>
  ({ id, role, ...(role === 'user' ? { origin: 'user' } : {}), time, turn, parts: [{ type: 'text', text }] }) as Message;

const conversation: Record<string, Message[]> = {
  A: [said('a1', 'user', 'Alpha task', 'ta', now - 5000), said('a2', 'assistant', 'Alpha done.', 'ta', now - 4000)],
  B: [said('b1', 'user', 'Beta task', 'tb', now - 5000), said('b2', 'assistant', 'Beta done.', 'tb', now - 4000)],
  C: Array.from({ length: 100 }, (_, i) => [said(`c${i}u`, 'user', `Question ${i}`, `tc${i}`, now - 100_000 + i * 2), said(`c${i}a`, 'assistant', `Answer ${i}`, `tc${i}`, now - 100_000 + i * 2 + 1)]).flat(),
};
const turnsOf: Record<string, string[]> = { A: ['ta'], B: ['tb'], C: [] };

const view = (id: string, over: Partial<SessionView> = {}): SessionView =>
  ({
    meta: { ...rows.find((r) => r.id === id) ?? row(id, 'New') },
    messages: conversation[id] ?? [],
    status: 'idle',
    activeStart: 0,
    todos: [],
    turns: turnsOf[id] ?? [],
    model,
    pending: { permissions: [], questions: [], plans: [] },
    usage: { contextTokens: 0, contextWindow: 200_000, compactAt: 160_000, totalInput: 0, cacheRead: 0, cacheWrite: 0, totalOutput: 0, cost: 0, requests: 0 },
    live: { draft: null, turnStarted: null, running: [], children: [], background: [] },
    ...over,
  }) as unknown as SessionView;

const changes = (id: string): TurnChanges[] =>
  [{ turn: turnsOf[id][0], files: [{ path: `${id.toLowerCase()}.txt`, op: 'modify', added: 1, removed: 0, patch: '' }] }] as unknown as TurnChanges[];

class Events {
  onmessage?: (m: { data: string }) => void;
  onopen?: () => void;
  onerror?: () => void;
  constructor() {
    setTimeout(() => this.onopen?.(), 0);
  }
  close() {}
}
Object.assign(window, { EventSource: Events });

/** Every route the page asked for, with its method and the body it sent. */
const asked: { path: string; method: string; body: Record<string, unknown> | undefined; at: number }[] = [];
/** Answers held back by route until a test lets them go. */
const held = new Map<string, { promise: Promise<void>; release: () => void }>();

window.fetch = async (route, init) => {
  const path = String(route).replace(/^\/api/, '');
  const method = init?.method ?? (init?.body ? 'POST' : 'GET');
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  asked.push({ path, method, body, at: performance.now() });
  const hold = held.get(path) ?? (method === 'POST' ? held.get(`POST ${path}`) : undefined);
  if (hold) await hold.promise;
  if (path.startsWith('/bootstrap?')) {
    const want = new URL(path, location.origin).searchParams.get('session');
    return Response.json({ info: info(), providers, sessions: rows, session: want ? view(want) : null });
  }
  if (path === '/info') return Response.json(info());
  if (path === '/providers') return Response.json(providers);
  if (path.startsWith('/sessions?')) return Response.json(rows);
  if (path === '/ui-state') return Response.json({});
  if (path === '/sessions' && method === 'POST') {
    const id = `N${rows.length}`;
    rows.unshift(row(id, ''));
    conversation[id] = [said(`${id}u`, 'user', String((body?.send as { text?: string })?.text ?? ''), `t${id}`, Date.now())];
    return Response.json({ ...view(id, { status: 'running' }), sent: !!body?.send });
  }
  const changed = /^\/sessions\/(\w+)\/changes$/.exec(path);
  if (changed) return Response.json(changes(changed[1]));
  if (/^\/sessions\/\w+\/send$/.test(path)) return Response.json({ ok: true });
  const opened = /^\/sessions\/(\w+)(\?|$)/.exec(path);
  if (opened) return Response.json(view(opened[1]));
  return Response.json({});
};

function info() {
  return { cwd: '/project', home: '/home/me', platform: 'linux', version: '0', config: { language: 'en', theme: 'kiln', model: 'alpha/one', windows: [], visions: [] }, ui: {} };
}

const fixture = {
  asked,
  actions,
  getState,
  setState,
  setUi,
  /** Hold the answer to a route (a POST as `POST /path`); the returned function lets it go. */
  hold(route: string) {
    let release = () => {};
    const promise = new Promise<void>((resolve) => (release = resolve));
    const entry = { promise, release: () => { held.delete(route); release(); } };
    held.set(route, entry);
    return entry.release;
  },
  /**
   * What the conversation drew in the frame `text` first appeared in, counted as its timeline's children: watched as
   * React commits, before the next frame draws more.
   */
  firstFrame(text: string): Promise<number> {
    return new Promise((resolve) => {
      const seen = new MutationObserver(() => {
        const timeline = document.querySelector('.main .timeline');
        if (!timeline?.textContent?.includes(text)) return;
        seen.disconnect();
        resolve(timeline.childElementCount);
      });
      seen.observe(document.body, { childList: true, subtree: true, characterData: true });
    });
  },
};
Object.assign(window, { fixture });

createRoot(document.getElementById('root')!).render(h(App));
