import { liveTailLines } from './ansi';
import { fill } from './i18n';
import { commandFailed } from './steps';
import type { ToolDisplay } from './types';

type T = (key: string) => string;
type TerminalDisplay = Extract<ToolDisplay, { kind: 'terminal' }>;
type TerminalStep = NonNullable<TerminalDisplay['steps']>[number];

/**
 * How one command of several went, as the shell reported it (core tools/shell-steps.ts): it ended with 0; it ended with
 * 1 as a search that found nothing does, which is no failure, as for a whole command; it ended with another code; the
 * shell ended while it ran (by `exit`, by `set -e`, or stopped from outside, so whether the command itself failed is
 * not known); or it never started.
 */
export type TermState = 'ok' | 'answered' | 'failed' | 'ended' | 'not-run';

/** What joins a command to the next: `&&` runs the next only when this one ends with 0. */
export type Joiner = '&&' | ';' | '&';

export interface TermCommand {
  kind: 'command';
  n: number;
  /** The command as written. */
  text: string;
  joiner?: Joiner;
  state: TermState;
  exitCode?: number;
  /** The last lines it wrote, when it failed or the shell ended in it, and the lines were its alone. */
  tail?: string;
}

/** A comment the model wrote between the commands, kept where it was. */
export interface TermNote {
  kind: 'note';
  text: string;
}

export type TermRow = TermCommand | TermNote;

/** What lies between two commands: the separator that joins them, and the comments on the lines between. */
function between(gap: string): { joiner?: Joiner; notes: string[] } {
  let joiner: Joiner | undefined;
  const notes: string[] = [];
  for (const raw of gap.split('\n')) {
    const line = raw.replace(/\r$/, '');
    const hash = line.indexOf('#');
    const code = hash >= 0 ? line.slice(0, hash) : line;
    joiner ??= /&&|;|&/.exec(code)?.[0] as Joiner | undefined;
    if (hash >= 0 && line.slice(hash).trim()) notes.push(line.slice(hash).trim());
  }
  return { joiner, notes };
}

function stateOf(s: TerminalStep, text: string): TermState {
  if (s.state === 'ok') return 'ok';
  if (s.state === 'failed') return s.exitCode === 1 && !commandFailed(text, 1) ? 'answered' : 'failed';
  if (s.state === 'stopped') return 'ended';
  return 'not-run';
}

/**
 * A run of several commands as its rows: each command as written, with how it went, and the comments between them.
 * Only when the shell said where each command lies in the text and the places fit it; otherwise the command shows
 * whole, as before.
 */
export function termRows(d: Pick<TerminalDisplay, 'command' | 'steps'>): TermRow[] | undefined {
  const steps = d.steps;
  if (!steps || steps.length < 2) return;
  const text = d.command;
  let at = 0;
  for (const s of steps) {
    if (!Number.isInteger(s.from) || !Number.isInteger(s.to) || s.from < at || s.to <= s.from || s.to > text.length) return;
    at = s.to;
  }
  const rows: TermRow[] = [];
  const notes = (list: string[]) => list.forEach((note) => rows.push({ kind: 'note', text: note }));
  notes(between(text.slice(0, steps[0].from)).notes);
  steps.forEach((s, i) => {
    const own = text.slice(s.from, s.to).replace(/\r\n/g, '\n');
    const after = between(text.slice(s.to, steps[i + 1]?.from ?? text.length));
    const state = stateOf(s, own);
    rows.push({
      kind: 'command',
      n: s.n,
      text: own,
      ...(i < steps.length - 1 && after.joiner && { joiner: after.joiner }),
      state,
      ...(s.exitCode !== undefined && { exitCode: s.exitCode }),
      // The lines it wrote last, from the first that holds something: pnpm and others start with an empty one.
      ...((state === 'failed' || state === 'ended') && s.tail?.trim() && { tail: s.tail.replace(/^(?:[ \t]*\r?\n)+/, '') }),
    });
    notes(after.notes);
  });
  return rows;
}

const isCommand = (r: TermRow): r is TermCommand => r.kind === 'command';

/**
 * A run in one line, for a list of checks: each command as written and what joins it to the next, a line break read
 * as the `;` it means. Every command stays, a `cd` in front too, so the numbers its step line gives still count.
 */
export function runLine(rows: TermRow[]): string {
  const list = rows.filter(isCommand);
  const join = (r: TermCommand) => (r.joiner === '&&' ? ' &&' : r.joiner === '&' ? ' &' : ';');
  return list.map((r, i) => r.text.replace(/\s+/g, ' ').trim() + (i < list.length - 1 ? join(r) : '')).join(' ');
}

/** The command the run went wrong at: the first that failed, or the one the shell ended in with a code other than 0. */
export function termFault(rows: TermRow[] | undefined): TermCommand | undefined {
  return rows?.filter(isCommand).find((r) => r.state === 'failed' || (r.state === 'ended' && !!r.exitCode));
}

/** Where a run went wrong, for its step line: "Command 4 failed · exit 1". */
export function faultLabel(r: TermCommand, t: T): string {
  return `${fill(t(r.state === 'failed' ? 'Command {n} failed' : 'Ended at command {n}'), r.n)} · exit ${r.exitCode}`;
}

/** How one command went, beside it: nothing for one that ended with 0, its mark says so. */
export function rowLabel(r: TermCommand, t: T): string {
  const code = r.exitCode !== undefined ? `exit ${r.exitCode}` : '';
  if (r.state === 'failed') return `${t('Failed')} · ${code}`;
  if (r.state === 'ended') return code ? `${t('Ended here')} · ${code}` : t('Ended here');
  if (r.state === 'not-run') return t('Not run');
  return r.state === 'answered' ? code : '';
}

/**
 * The last lines of a run that failed, for its folded step: those of the command it went wrong at, or the end of the
 * output when it was one command. None when the lines of that command are not known apart from the others'.
 */
export function failTail(d: Pick<TerminalDisplay, 'output'>, rows: TermRow[] | undefined, max = 3): string[] {
  // Its end holds the last lines: an output of 200 KB is not read whole each time the step is drawn.
  if (!rows) return liveTailLines(d.output.slice(-8192), max);
  const fault = termFault(rows);
  return fault?.tail ? liveTailLines(fault.tail, max) : [];
}
