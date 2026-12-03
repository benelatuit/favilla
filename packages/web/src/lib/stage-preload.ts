/**
 * The conversation's code (SessionStage, with the timeline and markdown it draws), loaded once and shared: the app
 * mounts it from this promise, and the store starts it early, when the window is about to open a session, so the
 * chunk is in memory before the view is. Its own module, so the store reaches it without importing the app.
 */
type StageModule = typeof import('../components/SessionStage');

let chunk: Promise<StageModule> | null = null;
let loadedStage: StageModule['SessionStage'] | null = null;

export function preloadSessionStage(): Promise<StageModule> {
  return (chunk ??= import('../components/SessionStage').then((m) => {
    loadedStage = m.SessionStage;
    return m;
  }, (e: unknown) => {
    // A failed load (the network dropped) is tried again the next time.
    chunk = null;
    throw e;
  }));
}

/** Start loading the conversation's code where there is a page to draw it on; a failure waits for the real mount. */
export function warmSessionStage(): void {
  if (typeof document === 'undefined') return;
  void preloadSessionStage().catch(() => {});
}

/** The conversation's component once its code has loaded, so a view can draw it at once instead of waiting a turn. */
export function loadedSessionStage(): StageModule['SessionStage'] | null {
  return loadedStage;
}
