import { createElement as h, Profiler, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource/ibm-plex-sans/400.css';
import '@fontsource/ibm-plex-sans/500.css';
import '@fontsource/ibm-plex-mono/400.css';
import '../src/themes/kiln.css';
import '../src/styles/base.css';
import '../src/styles/controls.css';
import '../src/styles/shell.css';
import '../src/styles/sidebar-groups.css';
import '../src/styles/changes.css';
import '../src/styles/timeline.css';
import '../src/styles/composer.css';
import '../src/styles/jobs.css';
import '../src/styles/simple.css';
import { App } from '../src/App';
import { actions, getState, setState, setUi } from '../src/lib/store';
import { beginSelection, getSelection, toggleSelected } from '../src/lib/useSweepSelect';
import type { ModelView, ProviderView, SessionListItem, SessionView } from '../src/lib/types';

// The whole window, as the main stylesheet has it (settings.css comes with the settings' own code), over two folders
// and a third one the disk no longer has: the selection line's Delete and Unpin, the notes list in the settings, the
// model picker's stars, and the sidebar's search. ?theme= and ?lang= as in v37; ?many=1 makes 20 folders of 20
// sessions, for timing what one session's change costs the sidebar.
const params = new URLSearchParams(location.search);
const theme = params.get('theme') ?? 'kiln';
document.documentElement.dataset.theme = theme;
const many = params.get('many') === '1';

const now = Date.now();
const pad = (i: number) => String(i).padStart(2, '0');
const session = (id: string, cwd: string, title: string, i: number): SessionListItem =>
  ({ id, created: now - i * 3_600_000, updated: now - i * 600_000, cwd, title, live: null }) as SessionListItem;
let rows: SessionListItem[] = many
  ? Array.from({ length: 400 }, (_, k) => session(`m${k}`, `/work/f${pad(k % 20)}`, `Task ${k} in folder ${k % 20}`, k + 1))
  : [
      ...Array.from({ length: 8 }, (_, k) => session(`s${pad(k + 1)}`, '/project', `Session ${pad(k + 1)} about the parser`, k + 1)),
      session('b1', '/work/beta', 'Notes on caching', 9),
      session('b2', '/work/beta', 'Release checklist', 10),
    ];

const model = (provider: string, id: string, name: string): ModelView =>
  ({ ref: `${provider}/${id}`, provider, id, name, family: id, contextWindow: 200_000, maxOutput: 8000, efforts: ['low', 'high'], defaultEffort: 'high', vision: false }) as ModelView;
const provider = (id: string, name: string, models: ModelView[]): ProviderView =>
  ({ id, name, api: 'openai', auth: 'key', local: false, serial: false, baseUrl: '', configured: true, keys: 1, enabled: true, lists: false, fetching: false, state: 'ready', models }) as ProviderView;
const providers = [
  provider('alpha', 'Alpha', [model('alpha', 'one', 'Alpha One'), model('alpha', 'two', 'Alpha Two')]),
  provider('beta', 'Beta', [model('beta', 'large', 'Beta Large'), model('beta', 'small', 'Beta Small')]),
];

const view = (id: string): SessionView =>
  ({
    meta: { ...rows.find((r) => r.id === id)!, provider: 'alpha', model: 'one', mode: 'build', effort: 'high' },
    messages: [{ id: `${id}-u`, role: 'user', origin: 'user', time: 1, turn: 't1', parts: [{ type: 'text', text: 'Hello' }] }],
    status: 'idle',
    activeStart: 0,
    todos: [],
    turns: [],
    model: { id: 'one', efforts: ['low', 'high'] },
    pending: { permissions: [], questions: [], plans: [] },
    usage: { contextTokens: 100, contextWindow: 128000, compactAt: 96000, totalInput: 0, cacheRead: 0, totalOutput: 0, requests: 0 },
    live: { draft: null, turnStarted: null, running: [], children: [] },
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

/** The notes files the rules page shows: the project's are notes alone (one twice), the user's have a paragraph. */
const rules = {
  memory: '- Run the tests with pnpm test\n- The parser lives in src/parse\n- run the tests  with pnpm test\n',
  globalMemory: '# About me\n\nI like short answers.\n- Sign off as R.\n',
};
let ruleVersion = 1;
const ruleFile = (which: keyof typeof rules) => ({ path: `/home/me/.favilla/${which}.md`, content: rules[which], exists: true, basis: { version: ruleVersion } });
const rulesView = () => ({
  global: { path: '/home/me/.favilla/AGENTS.md', content: '', exists: false },
  project: { path: '/project/AGENTS.md', content: '', exists: false },
  memory: ruleFile('memory'),
  globalMemory: ruleFile('globalMemory'),
  others: [],
  limit: 40000,
});

/** Every route the page asked for, in order, with its method and the body it sent. */
const asked: { path: string; method: string; body: unknown; at: number }[] = [];
/** What the server-side search finds, by words: the ids and their lines. */
const bodies: Record<string, { ids: string[]; snippets: Record<string, string> }> = {
  zebra: { ids: ['s03'], snippets: { s03: 'the zebra crossing in the tokenizer test' } },
};
const confirms: string[] = [];
window.confirm = (m?: string) => {
  confirms.push(String(m));
  return false;
};
window.alert = (m?: string) => {
  confirms.push(String(m));
};

window.fetch = async (route, init) => {
  const path = String(route).replace(/^\/api/, '');
  const method = init?.method ?? (init?.body ? 'POST' : 'GET');
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  asked.push({ path, method, body, at: performance.now() });
  if (path === '/info') return Response.json({ cwd: '/project', home: '/home/me', platform: 'linux', version: '0', config: { language: params.get('lang') ?? 'en', theme, model: 'alpha/one', windows: [], visions: [] }, ui: {} });
  if (path === '/providers') return Response.json(providers);
  if (path.startsWith('/sessions?')) return Response.json(rows);
  if (path.startsWith('/sessions/search?')) {
    const q = new URL(path, 'http://x').searchParams.get('q') ?? '';
    return Response.json(bodies[q] ?? { ids: [], snippets: {} });
  }
  if (path === '/sessions/batch-delete') {
    const gone = new Set(body.ids as string[]);
    rows = rows.filter((r) => !gone.has(r.id));
    return Response.json({ deleted: [...gone] });
  }
  if (path === '/folders/check') {
    const paths = body.paths as string[];
    return Response.json({ existing: paths.filter((p) => p !== '/gone'), missing: paths.filter((p) => p === '/gone') });
  }
  if (path === '/ui-state') return Response.json({});
  if (path.startsWith('/rules')) {
    if (method === 'PUT') {
      rules[body.which as keyof typeof rules] = body.content;
      ruleVersion++;
    }
    return Response.json(rulesView());
  }
  const m = /^\/sessions\/([a-z0-9]+)(\?|$)/.exec(path);
  if (m && rows.some((r) => r.id === m[1])) return Response.json(view(m[1]));
  return Response.json({});
};

/** How long React took to draw each commit, and how many there were. */
const commits: number[] = [];

const fixture = {
  asked,
  confirms,
  commits,
  rules,
  getState,
  getSelection,
  beginSelection,
  toggleSelected,
  actions,
  setUi,
  setState,
  /** One session's last change moved to now, as an event from its turn would. */
  touch(id: string) {
    setState((s) => ({ sessions: s.sessions.map((x) => (x.id === id ? { ...x, updated: Date.now() } : x)) }));
  },
  /** Every session a new object, as a list read again from the server is. */
  renew() {
    setState((s) => ({ sessions: s.sessions.map((x) => ({ ...x })) }));
  },
};
Object.assign(window, { fixture });

createRoot(document.getElementById('root')!).render(h(StrictMode, null, h(Profiler, { id: 'app', onRender: (_id, _phase, actual) => void commits.push(actual) }, h(App))));
