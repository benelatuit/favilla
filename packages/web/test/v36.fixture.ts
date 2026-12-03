import { createElement as h, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource/ibm-plex-sans/400.css';
import '@fontsource/ibm-plex-sans/500.css';
import '@fontsource/ibm-plex-mono/400.css';
import '@fontsource/ibm-plex-mono/500.css';
import '../src/themes/kiln.css';
import '../src/styles/base.css';
import '../src/styles/controls.css';
import '../src/styles/shell.css';
import '../src/styles/changes.css';
import '../src/styles/timeline.css';
import '../src/styles/composer.css';
import '../src/styles/jobs.css';
import '../src/styles/simple.css';
import { App } from '../src/App';
import { actions, getState, setState } from '../src/lib/store';
import type { Message, ModelView, SessionView, ShellJobRun } from '../src/lib/types';

// The whole window around one session with shell jobs in the background: the line over the composer, its drawer, the
// output a row reads and the Stop it sends, and the tip over a control, in Kiln by day or by night (?theme=).
const params = new URLSearchParams(location.search);
const theme = params.get('theme') ?? 'kiln';
document.documentElement.dataset.theme = theme;

const turn = (i: number, q: string, a: string): Message[] => [
  { id: `u${i}`, role: 'user', origin: 'user', time: i, turn: `t${i}`, parts: [{ type: 'text', text: q }] },
  { id: `a${i}`, role: 'assistant', time: i, turn: `t${i}`, parts: [{ type: 'text', text: a }] },
];
const view: SessionView = {
  meta: { id: 'a', created: 1, updated: 2, cwd: '/project', title: 'Dev server', provider: 'local', model: 'm', mode: 'build', effort: 'high' },
  messages: [
    ...turn(1, 'Start the dev server and run the tests in watch mode.', 'Both are running in the background: the server on port 5173 and vitest watching `packages/web`.'),
  ],
  status: 'idle',
  activeStart: 0,
  todos: [],
  turns: [],
  model: { id: 'm', efforts: ['low', 'medium', 'high'] },
  pending: { permissions: [], questions: [], plans: [] },
  usage: { contextTokens: 18400, contextWindow: 128000, compactAt: 96000, totalInput: 0, cacheRead: 0, totalOutput: 0, requests: 0 },
  live: { draft: null, turnStarted: null, running: [], children: [] },
} as unknown as SessionView;

const model = (): ModelView => ({
  ref: 'local/m', provider: 'local', id: 'm', name: 'm', family: 'm', contextWindow: 128000, maxOutput: 8000,
  efforts: ['low', 'medium', 'high'], defaultEffort: 'high', vision: false,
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

/** Every route the page asked for, in order, with the body it sent. */
const asked: { path: string; body: unknown }[] = [];
const output = Array.from({ length: 40 }, (_, i) => `  ✓ test/case-${i}.test.ts (${3 + (i % 5)} tests) ${12 + i}ms`).join('\n');

window.fetch = async (route, init) => {
  const path = String(route).replace(/^\/api/, '');
  asked.push({ path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
  if (path === '/info') return Response.json({ cwd: '/project', home: '/home/me', platform: 'linux', version: '0', config: { language: params.get('lang') ?? 'en', theme } });
  if (path === '/providers') return Response.json([{ id: 'local', name: 'Local', api: 'openai', auth: 'none', local: true, serial: false, baseUrl: '', configured: true, keys: 0, models: [model()] }]);
  if (path.startsWith('/sessions?')) return Response.json([view.meta]);
  if (path === '/sessions/a') return Response.json(view);
  if (path.startsWith('/sessions/a/job-output?')) return Response.json({ output, truncated: true });
  if (path === '/sessions/a/stop-job') return Response.json({ ok: true });
  if (path.endsWith('/context')) return Response.json(null);
  return Response.json([]);
};

const job = (jobId: string, over: Partial<ShellJobRun> = {}): ShellJobRun => ({
  ownerSessionId: 'a',
  parentCallId: null,
  callId: `call-${jobId}`,
  jobId,
  command: 'pnpm --filter @favilla/web dev --port 5173',
  started: Date.now() - 83_000,
  state: 'running',
  killed: false,
  exitCode: null,
  ended: null,
  lastLine: '  ➜  Local:   http://127.0.0.1:5173/',
  ...over,
});

const fixture = {
  asked,
  getState,
  open: () => actions.open('a'),
  /** One job running alone, or several (`many`): running, a sub-agent's, failed and done. */
  jobs(many: boolean) {
    const list = many
      ? [
          job('job_1'),
          job('job_2', { command: 'C:\\Users\\me\\.favilla\\projects\\demo-1\\scratch\\wt\\node_modules\\.bin\\vitest --watch packages/web', lastLine: ' ✓ 590 passed', ownerSessionId: 'child', started: Date.now() - 20_000 }),
          job('job_3', { command: 'pnpm typecheck', state: 'ended', exitCode: 2, ended: Date.now() - 5000, lastLine: 'error TS2322' }),
          job('job_4', { command: 'pnpm build', state: 'ended', exitCode: 0, ended: Date.now() - 90_000, lastLine: 'built in 4.1s' }),
        ]
      : [job('job_1')];
    setState({ shellJobs: list });
  },
};
Object.assign(window, { fixture });

createRoot(document.getElementById('root')!).render(h(StrictMode, null, h(App)));
