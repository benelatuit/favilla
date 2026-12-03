/** The window's state: one object, replaced on each change, and the subscribers told of it. */

import { useSyncExternalStore } from 'react';
import type { EventConnection } from '../api';
import { stored } from './persist';
import type { State } from './types';

const layout = stored<{ sidebar: boolean; panel: boolean }>('favilla.layout', { sidebar: true, panel: false });

export let state: State = {
  info: null,
  providers: [],
  sessions: [],
  folder: '',
  recent: stored<string[]>('favilla.recent', []),
  pinned: stored<string[]>('favilla.pinned', []),
  collapsed: stored<string[]>('favilla.collapsed', []),
  sessionGroups: [],
  favoriteModels: stored<string[]>('favilla.favoriteModels', []),
  activeId: null,
  session: null,
  drafts: new Map(),
  draftTails: new Map(),
  running: new Map(),
  children: new Map(),
  background: [],
  shellJobs: [],
  connection: 'connecting',
  toasts: [],
  loading: true,
  reopening: false,
  update: null,
  results: new Map(),
  ui: { sidebar: layout.sidebar, panel: layout.panel, panelTab: 'changes', settings: false, settingsAt: null, palette: false, picker: false, dialog: null, menu: null, renaming: null, editing: null, viewer: null, sheet: null, docs: [], doc: null, panelMax: false, panelForDocs: false },
  draft: {},
  turnStarted: null,
  failed: null,
  lives: new Map(),
  returned: null,
};

const listeners = new Set<() => void>();
let batching = 0;
let changed = false;
const emit = () => {
  if (batching) { changed = true; return; }
  changed = false;
  listeners.forEach((l) => l());
};

/** A frame is one snapshot: subscribers must not see every intermediate map or a half-committed message. */
export function batch(fn: () => void): void {
  batching++;
  try {
    fn();
  } finally {
    if (--batching === 0 && changed) emit();
  }
}

let events: EventConnection | undefined;

/** The event stream the store listens on: its open session is the one it follows. */
export function getEvents(): EventConnection | undefined {
  return events;
}

export function setEvents(next: EventConnection | undefined): void {
  events = next;
}

/** A change kept without telling subscribers: for what is drawn on its own clock (jobsShape). */
export function setStateQuietly(patch: Partial<State>): void {
  state = { ...state, ...patch };
}

export function setState(patch: Partial<State> | ((s: State) => Partial<State>)): void {
  const before = state.activeId;
  const next = typeof patch === 'function' ? patch(state) : patch;
  state = { ...state, ...next };
  if (before !== state.activeId) events?.follow?.(state.activeId);
  emit();
}

export function getState(): State {
  return state;
}

function subscribe(l: () => void): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

/** Hears each change as it is made, before React draws it: for reading the page as it was (lib/glide.ts). */
export const onState = subscribe;

export function useStore<T>(select: (s: State) => T): T {
  const snap = () => select(state);
  return useSyncExternalStore(subscribe, snap, snap);
}
