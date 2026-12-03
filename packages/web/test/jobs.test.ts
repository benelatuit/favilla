import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { ApiError, type ConnectionState, type ServerEvent } from '../src/lib/api';
import type { ChildView, SessionListItem, SessionView, ShellJobRun } from '../src/lib/types';

const mock = vi.hoisted(() => ({
  event: (_: ServerEvent) => {},
  api: vi.fn(),
}));
vi.mock('../src/lib/api', async (original) => ({
  ...(await original<typeof import('../src/lib/api')>()),
  api: mock.api,
  connectEvents: (event: typeof mock.event, _connection: (state: ConnectionState) => void) => {
    mock.event = event;
    return () => {};
  },
}));
vi.mock('../src/lib/notify', () => ({ notifyAway: () => {} }));

let jobs: typeof import('../src/lib/jobs');
let store: typeof import('../src/lib/store');

const job = (jobId: string, over: Partial<ShellJobRun> = {}): ShellJobRun => ({
  ownerSessionId: 'a',
  parentCallId: null,
  callId: `call-${jobId}`,
  jobId,
  command: 'npm run dev',
  started: 1000,
  state: 'running',
  killed: false,
  exitCode: null,
  ended: null,
  lastLine: '',
  ...over,
});
const ended = (jobId: string, exitCode: number | null, at: number, over: Partial<ShellJobRun> = {}) => job(jobId, { state: 'ended', exitCode, ended: at, ...over });

beforeEach(async () => {
  vi.resetModules();
  mock.api.mockReset();
  jobs = await import('../src/lib/jobs');
  store = await import('../src/lib/store');
});

describe('how a job stands', () => {
  it('reads an exit code as a step does, and a job ended with none as ended', () => {
    expect(jobs.jobState(job('job_1'))).toBe('running');
    expect(jobs.jobState(ended('job_2', 0, 5000))).toBe('done');
    expect(jobs.jobState(ended('job_3', 2, 5000))).toBe('failed');
    // grep found nothing: an answer, not a failure.
    expect(jobs.jobState(ended('job_4', 1, 5000, { command: 'grep -rn TODO src' }))).toBe('done');
    expect(jobs.jobState(ended('job_5', 1, 5000, { command: 'pnpm test' }))).toBe('failed');
    expect(jobs.jobState(ended('job_6', null, 5000))).toBe('ended');
    expect(jobs.jobState(job('job_7', { state: 'previous', started: null }))).toBe('previous');
  });

  it('reads a job the server marks killed as stopping, then as stopped, whatever exit code the kill left', () => {
    // The server marks a job before it kills it, so every window reads it as stopping, whoever asked.
    expect(jobs.jobState(job('job_1', { killed: true }))).toBe('stopping');
    // A kill on Windows leaves exit 1; the model's own kill and a session's close are stops too.
    expect(jobs.jobState(ended('job_1', 1, 5000, { killed: true }))).toBe('stopped');
    expect(jobs.jobState(ended('job_2', null, 5000, { killed: true }))).toBe('stopped');
    expect(jobs.jobState(ended('job_3', 0, 5000, { killed: true }))).toBe('stopped');
    // Without the mark, an exit 1 is the command's own.
    expect(jobs.jobState(ended('job_4', 1, 5000))).toBe('failed');
  });

  it('judges a job an earlier run left only by a recorded stop', () => {
    // No record says only that nothing was recorded: neither failed nor stopped.
    expect(jobs.jobState(job('job_5', { state: 'previous', started: null, killed: false }))).toBe('previous');
    expect(jobs.jobState(job('job_6', { state: 'previous', started: null, killed: false, exitCode: 1 }))).toBe('previous');
    expect(jobs.jobState(job('job_7', { state: 'previous', started: null, killed: true }))).toBe('stopped');
  });

  it('lists running jobs newest first, then ended ones by when they ended, then an earlier run’s, and leads the line with a failure', () => {
    const list = [
      job('job_9', { state: 'previous', started: null }),
      ended('job_3', 0, 4000),
      job('job_1', { started: 1000 }),
      ended('job_4', 2, 6000),
      job('job_2', { started: 3000 }),
      job('job_8', { state: 'previous', started: null }),
    ];
    const got = jobs.jobLists(list);
    expect(got.all.map((j) => j.jobId)).toEqual(['job_2', 'job_1', 'job_4', 'job_3', 'job_9', 'job_8']);
    // job_4 failed: the line names it before the running ones, since it may only count the rest.
    expect(got.line.map((j) => j.jobId)).toEqual(['job_4', 'job_2', 'job_1', 'job_3']);
    expect(got.running).toBe(2);
    // The same list is sorted once.
    expect(jobs.jobLists(list)).toBe(got);
  });

  it('splits the drawer into what is active, running jobs and failures not seen yet, and a history of the rest', () => {
    const list = [
      job('job_9', { state: 'previous', started: null }),
      ended('job_3', 0, 4000),
      job('job_1', { started: 1000 }),
      ended('job_4', 2, 6000),
      job('job_2', { started: 3000 }),
      ended('job_5', 0, 7000, { killed: true }),
    ];
    const got = jobs.jobLists(list);
    expect(got.active.map((j) => j.jobId)).toEqual(['job_2', 'job_1', 'job_4']);
    expect(got.history.map((j) => j.jobId)).toEqual(['job_5', 'job_3', 'job_9']);
    // Once seen, a failure folds into the history too, by when it ended.
    jobs.markSeen(list);
    const seen = jobs.jobLists(list);
    expect(seen.active.map((j) => j.jobId)).toEqual(['job_2', 'job_1']);
    expect(seen.history.map((j) => j.jobId)).toEqual(['job_5', 'job_4', 'job_3', 'job_9']);
  });

  it('clears every job not running from the line and the drawer, and keeps that, never a fresh run of the same id', () => {
    const local = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: (k: string) => local.get(k) ?? null, setItem: (k: string, v: string) => local.set(k, v) });
    onTestFinished(() => vi.unstubAllGlobals());
    const list = [job('job_1'), ended('job_2', 2, 5000), ended('job_3', 0, 4000), job('job_4', { state: 'previous', started: 200 })];
    jobs.dismissEnded(list);
    const got = jobs.jobLists(list);
    expect(got.all.map((j) => j.jobId)).toEqual(['job_1']);
    expect(got.active.map((j) => j.jobId)).toEqual(['job_1']);
    expect(got.history).toEqual([]);
    expect(got.line.map((j) => j.jobId)).toEqual(['job_1']);
    expect(got.ended).toBe('');
    expect(JSON.parse(local.get('favilla.jobs.dismissed')!)).toEqual(['a/job_2/5000', 'a/job_3/4000', 'a/job_4/200']);
    // The same ids ended again, or an earlier run's log from another start, are new.
    const later = [ended('job_1', 0, 9000), ended('job_2', 0, 9500), job('job_4', { state: 'previous', started: 300 })];
    expect(jobs.jobLists(later).history.map((j) => j.jobId)).toEqual(['job_2', 'job_1', 'job_4']);
  });

  it('caps the clear list at the latest few hundred', () => {
    const local = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: (k: string) => local.get(k) ?? null, setItem: (k: string, v: string) => local.set(k, v) });
    onTestFinished(() => vi.unstubAllGlobals());
    jobs.dismissEnded(Array.from({ length: 320 }, (_, i) => ended(`job_${i}`, 0, 1000 + i)));
    const kept = JSON.parse(local.get('favilla.jobs.dismissed')!) as string[];
    expect(kept).toHaveLength(300);
    expect(kept[0]).toBe('a/job_20/1020');
  });

  it('draws the line again when a job starts or ends, not for each new line a running job prints', () => {
    const printing = [job('job_1', { lastLine: 'task 0001 pass' })];
    const shape = store.jobsShape(printing);
    expect(store.jobsShape([job('job_1', { lastLine: 'task 0002 pass' })])).toBe(shape);
    expect(store.jobsShape([ended('job_1', 0, 5000)])).not.toBe(shape);
    // A stop the server marks on a running job, from this window, another or the model.
    expect(store.jobsShape([job('job_1', { lastLine: 'task 0001 pass', killed: true })])).not.toBe(shape);
    expect(store.jobsShape([...printing, job('job_2')])).not.toBe(shape);
    // The same id from a later run of the server.
    expect(store.jobsShape([job('job_1', { started: 8000 })])).not.toBe(shape);
    // An ended job's last line has no tick to wait for.
    expect(store.jobsShape([ended('job_1', 0, 5000, { lastLine: 'done' })])).not.toBe(store.jobsShape([ended('job_1', 0, 5000)]));
  });

  it('keeps an ended job on the line until it is seen, and a later end of the same id comes back', () => {
    const first = [job('job_1'), ended('job_2', 0, 4000)];
    expect(jobs.jobLists(first).line.map((j) => j.jobId)).toEqual(['job_1', 'job_2']);
    jobs.markSeen(first);
    expect(jobs.jobLists(first).line.map((j) => j.jobId)).toEqual(['job_1']);
    // A new list from the server: the running job ended since.
    const next = [ended('job_1', 1, 9000, { command: 'pnpm eval' }), ended('job_2', 0, 4000)];
    expect(jobs.jobLists(next).line.map((j) => j.jobId)).toEqual(['job_1']);
    // A child's job_2 is its own job.
    const child = [ended('job_2', 0, 4000, { ownerSessionId: 'child' })];
    expect(jobs.jobLists(child).line).toHaveLength(1);
  });

  it('lets a finished command go from the line by itself once the user has had it in front of them, with no opening and closing', () => {
    vi.useFakeTimers();
    let front = true;
    const win = new EventTarget();
    vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible', hasFocus: () => front }));
    vi.stubGlobal('window', win);
    onTestFinished(() => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    });
    const line = (list: ShellJobRun[]) => jobs.jobLists(list).line.map((j) => j.jobId);
    // The command runs, then the server's next list says it finished: the line says so for a moment, then lets it go.
    expect(line([job('job_1')])).toEqual(['job_1']);
    const done = [ended('job_1', 0, 9000)];
    expect(line(done)).toEqual(['job_1']);
    const stop = jobs.letEndedGo(done);
    vi.advanceTimersByTime(4000);
    expect(line(done)).toEqual(['job_1']);
    vi.advanceTimersByTime(500);
    expect(line(done)).toEqual([]);
    stop();
    // One that failed while the user was in another window waits for them, then stays as long as an error's toast, and
    // leaving before that starts the time again.
    front = false;
    const failed = [ended('job_2', 2, 20_000)];
    const wait = jobs.letEndedGo(failed);
    vi.advanceTimersByTime(60_000);
    expect(line(failed)).toEqual(['job_2']);
    front = true;
    win.dispatchEvent(new Event('focus'));
    vi.advanceTimersByTime(8000);
    front = false;
    win.dispatchEvent(new Event('blur'));
    front = true;
    win.dispatchEvent(new Event('focus'));
    vi.advanceTimersByTime(8999);
    expect(line(failed)).toEqual(['job_2']);
    vi.advanceTimersByTime(1);
    expect(line(failed)).toEqual([]);
    wait();
  });

  it('reads a job the user stops as stopping from the click, and takes how it ended from the server', async () => {
    const local = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: (k: string) => local.get(k) ?? null, setItem: (k: string, v: string) => local.set(k, v) });
    onTestFinished(() => vi.unstubAllGlobals());
    const answer = Promise.withResolvers<unknown>();
    mock.api.mockReturnValue(answer.promise);
    const running = job('job_1');
    const stopped = jobs.stopJob('a', running);
    expect(mock.api).toHaveBeenCalledWith('/sessions/a/stop-job', { body: { jobId: 'job_1', ownerSessionId: 'a' } });
    expect(jobs.jobState(running)).toBe('stopping');
    // The same id in a later run of the server is another job.
    expect(jobs.jobState(job('job_1', { started: 8000 }))).toBe('running');
    answer.resolve({ ok: true });
    await stopped;
    expect(jobs.jobState(ended('job_1', 1, 5000, { killed: true }))).toBe('stopped');
    // The job had ended by itself before the kill came: the server does not mark it, and its exit code stands.
    expect(jobs.jobState(ended('job_1', 1, 5000))).toBe('failed');
    // Nothing of a stop is kept in the browser.
    expect([...local.keys()].filter((k) => k.startsWith('favilla.jobs'))).toEqual([]);
  });

  it('lets a job that ended before the stop reached it keep its own end, and gives back other refusals', async () => {
    mock.api.mockRejectedValueOnce(new ApiError(409, 'This job has already ended.'));
    await jobs.stopJob('a', job('job_1'));
    expect(jobs.jobState(ended('job_1', 0, 5000))).toBe('done');
    mock.api.mockRejectedValueOnce(new ApiError(404, 'No such job.'));
    await expect(jobs.stopJob('a', job('job_2'))).rejects.toThrow('No such job.');
    expect(jobs.jobState(job('job_2'))).toBe('running');
    expect(jobs.jobState(ended('job_2', 0, 5000))).toBe('done');
  });

  it('reads a child’s job through the session that shows it, and asks for no more than the sheet shows', async () => {
    mock.api.mockResolvedValue({ state: 'running', output: 'ready\n', truncated: false });
    await jobs.readJobOutput('a', job('job_2', { ownerSessionId: 'child 1' }));
    expect(mock.api).toHaveBeenCalledWith('/sessions/a/job-output?jobId=job_2&ownerSessionId=child+1&lines=80&bytes=16384', { signal: undefined });
  });
});

// How a command is named on the line is the steps' rule, tested with it (steps.test.ts).
describe('a job’s command and what it is for', () => {
  it('is whole for its opened row and Copy command, and a job an old log left without one goes by its id', () => {
    expect(jobs.jobCommand(job('job_1', { command: '  cd C:/src/other && npm run dev\n' }))).toBe('cd C:/src/other && npm run dev');
    expect(jobs.jobCommand(job('job_4', { command: null }))).toBe('job_4');
  });

  it('tags a command beside what the model said with the script it runs, short', () => {
    expect(jobs.shortJobScript('node "C:/Users/me/.favilla/projects/demo-1/scratch/run-bench.mjs" --rounds 8', 'C:/src')).toBe('run-bench.mjs');
    expect(jobs.shortJobScript('pnpm --dir "C:/Users/me/proj" exec tsx "C:/Users/me/proj/tools/serve.mjs"', 'C:/src')).toBe('serve.mjs');
    expect(jobs.shortJobScript("python3 '/home/me/my tools/train model.py' --epochs 3", '/home/me')).toBe('train model.py');
    expect(jobs.shortJobScript('pnpm build', '/project')).toBe('pnpm build');
    // A long command with no script in it goes by its program.
    const long = jobs.shortJobScript('pnpm --filter @favilla/web exec vitest run --reporter dot --coverage', '/project');
    expect(long).toBe('pnpm');
    expect(jobs.shortJobScript('', '/project')).toBe('');
    for (const c of ['node run-opus-v58-comparison-across-every-provider-and-track.mjs', `npx ${'very-long-program-name-'.repeat(4)}`]) {
      expect(jobs.shortJobScript(c, '/project').length).toBeLessThanOrEqual(28);
    }
  });

  it('caps hover tooltip previews cleanly for multi-line scripts and huge path commands', () => {
    expect(jobs.jobTip('npm run dev --port 5173')).toBe('npm run dev --port 5173');
    const script = [
      'set -euo pipefail',
      'BENCH="C:/Users/me/.favilla/projects/demo-0a1b2c3d/scratch/eval-local-bench"',
      'WT_BASE="C:/Users/me/.favilla/projects/demo-0a1b2c3d/scratch/wt-1236-base"',
      ...Array.from({ length: 40 }, (_, i) => `echo line ${i}`),
    ].join('\n');
    const tip = jobs.jobTip(script);
    expect(tip).toBe('BENCH="C:/Users/me/.favilla/projects/demo-0a1b2c3d/scratch/eval-local-bench" …');
    expect(tip.length).toBeLessThanOrEqual(120);
    const giantOneLine = `npx tsx ${'C:/Projects/very/deep/nested/folder/segment/'.repeat(6)}run.ts --out result`;
    const capped = jobs.jobTip(giantOneLine);
    expect(capped.length).toBeLessThanOrEqual(120);
    expect(capped.endsWith('…')).toBe(true);
  });

  it('bounds raw tooltip strings at the tooltip layer too', async () => {
    const { clampTooltip } = await import('../src/components/ui/Layers');
    const longSingle = Array.from({ length: 12 }, (_, i) => `C:/Projects/segment-${i}/very-long-file-name.ts`).join(' ');
    const single = clampTooltip(longSingle);
    expect(single.length).toBeLessThanOrEqual(200);
    expect(single.endsWith('…')).toBe(true);

    const manyLines = Array.from({ length: 10 }, (_, i) => `src/module-${i}/index.ts`).join('\n');
    // Three lines at most: two rows and how many more.
    expect(clampTooltip(manyLines, true).split('\n')).toEqual(['src/module-0/index.ts', 'src/module-1/index.ts', '+8']);
  });

  it('is said in the words of the call that started it, the session’s own or a sub-agent’s step', () => {
    const session = {
      meta: { id: 'a' },
      messages: [
        { id: 'm1', role: 'assistant', parts: [{ type: 'tool_call', id: 'c1', name: 'shell', input: { command: 'node run.mjs', description: ' Run round 8 ', run_in_background: true } }] },
        { id: 'm2', role: 'assistant', parts: [{ type: 'tool_call', id: 'c2', name: 'shell', input: { command: 'npm run dev', run_in_background: true } }] },
      ],
    } as unknown as SessionView;
    const kid = { sessionId: 'child 1', steps: [{ id: 'k1', name: 'shell', title: 'serve', input: { command: 'python serve.py', description: 'Serve the data' }, started: 1 }] };
    const children = new Map([['sub', [kid]]]) as unknown as Map<string, ChildView[]>;
    expect(jobs.jobSaid(job('job_1', { callId: 'c1' }), session, children)).toBe('Run round 8');
    expect(jobs.jobSaid(job('job_1', { ownerSessionId: 'child 1', callId: 'k1' }), session, children)).toBe('Serve the data');
    // Nothing said, a call this window has not got, a log without its call: the command alone names the job.
    expect(jobs.jobSaid(job('job_2', { callId: 'c2' }), session, children)).toBe('');
    expect(jobs.jobSaid(job('job_3', { callId: 'c9' }), session, children)).toBe('');
    expect(jobs.jobSaid(job('job_5', { ownerSessionId: 'elsewhere', callId: 'c1' }), session, children)).toBe('');
    expect(jobs.jobSaid(job('job_6', { callId: null }), session, children)).toBe('');
    expect(jobs.jobSaid(job('job_1', { callId: 'c1' }), null, new Map())).toBe('');
  });
});

describe('the store', () => {
  const views = new Map<string, SessionView>();
  const view = (id: string, shellJobs?: ShellJobRun[]) =>
    ({
      meta: { id, cwd: '/project', title: id, updated: 123, model: 'm1' },
      messages: [], status: 'idle', activeStart: 0, turns: [], model: { id: 'm1' },
      pending: { permissions: [], questions: [], plans: [] },
      live: { draft: null, turnStarted: null, running: [], children: [], background: [], ...(shellJobs ? { shellJobs } : {}) },
    }) as unknown as SessionView;
  const ids = () => store.getState().shellJobs.map((j) => `${j.ownerSessionId}/${j.jobId}`);

  beforeEach(async () => {
    vi.useFakeTimers();
    views.clear();
    views.set('a', view('a', [job('job_1')]));
    views.set('b', view('b'));
    views.set('c', view('c', [job('job_3', { ownerSessionId: 'c' })]));
    const rows = [...views.values()].map((v) => ({ ...v.meta, live: null }) as SessionListItem);
    mock.api.mockImplementation(async (path: string) => {
      if (path === '/info') return { cwd: '/project', config: {} };
      if (path.startsWith('/sessions?')) return rows;
      return views.get(path.split('/').at(-1)!) ?? [];
    });
    await store.actions.boot();
    await store.actions.open('a');
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('takes the list from the session’s view, then each whole list the server sends for it', async () => {
    expect(ids()).toEqual(['a/job_1']);
    mock.event({ type: 'shell.jobs', sessionId: 'a', jobs: [job('job_1'), job('job_2', { ownerSessionId: 'child' })] } as ServerEvent);
    expect(ids()).toEqual(['a/job_1', 'child/job_2']);
    // Another session's list is kept for it, and does not touch this one's.
    mock.event({ type: 'shell.jobs', sessionId: 'b', jobs: [job('job_5', { ownerSessionId: 'b' })] } as ServerEvent);
    expect(ids()).toEqual(['a/job_1', 'child/job_2']);
    await store.actions.open('c');
    expect(ids()).toEqual(['c/job_3']);
    await store.actions.open('b');
    await vi.advanceTimersByTimeAsync(0);
    // The view the server sends on opening says what runs now.
    expect(ids()).toEqual([]);
  });

  it('takes a list that moves only a running job’s latest line, for this session and for another', async () => {
    mock.event({ type: 'shell.jobs', sessionId: 'a', jobs: [job('job_1', { lastLine: 'task 0001 pass' })] } as ServerEvent);
    expect(store.getState().shellJobs[0]!.lastLine).toBe('task 0001 pass');
    mock.event({ type: 'shell.jobs', sessionId: 'a', jobs: [ended('job_1', 0, 9000, { lastLine: 'all passed' })] } as ServerEvent);
    expect(store.getState().shellJobs.map((j) => `${j.state} ${j.lastLine}`)).toEqual(['ended all passed']);
    // Another session's list is what a switch to it shows until its view comes.
    const c = (lastLine: string) => ({ type: 'shell.jobs', sessionId: 'c', jobs: [job('job_3', { ownerSessionId: 'c', lastLine })] }) as ServerEvent;
    mock.event(c(''));
    mock.event(c('listening'));
    const answer = Promise.withResolvers<SessionView>();
    const fallback = mock.api.getMockImplementation()!;
    mock.api.mockImplementation((path: string, init?: unknown) => (path === '/sessions/c' ? answer.promise : fallback(path, init)));
    const opened = store.actions.open('c');
    expect(store.getState().shellJobs[0]!.lastLine).toBe('listening');
    answer.resolve(views.get('c')!);
    await opened;
  });

  it('keeps a list that came while the view was on its way', async () => {
    const answer = Promise.withResolvers<SessionView>();
    const fallback = mock.api.getMockImplementation()!;
    mock.api.mockImplementation((path: string, init?: unknown) => (path === '/sessions/c' ? answer.promise : fallback(path, init)));
    const opened = store.actions.open('c');
    mock.event({ type: 'shell.jobs', sessionId: 'c', jobs: [ended('job_3', 0, 9000, { ownerSessionId: 'c' })] } as ServerEvent);
    answer.resolve(views.get('c')!);
    await opened;
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getState().shellJobs.map((j) => j.state)).toEqual(['ended']);
  });
});
