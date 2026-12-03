import fs from 'node:fs';
import { withFileUpdate, writeFileAtomic } from '../auth/store';
import { isObject } from './schema';
import { appPath } from '../util/paths';

import type { UiState, SessionFoldGroup } from '../types';
export type { UiState, SessionFoldGroup } from '../types';

const file = () => appPath('ui-state.json');

function isSessionFoldGroup(v: unknown): v is SessionFoldGroup {
  if (!isObject(v)) return false;
  return typeof v.id === 'string' && v.id.length > 0
    && typeof v.folder === 'string' && v.folder.length > 0
    && (v.title === undefined || typeof v.title === 'string')
    && Array.isArray(v.sessionIds) && v.sessionIds.every((s) => typeof s === 'string')
    && typeof v.folded === 'boolean'
    && typeof v.created === 'number' && Number.isFinite(v.created);
}

function uiState(value: unknown): value is UiState {
  if (!isObject(value)) return false;
  const { folder, session, recent, layout, last, pinned, collapsed, sessionGroups } = value;
  const strings = (v: unknown) => v === undefined || (Array.isArray(v) && v.every((f) => typeof f === 'string'));
  return (folder === undefined || typeof folder === 'string')
    && (session === undefined || typeof session === 'string')
    && strings(recent) && strings(pinned) && strings(collapsed)
    && (sessionGroups === undefined || (Array.isArray(sessionGroups) && sessionGroups.every(isSessionFoldGroup)))
    && (layout === undefined || isObject(layout) && typeof layout.sidebar === 'boolean' && typeof layout.panel === 'boolean')
    && (last === undefined || isObject(last) && (last.model === undefined || typeof last.model === 'string') && (last.effort === undefined || typeof last.effort === 'string'));
}

function favorites(values: unknown[]): string[] {
  return [...new Set(values.flatMap(v => typeof v === 'string' && v.trim() ? [v.trim()] : []))].slice(0, 100);
}

function read(target: string): { value: UiState; damaged?: Buffer } {
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(target);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { value: {} };
    throw e;
  }
  try {
    const value: unknown = JSON.parse(bytes.toString('utf8'));
    if (uiState(value)) {
      if (Array.isArray(value.favoriteModels)) value.favoriteModels = favorites(value.favoriteModels);
      else delete value.favoriteModels;
      return { value };
    }
  } catch {
    // A window can be killed while writing its place.
  }
  return { value: {}, damaged: bytes };
}

export function readUiState(): UiState {
  try {
    return read(file()).value;
  } catch {
    return {};
  }
}

/** Merge the known fields of `patch` (anything else is dropped) and save; returns the new state. */
export function writeUiState(patch: Record<string, unknown>): UiState {
  return updateUiState(next => {
    if (typeof patch.folder === 'string') next.folder = patch.folder;
    const strings = (v: unknown[], most: number) => v.filter((f): f is string => typeof f === 'string').slice(0, most);
    if (Array.isArray(patch.favoriteModels)) next.favoriteModels = favorites(patch.favoriteModels);
    if (Array.isArray(patch.recent)) next.recent = strings(patch.recent, 16);
    if (Array.isArray(patch.pinned)) next.pinned = strings(patch.pinned, 200);
    if (Array.isArray(patch.collapsed)) next.collapsed = strings(patch.collapsed, 200);
    if (Array.isArray(patch.sessionGroups)) {
      const seenGroups = new Set<string>();
      const groups: SessionFoldGroup[] = [];
      for (const raw of patch.sessionGroups) {
        if (!isObject(raw) || typeof raw.id !== 'string' || !raw.id || seenGroups.has(raw.id)) continue;
        if (typeof raw.folder !== 'string' || !raw.folder || !Array.isArray(raw.sessionIds)) continue;
        const ids = [...new Set(strings(raw.sessionIds, 500))].filter(Boolean);
        if (ids.length < 2) continue;
        seenGroups.add(raw.id);
        const title = typeof raw.title === 'string' ? raw.title.trim().slice(0, 120) : '';
        groups.push({
          id: raw.id.slice(0, 80),
          folder: raw.folder.slice(0, 1024),
          ...(title ? { title } : {}),
          sessionIds: ids,
          folded: raw.folded !== false,
          created: typeof raw.created === 'number' && Number.isFinite(raw.created) ? raw.created : Date.now(),
        });
        if (groups.length >= 200) break;
      }
      next.sessionGroups = groups;
    }
    if (typeof patch.session === 'string') next.session = patch.session;
    const l = patch.layout as { sidebar?: unknown; panel?: unknown } | undefined;
    if (l && typeof l === 'object') next.layout = { sidebar: !!l.sidebar, panel: !!l.panel };
    const last = patch.last as { model?: unknown; effort?: unknown } | undefined;
    if (last && typeof last === 'object') next.last = { ...(typeof last.model === 'string' ? { model: last.model } : {}), ...(typeof last.effort === 'string' ? { effort: last.effort } : {}) };
  });
}

export function removeUiSessions(ids: ReadonlySet<string>): UiState {
  return updateUiState(next => {
    if (next.pinned) next.pinned = next.pinned.filter(id => !ids.has(id));
    if (next.sessionGroups) next.sessionGroups = next.sessionGroups.map(g => ({ ...g, sessionIds: g.sessionIds.filter(id => !ids.has(id)) })).filter(g => g.sessionIds.length >= 2);
  });
}

function updateUiState(update: (next: UiState) => void): UiState {
  const target = file();
  return withFileUpdate(target, (stillHeld) => {
    const { value: next, damaged } = read(target);
    if (damaged) writeFileAtomic(`${target}.broken`, damaged, { beforeReplace: stillHeld });
    update(next);
    writeFileAtomic(target, JSON.stringify(next, null, 2), { own: true, beforeReplace: stillHeld });
    return next;
  });
}
