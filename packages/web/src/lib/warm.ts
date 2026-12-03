import { warmSession } from './store';

/** How long a pointer rests on a row before its session is fetched: passing over the list fetches nothing. */
export const WARM_DWELL_MS = 45;

let dwell: ReturnType<typeof setTimeout> | null = null;

function cancel(): void {
  if (dwell !== null) clearTimeout(dwell);
  dwell = null;
}

/**
 * Handlers for a row that opens a session: a press fetches its view at once (15 to 120 ms before the click lands),
 * even while another row's view is on its way; a pointer resting on it, or the keyboard's focus reaching it, fetches
 * it after a moment, after any view already on its way; leaving cancels that. One timer for the whole list.
 */
export function warmOn(id: string) {
  const later = () => {
    cancel();
    dwell = setTimeout(() => {
      dwell = null;
      warmSession(id);
    }, WARM_DWELL_MS);
  };
  return {
    onPointerEnter(e: { pointerType?: string }) {
      // A finger has no hover: its press is the warning.
      if (e.pointerType === 'touch') return;
      later();
    },
    onPointerLeave: cancel,
    onFocus: later,
    onBlur: cancel,
    onPointerDown(e: { button?: number }) {
      if (e.button !== undefined && e.button !== 0) return;
      cancel();
      warmSession(id, true);
    },
  };
}
