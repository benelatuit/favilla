import { createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource/ibm-plex-sans/400.css';
import '@fontsource/ibm-plex-mono/400.css';
import '../src/themes/kiln.css';
import '../src/themes/lampblack.css';
import '../src/styles/base.css';
import '../src/styles/controls.css';
import '../src/styles/shell.css';
import '../src/styles/timeline.css';
import '../src/styles/composer.css';
import '../src/styles/changes.css';
import '../src/styles/settings.css';
import '../src/styles/simple.css';
import { App } from '../src/App';
import { actions, getState, setState, setUi, toast } from '../src/lib/store';
import type { Message, ModelView, ProviderView, SessionListItem, SessionView, ToolResultPart, TurnChanges } from '../src/lib/types';

// The window over two sessions. A wrote a file and shows pictures, a video and a sound in its answer; B only talked.
// ?lang= and ?theme= set the interface; the page opens on A.
const params = new URLSearchParams(location.search);
const theme = params.get('theme') ?? 'kiln';
document.documentElement.dataset.theme = theme;

/** A picture drawn here, so it loads without the server: a small sprite, hard-edged checks. */
function sprite(w: number, h: number): string {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const g = c.getContext('2d')!;
  for (let y = 0; y < h; y += 4) for (let x = 0; x < w; x += 4) {
    g.fillStyle = (x + y) % 8 ? '#c9643b' : '#2b2b30';
    g.fillRect(x, y, 4, 4);
  }
  return c.toDataURL('image/png');
}

const now = Date.now();
const row = (id: string, title: string): SessionListItem =>
  ({ id, title, cwd: '/project', created: now - 60_000, updated: now, provider: 'alpha', model: 'one', effort: 'medium', mode: 'build', live: null }) as SessionListItem;
const rows: SessionListItem[] = [row('A', 'Alpha'), row('B', 'Beta')];
const model = { ref: 'alpha/one', provider: 'alpha', id: 'one', name: 'Alpha One', family: 'one', contextWindow: 200_000, maxOutput: 8000, efforts: [], vision: true } as unknown as ModelView;
const providers = [
  { id: 'alpha', name: 'Alpha', api: 'openai', auth: 'key', local: false, serial: false, baseUrl: '', configured: true, keys: 1, enabled: true, lists: false, fetching: false, state: 'ready', models: [model] },
] as unknown as ProviderView[];

const said = (id: string, role: 'user' | 'assistant', text: string, turn: string, time: number): Message =>
  ({ id, role, ...(role === 'user' ? { origin: 'user' } : {}), time, turn, parts: [{ type: 'text', text }] }) as Message;

const wrote: ToolResultPart = {
  type: 'tool_result',
  callId: 'w1',
  name: 'write',
  content: 'Wrote out/menu.html',
  display: { kind: 'diff', files: [{ path: 'out/menu.html', op: 'add', added: 3, removed: 0, patch: '@@ -0,0 +1,3 @@\n+<h1>Menu</h1>\n+<p>One</p>\n+<p>Two</p>' }] },
};
const answer = [
  'The new menu, as pixel art:',
  '',
  `![The menu sprite, pixel-art](${sprite(64, 48)})`,
  '',
  `![Before](${sprite(96, 64)}) ![After](${sprite(96, 64)})`,
  '',
  '![The intro](out/intro.mp4)',
  '',
  '![The chime](out/chime.wav)',
  '',
  '![The shot on disk](out/shot.png)',
  '',
  'Done.',
].join('\n');

const conversation: Record<string, Message[]> = {
  A: [
    said('a1', 'user', 'Make the menu', 'ta', now - 6000),
    { id: 'a2', role: 'assistant', time: now - 5000, turn: 'ta', stop: 'tool_use', parts: [{ type: 'tool_call', id: 'w1', name: 'write', input: { path: 'out/menu.html' } }] } as unknown as Message,
    { id: 'a3', role: 'user', origin: 'tool', time: now - 4900, turn: 'ta', parts: [wrote] } as unknown as Message,
    said('a4', 'assistant', answer, 'ta', now - 4000),
  ],
  B: [said('b1', 'user', 'Beta task', 'tb', now - 5000), said('b2', 'assistant', 'Beta done.', 'tb', now - 4000)],
};
const turnsOf: Record<string, string[]> = { A: ['ta'], B: ['tb'] };

const view = (id: string): SessionView =>
  ({
    meta: { ...(rows.find((r) => r.id === id) ?? row(id, 'New')) },
    messages: conversation[id] ?? [],
    status: 'idle',
    activeStart: 0,
    todos: [],
    turns: turnsOf[id] ?? [],
    model,
    pending: { permissions: [], questions: [], plans: [] },
    usage: { contextTokens: 0, contextWindow: 200_000, compactAt: 160_000, totalInput: 0, cacheRead: 0, cacheWrite: 0, totalOutput: 0, cost: 0, requests: 0 },
    live: { draft: null, turnStarted: null, running: [], children: [], background: [] },
  }) as unknown as SessionView;

const changes = (id: string): TurnChanges[] =>
  (id === 'A' ? [{ turn: 'ta', files: [{ path: 'out/menu.html', op: 'add', added: 3, removed: 0, patch: '' }] }] : []) as unknown as TurnChanges[];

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

/** Every route the page asked for. */
const asked: { path: string; method: string }[] = [];

function info() {
  return { cwd: '/project', home: '/home/me', platform: 'linux', version: '0', config: { language: params.get('lang') ?? 'en', theme, model: 'alpha/one', proxy: '', windows: [], visions: [] }, ui: {} };
}

window.fetch = async (route, init) => {
  const path = String(route).replace(/^\/api/, '');
  const method = init?.method ?? (init?.body ? 'POST' : 'GET');
  asked.push({ path, method });
  if (path.startsWith('/bootstrap?')) {
    const want = new URL(path, location.origin).searchParams.get('session');
    return Response.json({ info: info(), providers, sessions: rows, session: want ? view(want) : null });
  }
  if (path === '/info' || path.startsWith('/settings')) return Response.json(info());
  if (path === '/providers') return Response.json(providers);
  if (path.startsWith('/sessions?')) return Response.json(rows);
  if (path === '/ui-state') return Response.json({});
  if (path.startsWith('/media?stat&')) {
    const p = new URL(path, location.origin).searchParams.get('path')!;
    return Response.json({ path: `/project/${p}`, relative: p, kind: 'image', type: 'image/png', size: 2048, modified: now, opens: true, others: 0 });
  }
  const changed = /^\/sessions\/(\w+)\/changes$/.exec(path);
  if (changed) return Response.json(changes(changed[1]));
  const opened = /^\/sessions\/(\w+)(\?|$)/.exec(path);
  if (opened) return Response.json(view(opened[1]));
  return Response.json({});
};

Object.assign(window, { fixture: { asked, actions, getState, setState, setUi, toast } });

createRoot(document.getElementById('root')!).render(h(App));
