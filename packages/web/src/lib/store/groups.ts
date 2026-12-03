/** The sidebar's folders compared as the server compares them, and the fold-groups the user gathers sessions into. */

import type { SessionFoldGroup } from '../types';
import { setState } from './core';
import { store } from './persist';

/**
 * A folder for comparing paths: one kind of separator, no trailing one, case aside (as the server compares them).
 */
export const folderKey = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

/**
 * Fold-groups as kept, made safe to use: each folder by its folderKey, each session in one group only (the first that
 * names it), and a group left with no session dropped. Storage written by an older or damaged window can hold anything.
 */
export function normalizeGroups(list: unknown): SessionFoldGroup[] {
  if (!Array.isArray(list)) return [];
  const claimed = new Set<string>();
  const ids = new Set<string>();
  const out: SessionFoldGroup[] = [];
  for (const g of list as Partial<SessionFoldGroup>[]) {
    if (!g || typeof g.id !== 'string' || !g.id || ids.has(g.id) || typeof g.folder !== 'string' || !g.folder || !Array.isArray(g.sessionIds)) continue;
    const sessionIds: string[] = [];
    for (const id of g.sessionIds) {
      if (typeof id !== 'string' || !id || claimed.has(id)) continue;
      claimed.add(id);
      sessionIds.push(id);
    }
    if (!sessionIds.length) continue;
    ids.add(g.id);
    const title = typeof g.title === 'string' ? g.title.trim() : '';
    out.push({
      id: g.id,
      folder: folderKey(g.folder),
      ...(title ? { title } : {}),
      sessionIds,
      folded: g.folded !== false,
      created: typeof g.created === 'number' && Number.isFinite(g.created) ? g.created : Date.now(),
    });
  }
  return out;
}

/**
 * The groups less the given sessions, less any group left empty. An unnamed group of one session folds nothing and
 * goes too; a named one stays, as the name the user gave it is kept, and so does `keep`, the group being added to.
 */
export function withoutSessions(groups: SessionFoldGroup[], gone: ReadonlySet<string>, keep?: string): SessionFoldGroup[] {
  if (!gone.size || !groups.some((g) => g.sessionIds.some((id) => gone.has(id)))) return groups;
  return groups.flatMap((g) => {
    if (!g.sessionIds.some((id) => gone.has(id))) return [g];
    const sessionIds = g.sessionIds.filter((id) => !gone.has(id));
    if (!sessionIds.length || (sessionIds.length <= 1 && !g.title && g.id !== keep)) return [];
    return [{ ...g, sessionIds }];
  });
}

export function saveGroups(sessionGroups: SessionFoldGroup[]): void {
  store('favilla.sessionGroups', sessionGroups);
  setState({ sessionGroups });
}

export const stringList = (v: unknown): string[] => (Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === 'string' && !!x))] : []);

export const newGroupId = () => `sg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
