import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, type ServerEvent } from '../src/lib/api';
import { errorText } from '../src/lib/format';
import { getState, toast } from '../src/lib/store';

const mock = vi.hoisted(() => ({ event: (_: unknown) => {}, api: vi.fn() }));
vi.mock('../src/lib/api', async (original) => ({
  ...(await original<typeof import('../src/lib/api')>()),
  api: mock.api,
  connectEvents: (event: typeof mock.event) => {
    mock.event = event;
    return () => {};
  },
}));
vi.mock('../src/lib/notify', () => ({ notifyAway: () => {} }));

// Toasts said "Error: The session was not found" (2026-11-19): String(e) of an Error starts with its name. Every toast
// and every error shown where it happened now says the message alone.
describe('an error as the page says it', () => {
  it('is the message of an Error, whatever its kind', () => {
    expect(errorText(new Error('The session was not found'))).toBe('The session was not found');
    expect(errorText(new TypeError('Failed to fetch'))).toBe('Failed to fetch');
    expect(errorText(new ApiError(409, 'The file changed on disk'))).toBe('The file changed on disk');
    expect(errorText(Object.assign(new Error('The user aborted a request.'), { name: 'AbortError' }))).toBe('The user aborted a request.');
    // With no message, its name: something is said.
    expect(errorText(new Error(''))).toBe('Error');
  });

  it('loses the names an error turned to text starts with', () => {
    expect(errorText(String(new Error('The session was not found')))).toBe('The session was not found');
    expect(errorText(String(new ApiError(404, 'No such session')))).toBe('No such session');
    expect(errorText('TypeError: Failed to fetch')).toBe('Failed to fetch');
    expect(errorText('Error: Error: Twice over')).toBe('Twice over');
    expect(errorText({ message: 'Error: From a plain object' })).toBe('From a plain object');
  });

  it('leaves other words as they are, a name inside them too', () => {
    expect(errorText('Could not open the folder: Error: no access')).toBe('Could not open the folder: Error: no access');
    expect(errorText('Errors: 3 tests failed')).toBe('Errors: 3 tests failed');
    expect(errorText('error: lower case is a message of its own')).toBe('error: lower case is a message of its own');
    expect(errorText(404)).toBe('404');
  });
});

describe('a toast', () => {
  it('says an error given as String(e) as its message, and once', () => {
    toast(String(new ApiError(404, 'No such session')), 'error');
    toast('No such session', 'error');
    toast(String(new TypeError('Failed to fetch')), 'error');
    toast('Sealed 3 files.', 'info');
    expect(getState().toasts.map((x) => [x.level, x.text])).toEqual([
      ['error', 'No such session'],
      ['error', 'Failed to fetch'],
      ['info', 'Sealed 3 files.'],
    ]);
  });
});

describe('an error core sends for the open session', () => {
  let store: typeof import('../src/lib/store');
  const meta = { id: 'a', cwd: '/project', title: 'a', updated: 1, model: 'm1' };
  const view = {
    meta, messages: [], status: 'idle', activeStart: 0, turns: [], model: { id: 'm1' },
    pending: { permissions: [], questions: [], plans: [] },
    live: { draft: null, turnStarted: null, running: [], children: [], background: [] },
  };
  const said = () => store.getState().toasts.map((x) => x.text);
  const send = (e: object) => mock.event({ sessionId: 'a', ...e } as ServerEvent);

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.resetModules();
    mock.api.mockReset().mockImplementation(async (path: string) =>
      path === '/info' ? { cwd: '/project', config: { language: 'en' } } : path.startsWith('/sessions?') ? [{ ...meta, live: null }] : path === '/sessions/a' ? view : [],
    );
    store = await import('../src/lib/store');
    await store.actions.boot();
    await store.actions.open('a');
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('is said as its message at the end of the conversation, and its toast goes with the turn', () => {
    send({ type: 'turn.start', turn: 't1' });
    send({ type: 'notice', level: 'error', text: 'Error: The provider closed the stream' });
    expect(said()).toContain('The provider closed the stream');
    send({ type: 'turn.end', turn: 't1', reason: 'error', error: 'Error: The provider closed the stream' });
    expect(store.getState().failed).toEqual({ text: 'The provider closed the stream', kind: undefined });
    expect(said()).not.toContain('The provider closed the stream');
  });

  it('is said as its message where other words carry it', () => {
    send({ type: 'compaction', phase: 'failed', error: 'Error: The summary came back empty' });
    expect(said()).toContain('Compaction failed: The summary came back empty');
  });
});
