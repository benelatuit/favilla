/** The session list's rows as forks and replacements change them, without waiting for the list again. */

import type { SessionMeta } from '@favilla/core/types';
import type { Message, SessionListItem, SessionView } from '../types';
import { wakeOf } from '../wake';
import { setState, state } from './core';
import { liveIn } from './live';

/**
 * Where a branch made at `messages[at]` ends, as an index into `messages`: `before` cuts right before the message,
 * `after` takes the rest of the turn it answers. That turn ends at the next message the user typed, at a message of
 * another turn (a turn a background job started once the session rested), or at a wake inside the turn: what a
 * background job brought back belongs to the session it came back to, not to a branch made before it came.
 */
export function forkCutEnd(messages: readonly Message[], at: number, where: 'before' | 'after'): number {
  if (where === 'before' || at < 0) return at;
  const ownTurn = messages[at]?.turn;
  let end = at + 1;
  for (; end < messages.length; end++) {
    const m = messages[end];
    if (m.role === 'user' && m.origin === 'user') break;
    if (ownTurn && m.turn && m.turn !== ownTurn && m.origin !== 'compaction') break;
    if (m.origin === 'harness' && wakeOf(m)) break;
  }
  return end;
}

/** Rows whose branch points named `oldId` (as parent or as root) name `newId` instead. */
function repoint(rows: SessionListItem[], oldId: string, newId: string, title?: string): SessionListItem[] {
  let changed = false;
  const next = rows.map((s) => {
    const b = s.branchOf;
    if (!b || s.id === newId || (b.id !== oldId && b.rootId !== oldId)) return s;
    changed = true;
    const parent = b.id === oldId ? { id: newId, title: title ?? b.title } : {};
    const root = b.rootId === oldId ? { rootId: newId } : {};
    return { ...s, branchOf: { ...b, ...parent, ...root } };
  });
  return changed ? next : rows;
}

/**
 * The list without the sessions in `gone`, the branches of a gone session hung on its nearest ancestor still listed
 * (its title with it), so no row is left naming a parent the list no longer has while the list is fetched again.
 * A branch with no listed ancestor keeps what it recorded: the tree shows it as a root, its family by its root.
 */
export function withoutSessionRows(rows: readonly SessionListItem[], gone: ReadonlySet<string>): SessionListItem[] {
  const byId = new Map(rows.map((s) => [s.id, s]));
  const kept = rows.filter((s) => !gone.has(s.id));
  return kept.map((s) => {
    const b = s.branchOf;
    if (!b || !gone.has(b.id)) return s;
    const seen = new Set<string>([s.id]);
    let up = byId.get(b.id);
    while (up && gone.has(up.id) && !seen.has(up.id)) {
      seen.add(up.id);
      up = up.branchOf ? byId.get(up.branchOf.id) : undefined;
    }
    if (up && !gone.has(up.id) && up.id !== s.id) return { ...s, branchOf: { ...b, id: up.id, title: up.title } };
    // No listed ancestor: a root still listed takes the branch, else it stays as recorded.
    if (b.rootId && !gone.has(b.rootId) && byId.has(b.rootId) && b.rootId !== s.id) return { ...s, branchOf: { ...b, id: b.rootId, title: byId.get(b.rootId)!.title } };
    return s;
  });
}

/** Replace the row in place in each window, including one that already saw activity in the new session. */
export function replaceSessionRow(id: string, replacement: Pick<SessionMeta, 'id'> & Partial<SessionMeta>): boolean {
  const previous = state.sessions.find((s) => s.id === id);
  const existing = state.sessions.find((s) => s.id === replacement.id);
  if (!previous) {
    if (existing && id !== replacement.id) setState({ sessions: repoint(state.sessions, id, replacement.id, existing.title) });
    return !!existing;
  }
  const activity = liveIn(state, replacement.id);
  const live = existing?.live ?? (activity.turnStarted !== null || activity.background.length ? 'running' : null);
  const row = { ...previous, ...replacement, ...existing, updated: previous.updated, live };
  const rows = state.sessions.filter((s) => s.id !== replacement.id).map((s) => s.id === id ? row : s);
  // Branches of the replaced session stay in its family: they hang on the replacement at once.
  setState({ sessions: id === replacement.id ? rows : repoint(rows, id, replacement.id, row.title) });
  return true;
}

/** Insert a newly forked side branch immediately into the session list without waiting for a full list round-trip. */
export function insertBranchRow(meta: SessionMeta, status: SessionView['status']): void {
  const existing = state.sessions.find((s) => s.id === meta.id);
  const activity = liveIn(state, meta.id);
  const live = existing?.live ?? (status !== 'idle' ? status : activity.turnStarted !== null || activity.background.length ? 'running' : null);
  const row: SessionListItem = { ...existing, ...meta, live };
  setState({ sessions: [row, ...state.sessions.filter((s) => s.id !== meta.id)] });
}

/** A list fetched after a disconnect can be the first news that an old row was replaced. */
export function placeReplacements(sessions: SessionListItem[], before: SessionListItem[]): SessionListItem[] {
  const slots = new Map(before.map((row, index) => [row.id, index]));
  const moved = sessions.flatMap((row) => {
    const id = row.replaces?.findLast((id) => slots.has(id));
    return id === undefined ? [] : [{ row, index: slots.get(id)! }];
  });
  if (!moved.length) return sessions;
  const rows = sessions.filter((row) => !moved.some((m) => m.row === row));
  for (const { row, index } of moved.sort((a, b) => a.index - b.index)) {
    rows.splice(index, 0, { ...row, updated: before[index].updated });
  }
  return rows;
}
