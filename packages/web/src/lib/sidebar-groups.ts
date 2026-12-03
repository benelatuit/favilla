import { buildBranchFamilies, type BranchFamily } from './branchTree';
import type { SessionFoldGroup, SessionListItem } from './types';

/** Sessions a folder shows before "Show more": a fold-group counts as one. */
export const SHOWN = 6;

/** What a group's sessions are doing, as the folded group says it: one waiting for the user comes first. */
export type BundleLive = 'waiting' | 'running' | null;

export type FolderEntry =
  | { kind: 'family'; key: string; family: BranchFamily; updated: number }
  | {
      kind: 'bundle';
      key: string;
      group: SessionFoldGroup;
      /** The group's sessions in this folder's list, newest first. */
      items: SessionListItem[];
      /** The same sessions threaded into their branch families, for the group opened. */
      families: BranchFamily[];
      updated: number;
      hasActive: boolean;
      liveState: BundleLive;
    };

const busy = (live: string | null) => live === 'running' || live === 'compacting';

export function bundleLive(items: readonly SessionListItem[]): BundleLive {
  if (items.some((s) => s.live === 'waiting')) return 'waiting';
  return items.some((s) => busy(s.live)) ? 'running' : null;
}

/**
 * A folder's rows: each fold-group of the folder with a session still listed becomes one entry, the other sessions
 * their branch families, all newest first, so a group sits where its newest session would. A search lists the
 * matching sessions as before, groups or not, so a session folded away is still found.
 */
export function folderEntries(items: readonly SessionListItem[], groups: readonly SessionFoldGroup[], activeId: string | null, query = ''): FolderEntry[] {
  if (query.trim() || !groups.length) return buildBranchFamilies(items, activeId).map(familyEntry);
  const byId = new Map(items.map((s) => [s.id, s]));
  const claimed = new Set<string>();
  const entries: FolderEntry[] = [];
  for (const group of groups) {
    const members: SessionListItem[] = [];
    for (const id of group.sessionIds) {
      const s = byId.get(id);
      if (s && !claimed.has(id)) {
        claimed.add(id);
        members.push(s);
      }
    }
    if (!members.length) continue;
    members.sort((a, b) => b.updated - a.updated);
    entries.push({
      kind: 'bundle',
      key: group.id,
      group,
      items: members,
      families: buildBranchFamilies(members, activeId),
      updated: members[0].updated,
      hasActive: !!activeId && members.some((s) => s.id === activeId),
      liveState: bundleLive(members),
    });
  }
  const rest = claimed.size ? items.filter((s) => !claimed.has(s.id)) : items;
  for (const family of buildBranchFamilies(rest, activeId)) entries.push(familyEntry(family));
  // Stable: two entries at one time keep the order they were made in.
  return entries.sort((a, b) => b.updated - a.updated);
}

const familyEntry = (family: BranchFamily): FolderEntry => ({ kind: 'family', key: family.root.id, family, updated: family.familyUpdated });

/** An entry that stays in view before "Show more": the open session's, or one with a session at work or waiting. */
export function stays(e: FolderEntry, activeId: string | null): boolean {
  if (e.kind === 'bundle') return e.hasActive || e.liveState !== null;
  return e.family.root.id === activeId || e.family.hasActiveOrBusyDescendant;
}

/** The entries shown, the first SHOWN and any that stays, and how many "Show more" would add. */
export function shownEntries(entries: readonly FolderEntry[], all: boolean, activeId: string | null): { shown: FolderEntry[]; hidden: number } {
  if (all || entries.length <= SHOWN) return { shown: entries as FolderEntry[], hidden: 0 };
  const shown = entries.filter((e, i) => i < SHOWN || stays(e, activeId));
  return { shown, hidden: entries.length - shown.length };
}

/** The group a session is in, if any. */
export const groupOf = (groups: readonly SessionFoldGroup[], sessionId: string): SessionFoldGroup | undefined => groups.find((g) => g.sessionIds.includes(sessionId));
