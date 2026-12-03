import { createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource/ibm-plex-sans/400.css';
import '@fontsource/ibm-plex-sans/500.css';
import '@fontsource/ibm-plex-mono/400.css';
import '../src/themes/kiln.css';
import '../src/themes/gesso.css';
import '../src/themes/sky.css';
import '../src/styles/base.css';
import '../src/styles/controls.css';
import '../src/styles/shell.css';
import '../src/styles/timeline.css';
import '../src/styles/composer.css';
import { UserCard } from '../src/components/timeline/UserCard';
import { withAttached } from '../src/lib/paste';
import { actions, getState, setState, setUi, useStore } from '../src/lib/store';
import type { Message, SessionView } from '../src/lib/types';

// A conversation's sent messages, as the timeline draws them, and the editor of one: a message carrying a long paste
// and a picture, then two of words alone, the last a picture alone. ?lang= and ?theme= set the window's.
const params = new URLSearchParams(location.search);
const theme = params.get('theme') ?? 'kiln';
document.documentElement.dataset.theme = theme;

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const LOG = Array.from({ length: 30 }, (_, i) => `row ${i + 1}  2024-03-${String((i % 28) + 1).padStart(2, '0')}  ok`).join('\n');
const user = (id: string, turn: string, text: string, pictures = 0): Message =>
  ({ id, role: 'user', origin: 'user', turn, time: 1, parts: [{ type: 'text', text }, ...Array.from({ length: pictures }, (_, i) => ({ type: 'image', mediaType: 'image/png', data: PNG, name: `chart-${i + 1}.png` }))] }) as Message;
const answer = (id: string, turn: string, text: string): Message => ({ id, role: 'assistant', turn, time: 2, parts: [{ type: 'text', text }] }) as Message;

const messages: Message[] = [
  user('u1', 't1', withAttached('Why does the chart stop at March? The rows are in the log below, and the picture shows where it ends.', [], [LOG]), 1),
  answer('a1', 't1', 'The axis drops every month after the first invalid date.'),
  user('u2', 't2', 'Then fix monthKey and run the chart tests.'),
  answer('a2', 't2', 'Fixed and the tests pass.'),
  user('u3', 't3', '', 1),
];

const view = { meta: { id: 's1', cwd: '/project', title: 'Chart', updated: 1, model: 'one' }, messages, status: 'idle', activeStart: 0, turns: [], todos: [], usage: {}, pending: { permissions: [], questions: [], plans: [] }, live: { draft: null, turnStarted: null, running: [], children: [], background: [] } } as unknown as SessionView;

/** Every route the page asked for, with its body. */
const asked: { path: string; body: Record<string, unknown> | undefined }[] = [];

window.fetch = async (route, init) => {
  const path = String(route).replace(/^\/api/, '');
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  asked.push({ path, body });
  // Files the conversation changed from the first message on: the editor offers to undo them.
  if (path === '/sessions/s1/changes') return Response.json([{ turn: 't1', files: [{}, {}] }, { turn: 't2', files: [{}] }]);
  if (path === '/sessions/s1/fork') {
    // A picture the server no longer has; anything else waits, for the cut drawn before the answer to be seen.
    if (Array.isArray(body?.images) && body.images.length) return Response.json({ error: 'No such original image.' }, { status: 400 });
    return new Promise<Response>(() => {});
  }
  return Response.json({});
};

setState({ activeId: 's1', session: view, info: { config: { language: params.get('lang') ?? 'en' } } } as never);

function Messages() {
  const shown = useStore((s) => s.session?.messages ?? []);
  return h(
    'div',
    { className: 'timeline' },
    shown.map((m) => (m.role === 'user' ? h(UserCard, { key: m.id, m }) : h('div', { key: m.id, className: 'answer' }, h('div', { className: 'md' }, h('p', null, (m.parts[0] as { text: string }).text))))),
  );
}

Object.assign(window, { fixture: { asked, actions, getState, setUi } });
createRoot(document.getElementById('root')!).render(h(Messages));
