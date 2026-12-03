/**
 * Sessions' views: the last ones in hand, asked for with only what is new where the server can, and fetched ahead of
 * a click.
 */

import { api, type ServerEvent } from '../api';
import type { Message, SessionView, ToolResultPart } from '../types';
import { state } from './core';
import { indexResults } from './live';
import type { ViewRequest } from './types';

/** Sessions whose last view stays in hand, so going back to one draws it in the same frame. */
export const RECENT_VIEW_LIMIT = 24;
export const recentViews = new Map<string, { session: SessionView; results: Map<string, import('../types').ToolResultPart> }>();

export function rememberView(session: SessionView | null, results: Map<string, import('../types').ToolResultPart>): void {
  // A stand-in drawn while the view loads holds nothing of the server's: keeping it would hide the real one.
  if (!session?.meta.id || session.sessionLoading) return;
  branchSeeds.delete(session.meta.id);
  recentViews.delete(session.meta.id);
  recentViews.set(session.meta.id, { session, results });
  while (recentViews.size > RECENT_VIEW_LIMIT) {
    const oldest = recentViews.keys().next().value;
    if (oldest === undefined) break;
    recentViews.delete(oldest);
  }
}

/** The view the window last had of a session, with its results; a stand-in is not one. */
export function heldView(id: string): { session: SessionView; results: Map<string, ToolResultPart> } | undefined {
  if (state.session?.meta.id === id && !state.session.sessionLoading) return { session: state.session, results: state.results };
  return recentViews.get(id);
}

/**
 * The start a session shares with a branch of it, or with the session it branched from, taken from that one's view in
 * hand: for a session with no view of its own yet. Its stand-in draws these messages at once, and its view is asked for
 * with only what comes after them. Messages are the held view's very objects.
 */
const branchSeeds = new Map<string, { messages: Message[]; results: Map<string, ToolResultPart> }>();
const BRANCH_SEED_LIMIT = 4;

export function seedBranchPrefix(id: string, messages: Message[], results: Map<string, ToolResultPart>): void {
  if (!messages.length) return;
  branchSeeds.delete(id);
  branchSeeds.set(id, { messages, results });
  while (branchSeeds.size > BRANCH_SEED_LIMIT) branchSeeds.delete(branchSeeds.keys().next().value!);
}

export function branchSeed(id: string): { messages: Message[]; results: Map<string, ToolResultPart> } | undefined {
  return branchSeeds.get(id);
}

/**
 * Where `id` and a session held in hand share the start of their history, through a branch between them: `id` branched
 * from the held one, or the held one from `id`. The messages before the branch point are the same in both, whichever
 * side of it the branch was cut. A branch cut before its point does not hold that message: its `base`, the history it
 * reads from `id`'s file, says how many it shares instead. Seeded for `id` when it has no view of its own; says whether
 * it was.
 */
type Related = { id: string; branchOf?: { id: string; message: string }; base?: { id: string; messages: number } };
export function seedFromRelative(id: string, rows: readonly Related[]): boolean {
  if (heldView(id) || branchSeeds.has(id)) return false;
  const target = rows.find((r) => r.id === id);
  const pairs: { donor: string; message: string; count?: number }[] = [];
  if (target?.branchOf) pairs.push({ donor: target.branchOf.id, message: target.branchOf.message });
  // The held sessions that branched from it: the open one first, then the ones kept, the latest first.
  const held = [...(state.session && !state.session.sessionLoading ? [state.session] : []), ...[...recentViews.values()].reverse().map((v) => v.session)];
  for (const view of held) {
    const row: Related | undefined = rows.find((r) => r.id === view.meta.id);
    const of = view.meta.branchOf ?? row?.branchOf;
    const base = view.meta.base ?? row?.base;
    if (of?.id === id) pairs.push({ donor: view.meta.id, message: of.message, count: base?.id === id ? base.messages : undefined });
  }
  for (const { donor, message, count } of pairs) {
    const view = heldView(donor);
    if (!view) continue;
    const messages = view.session.messages;
    const at = messages.findIndex((m) => m.id === message);
    const shared = at > 0 ? at : count !== undefined && count <= messages.length ? count : 0;
    if (shared <= 0) continue;
    seedBranchPrefix(id, messages.slice(0, shared), view.results);
    return true;
  }
  return false;
}

/** The next view of a session is asked for whole. */
export function askWhole(id: string): void {
  wholeNext.add(id);
}

/**
 * Whether the server answers a view asked with `?after=&count=` with only the messages after them. One that can says
 * so in any view it sends (`deltaFrom`, 0 for a whole one); until one has, views are asked for whole, as a server that
 * predates it would ignore the question and its answer would cost the same.
 */
let deltaViews = false;

/** A server that said it answers views with only what is new: views are asked for that way from now on. */
export function noteDeltaViews(): void {
  deltaViews = true;
}
/** Sessions whose next view is asked for whole: a delta came that did not fit the messages in hand. */
const wholeNext = new Set<string>();

/** Asks for only what came after the messages in hand, from a server that can say so; any other sends them all. */
export function viewPath(id: string): string {
  const base = `/sessions/${id}`;
  const held = deltaViews && !wholeNext.delete(id) ? (heldView(id)?.session.messages ?? branchSeeds.get(id)?.messages) : undefined;
  if (!held?.length) return base;
  return `${base}?after=${encodeURIComponent(held[held.length - 1].id)}&count=${held.length}`;
}

/** The same saved message as one in hand: the history only grows, so its id, time and parts say it is unchanged. */
export const sameMessage = (a: Message, b: Message) =>
  a.id === b.id && a.time === b.time && a.role === b.role && a.stop === b.stop && a.parts.length === b.parts.length
  && a.parts.every((p, i) => p.type === b.parts[i].type);

/**
 * A view from the server joined to the one in hand: a delta goes after the messages it follows, and every message
 * already held stays the very object it was, so the timeline (which compares them by identity) keeps what it built
 * from them. An unchanged conversation keeps its array and its results (`results`, null when they must be indexed).
 */
export function joinView(id: string, view: SessionView): { view: SessionView; results: Map<string, ToolResultPart> | null; short?: boolean } {
  if (typeof view.deltaFrom === 'number') deltaViews = true;
  const held = heldView(id);
  // No view of its own: the start it shares with a branch, held for it. Its results are indexed again.
  const seed = held ? undefined : branchSeeds.get(id);
  const before = held?.session.messages ?? seed?.messages ?? [];
  const delta = typeof view.deltaFrom === 'number' && view.deltaFrom >= 0 && view.deltaFrom <= before.length;
  // Only the end of a conversation whose start is no longer in hand: of no use, the next view is asked for whole.
  if (typeof view.deltaFrom === 'number' && view.deltaFrom > 0 && !delta) {
    wholeNext.add(id);
    return { view, results: null, short: true };
  }
  const received = delta ? [...before.slice(0, view.deltaFrom), ...view.messages] : view.messages;
  let same = !!held && received.length === before.length;
  const messages = received.map((m, i) => {
    const old = before[i];
    if (old && (old === m || sameMessage(old, m))) return old;
    same = false;
    return m;
  });
  if (seed) branchSeeds.delete(id);
  const { deltaFrom: _from, ...rest } = view;
  return same && held ? { view: { ...rest, messages: before }, results: held.results } : { view: { ...rest, messages }, results: null };
}

/** A view asked for ahead of a click (a pointer resting on a row, or pressed on it). */
export interface Warm {
  promise: Promise<SessionView>;
  /** An event for the session came after it was asked for, so it may be behind: used for nothing. */
  stale: boolean;
  done: number;
}
export const warms = new Map<string, Warm>();
/**
 * How long a view fetched ahead stands in for a fresh one. Any event for the session marks its warm view stale at
 * once (applyEvent), so the time only covers what no event reports.
 */
const WARM_FRESH_MS = 30_000;
/** The row a pointer rested on while another view was on its way: fetched next, not dropped. */
let queuedWarm: string | null = null;

export function takeWarm(id: string): Promise<SessionView> | undefined {
  const w = warms.get(id);
  if (!w) return undefined;
  warms.delete(id);
  if (w.stale || (w.done && Date.now() - w.done > WARM_FRESH_MS)) return undefined;
  return w.promise;
}

const warmInFlight = () => [...warms.values()].some((w) => !w.done);

/** Once no view is on its way, the row last rested on while one was is fetched. */
function nextWarm(): void {
  const next = queuedWarm;
  if (!next || warmInFlight()) return;
  queuedWarm = null;
  warmSession(next);
}

/** A view on its way for a session, kept for its open to take; one that fails is forgotten. */
export function holdWarm(id: string, promise: Promise<SessionView>): Warm {
  const warm: Warm = { promise, stale: false, done: 0 };
  warms.set(id, warm);
  promise
    .then(() => {
      warm.done = Date.now();
    }, () => {
      if (warms.get(id) === warm) warms.delete(id);
    })
    .finally(nextWarm);
  return warm;
}

/**
 * Fetches a session's view before it is opened, so the click finds it in hand. Nothing for the open session, or one
 * already on the way or fresh. A pointer resting on a row waits for a view already on its way, the last such row
 * going next; a press (`immediate`) is a click about to land and goes at once.
 */
export function warmSession(id: string, immediate = false): void {
  if (!id || id === state.activeId || viewRequests.has(id)) return;
  const known = warms.get(id);
  if (known && !known.stale && (!known.done || Date.now() - known.done < WARM_FRESH_MS)) return;
  if (!immediate && warmInFlight()) {
    queuedWarm = id;
    return;
  }
  if (queuedWarm === id) queuedWarm = null;
  let warm: Warm | undefined;
  warm = holdWarm(id, api<SessionView>(viewPath(id)).then((view) => {
    if (warm && !warm.stale && state.activeId !== id && view?.meta?.id === id) {
      const joined = joinView(id, view);
      if (!joined.short) {
        const results = joined.results ?? indexResults(joined.view);
        rememberView(joined.view, results);
        renderAhead(id, joined.view, results);
      }
    }
    return view;
  }));
}

/** How many of a warmed session's last answers have their markdown made ahead of its click. */
const WARM_ANSWERS = 16;

/**
 * Builds a warmed session's timeline and its last answers' markdown when the page is idle, into the caches the
 * conversation draws from, so its click only mounts them. Only where there is a page to draw on.
 */
function renderAhead(id: string, view: SessionView, results: Map<string, ToolResultPart>): void {
  if (typeof document === 'undefined') return;
  const run = () => {
    if (state.activeId === id) return;
    void warmRender(id, view, results).catch(() => {});
  };
  const idle = (globalThis as { requestIdleCallback?: (f: () => void, o?: { timeout: number }) => number }).requestIdleCallback;
  if (idle) idle(run, { timeout: 400 });
  else setTimeout(run, 12);
}

/**
 * The work the conversation does first when a session opens, done ahead: its timeline, built as the conversation
 * builds it (lib/timeline.ts keeps it by session), and the markdown of its last answers (lib/markdown.ts keeps the
 * html). Says how many answers it made.
 */
export async function warmRender(id: string, view: SessionView, results: Map<string, ToolResultPart>): Promise<number> {
  const [{ cachedTimeline }, { renderMarkdown }] = await Promise.all([import('../timeline'), import('../markdown')]);
  const { items } = cachedTimeline({ messages: view.messages, results, running: new Map(), drafts: new Map(), live: view.status !== 'idle', embedded: false, sessionId: id });
  // What shows when it opens: the answers in the conversation and those carried under a finished turn's fold. The
  // steps inside a fold are drawn when it is opened.
  const made = new Set<string>();
  for (let i = items.length - 1; i >= 0 && made.size < WARM_ANSWERS; i--) {
    const item = items[i];
    const it = item.kind === 'work' ? item.answer : item;
    if (it?.kind !== 'text' || it.streaming || made.has(it.key)) continue;
    // The stamp the answer is drawn with (TurnLedger): its message.
    renderMarkdown(it.text, id, it.key.slice(0, it.key.lastIndexOf(':')));
    made.add(it.key);
  }
  return made.size;
}

export const viewRequests = new Map<string, ViewRequest>();

/** A view in flight can describe work the event stream has already moved past. */
export function observeViewEvent(request: ViewRequest, e: ServerEvent): void {
  if (e.type === 'status') request.status = { status: e.status, statusDetail: e.detail };
  if (e.type === 'tool.start') request.tools.set(e.callId, undefined);
  if (e.type === 'tool.end') request.tools.set(e.callId, e.result);
  if (e.type === 'background') request.backgroundChanged = true;
  if (e.type === 'shell.jobs') request.shellJobsChanged = true;
  if (e.type === 'message.added') request.committed.add(e.message.id);
  if (e.type === 'turn.start' || e.type === 'turn.end') request.turnChanged = true;
  if (e.type === 'stream.start' || ('at' in e && e.at !== undefined)) {
    if (!request.retired.has(e.messageId)) request.latestDraft = e.messageId;
  } else if (e.type === 'turn.end') {
    request.turnEnded = true;
    request.latestDraft = undefined;
  } else if (e.type === 'stream.discard' || (e.type === 'message.added' && e.message.role === 'assistant')) {
    const id = e.type === 'stream.discard' ? e.messageId : e.message.id;
    request.retired.add(id);
    if (request.latestDraft === id) request.latestDraft = undefined;
  }
}
