import { createElement as h, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource/ibm-plex-sans/400.css';
import '@fontsource/ibm-plex-sans/500.css';
import '@fontsource/ibm-plex-mono/400.css';
import '@fontsource/ibm-plex-mono/500.css';
import '../src/themes/lampblack.css';
import '../src/themes/gesso.css';
import '../src/styles/base.css';
import '../src/styles/controls.css';
import '../src/styles/shell.css';
import '../src/styles/timeline.css';
import '../src/styles/composer.css';
import '../src/styles/simple.css';
import { App } from '../src/App';
import { actions, getState, setState } from '../src/lib/store';
import type { Effort, Message, ModelView, SessionView } from '../src/lib/types';

// The whole window, as the app draws it, around one session whose model and level a test sets: the effort control is
// worked where it lives, in the composer, and saved through the same route.
const params = new URLSearchParams(location.search);
const theme = params.get('theme') ?? 'gesso';
document.documentElement.dataset.theme = theme;

const turn = (i: number, q: string, a: string): Message[] => [
  { id: `u${i}`, role: 'user', origin: 'user', time: i, turn: `t${i}`, parts: [{ type: 'text', text: q }] },
  { id: `a${i}`, role: 'assistant', time: i, turn: `t${i}`, parts: [{ type: 'text', text: a }] },
];
const history = [
  ...turn(1, 'Why does the import stall on the second file?', 'The reader keeps the first file open: the stream is never closed when the parser throws, so the second open waits on the lock.'),
  ...turn(2, 'Fix it and add a test.', 'Closed the stream in a finally block and added a test that throws inside the parser and then opens the next file.'),
];

let view: SessionView = {
  meta: { id: 'a', created: 1, updated: 2, cwd: '/project', title: 'Import stalls', provider: 'local', model: 'm', mode: 'build', effort: 'high' },
  messages: history,
  // A window opened on a session at work (?status=running) has it from the first answer.
  status: (params.get('status') ?? 'idle') as SessionView['status'],
  activeStart: 0,
  todos: [],
  turns: [],
  model: { id: 'm', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  pending: { permissions: [], questions: [], plans: [] },
  usage: { contextTokens: 18400, contextWindow: 128000, compactAt: 96000, totalInput: 0, cacheRead: 0, totalOutput: 0, requests: 0 },
  live: { draft: null, turnStarted: null, running: [], children: [] },
} as unknown as SessionView;

const model = (): ModelView => ({
  ref: 'local/m', provider: 'local', id: 'm', name: 'm', family: 'm', contextWindow: 128000, maxOutput: 8000,
  efforts: view.model.efforts ?? [], defaultEffort: 'high', vision: false,
});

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

/** Each level the control saved, in order. */
const saved: Effort[] = [];
/** Saves the page has sent and not yet applied: a model changed here while one is out would be undone by its answer,
 *  which carries the session as it was. */
let inflight = 0;
const settings = actions.settings;
actions.settings = async (patch) => {
  inflight++;
  try {
    await settings(patch);
  } finally {
    inflight--;
  }
};
let refuse = false;
let held: Promise<void> | null = null;

window.fetch = async (route, init) => {
  const path = String(route).replace(/^\/api/, '');
  if (path === '/info') return Response.json({ cwd: '/project', home: '/home', platform: 'linux', version: '0', config: { language: 'en', theme } });
  if (path === '/providers') return Response.json([{ id: 'local', name: 'Local', api: 'openai', auth: 'none', local: true, serial: false, baseUrl: '', configured: true, keys: 0, models: [model()] }]);
  if (path.startsWith('/sessions?')) return Response.json([view.meta]);
  if (path === '/sessions/a/settings' && init?.method !== 'GET') {
    const body = JSON.parse(String(init?.body)) as { effort?: Effort };
    if (held) await held;
    if (refuse) return Response.json({ error: 'Refused by the fixture' }, { status: 503 });
    if (body.effort) {
      saved.push(body.effort);
      view = { ...view, meta: { ...view.meta, effort: body.effort } };
    }
    return Response.json(view);
  }
  if (path === '/sessions/a') return Response.json(view);
  if (path.endsWith('/context')) return Response.json(null);
  return Response.json([]);
};

const fixture = {
  saved,
  getState,
  open: () => actions.open('a'),
  settled: () => inflight === 0,
  /** The session's model offers these levels, and the saved level is this one. */
  model(efforts: Effort[], effort?: Effort) {
    view = { ...view, model: { ...view.model, efforts }, meta: { ...view.meta, effort } };
    setState({ session: view, providers: getState().providers.map((p) => ({ ...p, models: [model()] })) });
  },
  status(status: SessionView['status']) {
    view = { ...view, status };
    setState({ session: view });
  },
  refuse(on: boolean) {
    refuse = on;
  },
  /** Saves wait until the returned function is called. */
  hold() {
    let release = () => {};
    held = new Promise<void>((resolve) => (release = resolve)).then(() => {
      held = null;
    });
    return release;
  },
};
Object.assign(window, { fixture });

createRoot(document.getElementById('root')!).render(h(StrictMode, null, h(App)));
