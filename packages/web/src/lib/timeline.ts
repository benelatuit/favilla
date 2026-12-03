import type { Draft, Message, RunningTool, ToolDisplay, ToolResultPart } from './types';
import { picture, type Picture } from './messages';
import { toolTitle } from './steps';
import { foldTurns, startsTurn, type Work } from './turns';
import { wakeOf, withAbout, type Wake } from './wake';

// ── blocks ─────────────────────────────────────────────────────────────────

export type Block =
  | { kind: 'user'; key: string; m: Message }
  | { kind: 'steer'; key: string; said: Said[] }
  /** A turn the session started itself when work left in the background came back: a turn's start, as a user message is. */
  | { kind: 'wake'; key: string; wake: Wake; time: number }
  | { kind: 'compaction'; key: string; m: Message }
  | { kind: 'text'; key: string; text: string; streaming?: boolean; final?: boolean; ended?: boolean; turn?: string; seg?: string; ledger?: Ledger; lined?: boolean }
  | { kind: 'reasoning'; key: string; text: string; live?: boolean }
  | { kind: 'tool'; key: string; id: string; draftKey?: string; opaque?: boolean; name: string; title: string; input?: Record<string, unknown>; live?: RunningTool; forming?: string; result?: ToolResultPart }
  | { kind: 'refusal'; key: string; text: string };

export type Step = Extract<Block, { kind: 'tool' | 'reasoning' }>;
export type Item = Exclude<Block, Step> | { kind: 'process'; key: string; anchorKey?: string; steps: Step[] } | Work<Item>;

/** One message the user sent while the agent worked: their words and the pictures that went with them. */
export interface Said {
  text: string;
  images: Picture[];
}

/**
 * What the user sent while the agent worked, read at one step, a message at a time: the words kept with each note
 * (`said`), or, in older sessions, the note's text after its first line, with the pictures that share its queue id. The
 * attachment line that names those pictures for the model has the id too, but no words. Older sessions have no ids: a
 * picture goes with the words before it. A stored message does not change, so each is read once, and its cards are the
 * same objects on every build: the live turn's tail is built again for each piece of a streamed answer.
 */
const steersOf = new WeakMap<Message, Said[]>();

function steers(m: Message): Said[] {
  let got = steersOf.get(m);
  if (!got) steersOf.set(m, (got = readSteers(m)));
  return got;
}

function readSteers(m: Message): Said[] {
  const out: Said[] = [];
  const byQueue = new Map<string, Said>();
  let last: Said | undefined;
  const entry = (queueId?: string): Said => {
    let got = queueId ? byQueue.get(queueId) : undefined;
    if (!got) {
      out.push((got = { text: '', images: [] }));
      if (queueId) byQueue.set(queueId, got);
    }
    return got;
  };
  for (const p of m.parts) {
    if (p.type === 'text') {
      if (!p.synthetic || (p.said === undefined && !/^The user sent this (message )?while you were working/.test(p.text))) continue;
      last = entry(p.queueId);
      last.text = p.said ?? p.text.replace(/^[^\n]*\n/, '');
    } else if (p.type === 'image') (p.queueId ? entry(p.queueId) : (last ??= entry())).images.push(picture(p));
  }
  return out.filter((s) => s.text || s.images.length);
}

/** What a turn took and did, from what Favilla recorded: time with the model and with tools, files, checks. */
export interface Ledger {
  ms: number;
  modelMs: number;
  requests: number;
  files: { path: string; added: number; removed: number }[];
  /** steps: how each command of a run of several went, as the shell reported it. */
  runs: { command: string; state: 'passed' | 'failed' | 'unknown'; before?: boolean; exit: number | null; ms: number; steps?: Extract<ToolDisplay, { kind: 'terminal' }>['steps'] }[];
}

/**
 * A wake the session wrote as a message of its own: it woke idle, or read the reports before the turn ended. Such a
 * wake starts a stretch with an answer of its own above it. A report that came with a step's results starts a stretch
 * on screen too, but the work before it has no answer to carry its figures: they stay the turn's, on its last answer.
 */
const ownWake = (m: Message): boolean => m.origin === 'harness' && !!wakeOf(m);

/**
 * The stretch of work each message is in, for its ledger: its turn, or, from a wake of its own on (ownWake), the
 * stretch that wake starts. Every slice the timeline reads starts at a turn's start or at such a wake, so a slice read
 * on its own names its stretches the same.
 */
class Stretches {
  private open = new Map<string, string>();
  of(m: Message): string | undefined {
    if (!m.turn) return undefined;
    if (ownWake(m)) this.open.set(m.turn, `${m.turn}:${m.id}`);
    return this.open.get(m.turn) ?? m.turn;
  }
}

/** Each stretch's ledger, for stretches that ran a tool; plain answers have none. */
function ledgers(messages: Message[]): Map<string, Ledger> {
  const byTurn = new Map<string, Message[]>();
  const stretches = new Stretches();
  for (const m of messages) {
    if (!m.turn || m.replay) continue;
    const seg = stretches.of(m)!;
    const list = byTurn.get(seg);
    if (list) list.push(m);
    else byTurn.set(seg, [m]);
  }
  const out = new Map<string, Ledger>();
  for (const [turn, ms] of byTurn) {
    let modelMs = 0;
    let requests = 0;
    const files = new Map<string, { path: string; added: number; removed: number }>();
    const runs: Ledger['runs'] = [];
    let tools = 0;
    ms.forEach((m, i) => {
      if (m.role === 'assistant') {
        requests++;
        if (i > 0) modelMs += Math.max(0, m.time - ms[i - 1].time);
      }
      for (const p of m.parts) {
        if (p.type !== 'tool_result') continue;
        tools++;
        const d = p.display;
        if (d?.kind === 'diff') {
          for (const f of d.files) {
            const cur = files.get(f.path) ?? { path: f.path, added: 0, removed: 0 };
            cur.added += f.added;
            cur.removed += f.removed;
            files.set(f.path, cur);
          }
        } else if (d?.kind === 'terminal' && !d.background) {
          // What the engine concluded, never a second reading of the exit code; only older sessions lack it.
          const run = p.evidence?.run;
          runs.push({ command: d.command, state: run?.outcome ?? (d.exitCode === 0 ? 'passed' : 'failed'), before: run?.before, exit: d.exitCode, ms: d.durationMs, ...(d.steps && { steps: d.steps }) });
        } else if (d?.kind === 'checks') for (const r of d.results) runs.push({ command: r.command, state: d.incomplete ? 'unknown' : r.ok ? 'passed' : 'failed', before: d.before, exit: r.ok ? 0 : null, ms: r.durationMs });
      }
    });
    if (!tools) continue;
    out.set(turn, { ms: Math.max(0, ms[ms.length - 1].time - ms[0].time), modelMs, requests, files: [...files.values()], runs });
  }
  return out;
}

/** Answers the harness asked to rewrite: the rewrite follows, and the draft is not shown. */
function asksForRewrite(m: Message | undefined): boolean {
  return m?.origin === 'harness' && m.parts.some((p) => p.type === 'text' && p.text.includes('Rewrite your last message'));
}

function rewrittenAnswers(messages: Message[]): Set<string> {
  const rewritten = new Set<string>();
  messages.forEach((m, i) => {
    if (m.role === 'assistant' && asksForRewrite(messages[i + 1])) rewritten.add(m.id);
  });
  return rewritten;
}

/**
 * A wake with each command by what its start call said it does. A stored message does not change, nor does what came
 * before it: each is read once, from the history before it.
 */
const abouts = new WeakMap<Message, Wake>();

function aboutOf(m: Message, wake: Wake, { messages, results }: TimelineInput): Wake {
  let got = abouts.get(m);
  if (!got) {
    if (!wake.jobs.some((j) => j.kind === 'command')) return wake;
    const at = messages.lastIndexOf(m);
    abouts.set(m, (got = withAbout(wake, at >= 0 ? messages.slice(Math.max(0, at - 400), at) : [], results)));
  }
  return got;
}

function toBlocks(messages: Message[], input: TimelineInput, rewritten: ReadonlySet<string>) {
  const { results, running } = input;
  const out: Block[] = [];
  const calls = new Set<string>();
  const turns = new Set<string>();
  const stretches = new Stretches();
  const woke = (m: Message) => {
    const wake = wakeOf(m);
    if (wake) out.push({ kind: 'wake', key: m.origin === 'harness' ? m.id : `wake:${m.id}`, wake: aboutOf(m, wake, input), time: m.time });
  };
  for (const m of messages) {
    // Copies of recent work placed after a compaction summary: the originals are already on screen.
    if (m.replay) continue;
    if (m.turn) turns.add(m.turn);
    const seg = stretches.of(m);
    if (m.role === 'assistant') {
      m.parts.forEach((p, i) => {
        const key = `${m.id}:${i}`;
        if (p.type === 'reasoning' && p.text.trim()) out.push({ kind: 'reasoning', key, text: p.text });
        else if (p.type === 'text' && p.text.trim() && !rewritten.has(m.id)) out.push({ kind: 'text', key, text: p.text, turn: m.turn, seg, ended: !m.stop || m.stop === 'end' });
        else if (p.type === 'opaque') {
          // The provider's own web search runs on its side; show what it looked up.
          const d = (p.data ?? {}) as { action?: { type?: string; query?: string; queries?: string[]; url?: string; pattern?: string }; name?: string; input?: { query?: string } };
          const a = d.action ?? {};
          const title =
            p.label === 'web_search_call'
              ? a.type === 'open_page'
                ? (a.url ?? '')
                : a.type === 'find_in_page'
                  ? `${a.pattern ?? ''} · ${a.url ?? ''}`
                  : (a.query ?? a.queries?.join(' · ') ?? '')
              : p.label === 'server_tool_use' && d.name === 'web_search'
                ? (d.input?.query ?? '')
                : '';
          if (title) out.push({ kind: 'tool', key, id: key, opaque: true, name: 'web_search', title });
        } else if (p.type === 'tool_call') {
          calls.add(p.id);
          const live = results.has(p.id) ? undefined : running.get(p.id);
          const input = (p.input ?? {}) as Record<string, unknown>;
          out.push({ kind: 'tool', key: p.id, id: p.id, draftKey: key, name: p.name, title: live?.title ?? toolTitle(p.name, input), input, live, result: results.get(p.id) });
        }
      });
      if (m.stop === 'refusal') out.push({ kind: 'refusal', key: `${m.id}:refusal`, text: (m as Message & { refusal?: string }).refusal ?? '' });
    } else if (m.origin === 'compaction') out.push({ kind: 'compaction', key: m.id, m });
    else if (m.origin === 'user') out.push({ kind: 'user', key: m.id, m });
    else if (m.origin === 'harness') woke(m);
    else if (m.origin === 'tool') {
      // A report that came in while a step ran goes with that step's results: the work after it is a stretch of its own.
      woke(m);
      const said = steers(m);
      if (said.length) out.push({ kind: 'steer', key: m.id, said });
    }
  }
  return { blocks: out, calls, turns };
}

function appendLive(out: Block[], { running, drafts }: TimelineInput, calls: ReadonlySet<string>, settledCalls?: ReadonlySet<string>): void {
  for (const r of running.values()) if (!calls.has(r.callId) && !settledCalls?.has(r.callId)) out.push({ kind: 'tool', key: r.callId, id: r.callId, name: r.name, title: r.title, input: r.input, live: r });
  for (const d of drafts.values()) {
    for (const [i, p] of [...d.parts.entries()].sort((a, b) => a[0] - b[0])) {
      if (!p.text) continue;
      const key = `${d.id}:${i}`;
      if (p.kind === 'reasoning') out.push({ kind: 'reasoning', key, text: p.text, live: true });
      else if (p.kind === 'text') out.push({ kind: 'text', key, text: p.text, streaming: true });
      else if (p.kind === 'tool') out.push({ kind: 'tool', key, id: key, name: p.name ?? 'tool', title: p.name ?? 'tool', forming: p.text });
    }
  }
}

/** `closer`: what starts the turn after these blocks, when it is not among them (a slice of the history). */
function markAnswers(out: Block[], books: ReadonlyMap<string, Ledger>, live: boolean, closer?: string): void {
  // The last answer of each turn gets the copy action, and the turn's ledger when it did any work. While the last
  // turn is at work, a text with steps after it is a note between them: the ledger had shown under such a note, a
  // turn's figures halfway down it, above the step still running. The figures of the turn still at work wait for its
  // end, when its steps fold into the line that carries them. A wake starts a turn as a user message does: the answer
  // above it ended the turn before and keeps its place as that turn's answer.
  // A stretch that a wake cut short while its steps ran (a report that came with a step's results) has no answer: its
  // last note was said before the steps that followed it.
  for (let i = out.length - 1, seen = false, last = true, after = false, cut = closer === 'wake'; i >= 0; i--) {
    const b = out[i];
    if (startsTurn(b.kind)) (seen = false), (last = false), (after = false), (cut = b.kind === 'wake');
    else if (b.kind === 'tool' || b.kind === 'reasoning') after = true;
    else if (b.kind === 'text' && !seen && !b.streaming) {
      if (!(live && last && after) && !(cut && after)) {
        b.final = true;
        const seg = b.seg ?? b.turn;
        b.ledger = seg && !(live && last) ? books.get(seg) : undefined;
      }
      seen = true;
    } else if (b.kind === 'text') seen = true;
  }
}

function toItems(blocks: Block[]): Item[] {
  const items: Item[] = [];
  for (const b of blocks) {
    if (b.kind === 'tool' || b.kind === 'reasoning') {
      const last = items[items.length - 1];
      if (last?.kind === 'process') last.steps.push(b);
      else items.push({ kind: 'process', key: `p:${b.key}`, anchorKey: `p:${b.kind === 'tool' && b.draftKey ? b.draftKey : b.key}`, steps: [b] });
    } else items.push(b);
  }
  return items;
}

/** The keys of the blocks an item draws, the ones inside a folded run or turn included. */
export const keysOf = (it: Item): string[] => (it.kind === 'process' ? it.steps.map((s) => s.key) : it.kind === 'work' ? it.items.flatMap(keysOf) : [it.key]);

interface TimelineInput {
  messages: Message[];
  results: Map<string, ToolResultPart>;
  running: Map<string, RunningTool>;
  drafts: Map<string, Draft>;
  live: boolean;
  embedded: boolean;
  sessionId?: string;
}

interface History {
  end: number;
  items: Item[];
  calls: Set<string>;
  turns: Set<string>;
}

export interface TimelineBuild {
  input: TimelineInput;
  history: History;
  books: ReadonlyMap<string, Ledger>;
  rewritten: ReadonlySet<string>;
  items: Item[];
}

/** The last message that starts a turn on screen: the user's, or a wake from work done in the background. */
function lastUser(messages: Message[], from: number): number {
  for (let i = messages.length - 1; i >= from; i--) {
    const m = messages[i];
    // A report that came with a step's results is not one: the turn it is in goes on in the tail, as it did before.
    if (!m.replay && m.role !== 'assistant' && (m.origin === 'user' || ownWake(m))) return i;
  }
  return -1;
}

function settledThrough(input: TimelineInput, history: History, end: number, books: ReadonlyMap<string, Ledger>, rewritten: ReadonlySet<string>): History {
  if (end === history.end) return history;
  const { blocks, calls, turns } = toBlocks(input.messages.slice(history.end, end), input, rewritten);
  // The next block starts a turn (a user message or a wake). It closes this turn even though it is drawn with the tail.
  const closer = end < input.messages.length && ownWake(input.messages[end]) ? 'wake' : undefined;
  markAnswers(blocks, books, false, closer);
  const items = toItems(blocks);
  return {
    end,
    items: history.items.concat(input.embedded ? items : foldTurns(items, true, closer)),
    calls: new Set([...history.calls, ...calls]),
    turns: new Set([...history.turns, ...turns]),
  };
}

function withTail(input: TimelineInput, history: History, books: ReadonlyMap<string, Ledger>, rewritten: ReadonlySet<string>): TimelineBuild {
  const { blocks, calls } = toBlocks(input.messages.slice(history.end), input, rewritten);
  appendLive(blocks, input, calls, history.calls);
  markAnswers(blocks, books, input.live);
  const tail = toItems(blocks);
  // The last turn folds as soon as the session is idle: its steps gather into the line above its answer.
  return { input, history, books, rewritten, items: history.items.concat(input.embedded ? tail : foldTurns(tail, !input.live)) };
}

function rebuild(input: TimelineInput): TimelineBuild {
  const books = ledgers(input.messages);
  const rewritten = rewrittenAnswers(input.messages);
  const empty: History = { end: 0, items: [], calls: new Set(), turns: new Set() };
  const history = settledThrough(input, empty, Math.max(0, lastUser(input.messages, 0)), books, rewritten);
  return withTail(input, history, books, rewritten);
}

function historyToolChanged({ input: before, history }: TimelineBuild, { results, running }: TimelineInput): boolean {
  if (before.results !== results) {
    for (const id of history.calls) if (before.results.get(id) !== results.get(id)) return true;
  }
  if (before.running !== running) {
    for (const [id, tool] of before.running) if (history.calls.has(id) && running.get(id) !== tool) return true;
    for (const id of running.keys()) if (history.calls.has(id) && !before.running.has(id)) return true;
  }
  return false;
}

/** The reference build treats the entire conversation as one list, including across the last user boundary. */
export function buildFullTimeline(input: TimelineInput): Item[] {
  const { blocks, calls } = toBlocks(input.messages, input, rewrittenAnswers(input.messages));
  appendLive(blocks, input, calls);
  markAnswers(blocks, ledgers(input.messages), input.live);
  const items = toItems(blocks);
  return input.embedded ? items : foldTurns(items, !input.live);
}

export function buildTimeline(input: TimelineInput, previous?: TimelineBuild): TimelineBuild {
  if (!previous || previous.input.sessionId !== input.sessionId || previous.input.embedded !== input.embedded || historyToolChanged(previous, input)) return rebuild(input);

  const { history, rewritten, input: before } = previous;
  const { messages } = input;
  if (messages === before.messages) return withTail(input, history, previous.books, rewritten);

  // The store hands out new arrays on appends and on replacements. Compare the prefix only when that array changes.
  const length = before.messages.length;
  if (messages.length <= length || !before.messages.every((m, i) => m === messages[i])) return rebuild(input);
  if (messages.slice(length).some((m) => m.replay || m.origin === 'compaction' || asksForRewrite(m))) return rebuild(input);

  const pending = messages.slice(history.end);
  // Some histories can give two stretches the same turn ID. A ledger then needs both, even across a user message. Work
  // after a wake in the middle of a turn is a stretch of its own, its ledger read from the wake on.
  const reopened = new Set<string>();
  const shared = pending.some((m) => {
    if (m.replay || !m.turn) return false;
    if (ownWake(m)) reopened.add(m.turn);
    return history.turns.has(m.turn) && !reopened.has(m.turn);
  });
  if (shared) return rebuild(input);
  const books = new Map([...previous.books, ...ledgers(pending)]);
  const end = Math.max(history.end, lastUser(messages, length));
  return withTail(input, settledThrough(input, history, end, books, rewritten), books, rewritten);
}

/**
 * The last build of each session's timeline, so going back to a session reuses what was built for it instead of
 * reading its whole history again. Keyed by session, and apart for a sub-agent's sheet.
 */
const TIMELINE_CACHE_LIMIT = 24;
const timelineBuilds = new Map<string, TimelineBuild>();
const buildKey = (owner: string | undefined, embedded: boolean) => `${embedded ? 'e' : 'm'}:${owner ?? ''}`;

/**
 * A session's timeline, built from the last build kept for it and kept in its place. A build is a pure function of what
 * it is given, so one kept from a render React then drops is still one the next build can start from: buildTimeline
 * checks the messages it was built from are where it left them, and builds afresh when they are not.
 */
export function cachedTimeline(input: Parameters<typeof buildTimeline>[0], carriedFrom?: string): TimelineBuild {
  const key = buildKey(input.sessionId, input.embedded);
  // A branch just made from this window's session starts from that session's build: it holds the same messages, and
  // its own are appended to them.
  const kept = timelineBuilds.get(key);
  const carried = !kept && carriedFrom !== undefined ? timelineBuilds.get(buildKey(carriedFrom, input.embedded)) : undefined;
  const built = buildTimeline(input, kept ?? (carried && { ...carried, input: { ...carried.input, sessionId: input.sessionId } }));
  timelineBuilds.delete(key);
  timelineBuilds.set(key, built);
  while (timelineBuilds.size > TIMELINE_CACHE_LIMIT) {
    const oldest = timelineBuilds.keys().next().value;
    if (oldest === undefined) break;
    timelineBuilds.delete(oldest);
  }
  return built;
}
