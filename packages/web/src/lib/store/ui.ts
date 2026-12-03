/** The window's own state: panels, dialogs and the notes over it. */

import { errorText } from '../format';
import { setState, state } from './core';
import { store } from './persist';
import type { Toast, UiState } from './types';

export function setUi(patch: Partial<UiState>): void {
  // A tab chosen in the panel is shown instead of a document; a panel opened or shut by hand is the user's again, and
  // shut it no longer takes all the width. lib/docs.ts sets these itself.
  const implied: Partial<UiState> = {};
  if ('panelTab' in patch && !('doc' in patch)) Object.assign(implied, { doc: null, panelForDocs: false });
  if ('panel' in patch && !('panelForDocs' in patch)) implied.panelForDocs = false;
  if (patch.panel === false) implied.panelMax = false;
  setState((s) => ({ ui: { ...s.ui, ...implied, ...patch } }));
  // Only the docked layout of a wide window is remembered; drawers on small screens start closed.
  if (('sidebar' in patch || 'panel' in patch) && window.matchMedia('(min-width: 1180px)').matches) store('favilla.layout', { sidebar: state.ui.sidebar, panel: state.ui.panel });
}

/** The app's own confirmation dialog; resolves to true when confirmed. */
export function confirmDialog(opts: { title: string; body?: string; confirm: string; cancel: string; danger?: boolean }): Promise<boolean> {
  return new Promise((resolve) => {
    setUi({
      dialog: {
        ...opts,
        resolve: (ok) => {
          setUi({ dialog: null });
          resolve(ok);
        },
      },
    });
  });
}

let toastSeq = 0;
/** A note over the window. Its text goes through errorText, so an error given as String(e) reads as its message alone. */
export function toast(text: string, level: Toast['level'] = 'info', load?: () => void): void {
  const id = ++toastSeq;
  const said = errorText(text);
  setState((s) => ({ toasts: [...s.toasts.filter((t) => t.text !== said), { id, level, text: said, load }].slice(-4) }));
  if (!load) setTimeout(() => dismissToast(id), level === 'error' ? 9000 : 4500);
}

export function dismissToast(id: number): void {
  setState((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
}
