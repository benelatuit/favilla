import { createElement as h, StrictMode } from 'react';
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
import { getSelection } from '../src/lib/useSweepSelect';
import type { SessionListItem, SessionView } from '../src/lib/types';

// The whole window over one folder of sixteen sessions, s01 the newest: the sidebar's choosing and its fold-groups in
// Kiln by day or by night (?theme=), in English or Chinese (?lang=). The page starts with empty storage and the full
// layout on a phone too (the test page's own script, before any module reads the storage).
const params = new URLSearchParams(location.search);
const theme = params.get('theme') ?? 'kiln';
document.documentElement.dataset.theme = theme;

const now = Date.now();
const pad = (i: number) => String(i).padStart(2, '0');
const rows: SessionListItem[] = Array.from({ length: 16 }, (_, k) => {
  const i = k + 1;
  return {
    id: `s${pad(i)}`,
    created: now - i * 3_600_000,
    updated: now - i * 600_000,
    cwd: '/project',
    title: `Session ${pad(i)} about the parser`,
    live: null,
    ...(i === 14 ? { branchOf: { id: 's13', title: 'Session 13 about the parser' } } : {}),
  } as SessionListItem;
});

const view = (id: string): SessionView =>
  ({
    meta: { ...rows.find((r) => r.id === id)!, provider: 'local', model: 'm', mode: 'build', effort: 'high' },
    messages: [{ id: `${id}-u`, role: 'user', origin: 'user', time: 1, turn: 't1', parts: [{ type: 'text', text: 'Hello' }] }],
    status: 'idle',
    activeStart: 0,
    todos: [],
    turns: [],
    model: { id: 'm', efforts: ['low', 'medium', 'high'] },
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

/** Every route the page asked for, in order, with the body it sent. */
const asked: { path: string; body: unknown; at: number }[] = [];
/** When each session was asked to open: the click's moment is compared with it. */
const opened: { id: string; at: number }[] = [];

window.fetch = async (route, init) => {
  const path = String(route).replace(/^\/api/, '');
  asked.push({ path, body: init?.body ? JSON.parse(String(init.body)) : undefined, at: performance.now() });
  if (path === '/info') return Response.json({ cwd: '/project', home: '/home/me', platform: 'linux', version: '0', config: { language: params.get('lang') ?? 'en', theme }, ui: {} });
  if (path === '/providers') return Response.json([]);
  if (path.startsWith('/sessions?')) return Response.json(rows);
  const m = /^\/sessions\/(s\d\d)(\?|$)/.exec(path);
  if (m) return Response.json(view(m[1]));
  return Response.json([]);
};

const open = actions.open;
actions.open = (id: string) => {
  opened.push({ id, at: performance.now() });
  return open(id);
};

const fixture = {
  asked,
  opened,
  getState,
  getSelection,
  actions,
  setUi,
  /** One session's state of work, as the server's events would set it. */
  live(id: string, live: string | null) {
    setState((s) => ({ sessions: s.sessions.map((x) => (x.id === id ? { ...x, live } : x)) }));
  },
  /** Each session row of the list in the order drawn, with where it is on the screen. */
  rows() {
    return [...document.querySelectorAll<HTMLElement>('.side-list [data-select-id]')].map((el) => {
      const r = el.getBoundingClientRect();
      return { id: el.dataset.selectId!, x: r.left + r.width / 3, y: r.top + r.height / 2, h: r.height, selected: el.classList.contains('is-selected') };
    });
  },
  /** What the folder shows, top to bottom: a session's id, or `[group n]` for a group of n. */
  entries() {
    const out: string[] = [];
    const folder = document.querySelector('.side-group.is-folder')!;
    for (const el of folder.children) {
      if (el.classList.contains('side-item')) out.push((el as HTMLElement).dataset.id!);
      else if (el.classList.contains('side-bundle')) out.push(`[group ${el.querySelector('.side-bundle-count')!.textContent}]`);
    }
    return out;
  },
};
Object.assign(window, { fixture });

createRoot(document.getElementById('root')!).render(h(StrictMode, null, h(App)));
