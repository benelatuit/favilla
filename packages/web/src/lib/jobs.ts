import { useSyncExternalStore } from 'react';
import { ApiError, api } from './api';
import { shownCount } from './paths';
import { commandFailed, nameCommand } from './steps';
import { store, stored, useStore } from './store';
import type { ChildView, Message, SessionView, ShellJobRun } from './types';

/**
 * The shell jobs a session left running in the background, as the line above the composer and its sheet show them.
 * A model started an eval or a dev server that way and nothing on screen said it was still going, or that it had
 * ended (2026-11-19). The server sends the whole list each time it changes: running jobs, the twenty that ended last,
 * and the logs an earlier run left.
 */

/** Parent and child sessions both number their jobs from job_1, so a job is its session and its id together. */
export const jobKey = (j: Pick<ShellJobRun, 'ownerSessionId' | 'jobId'>) => `${j.ownerSessionId}/${j.jobId}`;
/** One run of a job: ids start again from job_1 when the server does. */
const runKey = (j: Pick<ShellJobRun, 'ownerSessionId' | 'jobId' | 'started'>) => `${jobKey(j)}/${j.started ?? ''}`;
const endKey = (j: ShellJobRun) => `${jobKey(j)}/${j.ended ?? ''}`;
/** What a cleared job is remembered by: its end, or for an earlier run's log, its run, so a fresh run is never cleared. */
const dismissKey = (j: ShellJobRun) => (j.state === 'previous' ? runKey(j) : endKey(j));

// What this browser remembers of jobs: the ended ones the user has seen, so the line lets them go, the latest few
// hundred. Whether a job was stopped is the server's to say (`killed`).
const SEEN = 'favilla.jobs.seen';
const KEEP = 300;
const seen = new Set(stored<string[]>(SEEN, []));
// The jobs the user cleared from the drawer's history: gone from the line and the drawer both.
const DISMISSED = 'favilla.jobs.dismissed';
const dismissed = new Set(stored<string[]>(DISMISSED, []));
/** Stops this window has asked for whose job has not ended yet. */
const stopping = new Set<string>();
let marks = 0;
const listeners = new Set<() => void>();

function remember(keys: string[], set = seen, key = SEEN): void {
  for (const k of keys) {
    set.delete(k);
    set.add(k);
  }
  const all = [...set];
  if (all.length > KEEP) for (const k of all.slice(0, all.length - KEEP)) set.delete(k);
  store(key, [...set]);
}

function changed(): void {
  marks++;
  for (const l of listeners) l();
}

/** Draws again when a job is marked seen or stopping. */
export function useJobMarks(): number {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => marks,
  );
}

/** The ended jobs among these are seen: the line above the composer lets them go. */
export function markSeen(jobs: readonly ShellJobRun[]): void {
  const keys = jobs.filter((j) => j.state === 'ended' && !seen.has(endKey(j))).map(endKey);
  if (!keys.length) return;
  remember(keys);
  changed();
}

/** Clears every job among these that is not running from the line and the drawer: Clear ended in its history. */
export function dismissEnded(jobs: readonly ShellJobRun[]): void {
  markSeen(jobs);
  const keys = jobs.filter((j) => j.state !== 'running').map(dismissKey);
  if (!keys.length) return;
  remember(keys, dismissed, DISMISSED);
  changed();
}

export type JobState = 'running' | 'stopping' | 'done' | 'failed' | 'stopped' | 'ended' | 'previous';

/**
 * How a job stands. A job the server marks killed was stopped, by the user, by the model or with its session: it reads
 * as stopping until its end comes, then as stopped, whatever exit code the kill left. A job ended with no exit code was
 * ended by a signal or never started; exit 1 from grep and its kin is an answer, as on a step's line, not a failure. A
 * log an earlier run left says how its job ended only when a stop was recorded: without one, the job is neither failed
 * nor stopped.
 */
export function jobState(j: ShellJobRun): JobState {
  if (j.state === 'running') return j.killed || stopping.has(runKey(j)) ? 'stopping' : 'running';
  if (j.killed) return 'stopped';
  if (j.state === 'previous') return 'previous';
  if (j.exitCode === null) return 'ended';
  return commandFailed(j.command ?? undefined, j.exitCode) ? 'failed' : 'done';
}

const startedOf = (j: ShellJobRun) => j.started ?? 0;
const number = (j: ShellJobRun) => Number(/\d+$/.exec(j.jobId)?.[0] ?? 0);

export interface JobLists {
  /** Every job, for the sheet: running ones newest first, then ended ones by when they ended, then an earlier run's. */
  all: ShellJobRun[];
  /**
   * What the line names: the ended jobs not seen yet that failed, then the running ones, then the other ended ones not
   * seen yet. A failure comes first, since the line names two or three jobs and only counts the rest.
   */
  line: ShellJobRun[];
  running: number;
  /** The ended jobs the line names, as one key that changes when one ends or is let go: what the line waits on. */
  ended: string;
  /** The drawer's first part: running jobs newest first, then ended ones that failed and are not seen yet. */
  active: ShellJobRun[];
  /** The drawer's folded part: every other job not running, newest ended first, then an earlier run's. */
  history: ShellJobRun[];
}

// The list comes whole with each change and is drawn every second while a job runs, so each list is sorted once.
const lists = new WeakMap<readonly ShellJobRun[], { marks: number; got: JobLists }>();

export function jobLists(jobs: readonly ShellJobRun[]): JobLists {
  const had = lists.get(jobs);
  if (had && had.marks === marks) return had.got;
  const kept = (j: ShellJobRun) => !dismissed.has(dismissKey(j));
  const running = jobs.filter((j) => j.state === 'running').sort((a, b) => startedOf(b) - startedOf(a));
  const ended = jobs.filter((j) => j.state === 'ended' && kept(j)).sort((a, b) => (b.ended ?? 0) - (a.ended ?? 0));
  const previous = jobs.filter((j) => j.state === 'previous' && kept(j)).sort((a, b) => startedOf(b) - startedOf(a) || number(b) - number(a));
  const unseen = ended.filter((j) => !seen.has(endKey(j)));
  const failed = unseen.filter((j) => jobState(j) === 'failed');
  const line = [...failed, ...running, ...unseen.filter((j) => !failed.includes(j))];
  const got: JobLists = {
    all: [...running, ...ended, ...previous],
    line,
    running: running.length,
    ended: unseen.map(endKey).join('\n'),
    // A failure not seen yet stays in view with the running jobs; every other end folds into the history.
    active: [...running, ...failed],
    history: [...ended.filter((j) => !failed.includes(j)), ...previous],
  };
  lists.set(jobs, { marks, got });
  return got;
}

// How long the line shows how jobs ended, with the user in front of it, before it lets them go: as long as a toast
// stays, and as long as an error's when one of them failed.
const SHOWN = 4500;
const SHOWN_FAILED = 9000;

/**
 * Lets the ended jobs among these go from the line by themselves once the user has had them in front of them: the
 * window shown and focused for a toast's time without a break. The line kept a finished command until its sheet was
 * opened and closed or the line cleared, and Clear is there only once no job runs (2026-11-20). One that ended while
 * the user was away waits for them, and leaving before the time is up starts it again. Gives back what stops the wait.
 */
export function letEndedGo(jobs: readonly ShellJobRun[]): () => void {
  const ended = jobs.filter((j) => j.state === 'ended' && !seen.has(endKey(j)));
  if (!ended.length) return () => {};
  const shown = ended.some((j) => jobState(j) === 'failed') ? SHOWN_FAILED : SHOWN;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Focus moving into a frame on the page blurs the window but leaves the document focused.
  const look = () => {
    if (document.visibilityState === 'visible' && document.hasFocus()) timer ??= setTimeout(() => markSeen(ended), shown);
    else {
      clearTimeout(timer);
      timer = undefined;
    }
  };
  look();
  document.addEventListener('visibilitychange', look);
  window.addEventListener('focus', look);
  window.addEventListener('blur', look);
  return () => {
    clearTimeout(timer);
    document.removeEventListener('visibilitychange', look);
    window.removeEventListener('focus', look);
    window.removeEventListener('blur', look);
  };
}

/** How many of a line's jobs it names before it counts the rest, as a step's line does with files. */
export const namedJobs = shownCount;

/**
 * A job's command whole, for its row opened and Copy command; its line names it as a step's line does
 * (nameCommand). A job an old log left without its starting call goes by its id.
 */
export const jobCommand = (j: Pick<ShellJobRun, 'command' | 'jobId'>) => j.command?.trim() || j.jobId;

// A script a command runs, by its file: the word in quotes or not that ends in a script's extension.
const SCRIPT_WORD = /"([^"\n]+)"|'([^'\n]+)'|([^\s"'`;|&<>()]+)/g;
const SCRIPT_FILE = /\.(?:mjs|cjs|js|mts|cts|ts|tsx|jsx|py|sh|bash|ps1|rb|pl|php|go|bat|cmd)$/i;
const FIRST_WORD = /"([^"\n]+)"|'([^'\n]+)'|(\S+)/;
const TAG_MAX = 28;
const baseName = (p: string) => p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? p;

/**
 * A short tag for a job's command beside what the model said it does: the script it runs by its file name (node
 * ".../run-bench.mjs" is run-bench.mjs), else the command by name when that is short, else its program's name.
 */
export function shortJobScript(command: string, cwd: string): string {
  const text = command.trim();
  if (!text) return '';
  for (const m of text.matchAll(SCRIPT_WORD)) {
    const word = m[1] ?? m[2] ?? m[3] ?? '';
    if (!SCRIPT_FILE.test(word)) continue;
    const name = baseName(word);
    if (name && name.length <= TAG_MAX) return name;
  }
  const head = nameCommand(text, cwd).head.trim();
  if (head && head.length <= TAG_MAX) return head;
  const first = FIRST_WORD.exec(head || text);
  const program = baseName(first?.[1] ?? first?.[2] ?? first?.[3] ?? '');
  return program.length <= TAG_MAX ? program : `${program.slice(0, TAG_MAX - 1)}…`;
}

/**
 * Compact single-line tooltip preview for a shell command or multi-line script so hovering a background
 * job never expands into a screen-tall tooltip block. Full text stays available inside the opened job row.
 */
export function jobTip(command: string, maxChars = 120): string {
  const lines = command
    .trim()
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  if (!lines.length) return '';
  const first = lines.find((l) => !/^(?:#!|#|set\s+-[a-zA-Z-]+(?:\s+pipefail)?$)/.test(l)) ?? lines[0]!;
  const body = lines.length > 1 ? `${first} …` : first;
  if (body.length <= maxChars) return body;
  const slice = body.slice(0, maxChars - 1);
  const cut = Math.max(slice.lastIndexOf(' '), slice.lastIndexOf('/'), slice.lastIndexOf('\\'));
  return `${(cut > maxChars * 0.6 ? slice.slice(0, cut) : slice).trimEnd()}…`;
}

/**
 * What the model said a job's command does, in the words of the call that started it, when this window has that call:
 * a job of the session's own in its messages, a sub-agent's in the steps it reported. The line leads with them, as a
 * step's line does.
 */
export function jobSaid(j: ShellJobRun, session: SessionView | null, children: ReadonlyMap<string, readonly ChildView[]>): string {
  if (!j.callId) return '';
  if (session && j.ownerSessionId === session.meta.id) return callWords(session.messages).get(j.callId) ?? '';
  for (const kids of children.values()) {
    const kid = kids.find((c) => c.sessionId === j.ownerSessionId);
    if (!kid) continue;
    const said = kid.steps.find((s) => s.id === j.callId)?.input?.description;
    return typeof said === 'string' ? said.trim() : '';
  }
  return '';
}

// The words of each call that has them, read once for each list of messages: the line asks on each tick of its clock.
const saidByCall = new WeakMap<readonly Message[], Map<string, string>>();

function callWords(messages: readonly Message[]): Map<string, string> {
  let got = saidByCall.get(messages);
  if (got) return got;
  got = new Map();
  for (const m of messages) {
    if (m.role !== 'assistant') continue;
    for (const p of m.parts) {
      if (p.type !== 'tool_call') continue;
      const said = typeof p.input?.description === 'string' ? p.input.description.trim() : '';
      if (said) got.set(p.id, said);
    }
  }
  saidByCall.set(messages, got);
  return got;
}

export interface JobOutput {
  output: string;
  truncated: boolean;
}

/** A job's recent output. Reading it leaves what the model has not read for the model. */
export function readJobOutput(sessionId: string, j: ShellJobRun, signal?: AbortSignal): Promise<JobOutput> {
  const q = new URLSearchParams({ jobId: j.jobId, ownerSessionId: j.ownerSessionId, lines: '80', bytes: '16384' });
  return api<JobOutput>(`/sessions/${encodeURIComponent(sessionId)}/job-output?${q}`, { signal });
}

/**
 * Stop one job. The server marks the job killed before it kills it, and the job's end comes as its own event; until
 * then the job reads as stopping, in this window from the click and in every window from the mark. A job that ended
 * meanwhile (409) needs nothing more.
 */
export async function stopJob(sessionId: string, j: ShellJobRun): Promise<void> {
  const key = runKey(j);
  stopping.add(key);
  changed();
  try {
    await api(`/sessions/${encodeURIComponent(sessionId)}/stop-job`, { body: { jobId: j.jobId, ownerSessionId: j.ownerSessionId } });
  } catch (e) {
    stopping.delete(key);
    changed();
    if (e instanceof ApiError && e.status === 409) return;
    throw e;
  }
}

export interface JobStatus {
  state: JobState;
  exitCode: number | null;
  /** How long it ran, once it has ended. */
  ranMs: number;
}

/**
 * A background shell call's job, for its step's line. What the selector returns changes with the job's state, not with
 * each new line of its output, so a long timeline's steps do not draw again while a job prints.
 */
export function useJobStatus(ownerSessionId: string | undefined, jobId: string | undefined): JobStatus | null {
  const key = useStore((s) => {
    if (!jobId || !ownerSessionId || !s.shellJobs.length) return '';
    const j = s.shellJobs.find((x) => x.jobId === jobId && x.ownerSessionId === ownerSessionId);
    return j ? `${jobState(j)}|${j.exitCode ?? ''}|${j.started && j.ended ? j.ended - j.started : 0}` : '';
  });
  if (!key) return null;
  const [state, exitCode, ranMs] = key.split('|');
  return { state: state as JobState, exitCode: exitCode === '' ? null : Number(exitCode), ranMs: Number(ranMs) };
}
