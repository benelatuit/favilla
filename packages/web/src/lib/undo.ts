import { actions, confirmDialog, getState, toast } from './store';
import { api, ApiError } from './api';
import { count, fill } from './i18n';
import type { Message } from './types';

/** Put back the files the last turn with changes touched, after a yes: from the composer's /undo and the palette. */
export async function undoLastTurn(t: (key: string) => string): Promise<void> {
  const ok = await confirmDialog({
    title: t('Undo the last turn’s file changes?'),
    body: t('Files the agent changed in its last turn with changes go back to how they were before it.'),
    confirm: t('Undo changes'),
    cancel: t('Cancel'),
  });
  if (!ok) return;
  const n = await actions.undoLast().catch((e) => (toast(String(e), 'error'), -1));
  if (n === 0) toast(t('Nothing to undo.'), 'info');
  else if (n > 0) toast(count(t, n, 'Restored {n} file', 'Restored {n} files'), 'info');
}

const uses = new WeakMap<readonly Message[], Map<string, number>>();

/**
 * Whether the point a put-back kept can still take the files back: undefined while it can, the time the user undid the
 * put-back (core appends a note with `undonePoint` that the timeline does not draw), or 0 once the model has put files
 * back to that point itself. Read once for each list of messages, which the store replaces when one is added.
 */
export function undoneAt(messages: readonly Message[] | undefined, point: string): number | undefined {
  if (!messages) return undefined;
  let found = uses.get(messages);
  if (!found) {
    found = new Map();
    for (const m of messages) {
      if (m.undonePoint) found.set(m.undonePoint, m.time);
      for (const p of m.parts) if (p.type === 'tool_result' && p.restore && !p.isError && !found.has(p.restore.point)) found.set(p.restore.point, 0);
    }
    uses.set(messages, found);
  }
  return found.get(point);
}

/** What core did undoing a put-back: the files it took back, and those it left as they were, each with why. */
export interface PutBackUndone {
  restored: string[];
  skipped: { path: string; reason: string }[];
}

/**
 * Undo a put-back the model made, after a yes: the files it put back go back to how they were before it, and a file
 * changed since stays as it is. Core takes the point the put-back kept, once. Resolves to what it did, or to null when
 * the user said no or core refused, which a toast says: while a step runs, and once the put-back was undone already
 * (from another window, or by the model going back to that point itself).
 */
export async function undoPutBack(session: string, point: string, t: (key: string) => string): Promise<PutBackUndone | null> {
  const ok = await confirmDialog({
    title: t('Undo this put-back?'),
    body: t('The files it put back go back to how they were before it. A file changed since is left as it is.'),
    confirm: t('Undo the put-back'),
    cancel: t('Cancel'),
  });
  if (!ok) return null;
  try {
    const done = await api<PutBackUndone>(`/sessions/${session}/undo`, { body: { point } });
    const restored = count(t, done.restored.length, 'Restored {n} file', 'Restored {n} files');
    toast(done.skipped.length ? `${restored} · ${fill(t('{n} skipped'), done.skipped.length)}` : restored, 'info');
    return done;
  } catch (e) {
    if (!(e instanceof ApiError) || e.status !== 409) {
      toast(String(e), 'error');
      return null;
    }
    // Which refusal it was shows in the conversation: core's note of an undo, or the model's own put-back to the point.
    await actions.refreshSession().catch(() => {});
    const used = undoneAt(getState().session?.messages, point) !== undefined;
    toast(t(used ? 'This put-back was already undone.' : 'Wait for the running step to finish before undoing.'), 'info');
    return null;
  }
}
