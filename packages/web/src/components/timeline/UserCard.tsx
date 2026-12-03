import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api } from '../../lib/api';
import { useFind } from '../../lib/find';
import { foldKey, useFoldOpen } from '../../lib/fold-state';
import { fmtTokens } from '../../lib/format';
import { count, fill, useT } from '../../lib/i18n';
import { attachedFiles, filesOf, picture, userWords, wordsOf, type Picture } from '../../lib/messages';
import { isLongPaste, lineCount, pastedIn, pastesOf, pasteText } from '../../lib/paste';
import { pointedIn, pointsOf } from '../../lib/point';
import { asSent, attachedPieces, labelParts, pictureRefused, resendable, resendBody, type Attached, type Edited } from '../../lib/resend';
import { actions, setUi, toast, useStore } from '../../lib/store';
import type { Message } from '../../lib/types';
import { keepRawText } from '../contextMenu';
import { takeFiles, withPaths, type Picture as Added } from '../../lib/attach';
import { ArrowsClockwise, ArrowUp, Check, ClipboardText, Copy, Crosshair, FileText, GitBranch, ImageIcon, Paperclip, PencilSimple, WarningCircle } from '../icons';
import { FileChip, PasteChip, PasteView, PictureGone, PointChip, Thumb } from '../Attachments';
import { matches, TOUCH } from '../../lib/layout';
import { useSessionScope } from '../tools/SessionScope';
import { openViewer } from '../ui/Viewer';
import { Markdown } from './MarkdownView';

function userParts(m: Message): { text: string; attached: string[]; images: Picture[] } {
  const text = userWords(m);
  const attached = attachedFiles(m);
  const images = m.parts.flatMap((p) => (p.type === 'image' ? [picture(p)] : []));
  return { text, attached, images };
}

/**
 * A message's pictures, as the user sent them, each opening the viewer on all of them: a message typed between turns and
 * one sent while the agent worked show theirs alike. One whose bytes are gone keeps its name, as not found, and so
 * does one the page could not load, for a card that keeps those (`gone`, `onGone`).
 */
export function UserImages({ images, gone, onGone }: { images: Picture[]; gone?: ReadonlySet<number>; onGone?: (i: number) => void }) {
  const t = useT();
  const named = images.map((img, i) => ({ src: img.src, name: img.name ?? fill(t('Image {n}'), i + 1) }));
  const shown = named.filter((x, i) => x.src && !gone?.has(i));
  return (
    <div className="user-images">
      {named.map((img, i) =>
        img.src && !gone?.has(i) ? (
          <button key={i} type="button" className="shot-open" aria-label={img.name} onClick={(e) => openViewer(shown, shown.indexOf(img), e.currentTarget)}>
            <img src={img.src} alt={img.name} onError={onGone && (() => onGone(i))} />
          </button>
        ) : (
          <span key={i} className="file-chip is-gone">
            <ImageIcon size={12} /> <bdi>{img.name}</bdi> <span className="paste-lines">{t('Picture not found')}</span>
          </span>
        ),
      )}
    </div>
  );
}

const USER_FOLD_LINES = 14;

/**
 * What the user wrote, as written: line breaks kept, fenced code shown as code. A long paste (an issue, a log, a
 * spec) shows its opening lines and opens in place, so the work after it is not three screens away. Called rather
 * than drawn as a component: it keeps no state, and every card of a session holds one.
 */
const USER_LONG_TOKEN_RE = /([^\s]{12,})/g;
const USER_BREAK_RE = /([/\\?&=_-]|::)(?=[^\s]{2})/g;

function breakableUserRun(text: string): ReactNode {
  if (!USER_LONG_TOKEN_RE.test(text)) return text;
  USER_LONG_TOKEN_RE.lastIndex = 0;
  const out: ReactNode[] = [];
  let last = 0;
  let k = 0;
  for (const m of text.matchAll(USER_LONG_TOKEN_RE)) {
    const idx = m.index ?? 0;
    if (idx > last) out.push(text.slice(last, idx));
    const tok = m[0];
    let tokLast = 0;
    let broke = false;
    for (const bm of tok.matchAll(USER_BREAK_RE)) {
      const bIdx = (bm.index ?? 0) + bm[0].length;
      if (bIdx - tokLast < 3 || tok.length - bIdx < 2) continue;
      out.push(tok.slice(tokLast, bIdx));
      out.push(<wbr key={`w${k++}`} />);
      tokLast = bIdx;
      broke = true;
    }
    out.push(broke ? tok.slice(tokLast) : tok);
    last = idx + tok.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

function userText(id: string, text: string): ReactNode {
  const lines = text.split('\n').length;
  const long = lines > USER_FOLD_LINES + 4 || text.length > 1600;
  const body = (
    <div className="user-text">
      {text.split(/(^```[^\n]*\n[\s\S]*?\n```[ \t]*$)/m).map((p, i) => {
        const fence = /^```([^\n]*)\n([\s\S]*?)\n```[ \t]*$/.exec(p);
        return fence ? (
          <pre key={i} className="user-code">
            <code>{fence[2]}</code>
          </pre>
        ) : (
          <span key={i}>{breakableUserRun(p.replace(/^\n|\n$/g, ''))}</span>
        );
      })}
    </div>
  );
  return long ? <FoldedUserText id={id} lines={lines}>{body}</FoldedUserText> : <div className="user-text-wrap">{body}</div>;
}

function FoldedUserText({ id, lines, children }: { id: string; lines: number; children: React.ReactNode }) {
  const t = useT();
  const { sessionId } = useSessionScope();
  const [open, toggleOpen] = useFoldOpen(sessionId, foldKey.user(id), false);
  return (
    <div className={`user-text-wrap ${open ? '' : 'is-folded'}`}>
      {children}
      <button type="button" className="user-fold" onClick={toggleOpen}>
        {open ? t('Fold') : fill(t('Show all {n} lines'), lines)}
      </button>
    </div>
  );
}

/**
 * An edit sent and on its way. The conversation shows the branch at once, so the editor closes; a branch the server
 * refuses puts the conversation back, and the editor opens again with what was written in it and what went wrong.
 */
interface HeldEdit {
  draft: string;
  pieces: Attached[];
  kept: number[];
  gone: ReadonlySet<number>;
  added: Added[];
  undo: boolean;
  problem: string;
}
const heldEdits = new Map<string, HeldEdit>();
const heldHeard = new Set<() => void>();

/**
 * A sent message edited in place and sent again: the conversation after it goes, or goes on beside a new branch;
 * either way this conversation's later file changes can be undone first. What the message carried shows as the
 * composer shows it: its pictures, long pastes and elements pointed at, each to be removed, and a paste to read or to
 * put in the box and edit there; a long paste into the box waits as a chip, as in the composer. Pictures and files
 * are added as in the composer too, pasted, dropped on the editor or picked with the attach button, the pictures
 * after those the message keeps. Sent with all it carried as it was, the message goes as before, the server attaching
 * it (lib/resend.ts).
 */
export function UserEdit({ m, text }: { m: Message; text: string }) {
  const t = useT();
  const id = useStore((s) => s.activeId);
  const { part, pieces: sent } = useMemo(() => attachedPieces(m), [m]);
  const pictures = useMemo(() => userParts(m).images.map((p, i) => ({ src: p.src, name: p.name ?? fill(t('Image {n}'), i + 1) })), [m, t]);
  const files = useMemo(() => attachedFiles(m), [m]);
  // What it carried when its pieces cannot be told apart: shown as it was sent, and sent again as it was.
  const fixed = useMemo(() => (sent ? null : { pastes: pastedIn(m), points: pointedIn(m) }), [m, sent]);
  const [draft, setDraft] = useState(() => heldEdits.get(m.id)?.draft ?? text);
  const [pieces, setPieces] = useState<Attached[]>(() => heldEdits.get(m.id)?.pieces ?? sent ?? []);
  const [kept, setKept] = useState<number[]>(() => heldEdits.get(m.id)?.kept ?? pictures.map((_, i) => i));
  const [gone, setGone] = useState<ReadonlySet<number>>(() => heldEdits.get(m.id)?.gone ?? new Set(pictures.flatMap((p, i) => (p.src ? [] : [i]))));
  const [added, setAdded] = useState<Added[]>(() => heldEdits.get(m.id)?.added ?? []);
  const [dragging, setDragging] = useState(false);
  const [viewing, setViewing] = useState(-1);
  const [problem, setProblem] = useState(() => heldEdits.get(m.id)?.problem ?? '');
  const [changed, setChanged] = useState(0);
  const [undo, setUndo] = useState(() => heldEdits.get(m.id)?.undo ?? true);
  const [busy, setBusy] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null);
  // The editor opened again after a refused branch hears what went wrong, said after it opened.
  useEffect(() => {
    const hear = () => {
      const said = heldEdits.get(m.id)?.problem;
      if (said) setProblem(said);
    };
    heldHeard.add(hear);
    return () => {
      heldHeard.delete(hear);
    };
  }, [m.id]);
  useEffect(() => {
    if (!id || !m.turn) return;
    api<{ turn: string; files: unknown[] }[]>(`/sessions/${id}/changes`)
      .then((all) => {
        const from = all.findIndex((c) => c.turn === m.turn);
        setChanged(from < 0 ? 0 : all.slice(from).reduce((n, c) => n + c.files.length, 0));
      })
      .catch(() => setChanged(0));
  }, [id, m.turn]);
  const edited: Edited = { draft, part, sent, pieces, pictures: pictures.length, kept, gone, added };
  const filled = resendable(edited);
  // What Send again does to the conversation and a branch does not, said on both where a note under the editor stood.
  const note = t('Send again drops the conversation after this message; a new branch keeps it as it is.');
  const cancel = () => {
    heldEdits.delete(m.id);
    setUi({ editing: null });
  };
  const submit = async (replace: boolean) => {
    if (!filled || busy) return;
    setBusy(true);
    setProblem('');
    heldEdits.set(m.id, { draft, pieces, kept, gone, added, undo, problem: '' });
    try {
      const restored = await actions.fork(m.id, 'before', { undo: changed > 0 && undo, replace, ...resendBody(edited) });
      heldEdits.delete(m.id);
      if (restored.length) toast(fill(t('Put back {n} files as they were before that message.'), restored.length), 'info');
    } catch (e) {
      // Said where the message is edited: a picture the server no longer has, as what to do about it.
      const said = pictureRefused(e) ? t('A picture of this message was not found. Remove it and send again.') : (e as Error).message;
      const held = heldEdits.get(m.id);
      if (held) held.problem = said;
      setProblem(said);
      setBusy(false);
      for (const hear of heldHeard) hear();
    }
  };
  const removePicture = (i: number) => {
    setKept((xs) => xs.filter((k) => k !== i));
    setProblem('');
  };
  /** Files pasted, dropped or picked, taken as the composer takes them (lib/attach.ts). */
  const addFiles = async (files: File[]) => {
    const { pictures: more, paths } = await takeFiles(files, t);
    if (more.length) setAdded((xs) => [...xs, ...more]);
    if (paths.length) setDraft((tx) => withPaths(tx, paths));
    box.current?.focus();
  };
  const drop = (i: number) => {
    setPieces((xs) => xs.filter((_, k) => k !== i));
    setViewing((v) => (v === i ? -1 : v > i ? v - 1 : v));
  };
  const pasted = (i: number) => (pieces[i] as Extract<Attached, { kind: 'paste' }>).text;
  /** A paste back into the box as plain text, at the caret, for editing it there. */
  const intoText = (i: number) => {
    const el = box.current;
    const at = el ? el.selectionStart : draft.length;
    const words = pasted(i);
    setDraft((tx) => `${tx.slice(0, at)}${words}${tx.slice(at)}`);
    drop(i);
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(at + words.length, at + words.length);
    });
  };
  const pastes = pieces.flatMap((p, i) => (p.kind === 'paste' ? [i] : []));
  const open = fixed ? fixed.pastes[viewing] : pieces[viewing]?.kind === 'paste' ? pasted(viewing) : undefined;
  const carried = kept.length > 0 || added.length > 0 || pieces.some((p) => p.kind !== 'rest') || files.length > 0 || !!fixed?.pastes.length || !!fixed?.points.length;
  return (
    <div className="turn-user is-editing">
      <div
        className={dragging ? 'user-card user-edit is-drop' : 'user-card user-edit'}
        onDragOver={(e) => {
          if (!e.dataTransfer.types.includes('Files')) return;
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node) && setDragging(false)}
        onDrop={(e) => {
          // Kept from the window, which gives files dropped anywhere else to the composer.
          e.preventDefault();
          e.stopPropagation();
          setDragging(false);
          if (e.dataTransfer.files.length) addFiles([...e.dataTransfer.files]);
        }}
      >
        {carried && (
          <div className="attachments">
            {kept.map((i) =>
              gone.has(i) ? (
                <PictureGone key={`image${i}`} name={pictures[i].name} onRemove={() => removePicture(i)} />
              ) : (
                <Thumb key={`image${i}`} src={pictures[i].src} name={pictures[i].name} onError={() => setGone((g) => new Set(g).add(i))} onRemove={() => removePicture(i)} />
              ),
            )}
            {added.map((p, i) => (
              <Thumb key={`added${i}`} src={`data:${p.mediaType};base64,${p.data}`} name={p.name} onRemove={() => setAdded((xs) => xs.filter((_, k) => k !== i))} />
            ))}
            {pastes.map((i, n) => (
              <PasteChip key={`paste${i}`} n={n + 1} text={pasted(i)} open={viewing === i} onToggle={() => setViewing(viewing === i ? -1 : i)} onRemove={() => drop(i)} />
            ))}
            {pieces.map((p, i) => p.kind === 'element' && <PointChip key={`point${i}`} name={p.name} meta={p.meta} selector={p.selector} onRemove={() => drop(i)} />)}
            {fixed?.pastes.map((p, i) => (
              <PasteChip key={`paste${i}`} n={i + 1} text={p} open={viewing === i} onToggle={() => setViewing(viewing === i ? -1 : i)} />
            ))}
            {fixed?.points.map((p, i) => <PointChip key={`point${i}`} {...labelParts(p.label)} selector={p.selector} />)}
            {files.map((f) => (
              <FileChip key={f} path={f} />
            ))}
          </div>
        )}
        {open !== undefined && <PasteView text={open} onIntoText={fixed ? undefined : () => intoText(viewing)} />}
        <textarea
          ref={box}
          autoFocus
          value={draft}
          rows={Math.min(12, Math.max(2, draft.split('\n').length))}
          aria-label={t('Edit message')}
          onChange={(e) => setDraft(e.target.value)}
          onPaste={(e) => {
            const given = [...e.clipboardData.files];
            if (given.some((f) => f.type.startsWith('image/'))) {
              e.preventDefault();
              addFiles(given);
              return;
            }
            // A long paste waits as a chip, as in the composer, where what the message carried can be written again.
            if (!sent) return;
            const text = pasteText(e.clipboardData.getData('text/plain'));
            if (!isLongPaste(text)) return;
            e.preventDefault();
            setPieces((xs) => [...xs, { kind: 'paste', text }]);
          }}
          onKeyDown={(e) => {
            // Enter is a new line here, as editing a long message needs: only Ctrl+Enter sends, so no key drops the
            // conversation after it by accident.
            if (e.key === 'Escape') cancel();
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              submit(true);
            }
          }}
        />
        {problem && (
          <p className="user-edit-problem" role="alert">
            <WarningCircle size={16} /> <span>{problem}</span>
          </p>
        )}
        {changed > 0 && (
          <label className="check user-edit-undo">
            <input type="checkbox" checked={undo} onChange={(e) => setUndo(e.target.checked)} />
            <span>{fill(t('Undo the {n} file changes made since'), changed)}</span>
          </label>
        )}
        <div className="user-edit-bar">
          <label className="icon-btn" data-tip={t('Attach images or files')} aria-label={t('Attach images or files')}>
            <Paperclip size={16} />
            <input type="file" multiple hidden onChange={(e) => e.target.files && (addFiles([...e.target.files]), (e.target.value = ''))} />
          </label>
          <span className="user-edit-gap" />
          <button type="button" className="btn btn-quiet is-small user-edit-cancel" data-keys="Esc" onClick={cancel} disabled={busy}>
            {t('Cancel')}
          </button>
          <button type="button" className="user-edit-branch" aria-label={t('Send in a new branch')} data-tip={note} onClick={() => submit(false)} disabled={busy || !filled}>
            <GitBranch size={13} />
            <span className="user-edit-label">{t('Send in a new branch')}</span>
          </button>
          <button type="button" className="user-edit-send" aria-label={t('Send again')} data-tip={note} data-keys="Ctrl+Enter" onClick={() => submit(true)} disabled={busy || !filled}>
            <ArrowUp size={14} weight="bold" />
            <span className="user-edit-label">{t('Send again')}</span>
          </button>
        </div>
      </div>
    </div>
  );
}

/** What a message carried besides its words and pictures. */
interface Carried {
  pasted: string[];
  attached: string[];
  pointed: { label: string; selector: string }[];
}

const carries = (c: Carried) => c.pasted.length > 0 || c.attached.length > 0 || c.pointed.length > 0;

/**
 * A chip for each long paste, file and element pointed at that a message carried, as its card shows them. A paste
 * opens in place (`shown`), and in full while a search result is in it (`found`).
 */
function Chips({ c, shown, setShown, found }: { c: Carried; shown: number; setShown: (i: number) => void; found?: number }) {
  const t = useT();
  const { pasted, attached, pointed } = c;
  return (
    <>
      <div className="user-files">
        {pasted.map((p, i) => (
          <button key={`t${i}`} type="button" className={`file-chip ${shown === i ? 'is-open' : ''}`} data-find-skip aria-expanded={shown === i} onClick={() => setShown(shown === i ? -1 : i)}>
            <ClipboardText size={12} /> {fill(t('Pasted text {n}'), i + 1)} <span className="paste-lines num">{count(t, lineCount(p), '{n} line', '{n} lines')}</span>
          </button>
        ))}
        {attached.map((f) => (
          <span key={f} className="file-chip mono">
            <FileText size={12} /> {f}
          </span>
        ))}
        {pointed.map((p, i) => (
          <span key={`p${i}`} className="file-chip" data-tip={p.selector}>
            <Crosshair size={12} /> <bdi>{p.label}</bdi>
          </span>
        ))}
      </div>
      {shown >= 0 && shown < pasted.length && (
        <pre className="user-code user-pasted" data-find-paste={shown} tabIndex={0}>
          {found !== shown && pasted[shown].length > 20_000 ? `${pasted[shown].slice(0, 20_000)}\n…` : pasted[shown]}
        </pre>
      )}
    </>
  );
}

/** The chips of a card no search opens, which keeps the paste the user opened itself. */
function OwnChips({ c }: { c: Carried }) {
  const [shown, setShown] = useState(-1);
  return <Chips c={c} shown={shown} setShown={setShown} />;
}

/**
 * A message given as the text sent, its words and then what was attached, shown as the user's own card shows one: a
 * message sent while the agent worked, and the one a turn is still getting ready. A card with nothing attached draws no
 * more than its pictures and words: a session can hold dozens of these.
 */
export function SentCard({ id, raw, images }: { id: string; raw: string; images: Picture[] }) {
  const sent = useMemo(() => ({ text: wordsOf(raw), pasted: pastesOf(raw), attached: filesOf(raw), pointed: pointsOf(raw) }), [raw]);
  return (
    <div className="user-card">
      {images.length > 0 && <UserImages images={images} />}
      {sent.text && userText(id, sent.text)}
      {carries(sent) && <OwnChips c={sent} />}
    </div>
  );
}

/** Messages being sent again from their card, each once at a time. */
const resending = new Set<string>();

/**
 * Send again in one click, the message as it was: the conversation after it goes, as Send again in the editor. The
 * button is held down on the page while the branch is on its way, which keeps a card no heavier to draw for having it
 * (most cards never send again). A picture the server no longer has is said where the message is edited, for it to be
 * removed there.
 */
async function resendAsSent(m: Message, text: string, images: Picture[], gone: ReadonlySet<number>, t: (key: string) => string, button: HTMLButtonElement) {
  const unchanged = asSent(m, text);
  if (resending.has(m.id) || !resendable(unchanged)) return;
  resending.add(m.id);
  button.disabled = true;
  try {
    await actions.fork(m.id, 'before', { undo: false, replace: true, ...resendBody(unchanged) });
  } catch (e) {
    if (pictureRefused(e)) {
      heldEdits.set(m.id, {
        draft: text,
        pieces: attachedPieces(m).pieces ?? [],
        kept: images.map((_, i) => i),
        gone: new Set(images.flatMap((p, i) => (p.src && !gone.has(i) ? [] : [i]))),
        added: [],
        undo: true,
        problem: t('A picture of this message was not found. Remove it and send again.'),
      });
      setUi({ editing: m.id });
    } else toast((e as Error).message, 'error');
  } finally {
    resending.delete(m.id);
    button.disabled = false;
  }
}

export const UserCard = memo(function UserCard({ m }: { m: Message }) {
  const t = useT();
  const { text, attached, images } = userParts(m);
  const pointed = pointedIn(m);
  const pasted = useMemo(() => pastedIn(m), [m]);
  const [shown, setShown] = useState(-1);
  const found = useFind((_, r) => (r?.block === m.id && r.paste !== undefined ? r : null));
  useEffect(() => {
    if (found?.paste !== undefined) setShown(found.paste);
  }, [found]);
  const editing = useStore((s) => s.ui.editing === m.id);
  // A session this window only reads is not sent to from here.
  const readOnly = useStore((s) => !!s.session?.following);
  const [copied, setCopied] = useState(false);
  // Pictures the page could not load: a link to a blob says nothing of whether its file is still there.
  const [gone, setGone] = useState<ReadonlySet<number>>(() => new Set());
  // Send again is drawn once the card is first pointed at or focused on hover screens (30 cards, 4x slower CPU: 23.8 to
  // 28.8 ms when drawn everywhere); on touch screens the latest card's actions are already visible at rest, so keep it ready.
  const [awake, setAwake] = useState(() => typeof window !== 'undefined' && matches('(hover: none)'));
  const wake = awake || readOnly ? undefined : () => setAwake(true);
  const raw = useCallback((card: HTMLDivElement | null) => keepRawText(card, text), [text]);
  if (editing) return <UserEdit m={m} text={text} />;
  const copy = () =>
    navigator.clipboard.writeText([text, ...pasted].filter(Boolean).join('\n\n')).then(
      () => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1400);
      },
      () => toast(t('Could not use the clipboard'), 'error'),
    );
  return (
    <div ref={raw} className="turn-user" data-ctx="message" data-key={m.id} data-kind="user" data-find={m.id} tabIndex={TOUCH ? -1 : undefined} onPointerEnter={wake} onFocus={wake}>
      <div className="user-card">
        {images.length > 0 && <UserImages images={images} gone={gone} onGone={(i) => setGone((g) => new Set(g).add(i))} />}
        {text && userText(m.id, text)}
        {carries({ pasted, attached, pointed }) && <Chips c={{ pasted, attached, pointed }} shown={shown} setShown={setShown} found={found?.paste} />}
      </div>
      <div className="user-actions" data-find-skip>
        <button type="button" className="icon-btn is-small" aria-label={t('Copy message')} data-tip={copied ? t('Copied') : t('Copy message')} onClick={copy}>
          {copied ? <Check size={14} weight="bold" /> : <Copy size={14} />}
        </button>
        {awake && !readOnly && (
          <button type="button" className="icon-btn is-small user-resend" aria-label={t('Send again')} data-tip={t('Send again drops the conversation after this message; a new branch keeps it as it is.')} onClick={(e) => resendAsSent(m, text, images, gone, t, e.currentTarget)}>
            <ArrowsClockwise size={14} />
          </button>
        )}
        {!readOnly && (
          <button type="button" className="icon-btn is-small" aria-label={t('Edit and send again')} data-tip={t('Edit and send again')} onClick={() => setUi({ editing: m.id })}>
            <PencilSimple size={14} />
          </button>
        )}
      </div>
    </div>
  );
});

/**
 * Where the context was compacted: what it held before and after, how many of the latest rounds stayed word for word,
 * and, open, the summary and Favilla's record of the work beside it, as the model reads them.
 */
export const Compaction = memo(function Compaction({ m }: { m: Message }) {
  const t = useT();
  const { sessionId } = useSessionScope();
  const [open, toggleOpen] = useFoldOpen(sessionId, foldKey.compaction(m.id), false);
  const text = m.parts.map((p) => (p.type === 'text' ? p.text : '')).join('');
  const summary = /<summary>([\s\S]*?)<\/summary>/.exec(text)?.[1]?.trim() ?? text;
  const at = text.indexOf('What the work before this point did');
  const rest = at >= 0 ? text.slice(at) : '';
  const end = rest.search(/\n\n(?![ -])/);
  const record = rest ? (end < 0 ? rest : rest.slice(0, end)).trim() : undefined;
  const c = m.compacted;
  return (
    <div className="compaction" data-find={m.id}>
      <div className="rule-label">
        <span>{t('Earlier conversation summarized')}</span>
        {c && (
          <span className="compaction-figures num">
            {`${fmtTokens(c.before)} → ${fmtTokens(c.after)}`}
            {c.rounds > 0 && ` · ${fill(t(c.rounds > 1 ? 'the last {n} rounds kept word for word' : 'the last round kept word for word'), c.rounds)}`}
          </span>
        )}
        <button type="button" className="link" onClick={toggleOpen}>
          {open ? t('Hide summary') : t('Show summary')}
        </button>
      </div>
      {open && (
        <div className="compaction-body">
          <Markdown text={summary} className="plate prose" />
          {record && (
            <div className="compaction-record">
              <div className="compaction-record-head">{t('What Favilla recorded of the work')}</div>
              <pre className="mono">{record.split('\n').slice(1).join('\n')}</pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
});
