import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api, ApiError } from '../lib/api';
import { desktop } from '../lib/desktop';
import { COLOUR_AT_ONCE, colourLines } from '../lib/colour';
import { highlightLines, markRanges, widestRows, type CodeRow } from '../lib/diff';
import { holdGlide } from '../lib/glide';
import { closeDoc, keepShown, keyForDoc, lastShown, openDoc, places, takesKeys } from '../lib/docs';
import { count, fill, useT } from '../lib/i18n';
import {
  byteSize,
  changedLines,
  findMatches,
  firstFrom,
  formatJson,
  openingMode,
  parseLineJump,
  previewKindOf,
  sizeLabel,
  svgSize,
  type PreviewKind,
} from '../lib/filePreview';
import { copyText } from '../lib/clipboard';
import { notFoundOf, type NotFound } from '../lib/fileCheck';
import { refKind, runsWhenOpened, shownFolder } from '../lib/fileRefs';
import { openRef, useFileRefClicks } from '../lib/openRef';
import { toast, useStore, type FileDoc } from '../lib/store';
import type { DiffFile, ToolResultPart } from '../lib/types';
import { CodeRows, ROW } from './code/CodeRows';
import { DocBar, DocTitle, ViewSwitch } from './file/DocBar';
import { FileFind } from './file/FileFind';
import { MarkdownPreview, SvgPreview, TablePreview } from './file/FilePreviews';
import { FileMissing } from './FileMissing';
import { HtmlSandboxPreview } from './HtmlSandboxPreview';
import { ArrowSquareOut, ArrowUUpLeft, ClipboardText, FileCode, MagnifyingGlass } from './icons';
import { MediaFacts, openMedia } from './media-open';
import { Pen } from './Pen';

interface Loaded {
  path: string;
  relative: string;
  content: string;
  version?: string;
  /** Other files of the project whose paths end the same way, when the answer gave only the end. */
  others: number;
}

/** What a file shown keeps while another is shown, and for a while once its tab is closed: the file, and its colours. */
interface Kept {
  file: Loaded;
  html?: string[];
}

const readFile = (path: string, session?: string) => api<Loaded>(`/file?path=${encodeURIComponent(path)}${session ? `&session=${encodeURIComponent(session)}` : ''}`);
const readKey = (path: string, session?: string) => `${session ?? ''}\n${path}`;

/**
 * Files read as they are opened, so the server reads one while the panel is drawn for it; the view takes the read
 * once it is drawn. One the view does not take soon (the file was shown already) is left, and read again when asked.
 */
const ahead = new Map<string, { read: Promise<Loaded>; at: number }>();
const FRESH = 2000;

function takeRead(path: string, session?: string): Promise<Loaded> {
  const key = readKey(path, session);
  const early = ahead.get(key);
  ahead.delete(key);
  return early && performance.now() - early.at < FRESH ? early.read : readFile(path, session);
}

/** A file's lines, split once for the colours asked for early and for the view. */
const fileLines = new WeakMap<Loaded, string[]>();

function linesOf(file: Loaded): string[] {
  let lines = fileLines.get(file);
  if (!lines) fileLines.set(file, (lines = file.content.replace(/\r\n/g, '\n').split('\n')));
  return lines;
}

/** Colours on their way for a file, or come: the view takes them. */
interface Colouring {
  html?: string[];
  take?: (html: string[]) => void;
  stop: () => void;
}

/**
 * Colours asked for as a long file arrives, so the worker colours it while the page draws its plain rows. Asked by the
 * view once those were drawn, they came a render and the worker's start later. None for a file kept coloured with the
 * same text, which the view shows as it was.
 */
const coloursAhead = new WeakMap<Loaded, Colouring>();

function colourAhead(file: Loaded, path: string, session?: string): void {
  const kept = lastShown({ kind: 'file', path, session }) as Kept | undefined;
  if (kept?.html && kept.file.path === file.path && kept.file.content === file.content) return;
  const lines = linesOf(file);
  if (lines.length <= COLOUR_AT_ONCE) return;
  const job: Colouring = { stop: () => {} };
  job.stop = colourLines(lines, file.path, (html) => {
    job.html = html;
    job.take?.(html);
  });
  coloursAhead.set(file, job);
}

/** Start reading and pre-colouring a file while its panel tab draws. */
export function warmFile(path: string, at: { session?: string } = {}): void {
  const key = readKey(path, at.session);
  const now = performance.now();
  for (const [k, early] of ahead) if (now - early.at >= FRESH) ahead.delete(k);
  if (ahead.has(key)) return;
  const read = readFile(path, at.session);
  read.then((f) => colourAhead(f, path, at.session)).catch(() => {});
  ahead.set(key, { read, at: now });
}

/** Open a file an answer named, at its lines: in the side panel, or over the page on a phone. */
export function openFile(path: string, at: { line?: number; end?: number; session?: string } = {}): void {
  warmFile(path, at);
  openDoc({ kind: 'file', path, ...at });
}

export { openRef, useFileRefClicks };

/** The view chosen last for each sort of file that has a preview, so the next of its sort opens the same way. */
const chosen = new Map<PreviewKind, 'code' | 'preview'>();

const WRAP_KEY = 'favilla.file-wrap';
const wrapAtFirst = () => {
  try {
    return localStorage.getItem(WRAP_KEY) === '1';
  } catch {
    return false;
  }
};

/** The diffs of this session's steps that changed files, newest last. */
function sessionDiffs(results: Map<string, ToolResultPart> | undefined): DiffFile[] {
  const out: DiffFile[] = [];
  if (!results) return out;
  for (const r of results.values()) if (r.display?.kind === 'diff' && !r.isError) out.push(...r.display.files);
  return out;
}

/** Bring the row of line `n` (from 1) into view a third of the way down, and the match on it, unless they are in view. */
function bringLine(box: HTMLElement, n: number): boolean {
  const num = box.querySelector<HTMLElement>(`.dl-n[data-n="${n}"]`);
  const row = num?.parentElement;
  if (!row) return false;
  const view = box.getBoundingClientRect();
  const at = row.getBoundingClientRect();
  if (at.top < view.top + 24 || at.bottom > view.bottom - 24) box.scrollTop += at.top - view.top - box.clientHeight / 3;
  const hit = row.querySelector<HTMLElement>('mark.is-now');
  if (hit) {
    const h = hit.getBoundingClientRect();
    const gutter = num!.getBoundingClientRect().right;
    if (h.right > view.right - 24) box.scrollLeft += h.right - view.right + view.width / 3;
    else if (h.left < gutter + 8) box.scrollLeft -= gutter + 8 - h.left + view.width / 3;
  }
  return true;
}

/**
 * A file an answer named, read through the server and shown with its lines numbered, scrolled to the lines it was
 * named at and those lines marked, the lines this session changed marked in the gutter. One quiet line over it says
 * where it is and what it is (its folder, the line it was opened at, its lines and size) and holds its few tools: the
 * source or what the file is (Markdown read, JSON laid out, a table of CSV, an SVG drawn, a page run sandboxed and only
 * when asked), find in it (Ctrl+F, `:120` for a line), wrap long lines, copy its text, open it in the editor. A right
 * click on its folder has the file's own menu (show in its folder, copy the path). In the side panel (inline) it is one
 * of the panel's tabs, which names and closes it, and it keeps where it was scrolled to while another tab is shown; on
 * a phone it opens over the page, as a sheet with its name and a cross.
 */
export function FileView({ doc, inline = false }: { doc: FileDoc; inline?: boolean }) {
  const t = useT();
  const [file, setFile] = useState(() => (lastShown(doc) as Kept | undefined)?.file ?? null);
  // For a file not found, where the server looked for it.
  const [error, setError] = useState<{ status: number; message: string; missing: NotFound | null } | null>(null);
  const kind = previewKindOf(file?.path ?? doc.path);
  const isHtml = kind === 'html';
  const [mode, setMode] = useState<'code' | 'preview'>(() => openingMode(kind, { line: doc.line, chosen: kind ? chosen.get(kind) : undefined }));
  const scroller = useRef<HTMLDivElement>(null);
  const [wrap, setWrap] = useState(wrapAtFirst);
  const [finding, setFinding] = useState(false);
  const [query, setQuery] = useState('');
  // The words searched for, a moment after they are typed: each search draws the rows that hold matches again.
  const [sought, setSought] = useState('');
  const [hit, setHit] = useState(0);
  // A line gone to (`:120`, a match): drawn, marked and brought into view.
  const [goal, setGoal] = useState<{ line: number; mark: boolean; turn: number } | null>(null);
  const results = useStore((s) => s.results) as Map<string, ToolResultPart> | undefined;
  // A tab shown again opens where it was left, until it is opened again from a link.
  const [kept] = useState(() => places.get(doc.id));
  const back = kept && kept.at === doc.at ? kept : undefined;

  const pick = (m: 'code' | 'preview') => {
    setMode(m);
    if (kind && kind !== 'html') chosen.set(kind, m);
  };

  useEffect(() => {
    setMode(openingMode(kind, { line: doc.line, chosen: kind ? chosen.get(kind) : undefined }));
    setGoal(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a new opening of the document, not a new sort of file.
  }, [doc.path, doc.line]);

  useEffect(() => {
    // A file shown again shows what it showed while it is read again, and keeps it, colours and all, if nothing
    // changed.
    const before = lastShown(doc) as Kept | undefined;
    const had = before?.file;
    if (!had) setFile(null);
    setError(null);
    let live = true;
    takeRead(doc.path, doc.session)
      .then((f) => {
        if (!live) return;
        const same = had && had.path === f.path && had.content === f.content && had.others === f.others;
        if (same) {
          // Colours asked for the text read again are for the file kept, which stays the one shown, if it has none.
          const job = coloursAhead.get(f);
          coloursAhead.delete(f);
          if (job && before?.html) job.stop();
          else if (job) coloursAhead.set(had, job);
        }
        // Kept again as the one shown last, changed or not.
        keepShown(doc, same ? before : ({ file: f } satisfies Kept));
        setFile(same ? had : f);
      })
      .catch((e) => live && setError({ status: e instanceof ApiError ? e.status : 0, message: (e as Error).message, missing: notFoundOf(e) }));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a document is its id, path and session.
  }, [doc.id, doc.path, doc.session]);

  // Until the file is drawn a glide of the panel waits for it: the long frame that draws it took most of the way at once.
  useLayoutEffect(() => (file || error ? undefined : holdGlide()), [file, error]);

  const lines = useMemo(() => (file ? linesOf(file) : []), [file]);
  const line = doc.line && doc.line <= lines.length ? doc.line : undefined;
  const end = line && doc.end && doc.end > line ? Math.min(doc.end, lines.length) : line;
  // A long file is shown as plain text first and coloured off the page: coloured in one go, it held the page before
  // the view showed anything.
  const small = lines.length <= COLOUR_AT_ONCE;
  const plain = useMemo(() => (file && !small ? highlightLines(lines, file.path, false) : null), [file, lines, small]);
  const early = useMemo(() => (file && small ? highlightLines(lines, file.path) : null), [file, lines, small]);
  // Coloured once a file: a tab shown again, or a file opened again soon after it was closed, has its colours kept.
  const [late, setLate] = useState<{ file: Loaded; html: string[] } | null>(() => {
    const before = lastShown(doc) as Kept | undefined;
    return before?.html ? { file: before.file, html: before.html } : null;
  });
  useEffect(() => {
    if (!file || small || late?.file === file) return;
    const done = (html: string[]) => {
      if ((lastShown(doc) as Kept | undefined)?.file === file) keepShown(doc, { file, html } satisfies Kept);
      setLate({ file, html });
    };
    // Colours asked for as the file arrived are taken, come or on their way.
    const job = coloursAhead.get(file);
    coloursAhead.delete(file);
    if (job?.html) return void done(job.html);
    if (job) {
      job.take = done;
      return job.stop;
    }
    return colourLines(lines, file.path, done);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `late` says which file the colours are for.
  }, [file, lines, small, doc.id]);
  const html = early ?? (late?.file === file ? late.html : plain);
  // While the colours are on their way, rows are drawn only where they are read: one drawn ahead now would be drawn
  // again when they come.
  const colouring = !!file && !small && late?.file !== file;

  // JSON laid out: lines of code again, coloured as JSON, found in as the source is.
  const json = useMemo(() => (file && kind === 'json' ? formatJson(file.content) : null), [file, kind]);
  const jsonShown = mode === 'preview' && !!json?.ok;
  const jsonLines = useMemo(() => (json?.ok ? json.text.split('\n') : null), [json]);
  const jsonHtml = useMemo(() => (jsonShown && jsonLines ? highlightLines(jsonLines, 'view.json', jsonLines.length <= COLOUR_AT_ONCE) : null), [jsonShown, jsonLines]);
  // What the rows show: the source, or JSON laid out.
  const shownLines = jsonShown && jsonLines ? jsonLines : lines;
  const shownHtml = jsonShown ? jsonHtml : html;
  // A preview with no lines of its own (Markdown, a picture, a table, a page) gives way to the source for a search or a
  // line gone to.
  const rowsShown = mode === 'code' || jsonShown;

  // Where this session changed the file, in the source.
  const diffs = useMemo(() => sessionDiffs(results), [results]);
  const changed = useMemo(() => (file && diffs.length ? changedLines(lines, diffs, file.path) : []), [file, lines, diffs]);
  const changedSet = useMemo(() => new Set(changed), [changed]);

  useEffect(() => {
    const id = window.setTimeout(() => setSought(query), query.length > 2 ? 60 : 140);
    return () => window.clearTimeout(id);
  }, [query]);
  const jump = parseLineJump(sought);
  const matches = useMemo(() => (finding && !jump && sought ? findMatches(shownLines, sought) : []), [finding, jump, sought, shownLines]);
  const current = matches[Math.min(hit, matches.length - 1)];

  // A new search starts at the first match from the line in view.
  useEffect(() => {
    const el = scroller.current;
    const top = el ? Math.floor(el.scrollTop / ROW) : 0;
    const i = firstFrom(matches, top);
    setHit(i);
    if (matches.length) setGoal((g) => ({ line: matches[i].line + 1, mark: false, turn: (g?.turn ?? 0) + 1 }));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once a search.
  }, [matches]);

  const rows = useMemo(() => {
    const byLine = new Map<number, [number, number][]>();
    for (const m of matches) {
      if (m === current) continue;
      const r = byLine.get(m.line);
      if (r) r.push([m.start, m.end]);
      else byLine.set(m.line, [[m.start, m.end]]);
    }
    const marked = (i: number) => (jsonShown ? false : !!line && i + 1 >= line && i + 1 <= (end ?? line)) || (!!goal?.mark && goal.line === i + 1);
    return shownLines.map((text, i): CodeRow => {
      let h = shownHtml?.[i] ?? '';
      const hits = byLine.get(i);
      if (hits && h) h = markRanges(h, hits, 'dl-hit');
      if (current?.line === i && h) h = markRanges(h, [[current.start, current.end]], 'dl-hit is-now');
      return { k: 'ctx', n: i + 1, html: h, text, mark: marked(i), edit: !jsonShown && changedSet.has(i + 1) };
    });
  }, [shownLines, shownHtml, line, end, matches, current, goal, changedSet, jsonShown]);
  const widest = useMemo(() => widestRows(shownLines), [shownLines]);

  // The named lines a third of the way down, once drawn. In the panel, just opened, the keys that scroll then scroll
  // the file.
  useEffect(() => {
    const el = scroller.current;
    if (!el || !file) return;
    if (inline && takesKeys(doc.id)) el.focus({ preventScroll: true });
    if (back) return void (el.scrollTop = back.top);
    const mark = el.querySelector<HTMLElement>('.dl-row.is-mark');
    if (!mark) return void (el.scrollTop = 0);
    // The view opens with a small scale: measured on screen, a line 4,500 down came out 150 lines short.
    const scale = el.getBoundingClientRect().height / el.offsetHeight || 1;
    el.scrollTop = Math.max(0, el.scrollTop + (mark.getBoundingClientRect().top - el.getBoundingClientRect().top) / scale - el.clientHeight / 3);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `back` is read once, for the opening it belongs to.
  }, [file, line, doc.at, inline]);

  useEffect(() => {
    const el = scroller.current;
    if (!el || !file || !inline) return;
    const keep = () => places.set(doc.id, { at: doc.at, top: el.scrollTop });
    el.addEventListener('scroll', keep, { passive: true });
    return () => el.removeEventListener('scroll', keep);
  }, [file, doc.id, doc.at, inline, rowsShown]);

  // A line gone to: its chunk is drawn with the rows (CodeRows' `around`), then it is brought into view; a chunk
  // not yet laid out is brought near first and placed a frame later.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!goal || !el) return;
    if (bringLine(el, goal.line)) return;
    el.scrollTop = (goal.line - 1) * ROW - el.clientHeight / 3;
    const id = requestAnimationFrame(() => bringLine(el, goal.line));
    return () => cancelAnimationFrame(id);
  }, [goal, rowsShown]);

  // A line of what the rows show, or of the source when a preview with no lines of its own is shown.
  const goTo = (n: number, mark = true) => {
    const own = !rowsShown;
    if (own) setMode('code');
    const most = own ? lines.length : shownLines.length;
    setGoal((g) => ({ line: Math.min(Math.max(1, n), Math.max(1, most)), mark, turn: (g?.turn ?? 0) + 1 }));
  };

  const step = (dir: 1 | -1) => {
    if (!matches.length) return;
    const i = (Math.min(hit, matches.length - 1) + dir + matches.length) % matches.length;
    setHit(i);
    setGoal((g) => ({ line: matches[i].line + 1, mark: false, turn: (g?.turn ?? 0) + 1 }));
  };

  const openFind = () => {
    if (!rowsShown) setMode('code');
    setFinding(true);
  };
  const closeFind = () => {
    setFinding(false);
    setQuery('');
    setSought('');
    setGoal((g) => (g ? { ...g, mark: false } : g));
    scroller.current?.focus({ preventScroll: true });
  };

  // The keys, in the panel only while they are in it (in the composer or the conversation they are theirs): Escape
  // closes the search first, then the file; Ctrl+F finds in the file.
  const keys = useRef({ finding, openFind, closeFind });
  keys.current = { finding, openFind, closeFind };
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (inline && !keyForDoc()) return;
      const k = keys.current;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (k.finding) k.closeFind();
        else closeDoc(doc.id);
      } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        e.stopPropagation();
        k.openFind();
      }
    };
    window.addEventListener('keydown', key, true);
    return () => window.removeEventListener('keydown', key, true);
  }, [doc.id, inline]);

  const close = () => closeDoc(doc.id);
  // The file read, while it is what the view shows: once reading it again failed, the title has the path asked for.
  const live = error ? null : file;
  const shown = live?.path ?? doc.path;
  const name = shown.split(/[\\/]/).filter(Boolean).pop() ?? shown;
  // Its folder in the project, or in full when it is outside it (a file this session's tools used, found by its name).
  const folder = live ? shownFolder(live.path, live.relative) : '';
  const size = useMemo(() => (live ? byteSize(live.content) : 0), [live]);
  const svgShown = !!live && kind === 'svg' && mode === 'preview';
  const drawn = useMemo(() => (svgShown && live ? svgSize(live.content) : null), [svgShown, live]);
  const copyAll = () => live && void copyText(live.content, t, 'Copied the file');
  const turnWrap = () => {
    setWrap((w) => {
      try {
        localStorage.setItem(WRAP_KEY, w ? '0' : '1');
      } catch {
        // Kept for this view only.
      }
      return !w;
    });
  };
  const previewName = kind === 'markdown' ? t('Rendered') : kind === 'json' ? t('Formatted') : kind === 'table' ? t('Table') : t('Preview');
  // What the file is, after where it is: a drawing by its size, any other file by its lines; then its bytes.
  const facts = !live
    ? []
    : [
        drawn ? (drawn.width && drawn.height ? `${Math.round(drawn.width)} × ${Math.round(drawn.height)}` : t('No set size')) : count(t, lines.length, '{n} line', '{n} lines'),
        sizeLabel(size),
      ];
  const at = line ? fill(t('Line {n}'), end && end > line ? `${line}–${end}` : String(line)) : undefined;
  const sheet = (
    <div className={`file-view${inline ? ' is-inline' : ''}`} role={inline ? 'region' : 'dialog'} aria-modal={inline ? undefined : true} aria-label={name}>
      {!inline && <DocTitle icon={FileCode} name={name} onClose={close} />}
      {!error && (
        <DocBar folder={folder} path={live?.path} at={at} facts={facts}>
          {kind && live && (
            <ViewSwitch
              value={mode}
              label={t('View')}
              onChange={pick}
              options={[
                { value: 'code', label: t('Source code') },
                { value: 'preview', label: previewName },
              ]}
            />
          )}
          {live && (
            <button type="button" className={`icon-btn is-small${finding ? ' is-on' : ''}`} aria-label={t('Find in this file')} aria-pressed={finding} data-tip={t('Find in this file')} data-keys="Mod+F" onClick={() => (finding ? closeFind() : openFind())}>
              <MagnifyingGlass size={15} />
            </button>
          )}
          {live && rowsShown && (
            <button type="button" className={`icon-btn is-small${wrap ? ' is-on' : ''}`} aria-label={t('Wrap long lines')} aria-pressed={wrap} data-tip={t('Wrap long lines')} onClick={turnWrap}>
              <ArrowUUpLeft size={15} />
            </button>
          )}
          {live && (
            <button type="button" className="icon-btn is-small" aria-label={t('Copy the file')} data-tip={t('Copy the file')} onClick={copyAll}>
              <ClipboardText size={15} />
            </button>
          )}
          {desktop && live && !runsWhenOpened(live.path) && (
            <button type="button" className="icon-btn is-small" aria-label={t('Open in the editor')} data-tip={t('Open in the editor')} onClick={() => desktop!.openPath(live.path).then((err) => err && toast(t(err), 'error'))}>
              <ArrowSquareOut size={15} />
            </button>
          )}
        </DocBar>
      )}
      {finding && live && (
        <FileFind
          query={query}
          total={matches.length}
          at={Math.min(hit, Math.max(0, matches.length - 1))}
          onQuery={setQuery}
          onStep={step}
          onJump={(n) => goTo(n)}
          onClose={closeFind}
        />
      )}
      {live && live.others > 0 && <p className="file-view-note">{fill(t('{n} other files end the same way; this is the one nearest the project root.'), live.others)}</p>}
      {live && kind === 'json' && mode === 'preview' && json && !json.ok && <p className="file-view-note is-fault">{fill(t('Not valid JSON, shown as it is: {n}'), json.error)}</p>}
      {error ? (
        // Nowhere it was looked for: the places, from the answer itself. A folder, a file of bytes, or a 404 that does
        // not say where it looked: what the media view says of it.
        error.missing ? (
          <FileMissing path={doc.path} found={error.missing} />
        ) : error.status === 404 || error.status === 415 ? (
          <MediaFacts path={doc.path} session={doc.session} />
        ) : (
          <p className="file-view-empty">{error.message}</p>
        )
      ) : !file ? (
        <div className="file-view-empty">
          <Pen width={24} />
        </div>
      ) : mode === 'preview' && isHtml ? (
        <HtmlSandboxPreview path={file.path} session={doc.session} version={file.version ?? String(file.content.length)} />
      ) : mode === 'preview' && kind === 'markdown' ? (
        <MarkdownPreview text={file.content} session={doc.session} />
      ) : mode === 'preview' && kind === 'svg' ? (
        <SvgPreview text={file.content} name={name} />
      ) : mode === 'preview' && kind === 'table' ? (
        <TablePreview text={file.content} path={file.path} />
      ) : (
        <div className={`file-view-code${jsonShown ? ' is-formatted' : ''}`} ref={scroller} tabIndex={-1}>
          <CodeRows
            key={jsonShown ? 'json' : 'source'}
            rows={rows}
            widest={widest}
            digits={String(shownLines.length).length}
            sides={1}
            root={scroller}
            around={goal ? goal.line - 1 : back ? Math.floor(back.top / ROW) : line ? line - 1 : undefined}
            ahead={1024}
            hold={colouring && !jsonShown}
            wrap={wrap}
          />
        </div>
      )}
    </div>
  );
  if (inline) return sheet;
  return createPortal(
    <div className="scrim is-sheet file-view-scrim" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      {sheet}
    </div>,
    document.body,
  );
}
