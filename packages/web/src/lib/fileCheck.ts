import { api, ApiError } from './api';
import { formatBreakableCode, markMarkdownEdited } from './markdown-utils';

/**
 * Whether the files an answer names are where the file view would find them, asked of the server as the view asks
 * (GET /api/file with `stat` and the session, so a file this session's tools used is found by its name alone), once an
 * answer is written, near the view and the page at rest, and remembered for the page. A chip for a file found nowhere
 * becomes the inline code it was written as (demoteMissing, used by MarkdownView.tsx).
 */

/** Where the server looked for a file it did not find, in the order it looked: GET /api/file and /api/media, 404. */
export interface NotFound {
  /** As asked. */
  path: string;
  /** The session's project. */
  cwd?: string;
  searched: string[];
}

/** The places a 404 names when it is a file not found, as both file routes answer it; null for any other refusal. */
export function notFoundOf(e: unknown): NotFound | null {
  if (!(e instanceof ApiError) || e.status !== 404) return null;
  const b = e.body as { code?: unknown; path?: unknown; cwd?: unknown; searched?: unknown } | null | undefined;
  if (b?.code !== 'file_not_found' || !Array.isArray(b.searched)) return null;
  return {
    path: typeof b.path === 'string' ? b.path : '',
    ...(typeof b.cwd === 'string' && b.cwd ? { cwd: b.cwd } : {}),
    searched: b.searched.filter((s): s is string => typeof s === 'string'),
  };
}

/** A file found nowhere may be made by the next step: it is asked about again when an answer naming it is drawn after this. */
const MISSING_FOR = 30_000;
/** Files remembered, the oldest forgotten first. */
const KEEP = 4000;
/**
 * Files asked about at once. The first lookup after a pause goes alone: it may have the server list the project's files,
 * which the server keeps for 30 seconds, and lookups beside it would each list them again.
 */
const AT_ONCE = 4;
/** Files of one answer asked about at a time: a list of hundreds is asked in parts, as it comes into view. */
const PER_ANSWER = 60;
/** An idle stretch this long means no frame is due: the browser gives up to 50 ms when nothing is being drawn. */
const REST = 40;
/** How long a check waits for the page to be at rest before it goes ahead whatever the page is doing. */
const REST_AT_MOST = 3000;

const resting = new Set<() => void>();
let restCall: number | undefined;
let restBy = 0;

/**
 * Run `act` once the page is at rest, so no lookup takes time from a frame being drawn: an answer is checked after
 * the page has drawn it and whatever opened with it, not beside them. One idle callback waits for every answer.
 * Returns what cancels it.
 */
export function whenAtRest(act: () => void): () => void {
  resting.add(act);
  if (restCall === undefined) {
    restBy = Date.now() + REST_AT_MOST;
    restCall = whenIdle(atRest, REST_AT_MOST);
  }
  return () => void resting.delete(act);
}

function atRest(deadline?: IdleDeadline): void {
  restCall = undefined;
  if (!resting.size) return;
  const left = restBy - Date.now();
  if (deadline && !deadline.didTimeout && deadline.timeRemaining() < REST && left > 0) {
    restCall = whenIdle(atRest, left);
    return;
  }
  const acts = [...resting];
  resting.clear();
  for (const act of acts) act();
}

/** An idle callback where the browser has them; elsewhere a short timer stands for the page at rest. */
function whenIdle(fn: (deadline?: IdleDeadline) => void, timeout: number): number {
  if (typeof requestIdleCallback === 'function') return requestIdleCallback(fn, { timeout });
  return setTimeout(fn, 200) as unknown as number;
}

type Seen = { missing: boolean; at: number };
const seen = new Map<string, Seen>();
/** Sessions a file was found nowhere in: an answer drawn in any other has no chip to turn back. */
const missingIn = new Set<string>();
const asking = new Map<string, Promise<void>>();
const waiting: (() => Promise<void>)[] = [];
let running = 0;
let width = 1;
let lastDone = 0;

const keyOf = (session: string, path: string) => `${session}\n${path}`;

/** true when the file was found nowhere a short while ago, false when it was found, undefined when nothing is known. */
export function isMissing(session: string, path: string): boolean | undefined {
  const s = seen.get(keyOf(session, path));
  if (!s) return undefined;
  if (s.missing && Date.now() - s.at > MISSING_FOR) return undefined;
  return s.missing;
}

/** Whether any file named in the session was found nowhere: when not, an answer drawn there is left as it is. */
export const hasMissing = (session: string): boolean => missingIn.has(session);

function remember(session: string, path: string, missing: boolean): void {
  const key = keyOf(session, path);
  seen.delete(key);
  seen.set(key, { missing, at: Date.now() });
  if (seen.size > KEEP) seen.delete(seen.keys().next().value!);
  if (missing) missingIn.add(session);
}

function pump(): void {
  if (!running && Date.now() - lastDone > 30_000) width = 1;
  while (running < width && waiting.length) {
    const job = waiting.shift()!;
    running++;
    void job().finally(() => {
      running--;
      lastDone = Date.now();
      width = AT_ONCE;
      pump();
    });
  }
}

function lookUp(session: string, path: string): Promise<void> {
  const key = keyOf(session, path);
  const on = asking.get(key);
  if (on) return on;
  const done = new Promise<void>((resolve) => {
    waiting.push(() =>
      api(`/file?path=${encodeURIComponent(path)}&session=${encodeURIComponent(session)}&stat`)
        .then(
          () => remember(session, path, false),
          // Nowhere, as the server says it. Any other refusal, or no answer, leaves the chip as it is.
          (e) => void (notFoundOf(e) && remember(session, path, true)),
        )
        .finally(() => {
          asking.delete(key);
          resolve();
        }),
    );
  });
  asking.set(key, done);
  pump();
  return done;
}

/** Ask about the files of one answer that are not known yet. Resolves once each is answered, or given up on. */
export function checkRefs(session: string, paths: readonly string[]): Promise<void> {
  const ask = [...new Set(paths)].filter((p) => isMissing(session, p) === undefined).slice(0, PER_ANSWER);
  return Promise.all(ask.map((p) => lookUp(session, p))).then(() => {});
}

/** The paths of the chips under `root` that nothing is known of yet. */
export function unknownRefs(root: ParentNode, session: string): string[] {
  const paths = new Set<string>();
  for (const chip of root.querySelectorAll<HTMLElement>('.file-ref[data-file]')) {
    const path = chip.dataset.file!;
    if (isMissing(session, path) === undefined) paths.add(path);
  }
  return [...paths];
}

/** Each chip under `root` for a file found nowhere becomes the inline code it was written as, line and all. */
export function demoteMissing(root: ParentNode, session: string): void {
  for (const chip of root.querySelectorAll<HTMLElement>('.file-ref[data-file]')) {
    if (isMissing(session, chip.dataset.file!) !== true) continue;
    const doc = chip.ownerDocument as Document & { createTextNode?: Document['createTextNode'] };
    const code = doc.createElement('code');
    // As it was written: the path the chip names with its lines (the chip shows only the file's name).
    const { file, line, end } = chip.dataset;
    const raw = chip.dataset.tip ?? (file ? `${file}${line ? `:${line}${end ? `-${end}` : ''}` : ''}` : chip.textContent ?? '');
    if (typeof doc.createTextNode === 'function' && typeof code.append === 'function') {
      const { html, unbreakable } = formatBreakableCode(raw);
      code.innerHTML = html;
      if (unbreakable) code.className = 'md-long-token';
    } else {
      code.textContent = raw;
    }
    // An answer that streams again starts its markup afresh (updateStreamingMarkdown).
    markMarkdownEdited(chip);
    chip.replaceWith(code);
  }
}

/** Forget everything known and asked: for tests. */
export function forgetRefs(): void {
  seen.clear();
  missingIn.clear();
  resting.clear();
  restCall = undefined;
  asking.clear();
  waiting.length = 0;
  running = 0;
  width = 1;
  lastDone = 0;
}
