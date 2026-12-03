import { createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource/ibm-plex-sans/400.css';
import '@fontsource/ibm-plex-sans/500.css';
import '@fontsource/ibm-plex-mono/400.css';
import '../src/themes/kiln.css';
import '../src/themes/gesso.css';
import '../src/styles/base.css';
import '../src/styles/controls.css';
import '../src/styles/shell.css';
import '../src/styles/timeline.css';
import '../src/styles/composer.css';
import '../src/styles/simple.css';
import { App } from '../src/App';
import { ATTACHED } from '../src/lib/messages';
import { actions, getState, setState, setUi } from '../src/lib/store';
import type { Message, ModelView, ProviderView, SessionListItem, SessionView } from '../src/lib/types';

// The whole window over one session at work: two messages wait for the agent (the second carries an element pointed
// at), and one the agent read mid-turn stands in the conversation. ?theme= and ?lang= as in v38.
const params = new URLSearchParams(location.search);
const theme = params.get('theme') ?? 'kiln';
document.documentElement.dataset.theme = theme;

const now = Date.now();
const rows: SessionListItem[] = [{ id: 's1', created: now - 60_000, updated: now, cwd: '/project', title: 'Chart colours', live: null } as SessionListItem];
const model: ModelView = { ref: 'alpha/one', provider: 'alpha', id: 'one', name: 'Alpha One', family: 'one', contextWindow: 200_000, maxOutput: 8000, efforts: [], vision: true } as unknown as ModelView;
const providers: ProviderView[] = [
  { id: 'alpha', name: 'Alpha', api: 'openai', auth: 'key', local: false, serial: false, baseUrl: '', configured: true, keys: 1, enabled: true, lists: false, fetching: false, state: 'ready', models: [model] } as unknown as ProviderView,
];

const POINTED_BLOCK = '<element selector="button.save" tag="button">Save</element>';
const NOTE = 'User message sent mid-turn (answer quick questions and continue; follow plan changes):\n';
const messages: Message[] = [
  { id: 'u1', role: 'user', origin: 'user', time: 1, turn: 't1', parts: [{ type: 'text', text: 'Fix the chart colours.' }] },
  { id: 'a1', role: 'assistant', time: 2, turn: 't1', stop: 'tool_use', parts: [{ type: 'tool_call', id: 'c1', name: 'read', input: { path: 'chart.ts' } }] },
  {
    id: 'r1',
    role: 'user',
    origin: 'tool',
    time: 3,
    turn: 't1',
    parts: [
      { type: 'tool_result', callId: 'c1', name: 'read', content: 'export {}' },
      { type: 'text', synthetic: true, text: `${NOTE}Use the brand blue`, said: 'Use the brand blue', queueId: 'q0' },
    ],
  },
] as Message[];

let queued = [
  { id: 'q1', text: 'Also check the legend', images: 0, at: now - 2000 },
  { id: 'q2', text: `Make this one bigger${ATTACHED}${POINTED_BLOCK}`, images: 0, at: now - 1000 },
];

const view = (): SessionView =>
  ({
    meta: { ...rows[0], provider: 'alpha', model: 'one', mode: 'build' },
    messages,
    status: 'running',
    activeStart: 0,
    todos: [],
    turns: [],
    queued,
    model: { id: 'one', efforts: [], vision: true },
    pending: { permissions: [], questions: [], plans: [] },
    usage: { contextTokens: 1200, contextWindow: 128000, compactAt: 96000, totalInput: 0, cacheRead: 0, totalOutput: 0, requests: 0 },
    live: { draft: null, turnStarted: now - 5000, running: [], children: [] },
  }) as unknown as SessionView;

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
const asked: { path: string; method: string; body: Record<string, unknown> | undefined }[] = [];
/** Whether the server still has the waiting message: a steer, an edit or a take-back of one already read is refused. */
let read = new Set<string>();

window.fetch = async (route, init) => {
  const path = String(route).replace(/^\/api/, '');
  const method = init?.method ?? (init?.body ? 'POST' : 'GET');
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  asked.push({ path, method, body });
  if (path === '/info') return Response.json({ cwd: '/project', home: '/home/me', platform: 'linux', version: '0', config: { language: params.get('lang') ?? 'en', theme, model: 'alpha/one', windows: [], visions: [] }, ui: {} });
  if (path === '/providers') return Response.json(providers);
  if (path.startsWith('/sessions?')) return Response.json(rows);
  if (path === '/ui-state') return Response.json({});
  const qid = typeof body?.id === 'string' ? body.id : '';
  if (path === '/sessions/s1/steer') return Response.json({ ok: !read.has(qid) });
  if (path === '/sessions/s1/edit-queued') {
    if (read.has(qid)) return Response.json({ ok: false });
    queued = queued.map((x) => (x.id === qid ? { ...x, text: String(body!.text) } : x));
    return Response.json({ ok: true });
  }
  if (path === '/sessions/s1/unqueue') {
    const q = queued.find((x) => x.id === qid);
    if (!q || read.has(qid)) return Response.json({ ok: false });
    queued = queued.filter((x) => x.id !== qid);
    return Response.json({ ok: true, text: q.text, images: [] });
  }
  if (path === '/sessions/s1/send') return Response.json({ ok: true });
  if (/^\/sessions\/s1(\?|$)/.test(path)) return Response.json(view());
  return Response.json({});
};

const fixture = {
  asked,
  actions,
  getState,
  setState,
  setUi,
  /** The agent reads a waiting message: the server refuses what is asked of it from now on. */
  read(id: string) {
    read = new Set([...read, id]);
  },
};
Object.assign(window, { fixture });

createRoot(document.getElementById('root')!).render(h(App));
