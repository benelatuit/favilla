import { memo, useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { api } from '../lib/api';
import { absolutePath } from '../lib/desktop';
import { DIFF_AT_ONCE, colourDiff } from '../lib/colour';
import { diffRows, widestRows, type CodeRow } from '../lib/diff';
import { diffOp, shortPath } from '../lib/format';
import { cleanPath } from '../lib/paths';
import { count, useT } from '../lib/i18n';
import { closeDoc, keyForDoc, openDoc, takesKeys } from '../lib/docs';
import { getState, toast, useStore, type ChangesDoc } from '../lib/store';
import type { DiffFile, Message } from '../lib/types';
import { CodeRows, openGap } from './code/CodeRows';
import { DocBar, DocTitle } from './file/DocBar';
import { GitDiff } from './icons';
import { PatchBody } from './tools/DiffTool';
import { Pen } from './Pen';

type ChangeFile = DiffFile & { via?: string };
interface Loaded {
  files: ChangeFile[];
  /** From the turn's restore point, where every line of each file can be asked for; else the steps' own diffs. */
  whole: boolean;
}

/** Open every file a turn changed, at one of them: in the side panel, or over the page on a phone. */
export function openChanges(session: string, turn: string, file?: string): void {
  openDoc({ kind: 'changes', session, turn, file });
}

/** The steps' own diffs of a turn, one entry a file and change, for a turn without a restore point. */
function stepChanges(messages: Message[], turn: string): ChangeFile[] {
  const out: ChangeFile[] = [];
  for (const m of messages) {
    if (m.turn !== turn || m.replay) continue;
    for (const p of m.parts) if (p.type === 'tool_result' && p.display?.kind === 'diff') out.push(...p.display.files);
  }
  return out;
}

const fileKey = (f: ChangeFile, i: number) => `${i}:${f.movedTo ?? f.path}`;

/**
 * Every file one turn changed: how many and what they gained and lost in one quiet line, the files on the left with
 * what each gained and lost, all their diffs one after another on the right under headers that stay at the top while
 * their file is read, and a click on a file going to it. From the turn's restore point the unchanged runs between hunks
 * open in place. In the side panel (inline) it is one of the panel's tabs, which names and closes it, flat on the
 * panel; on a phone it opens over the page, as a sheet with its title and a cross.
 */
export function ChangesView({ view, inline = false }: { view: ChangesDoc; inline?: boolean }) {
  const t = useT();
  const cwd = useStore((s) => (s.session?.meta.id === view.session ? s.session.meta.cwd : ''));
  const home = useStore((s) => s.info?.home ?? '');
  // The list cuts a long path to its end: the cleaned path on hover then, and only when the list cut it.
  const changesTip = (p: string) => (shortPath(p, 34) !== p ? { 'data-tip': cleanPath(p, cwd, home) } : { 'data-tip-cut': p });
  // An idle session lists its restore points. A turn without one can draw its step diffs as the panel opens.
  // A followed session has no local index. A running turn or a late checkpoint still reads the server's files.
  const steps = useStore((s) => {
    const v = s.session;
    return v?.meta.id === view.session && !v.following && v.status === 'idle' && !v.turns.includes(view.turn) ? v.messages : null;
  });
  const local = useMemo(() => steps && { files: stepChanges(steps, view.turn), whole: false }, [steps, view.turn]);
  const [remote, setLoaded] = useState<Loaded | null>(null);
  const loaded = local ?? remote;
  const needsRead = !local;
  const [error, setError] = useState('');
  const [current, setCurrent] = useState(0);
  const scroller = useRef<HTMLDivElement>(null);
  // The file gone to from the list: near the end it may not reach the top, and stays the one marked while in view.
  const target = useRef<number | null>(null);
  const close = useCallback(() => closeDoc(view.id), [view.id]);

  useEffect(() => {
    if (!view) return;
    setLoaded(null);
    setError('');
    setCurrent(0);
    target.current = null;
    if (!needsRead) return;
    let live = true;
    api<{ turn: string; files: ChangeFile[] }[]>(`/sessions/${encodeURIComponent(view.session)}/changes/${encodeURIComponent(view.turn)}`)
      .then((list) => {
        if (!live) return;
        const files = list[0]?.files ?? [];
        if (files.length) return setLoaded({ files, whole: true });
        const s = getState().session;
        setLoaded({ files: s?.meta.id === view.session ? stepChanges(s.messages, view.turn) : [], whole: false });
      })
      .catch((e) => live && setError((e as Error).message));
    return () => {
      live = false;
    };
  }, [view?.session, view?.turn, needsRead]);

  useEffect(() => {
    if (!view) return;
    const key = (e: KeyboardEvent) => {
      // In the panel only while the keys are in it: Escape in the composer or the conversation is theirs.
      if (e.key !== 'Escape' || (inline && !keyForDoc())) return;
      e.preventDefault();
      e.stopPropagation();
      close();
    };
    window.addEventListener('keydown', key, true);
    return () => window.removeEventListener('keydown', key, true);
  }, [view, close, inline]);

  const go = useCallback((i: number) => {
    const el = scroller.current?.querySelector<HTMLElement>(`[data-change="${i}"]`);
    if (!el || !scroller.current) return;
    target.current = i;
    scroller.current.scrollTop = el.offsetTop;
    setCurrent(i);
  }, []);

  // Opened at one file: that file at the top once the diffs are there. The keys that scroll then scroll the diffs.
  useEffect(() => {
    if (!loaded) return;
    if (!inline || takesKeys(view.id)) scroller.current?.focus({ preventScroll: true });
    if (!view?.file) return;
    const i = loaded.files.findIndex((f) => f.path === view.file || f.movedTo === view.file);
    if (i > 0) go(i);
  }, [loaded, view?.file, view.id, inline, go]);

  // The file being read, marked in the list: the last whose header has reached the top.
  useEffect(() => {
    const el = scroller.current;
    if (!el || !loaded) return;
    let frame = 0;
    const on = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const heads = el.querySelectorAll<HTMLElement>('[data-change]');
        let at = 0;
        heads.forEach((h, i) => {
          if (h.offsetTop <= el.scrollTop + 8) at = i;
        });
        const end = el.scrollTop + el.clientHeight >= el.scrollHeight - 2;
        const gone = target.current !== null ? heads[target.current] : undefined;
        if (end && gone && gone.offsetTop < el.scrollTop + el.clientHeight) at = target.current!;
        else target.current = null;
        setCurrent(at);
      });
    };
    el.addEventListener('scroll', on, { passive: true });
    return () => {
      cancelAnimationFrame(frame);
      el.removeEventListener('scroll', on);
    };
  }, [loaded]);

  if (!view) return null;
  const files = loaded?.files ?? [];
  const added = files.reduce((n, f) => n + f.added, 0);
  const removed = files.reduce((n, f) => n + f.removed, 0);
  const sheet = (
    <div className={inline ? 'changes-host' : 'scrim is-sheet changes-view-scrim'} onMouseDown={inline ? undefined : (e) => e.target === e.currentTarget && close()}>
      <div className={`changes-view${inline ? ' is-inline' : ''}`} role={inline ? 'region' : 'dialog'} aria-modal={inline ? undefined : true} aria-label={t('Changes in this turn')}>
        {!inline && <DocTitle icon={GitDiff} name={t('Changes in this turn')} onClose={close} />}
        <DocBar
          lead={
            loaded &&
            files.length > 0 && (
              <span className="changes-sum num">
                {count(t, files.length, '{n} file', '{n} files')} {files.some((f) => !f.binary) && <><span className="add">+{added}</span> <span className="del">−{removed}</span></>}
              </span>
            )
          }
        />
        {error ? (
          <p className="changes-empty">{error}</p>
        ) : !loaded ? (
          <div className="changes-empty">
            <Pen width={24} />
          </div>
        ) : !files.length ? (
          <p className="changes-empty">{t('This turn changed no files.')}</p>
        ) : (
          <div className="changes-body">
            <nav className="changes-files" aria-label={t('Files')}>
              {!loaded.whole && <p className="changes-note">{t('This turn has no restore point: these are the diffs its steps showed.')}</p>}
              {files.map((f, i) => (
                <button key={fileKey(f, i)} type="button" className={`changes-file-link ${i === current ? 'is-current' : ''}`} aria-current={i === current || undefined} onClick={() => go(i)}>
                  <span className={`diff-op is-${f.op}`}>{diffOp(f.op)}</span>
                  <span className="mono changes-path" {...changesTip(f.movedTo ?? f.path)}>
                    {shortPath(f.movedTo ?? f.path, 34)}
                  </span>
                  {!f.binary && <span className="num changes-count">
                    <span className="add">+{f.added}</span> <span className="del">−{f.removed}</span>
                  </span>}
                </button>
              ))}
            </nav>
            <div className="changes-scroll" ref={scroller} tabIndex={-1}>
              {files.map((f, i) => (
                <section key={fileKey(f, i)} className="changes-file" data-change={i}>
                  <h3 className="changes-file-head" {...(cwd ? { 'data-ctx': 'file', 'data-path': absolutePath(cwd, f.movedTo ?? f.path) } : {})}>
                    <span className={`diff-op is-${f.op}`}>{diffOp(f.op)}</span>
                    <span className="mono changes-file-path">{f.movedTo ? `${f.path} → ${f.movedTo}` : f.path}</span>
                    {!f.binary && <span className="num changes-count">
                      <span className="add">+{f.added}</span> <span className="del">−{f.removed}</span>
                    </span>}
                  </h3>
                  <PatchBody file={f}><ChangeRows f={f} root={scroller} session={view.session} turn={view.turn} whole={loaded.whole} /></PatchBody>
                </section>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
  return inline ? sheet : createPortal(sheet, document.body);
}

function lineCount(text: string): number {
  let n = 1;
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) n++;
  return n;
}

/**
 * One file's diff in the sheet. With the turn's restore point behind it, a run of unchanged lines opens in place: the
 * first asks for the file with all its lines, which then opens every other run without asking again.
 */
const ChangeRows = memo(function ChangeRows({ f, root, session, turn, whole }: { f: ChangeFile; root: RefObject<HTMLElement | null>; session: string; turn: string; whole: boolean }) {
  const path = f.movedTo ?? f.path;
  // A long patch is shown plain and coloured off the page, as a long file is: coloured here, it took most of the
  // view's opening, and more once the page had stopped colouring long files itself and highlight.js was colder.
  const long = useMemo(() => lineCount(f.patch) > DIFF_AT_ONCE, [f.patch]);
  const plain = useMemo(() => diffRows(f.patch, path, { highlight: !long }), [f.patch, path, long]);
  const [late, setLate] = useState<{ patch: string; html: string[] } | null>(null);
  useEffect(() => {
    if (!long) return;
    return colourDiff(f.patch, path, (html) => setLate({ patch: f.patch, html }));
  }, [f.patch, path, long]);
  const colouring = long && late?.patch !== f.patch;
  const first = useMemo(() => {
    if (!late || late.patch !== f.patch || late.html.length !== plain.rows.length) return plain;
    return { ...plain, rows: plain.rows.map((r, i) => (r.k === 'gap' || r.k === 'note' ? r : { ...r, html: late.html[i] })) };
  }, [plain, late, f.patch]);
  const [opened, setOpened] = useState<{ rows: CodeRow[]; digits: number } | null>(null);
  const shown = opened?.rows ?? first.rows;
  const digits = opened?.digits ?? first.digits;
  const widest = useMemo(() => (opened ? widestRows(opened.rows) : first.widest), [opened, first]);
  const asking = useRef(false);
  const open = useCallback(
    async (index: number) => {
      const g = shown[index];
      if (g?.k !== 'gap') return;
      if (g.rows) return setOpened({ rows: openGap(shown, index), digits });
      if (!whole || asking.current) return;
      asking.current = true;
      try {
        const all = await api<DiffFile>(`/sessions/${encodeURIComponent(session)}/changes/${encodeURIComponent(turn)}?file=${encodeURIComponent(f.path)}`);
        const folded = diffRows(all.patch, path, { fold: 3 });
        // The same run in the file with all its lines, by where it starts on the old side.
        const at = folded.rows.findIndex((r) => r.k === 'gap' && r.o === g.o);
        setOpened({ rows: at >= 0 ? openGap(folded.rows, at) : folded.rows, digits: folded.digits });
      } catch (e) {
        toast(String((e as Error).message ?? e), 'error');
      } finally {
        asking.current = false;
      }
    },
    [shown, digits, whole, session, turn, f.path, path],
  );
  const canOpen = whole || shown.some((r) => r.k === 'gap' && r.rows);
  return (
    <div className="changes-code">
      <CodeRows rows={shown} widest={widest} digits={digits} sides={2} root={root} hold={colouring && !opened} onGap={canOpen ? (i) => void open(i) : undefined} />
    </div>
  );
});
