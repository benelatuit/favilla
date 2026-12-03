import { liveTailLines } from './ansi';
import type { ToolStep } from './fold-state';
import { fill } from './i18n';
import { failuresLeft, stepOutcome, stepPaths, stepWhat, toolKind, type ToolKind } from './steps';

/**
 * What a run of steps did, in words, for the lines that stand for it folded: a turn's line and a run's line. Pure,
 * so the components that draw those lines only draw them, and neither reaches into the other for its words.
 */

type T = (key: string) => string;

/** One sort of thing a run did: how many it did of it (files or times), and how many of its steps that took. */
export interface SummaryPart {
  sort: 'read' | 'changed' | 'searched' | 'ran' | 'other';
  /** Files read or changed, searches made, commands run, other steps. */
  n: number;
  /** The steps it took: what is left over counts these, not `n`. */
  steps: number;
}

const SORTS: { sort: SummaryPart['sort']; kinds: readonly ToolKind[]; files?: boolean; one: string; many: string }[] = [
  { sort: 'read', kinds: ['read'], files: true, one: 'Read {n} file', many: 'Read {n} files' },
  { sort: 'changed', kinds: ['write', 'edit', 'patch'], files: true, one: 'Changed {n} file', many: 'Changed {n} files' },
  { sort: 'searched', kinds: ['grep', 'glob', 'web', 'websearch'], one: 'Searched {n} time', many: 'Searched {n} times' },
  { sort: 'ran', kinds: ['shell'], one: 'Ran {n} command', many: 'Ran {n} commands' },
];
const OTHER = { one: '{n} other step', many: '{n} other steps' };
const KNOWN = new Set(SORTS.flatMap((s) => s.kinds));

const named = (s: ToolStep) => {
  const paths = stepPaths(s.input ?? {});
  return paths.length ? paths : [stepWhat(s.name, s.title, s.input)];
};

/** The sorts of thing a run did, in the order a reader asks: what it read, changed, searched, ran, then the rest. */
export function summaryParts(tools: readonly ToolStep[]): SummaryPart[] {
  const parts: SummaryPart[] = [];
  for (const sort of SORTS) {
    const mine = tools.filter((s) => sort.kinds.includes(toolKind(s.name)));
    if (!mine.length) continue;
    parts.push({ sort: sort.sort, n: sort.files ? new Set(mine.flatMap(named)).size : mine.length, steps: mine.length });
  }
  const other = tools.filter((s) => !KNOWN.has(toolKind(s.name))).length;
  if (other) parts.push({ sort: 'other', n: other, steps: other });
  return parts;
}

const words = (p: SummaryPart, t: T) => {
  const sort = SORTS.find((s) => s.sort === p.sort) ?? OTHER;
  return fill(t(p.n > 1 ? sort.many : sort.one), p.n);
};

/** Every sort a run did, each in words ("Read 2 files", "Ran 1 command"). */
export function stepSummary(tools: readonly ToolStep[], t: T): string[] {
  return summaryParts(tools).map((p) => words(p, t));
}

/**
 * The sorts a run did, short enough for one line: up to `most` of them by name; past that the first ones by name
 * and the steps of the rest counted as one ("Read 2 files · Changed 1 file · 3 other steps").
 */
export function shortSummary(tools: readonly ToolStep[], t: T, most = 3): string[] {
  const parts = summaryParts(tools);
  if (parts.length <= most) return parts.map((p) => words(p, t));
  const shown = parts.slice(0, most - 1);
  const rest = tools.length - shown.reduce((n, p) => n + p.steps, 0);
  return [...shown.map((p) => words(p, t)), fill(t(rest > 1 ? OTHER.many : OTHER.one), rest)];
}

/**
 * A finished turn's line: how long it took, then what it did ("Worked 11s · Read 2 files · Changed 1 file · Ran 1
 * command"). A turn still without its record says only what it did. `took` is the turn's time already in words.
 */
export function turnSummaryText(tools: readonly ToolStep[], t: T, took?: string): string {
  return [took ? fill(t('Worked {n}'), took) : '', ...shortSummary(tools, t)].filter(Boolean).join(' · ');
}

/** Whether a run left something for the reader to see: a failure still standing, a step denied or cancelled. */
export function hasStepNotice(tools: readonly ToolStep[]): boolean {
  return (
    failuresLeft(tools).length > 0 ||
    tools.some((s) => {
      const o = stepOutcome(s);
      return o === 'denied' || o === 'cancelled';
    })
  );
}

/** Kinds read by the same verb on a line: an edit and a patch both edit. */
const verbOf = (k: ToolKind) => (k === 'patch' ? 'edit' : k);
const COUNTED: readonly ToolKind[] = ['other', 'mcp', 'task', 'ask', 'checkpoint'];

/**
 * A settled run of up to three steps of one sort reads as one step does, its verb and what each acted on ("Run
 * check the remote · fast-forward"), so it looks like the single steps around it; a longer or mixed run is counted.
 */
export function runWords(tools: readonly ToolStep[]): { kind: ToolKind; whats: string[] } | null {
  if (!tools.length || tools.length > 3) return null;
  const kinds = tools.map((s) => toolKind(s.name));
  if (new Set(kinds.map(verbOf)).size !== 1 || COUNTED.includes(kinds[0])) return null;
  const whats = [...new Set(tools.map((s) => stepWhat(s.name, s.title, s.input)).filter(Boolean))];
  return whats.length ? { kind: kinds[0], whats } : null;
}

/** The steps of a run at work now: running, or still being written by the model. */
export const activeSteps = (tools: readonly ToolStep[]) => tools.filter((s) => !!s.live || s.forming !== undefined);

/**
 * The last lines a run's command at work has written, for its folded line: only while the newest step at work is a
 * command in the foreground that has written something. A command in the background, or a step of another sort at
 * work after it, has nothing here; so the lines go as soon as the command ends.
 */
export function liveShellTail(tools: readonly ToolStep[], lines = 2): string[] {
  const now = activeSteps(tools).at(-1);
  if (!now?.live?.output || toolKind(now.name) !== 'shell') return [];
  const d = now.live.display;
  if (d && (d.kind !== 'terminal' || d.background)) return [];
  if (now.input?.background === true) return [];
  return liveTailLines(now.live.output, lines);
}
