import { fmtDuration } from './format';
import { nameCommand } from './steps';
import type { Message } from './types';

type Part = Message['parts'][number];

/**
 * Work the session left in the background came back (session.ts): a command that ended, a sub-agent's report, a
 * tool's result, shadow tests that failed late. The engine says so in three places, and each starts a stretch of work
 * of its own on screen, under a line that says what came back and that the agent went on because of it:
 *
 * - an idle session wakes into a turn of its own (wake()): a harness message, its reports and "Carry on with the work…";
 * - a turn about to end reads the reports first (endChecks): a harness message, its reports and "Take it into account…";
 * - a report that came in while another step ran goes along with that step's results (executeTools): an unwrapped,
 *   synthetic text part of the tool message.
 *
 * A message released from memory keeps only a preview of a long part (store/pack.ts), cut with "…": the closing tag
 * and whatever followed may be gone, and the reports at its top still read.
 */
export interface WakeJob {
  kind: 'command' | 'agent' | 'tool' | 'shadow' | 'task';
  /** The job's id (job_1), a sub-agent's description, a tool call's description. */
  name: string;
  /** A command's exit code: null when it had none (killed by a signal). */
  exit?: number | null;
  /** How long a command ran, in seconds. */
  seconds?: number;
  /** The command as the engine reported it, on one line. */
  command?: string;
  /** What the call that started the command said it does (its description), when the history still has that call. */
  about?: string;
  /** Stopped by the user before it was done. */
  stopped?: boolean;
  /** Ended badly: a non-zero exit, a report that says it failed, shadow tests that fail. */
  failed?: boolean;
}

export interface Wake {
  jobs: WakeJob[];
  /** What was still running in the background when the session woke. */
  still: string[];
}

/** The engine's words for each kind of report, one report per match; each starts a line. */
const COMMAND = /^The background command (\S+) ended with exit code (-?\d+|none)(?: after (\d+) s)?(?:: (.*))?/;
const AGENT = /^The background sub-agent "(.*)" (has finished|was stopped by the user)/;
const TOOL = /^The (\S+) call "(.*)" in the background (has finished|was stopped by the user)/;
const SHADOW = /^Pre-turn request-only shadow tests \(([^)]*)\)/;
/** Older sessions said what was done as a list after this line, or the one thing on the line itself. */
const DONE = /^Done in the background:\s*(.*)$/;
const STILL = /^Still running in the background: (.*)\.$/;
const CARRY = /Carry on with the work this was part of/;
/** The end of a report a turn reads before it ends (endChecks). */
const BEFORE_END = /\n?Take it into account before you finish\.\s*$/;
const FAILED = /^It failed\b/;
/** What starts a report: an unwrapped text is a wake only when it opens with one. */
const OPENS = [COMMAND, AGENT, TOOL, SHADOW, DONE];
/** A command line the engine cut to fit, with the log it points to when the output was longer than the report. */
const LOG_NOTE = /\s*\(full output log: [^)]*\)\s*$/;

/** The note's own text: its tags taken off, a closing tag cut away with the end of a preview or not. */
function unwrap(raw: string): string {
  let text = raw.replace(/\r\n/g, '\n').trim();
  const wrapped = text.startsWith('<harness-note>');
  if (wrapped) text = text.slice('<harness-note>'.length);
  const close = text.lastIndexOf('</harness-note>');
  if (close >= 0) text = text.slice(0, close);
  else if (wrapped) text = text.replace(/…$/, '');
  return text.replace(BEFORE_END, '');
}

/** What a text says ended in the background; null when it is not a wake (a rewrite request, a note). */
export function parseWake(raw: string): Wake | null {
  const text = unwrap(raw);
  const lines = text.split('\n');
  const jobs: WakeJob[] = [];
  const still: string[] = [];
  // A report's own text (a command's output, a sub-agent's report) can hold anything, a line that looks like the
  // start of another report too: a report starts only after a blank line or at the top, as the engine joins them.
  let open = true;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) {
      open = true;
      continue;
    }
    if (!open) continue;
    open = false;
    let m: RegExpExecArray | null;
    if ((m = COMMAND.exec(line))) {
      const exit = m[2] === 'none' ? null : Number(m[2]);
      const command = m[4]?.replace(LOG_NOTE, '').replace(/…$/, '').trim();
      jobs.push({
        kind: 'command',
        name: m[1],
        exit,
        ...(m[3] ? { seconds: Number(m[3]) } : {}),
        ...(command && { command }),
        ...(exit !== 0 && { failed: true }),
      });
    } else if ((m = AGENT.exec(line))) {
      const stopped = m[2] !== 'has finished';
      // "Its report:" and then the report: a report that begins with "It failed" is a failure.
      const failed = FAILED.test(lines[i + 1] ?? '');
      jobs.push({ kind: 'agent', name: m[1], ...(stopped && { stopped }), ...(failed && { failed }) });
    } else if ((m = TOOL.exec(line))) {
      const stopped = m[3] !== 'has finished';
      const failed = FAILED.test(lines[i + 1] ?? '');
      jobs.push({ kind: 'tool', name: m[2], ...(stopped && { stopped }), ...(failed && { failed }) });
    } else if (SHADOW.test(line)) {
      jobs.push({ kind: 'shadow', name: 'shadow tests', failed: true });
    } else if ((m = DONE.exec(line))) {
      const named = m[1].trim();
      if (named) jobs.push({ kind: 'task', name: named });
      // The list under it: one thing done per line.
      for (let j = i + 1; j < lines.length && /^\s*[-*•]\s+/.test(lines[j]); j++, i++) {
        jobs.push({ kind: 'task', name: lines[j].replace(/^\s*[-*•]\s+/, '').trim().replace(/^"(.*)"$/, '$1') });
      }
      open = true;
    } else if ((m = STILL.exec(line))) {
      for (const s of m[1].split(/,\s*/)) {
        const name = s.replace(/^"|"$/g, '').trim();
        if (name) still.push(name);
      }
    }
  }
  if (!jobs.length) return CARRY.test(text) ? { jobs: [], still } : null;
  return { jobs, still };
}

/** A synthetic text in a tool message that is a background report: unwrapped, and opening with one. */
function isReport(p: Part): p is Extract<Part, { type: 'text' }> {
  if (p.type !== 'text' || !p.synthetic || p.said !== undefined || p.queueId) return false;
  const head = p.text.trimStart();
  return OPENS.some((re) => re.test(head));
}

/** Reports read from several parts, as one wake: one part each, so no part's text runs into another's. */
function merge(texts: string[]): Wake | null {
  let out: Wake | null = null;
  for (const text of texts) {
    const w = parseWake(text);
    if (!w) continue;
    if (!out) out = { jobs: [...w.jobs], still: [...w.still] };
    else {
      out.jobs.push(...w.jobs);
      for (const s of w.still) if (!out.still.includes(s)) out.still.push(s);
    }
  }
  return out;
}

const read = new WeakMap<Message, Wake | null>();

/**
 * The wake a stored message carries: a harness message's text, or the background reports a tool message took along.
 * A stored message does not change: each is read once.
 */
export function wakeOf(m: Message): Wake | null {
  if (m.role === 'assistant' || (m.origin !== 'harness' && m.origin !== 'tool')) return null;
  let got = read.get(m);
  if (got === undefined) {
    const texts =
      m.origin === 'harness'
        ? m.parts.flatMap((p) => (p.type === 'text' ? [p.text] : []))
        : m.parts.filter(isReport).map((p) => p.text);
    read.set(m, (got = texts.length ? merge(texts) : null));
  }
  return got;
}

/** The jobs that ended badly, a stop by the user aside: the user knows what they stopped. */
export const wakeFailures = (w: Wake): WakeJob[] => w.jobs.filter((j) => j.failed && !j.stopped);

/** How a wake reads on its strip and on the working line. */
export interface WakeWords {
  /** What came back, as the strip's label: "Background shell returned". */
  title: string;
  /** The job's id, set in the code face: one command only. */
  job?: string;
  /** What the one job was, in a few words: the start call's description, else the command by name. */
  what?: string;
  /** How long the one command ran. */
  took?: string;
  /** The exit code or failure, in the fault ink; none when everything ended well. */
  fault?: string;
  /** What is still running in the background, when anything is. */
  still?: string;
  /** Every job, one per line, for the strip's tip. */
  tip: string;
  /** The working line's words while the turn this wake started runs. */
  going: string;
}

const fillIn = (template: string, n: string | number) => template.replace('{n}', String(n));

/** A command's few words: what its start call said it does, else the command by name, on one line. */
function commandWhat(j: WakeJob): string | undefined {
  if (j.about) return j.about;
  return j.command ? nameCommand(j.command).head.replace(/\s+/g, ' ').trim() || undefined : undefined;
}

function jobTitle(j: WakeJob, t: (key: string) => string): string {
  switch (j.kind) {
    case 'command':
      return t(j.failed ? 'Background shell ended with an error' : 'Background shell returned');
    case 'agent':
      return t(j.stopped ? 'Background sub-agent was stopped' : j.failed ? 'Background sub-agent failed' : 'Background sub-agent returned');
    case 'tool':
      return t(j.stopped ? 'Background step was stopped' : j.failed ? 'Background step failed' : 'Background step returned');
    case 'shadow':
      return t('The shadow tests failed on the change');
    case 'task':
      return t('Background task returned');
  }
}

function jobWhat(j: WakeJob): string | undefined {
  if (j.kind === 'command') return commandWhat(j);
  if (j.kind === 'shadow') return undefined;
  return j.name;
}

function jobFault(j: WakeJob, t: (key: string) => string): string | undefined {
  if (j.kind === 'command' && j.failed) return j.exit === null || j.exit === undefined ? t('no exit code') : fillIn(t('exit code {n}'), j.exit);
  return undefined;
}

function jobTip(j: WakeJob, t: (key: string) => string): string {
  const what = jobWhat(j);
  const took = j.seconds !== undefined ? fmtDuration(j.seconds * 1000) : undefined;
  return [jobTitle(j, t), j.kind === 'command' ? j.name : undefined, what, took, jobFault(j, t)].filter(Boolean).join(' · ');
}

function goingWords(w: Wake, t: (key: string) => string): string {
  const kinds = new Set(w.jobs.map((j) => j.kind));
  if (kinds.size === 1 && kinds.has('command')) {
    return w.jobs.length === 1 ? fillIn(t('Background shell {n} returned · carrying on'), w.jobs[0].name) : t('Background shell returned · carrying on');
  }
  if (kinds.size === 1 && kinds.has('agent')) return t('Background sub-agent returned · carrying on');
  return t('Background work returned · carrying on');
}

export function wakeWords(w: Wake, t: (key: string) => string): WakeWords {
  const still = w.still.length ? fillIn(t('still running: {n}'), w.still.join(', ')) : undefined;
  const tip = w.jobs.map((j) => jobTip(j, t)).join('\n');
  const going = goingWords(w, t);
  if (!w.jobs.length) return { title: t('Background work came back'), tip, going, ...(still && { still }) };
  if (w.jobs.length === 1) {
    const j = w.jobs[0];
    const fault = jobFault(j, t);
    const what = jobWhat(j);
    return {
      title: jobTitle(j, t),
      tip,
      going,
      ...(j.kind === 'command' && { job: j.name }),
      ...(what && { what }),
      ...(j.seconds !== undefined && { took: fmtDuration(j.seconds * 1000) }),
      ...(fault && { fault }),
      ...(still && { still }),
    };
  }
  const bad = wakeFailures(w).length;
  const fault = bad ? fillIn(t(bad === 1 ? '{n} ended with an error' : '{n} ended with errors'), bad) : undefined;
  const commands = w.jobs.every((j) => j.kind === 'command');
  // The longest of several commands: the time the wait took.
  const seconds = commands ? Math.max(...w.jobs.map((j) => j.seconds ?? 0)) : 0;
  return {
    title: fillIn(t(commands ? '{n} background shells returned' : '{n} background jobs came back'), w.jobs.length),
    what: w.jobs.map((j) => (j.kind === 'command' ? j.name : jobWhat(j))).filter(Boolean).join(' · '),
    tip,
    going,
    ...(seconds > 0 && { took: fmtDuration(seconds * 1000) }),
    ...(fault && { fault }),
    ...(still && { still }),
  };
}

/**
 * The description of the shell call that started each background command, from the history before the wake: a
 * command reads by what the agent said it does ("build the site") before what it runs. Found by the job id its card
 * kept, else by its result's first words; a call released from memory or cut away by compaction is not found, and
 * the command by name stands in.
 */
export function withAbout(w: Wake, before: readonly Message[], results: ReadonlyMap<string, { content: string; display?: unknown }>): Wake {
  const want = new Set(w.jobs.filter((j) => j.kind === 'command' && !j.about).map((j) => j.name));
  if (!want.size) return w;
  const found = new Map<string, string>();
  for (let i = before.length - 1; i >= 0 && found.size < want.size; i--) {
    const m = before[i];
    if (m.role !== 'assistant') continue;
    for (const p of m.parts) {
      if (p.type !== 'tool_call' || typeof (p.input as { description?: unknown })?.description !== 'string') continue;
      const r = results.get(p.id);
      if (!r) continue;
      const d = r.display as { kind?: string; background?: string } | undefined;
      const job = d?.kind === 'terminal' && d.background ? d.background : /\bStarted background job (\S+?) \(/.exec(r.content.slice(0, 600))?.[1];
      if (!job || !want.has(job) || found.has(job)) continue;
      const about = ((p.input as { description: string }).description ?? '').replace(/\s+/g, ' ').trim();
      if (about) found.set(job, about);
    }
  }
  if (!found.size) return w;
  return { ...w, jobs: w.jobs.map((j) => (j.kind === 'command' && found.has(j.name) ? { ...j, about: found.get(j.name) } : j)) };
}
