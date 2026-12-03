import { useMemo } from 'react';
import type { SessionListItem } from './types';
import { plainTitle } from './format';

export type RailKind = 'pipe' | 'blank' | 'tee' | 'elbow';

export interface BranchTreeNode {
  item: SessionListItem;
  /** 0 for a root row in this list; >= 1 for a nested branch under a visible parent. */
  depth: number;
  /** Live generation: listed ancestors above it (0 for a family root, 1 for a branch of it, 2 for a branch of that, ...). */
  generation: number;
  /** Stable chronological locus within the visible family ("1", "2", "1.1", "1.2.1"). */
  locus: string;
  /** Rail segments from outermost indent to this node's connector. */
  rails: RailKind[];
  /** Total visible descendants when this node is a root row (`depth === 0`). */
  totalBranches: number;
  /** True when this branch still carries the exact same plain title as its visible parent. */
  sameTitleAsParent: boolean;
}

export interface BranchFamily {
  root: SessionListItem;
  familyUpdated: number;
  totalBranches: number;
  hasActiveOrBusyDescendant: boolean;
  nodes: BranchTreeNode[];
}

const isBusyOrWaiting = (live: string | null) => live === 'running' || live === 'compacting' || live === 'waiting';

/**
 * Each listed session's parent in the live tree, among the sessions listed now. A branch hangs under the session it
 * was made from when that one is listed, else under the one that replaced it in place, else under its family's root
 * (`branchOf.rootId`) or what replaced that. Branches whose parent and root are both gone stay one family: those that
 * name the same missing root (or the same missing parent when they carry no root) hang under the oldest of them. A
 * session in none of these is a root of its own. Metadata that would loop is cut where the loop closes.
 */
export function liveParents(items: readonly SessionListItem[]): Map<string, string> {
  const byId = new Map<string, SessionListItem>();
  for (const s of items) byId.set(s.id, s);
  // A session replaced in place (resent with `replace`) is gone from the list, its replacement says so in `replaces`.
  const replacedBy = new Map<string, string>();
  for (const s of items) for (const old of s.replaces ?? []) if (!byId.has(old)) replacedBy.set(old, s.id);
  const listed = (id: string | undefined, self: string): string | undefined => {
    if (!id) return undefined;
    const live = byId.has(id) ? id : replacedBy.get(id);
    return live && live !== self ? live : undefined;
  };

  const parents = new Map<string, string>();
  const strays = new Map<string, SessionListItem[]>();
  for (const s of items) {
    const b = s.branchOf;
    if (!b) continue;
    const parent = listed(b.id, s.id) ?? listed(b.rootId, s.id);
    if (parent) {
      parents.set(s.id, parent);
      continue;
    }
    const key = b.rootId || b.id;
    let list = strays.get(key);
    if (!list) strays.set(key, (list = []));
    list.push(s);
  }
  for (const list of strays.values()) {
    if (list.length < 2) continue;
    // Oldest first, list order between equals (`sort` is stable).
    const [lead, ...rest] = [...list].sort((a, b) => a.created - b.created);
    for (const s of rest) parents.set(s.id, lead.id);
  }

  for (const s of items) {
    const seen = new Set<string>([s.id]);
    for (let cur = parents.get(s.id); cur; cur = parents.get(cur)) {
      if (seen.has(cur)) {
        parents.delete(s.id);
        break;
      }
      seen.add(cur);
    }
  }
  return parents;
}

/** How many listed ancestors each session has in the live tree (0 for a family root): a branch's generation is 1 or more. */
export function liveGenerations(items: readonly SessionListItem[], parents: ReadonlyMap<string, string> = liveParents(items)): Map<string, number> {
  const gens = new Map<string, number>();
  const genOf = (id: string): number => {
    const known = gens.get(id);
    if (known !== undefined) return known;
    const parent = parents.get(id);
    const gen = parent ? genOf(parent) + 1 : 0;
    gens.set(id, gen);
    return gen;
  };
  for (const s of items) genOf(s.id);
  return gens;
}

/** What decides the live tree: each session and the branch point it names. A list that changes only times and states keeps it. */
const topologyOf = (sessions: readonly SessionListItem[]) =>
  sessions.map((s) => `${s.id}<${s.branchOf ? `${s.branchOf.id}<${s.branchOf.rootId ?? ''}` : ''}<${s.replaces?.join(',') ?? ''}`).join('\n');

/**
 * The live generation of every listed session, the same map while the tree is the same, so the folders (memo) are not
 * drawn again each time a session streams or moves.
 */
export function useLiveGenerations(sessions: readonly SessionListItem[]): ReadonlyMap<string, number> {
  const topology = topologyOf(sessions);
  // `topology` stands for `sessions` here: the map changes only when the tree does.
  return useMemo(() => liveGenerations(sessions), [topology]);
}

/**
 * The generation of one session among `byId`: how many of its ancestors are listed there. A session whose ancestors
 * are all gone is no live branch (0), whatever depth its own metadata once recorded.
 */
export function lineageGeneration(item: SessionListItem, byId?: ReadonlyMap<string, SessionListItem>): number {
  if (!item.branchOf || !byId) return 0;
  const items = byId.has(item.id) ? [...byId.values()] : [...byId.values(), item];
  return liveGenerations(items).get(item.id) ?? 0;
}

/**
 * Group a folder's flat session list into threaded parent->branch families.
 * - Families sort newest-activity-first (`max(updated)` across root + descendants), so active branches lift their family.
 * - Sibling branches under a parent receive permanent chronological ordinals (`1`, `2`, `1.1`, `1.2`) by `created`.
 */
export function buildBranchFamilies(items: readonly SessionListItem[], activeId: string | null): BranchFamily[] {
  if (items.length === 0) return [];
  const parents = liveParents(items);
  const childrenOf = new Map<string, SessionListItem[]>();
  const roots: SessionListItem[] = [];

  for (const s of items) {
    const pid = parents.get(s.id);
    if (!pid) {
      roots.push(s);
      continue;
    }
    let list = childrenOf.get(pid);
    if (!list) childrenOf.set(pid, (list = []));
    list.push(s);
  }

  for (const list of childrenOf.values()) {
    list.sort((a, b) => a.created - b.created || a.id.localeCompare(b.id));
  }

  const families: BranchFamily[] = roots.map((root) => {
    const nodes: BranchTreeNode[] = [];
    let familyUpdated = root.updated;
    let hasActiveOrBusyDescendant = false;

    const walk = (parent: SessionListItem, depth: number, prefixLocus: string, ancestorPipes: boolean[]) => {
      const kids = childrenOf.get(parent.id);
      if (!kids?.length) return;
      const parentTitle = plainTitle(parent.title);
      for (let i = 0; i < kids.length; i++) {
        const child = kids[i];
        const isLast = i === kids.length - 1;
        const ordinal = String(i + 1);
        const locus = prefixLocus ? `${prefixLocus}.${ordinal}` : ordinal;
        if (child.updated > familyUpdated) familyUpdated = child.updated;
        if (child.id === activeId || isBusyOrWaiting(child.live)) hasActiveOrBusyDescendant = true;

        // Cap visual rail columns at 3 levels so narrow sidebars stay readable while `locus` shows full depth.
        const cappedAncestors = ancestorPipes.slice(Math.max(0, ancestorPipes.length - 2));
        const rails: RailKind[] = [
          ...cappedAncestors.map((hasMore): RailKind => (hasMore ? 'pipe' : 'blank')),
          isLast ? 'elbow' : 'tee',
        ];
        const childTitle = plainTitle(child.title);
        nodes.push({
          item: child,
          depth,
          generation: depth,
          locus,
          rails,
          totalBranches: 0,
          sameTitleAsParent: Boolean(childTitle && childTitle === parentTitle),
        });
        walk(child, depth + 1, locus, [...ancestorPipes, !isLast]);
      }
    };

    walk(root, 1, '', []);
    const totalBranches = nodes.length;
    const rootNode: BranchTreeNode = {
      item: root,
      depth: 0,
      generation: 0,
      locus: '',
      rails: [],
      totalBranches,
      sameTitleAsParent: false,
    };
    return {
      root,
      familyUpdated,
      totalBranches,
      hasActiveOrBusyDescendant,
      nodes: [rootNode, ...nodes],
    };
  });

  families.sort((a, b) => b.familyUpdated - a.familyUpdated);
  return families;
}
