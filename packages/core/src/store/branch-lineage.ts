import type { SessionMeta } from '../types';

const oldestFirst = (a: SessionMeta, b: SessionMeta) => a.created - b.created || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** Return only changed visible records. Removed ancestors still identify families even without transcript readers. */
export function branchLineageChanges(ancestors: readonly SessionMeta[], survivors: readonly SessionMeta[]): SessionMeta[] {
  const visible = new Map(survivors.filter(m => !m.hidden && !m.parentId).map(m => [m.id, m]));
  const all = new Map(ancestors.map(m => [m.id, m]));
  const replacements = new Map<string, string>();
  for (const m of visible.values()) for (const id of m.replaces ?? []) replacements.set(id, m.id);
  const current = (id: string) => replacements.get(id) ?? id;

  // Parent and root references can meet at an ID whose record no longer exists.
  const neighbors = new Map<string, string[]>();
  const link = (a: string, b: string) => {
    const edges = neighbors.get(a);
    if (edges) edges.push(b);
    else neighbors.set(a, [b]);
  };
  for (const m of all.values()) {
    if (!m.branchOf || m.parentId || replacements.has(m.id)) continue;
    for (const id of [m.branchOf.id, m.branchOf.rootId]) if (id) {
      link(m.id, current(id));
      link(current(id), m.id);
    }
  }

  const parent = new Map<string, string>();
  for (const m of visible.values()) {
    const seen = new Set([m.id]);
    let id = m.branchOf?.id;
    while (id) {
      id = current(id);
      if (seen.has(id)) break;
      if (visible.has(id)) { parent.set(m.id, id); break; }
      seen.add(id);
      id = all.get(id)?.branchOf?.id;
    }
  }

  const changes: SessionMeta[] = [];
  const visited = new Set<string>();
  for (const start of visible.keys()) {
    if (visited.has(start)) continue;
    const family: SessionMeta[] = [], pending = [start];
    visited.add(start);
    while (pending.length) {
      const id = pending.pop()!;
      const m = visible.get(id);
      if (m) family.push(m);
      for (const next of neighbors.get(id) ?? []) if (!visited.has(next)) {
        visited.add(next);
        pending.push(next);
      }
    }
    family.sort(oldestFirst);
    const root = family.find(m => !m.branchOf) ?? family.find(m => !parent.has(m.id)) ?? family[0];
    if (root.branchOf) changes.push({ ...root, branchOf: undefined });
    const resolved = new Map([[root.id, { rootId: root.id, depth: 0 }]]);
    // A stale root hint cannot turn a second independent root into a branch without a branch point.
    for (const m of family) if (!m.branchOf) resolved.set(m.id, { rootId: m.id, depth: 0 });
    for (const m of family) {
      // Resolve each parent first, cutting stale cycles rather than following them forever.
      const path = new Set<string>();
      let id = m.id;
      while (!resolved.has(id)) {
        path.add(id);
        const next = parent.get(id);
        if (!next || path.has(next)) parent.set(id, root.id);
        id = parent.get(id)!;
      }
      for (const child of [...path].reverse()) {
        const p = resolved.get(parent.get(child)!)!;
        resolved.set(child, { rootId: p.rootId, depth: p.depth + 1 });
      }
      const old = m.branchOf;
      if (m === root || !old) continue;
      const p = visible.get(parent.get(m.id)!)!;
      const { rootId, depth } = resolved.get(m.id)!;
      if (old.id !== p.id || old.title !== p.title || old.rootId !== rootId || old.depth !== depth) {
        changes.push({ ...m, branchOf: { ...old, id: p.id, title: p.title, rootId, depth } });
      }
    }
  }
  return changes;
}
