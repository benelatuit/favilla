/** What the window keeps: in the page's own storage, and the part the server keeps too (ui-state.json). */

import { api } from '../api';

export function stored<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

/** The keys the server keeps too (ui-state.json): the page's own storage belongs to its address, and the desktop app's address can change. */
const SERVER_KEYS: Record<string, string> = { 'favilla.folder': 'folder', 'favilla.recent': 'recent', 'favilla.session': 'session', 'favilla.layout': 'layout', 'favilla.last': 'last', 'favilla.pinned': 'pinned', 'favilla.collapsed': 'collapsed', 'favilla.sessionGroups': 'sessionGroups', 'favilla.favoriteModels': 'favoriteModels' };

/** How long changes to the kept state gather before they go to the server together. */
const UI_SAVE_MS = 80;
let uiPatch: Record<string, unknown> = {};
let uiTimer: ReturnType<typeof setTimeout> | null = null;
/** The one request on its way: the next waits for it, so the server takes the patches in the order they were made. */
let uiSending: Promise<void> | null = null;
/** A server from before PATCH answers 404 or 405: the patch goes by PUT, which it merges the same way. */
let uiPut = false;

export const statusOf = (e: unknown) => (e && typeof e === 'object' && 'status' in e ? (e as { status?: unknown }).status : undefined);

async function sendUi(body: Record<string, unknown>): Promise<void> {
  if (!uiPut) {
    try {
      await api('/ui-state', { method: 'PATCH', body });
      return;
    } catch (e) {
      const status = statusOf(e);
      if (status !== 404 && status !== 405) return;
      uiPut = true;
    }
  }
  await api('/ui-state', { method: 'PUT', body }).catch(() => {});
}

/**
 * Keep part of the window's state on the server. Changes made in quick succession (several pins, folds, stars) are
 * merged into one patch, the later value of a key winning, and go as one request once they pause for a moment. The
 * server's answer is not read back: the page's own state is already the newer one.
 */
export function saveUi(patch: Record<string, unknown>): void {
  uiPatch = { ...uiPatch, ...patch };
  if (uiTimer) clearTimeout(uiTimer);
  uiTimer = setTimeout(() => void flushUiState(), UI_SAVE_MS);
}

/** Send what saveUi has gathered now, after any request already on its way. */
export async function flushUiState(): Promise<void> {
  if (uiTimer) clearTimeout(uiTimer);
  uiTimer = null;
  while (uiSending) await uiSending;
  if (!Object.keys(uiPatch).length) return;
  const body = uiPatch;
  uiPatch = {};
  uiSending = sendUi(body).finally(() => {
    uiSending = null;
  });
  await uiSending;
}

export function store(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage unavailable */
  }
  const field = SERVER_KEYS[key];
  if (field) saveUi({ [field]: value });
}
