import { lazy, memo, Suspense, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentType, type ReactNode, type SetStateAction } from 'react';
import { api, blobUrl, type ConnectionState } from '../lib/api';
import { actions, getState, setState, setUi, toast, useStore, settingSaveError } from '../lib/store';
import { count, fill, useT } from '../lib/i18n';
import { desktop } from '../lib/desktop';
import { fmtTokens } from '../lib/format';
import type { Effort, Mode, QueuedImage, QueuedInput, ReturnedImage } from '../lib/types';
import { ArrowUUpLeft, ArrowUp, ClockCountdown, Compass, FileText, Hammer, ImageIcon, Paperclip, PencilSimple, ShieldCheck, ShieldSlash, ShieldWarning, Stop } from './icons';
import { PasteChip, PasteView, PointChip, Thumb } from './Attachments';
import { POINTED, pointedBlock, type Pointed } from '../lib/point';
import { isLongPaste, pasteText, takePasted, withAttached } from '../lib/paste';
import { takeFiles, withPaths } from '../lib/attach';
import { ATTACHED } from '../lib/messages';
import { attachedPart, typedPart } from '@favilla/core/prompt/attached';
import { composerDraft, draftValue, editComposerDraft, submitComposerDraft, subscribeComposerDraft } from '../lib/composer-draft';
import { useComposerFit } from './composerFit';
import { ModelPicker, useModel } from './ModelPicker';
import { EFFORTS, MODE_ORDER, nextMode } from '../lib/modes';
import { undoLastTurn } from '../lib/undo';
import { userWords } from '../lib/messages';
import { Select } from './ui/Select';
import { EffortControl } from './EffortControl';
import { Popover, anchorOf, type Anchor } from './ui/Popover';
import { openViewer } from '../lib/openViewer';
import { useSimple } from '../lib/layout';
import { useSteadyConnection } from './TitleBar';

let ResolvedContextTab: ComponentType | null = null;
let contextTabChunk: Promise<{ default: ComponentType }> | null = null;
const loadContextTab = () =>
  (contextTabChunk ??= import('./WorkPanel').then((m) => {
    ResolvedContextTab = m.ContextTab;
    return { default: m.ContextTab };
  }));
const LazyContextTab = lazy(loadContextTab);

interface SlashCommand {
  name: string;
  hint: string;
  run: (arg: string) => void;
}

type Suggest = { kind: 'file'; items: string[]; sel: number; start: number } | { kind: 'command'; items: SlashCommand[]; sel: number };


/** Narrower than this (the text box, in px), the dock's placeholders take their short form. */
const NARROW_BOX = 540;

/** Saves the reasoning effort: one function for the life of the page, so the control is not drawn again per keystroke. */
const saveEffort = (effort: Effort) => actions.settings({ effort }).catch((err) => toast(String(err), 'error'));

/** How many of a waiting message's pictures its row shows; the rest it counts. */
const QUEUED_THUMBS = 3;

/**
 * Pictures coming back into the box: a stored one keeps its address, and its bytes are fetched when it is sent again.
 * One with neither could not be sent.
 */
const intoBox = (images: ReturnedImage[]) =>
  images.filter((i) => i.data || i.url).map((i) => ({ mediaType: i.mediaType, data: i.data, name: i.name ?? 'image', ...(i.data ? {} : { url: i.url }) }));

/**
 * Where the browser sizes a text box to its text (field-sizing, in Chromium and so in the desktop app), the box grows
 * as it is typed into with no script: the script reads the box's height back after setting it, a layout forced on
 * every key.
 */
const SIZES_ITSELF = typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('field-sizing', 'content');

const NO_EFFORTS: Effort[] = [];

/** A function that keeps one identity and runs the latest render's code: what the bar is handed, so it can skip renders. */
function useLatest<A extends unknown[]>(fn: (...args: A) => unknown): (...args: A) => void {
  const ref = useRef(fn);
  useLayoutEffect(() => {
    ref.current = fn;
  });
  return useCallback((...args: A) => void ref.current(...args), []);
}

/** Fill the composer from elsewhere (starters on the welcome page, "use as draft"). */
export function compose(text: string): void {
  window.dispatchEvent(new CustomEvent('favilla:compose', { detail: text }));
}

/** Files dropped anywhere in the window land here. */
export function attachFiles(files: File[]): void {
  window.dispatchEvent(new CustomEvent('favilla:attach', { detail: files }));
}

function useSlashCommands(): SlashCommand[] {
  const t = useT();
  const hasSession = useStore((s) => !!s.session);
  return useMemo(() => {
    const list: SlashCommand[] = [
      { name: 'new', hint: t('Start a new session'), run: () => actions.newSession() },
      { name: 'plan', hint: t('Switch plan mode on or off'), run: () => actions.settings({ mode: (getState().session?.meta.mode ?? getState().draft.mode) === 'plan' ? 'build' : 'plan' }) },
      ...EFFORTS.map((e) => ({ name: `effort ${e}`, hint: t('Set the reasoning effort'), run: () => actions.settings({ effort: e }) })),
      { name: 'settings', hint: t('Open the settings'), run: () => setUi({ settings: true }) },
    ];
    if (hasSession) {
      list.splice(
        2,
        0,
        { name: 'compact', hint: t('Summarize the conversation to free the context'), run: () => actions.compact().catch((e) => toast(String(e), 'error')) },
        {
          name: 'undo',
          hint: t('Undo the last turn’s file changes'),
          run: () => undoLastTurn(t),
        },
      );
    }
    return list;
  }, [t, hasSession]);
}

/** Each mode with its icon and what it does; the order is MODE_ORDER's, the one Shift+Tab goes round. */
const MODE_VIEW: Record<Mode, { label: string; hint: string; icon: (p: { size: number; weight?: 'regular' | 'fill' }) => ReactNode }> = {
  build: { label: 'Default', hint: 'Reads, changes files and runs commands as it goes', icon: Hammer },
  plan: { label: 'Plan', hint: 'Plans first and changes nothing until you approve', icon: Compass },
};
const MODES = MODE_ORDER.map((value) => ({ value, ...MODE_VIEW[value] }));

/** One menu for the mode: the default (build) and plan. */
function ModeSelect({ mode }: { mode: Mode }) {
  const t = useT();
  const Icon = (MODES.find((m) => m.value === mode) ?? MODES[0]).icon;
  return (
    <Select<Mode>
      value={mode}
      options={MODES.map((m) => ({ value: m.value, label: t(m.label), hint: t(m.hint), icon: <m.icon size={16} /> }))}
      onChange={(m) => actions.settings({ mode: m }).catch((err) => toast(String(err), 'error'))}
      tip={t('Mode')}
      keys="Shift+Tab"
      placement="top-start"
      icon={<Icon size={14} weight={mode === 'build' ? 'regular' : 'fill'} />}
      className={`mode-select ${mode !== 'build' ? 'is-on' : ''}`}
    />
  );
}

/**
 * Whether destructive commands wait for a yes: the same setting as Permissions in Settings > General, for every session, here where
 * it is seen while working. Full access is in the theme's warning ink, so it is noticed without a word.
 */
function GuardSelect() {
  const t = useT();
  const guard = useStore((s) => s.info?.config.guard ?? 'confirm');
  const options: { value: string; label: string; hint: string; icon: ReactNode }[] = [
    { value: 'confirm', label: t('Ask first'), hint: t('Destructive commands wait for a yes, in every session'), icon: <ShieldCheck size={16} /> },
    { value: 'off', label: t('Full access'), hint: t('Every command runs without asking, in every session'), icon: <ShieldWarning size={16} /> },
  ];
  // Set from the command line, refusing stays a choice while it is the one in force.
  if (guard === 'block') options.push({ value: 'block', label: t('Refuse'), hint: t('Destructive commands are refused, in every session'), icon: <ShieldSlash size={16} /> });
  const Icon = guard === 'off' ? ShieldWarning : guard === 'block' ? ShieldSlash : ShieldCheck;
  return (
    <Select
      value={guard}
      options={options}
      onChange={(v) => actions.setConfig({ 'guard.mode': v }).catch(settingSaveError)}
      tip={t('Permissions')}
      placement="top-start"
      icon={<Icon size={14} weight={guard === 'off' ? 'fill' : 'regular'} />}
      className={`guard-select ${guard === 'off' ? 'is-full' : ''} ${guard !== 'confirm' ? 'is-on' : ''}`}
    />
  );
}

/**
 * How full the context window is, as a small ruler: ticks every tenth, the compaction mark, the reading. A press opens
 * what fills it and the session's figures over the composer, where the gauge is; they had opened a side panel that
 * narrowed the conversation to show them.
 */
function ContextGauge() {
  const t = useT();
  const usage = useStore((s) => s.session?.usage);
  const btn = useRef<HTMLButtonElement>(null);
  const [anchor, setAnchor] = useState<Anchor | null>(null);
  if (!usage || !usage.contextWindow) return null;
  const pct = Math.min(1, usage.contextTokens / usage.contextWindow);
  const mark = Math.min(1, usage.compactAt / usage.contextWindow);
  const tip = `${t('Context')} ${fmtTokens(usage.contextTokens)} / ${fmtTokens(usage.contextWindow)} · ${t('compacts at')} ${Math.round(mark * 100)}%`;
  return (
    <>
      <button
        ref={btn}
        type="button"
        className={`gauge ${pct > mark * 0.9 ? 'is-high' : ''} ${anchor ? 'is-open' : ''}`}
        data-tip={anchor ? undefined : tip}
        aria-label={tip}
        aria-expanded={!!anchor}
        onPointerEnter={() => void loadContextTab()}
        onFocus={() => void loadContextTab()}
        onClick={() => setAnchor(anchor ? null : anchorOf(btn.current!))}
      >
        <span className="gauge-track">
          <span className="gauge-fill" style={{ transform: `scaleX(${pct})` }} />
          <span className="gauge-mark" style={{ left: `${mark * 100}%` }} />
        </span>
        <span className="gauge-value num">{Math.round(pct * 100)}%</span>
      </button>
      {anchor && (
        <Popover anchor={anchor} placement="top-start" onClose={() => setAnchor(null)} ignore={btn.current} className="context-pop" label={t('Context')} gap={10}>
          {ResolvedContextTab ? (
            <ResolvedContextTab />
          ) : (
            <Suspense fallback={null}>
              <LazyContextTab />
            </Suspense>
          )}
        </Popover>
      )}
    </>
  );
}

const EMPTY_QUEUED: QueuedInput[] = [];

/** A waiting message's pictures, small in its row; each opens the viewer on all of them, as a sent message's do. */
function QueuedPictures({ pictures }: { pictures: QueuedImage[] }) {
  const t = useT();
  const all = pictures.map((p, i) => ({ src: blobUrl(p.blob), name: p.name ?? fill(t('Image {n}'), i + 1) }));
  const more = all.length > QUEUED_THUMBS ? all.length - QUEUED_THUMBS : 0;
  return (
    <span className="queued-thumbs">
      {all.slice(0, QUEUED_THUMBS).map((img, i) => (
        <button key={pictures[i].id} type="button" className="shot-open" aria-label={img.name} onClick={(e) => openViewer(all, i, e.currentTarget)}>
          <img src={img.src} alt={img.name} />
        </button>
      ))}
      {more > 0 && (
        <span className="queued-more num" data-tip={count(t, all.length, '{n} image', '{n} images')}>
          +{more}
        </span>
      )}
    </span>
  );
}

/**
 * A waiting message with new words: what was attached under the words (pointed elements, pastes, files) stays as it
 * was, since the row edits only the words.
 */
export function queuedEdit(original: string, words: string): string {
  const kept = attachedPart(original);
  const typed = words.trim();
  return kept ? `${typed}${ATTACHED}${kept}` : typed;
}

interface QueuedRowProps {
  q: QueuedInput;
  /** The row's words: what was typed, or what the message carries when it is only attachments. */
  words: string;
  editing: boolean;
  onEdit: (id: string | null) => void;
  onTakeBack: (q: QueuedInput) => void;
}

/**
 * One waiting message: its words and pictures, and what can be done with it before the agent reads it. Steer now has
 * the agent read it at once; Edit changes its words where it stands in the queue; Take back moves it into the box.
 */
export function QueuedRow({ q, words, editing, onEdit, onTakeBack }: QueuedRowProps) {
  const t = useT();
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    if (!editing) return;
    setDraft(typedPart(q.text));
    requestAnimationFrame(() => {
      const el = box.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    });
    // Filled once per edit: words that arrive later from the server do not overwrite what is being written.
  }, [editing]);
  const pictures = q.attachments?.length ? q.attachments.length : q.images;
  // A message with nothing in it cannot wait: words, or something attached, or a picture.
  const empty = !draft.trim() && !attachedPart(q.text) && !pictures;
  const gone = () => toast(t('The agent has already read it.'), 'info');
  const steer = async () => {
    try {
      if (!(await actions.steer(q.id))) gone();
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  const save = async () => {
    if (saving || empty) return;
    const next = queuedEdit(q.text, draft);
    if (next === q.text) return onEdit(null);
    setSaving(true);
    try {
      if (!(await actions.editQueued(q.id, next))) gone();
      onEdit(null);
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setSaving(false);
    }
  };
  const thumbs = q.attachments?.length ? (
    <QueuedPictures pictures={q.attachments} />
  ) : (
    q.images > 0 && (
      <span className="queued-images num" data-tip={count(t, q.images, '{n} image', '{n} images')}>
        <ImageIcon size={14} aria-hidden />
        {q.images}
      </span>
    )
  );
  if (editing) {
    return (
      <li className="queued-item is-editing">
        <PencilSimple size={14} className="queued-icon" aria-hidden />
        <textarea
          ref={box}
          className="queued-edit"
          rows={1}
          value={draft}
          aria-label={t('Edit message')}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              // The composer's Esc stops the agent: here it only closes the edit.
              e.preventDefault();
              e.stopPropagation();
              onEdit(null);
            } else if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void save();
            }
          }}
        />
        {thumbs}
        <span className="queued-edit-actions">
          <button type="button" className="btn btn-quiet is-small" onClick={() => onEdit(null)} disabled={saving}>
            {t('Cancel')}
          </button>
          <button type="button" className="btn btn-primary is-small" onClick={() => void save()} disabled={saving || empty}>
            {t('Save')}
          </button>
        </span>
      </li>
    );
  }
  return (
    <li className="queued-item">
      <ClockCountdown size={14} className="queued-icon" data-tip={t('The agent reads this after its current step')} aria-hidden />
      <span className="queued-text">{words}</span>
      {thumbs}
      <span className="queued-actions">
        <button type="button" className="queued-steer" data-tip={t('Stop the current step so the agent reads this now')} onClick={() => void steer()}>
          {t('Steer now')}
        </button>
        <button type="button" className="icon-btn is-small" data-tip={t('Edit')} aria-label={t('Edit')} onClick={() => onEdit(q.id)}>
          <PencilSimple size={14} />
        </button>
        <button type="button" className="icon-btn is-small" data-tip={t('Take back')} aria-label={t('Take back')} onClick={() => onTakeBack(q)}>
          <ArrowUUpLeft size={14} />
        </button>
      </span>
    </li>
  );
}

/**
 * The head of two or more waiting messages: how many, and Clear all, which takes every one of them back into the box.
 * One line over the rows, ruled off from them; a single message needs no head.
 */
export function QueuedHead({ n, clearing, onClearAll }: { n: number; clearing: boolean; onClearAll: () => void }) {
  const t = useT();
  return (
    <div className="queued-head">
      <span className="queued-count num">{fill(t('{n} queued'), n)}</span>
      <button type="button" className="queued-clear" onClick={onClearAll} disabled={clearing}>
        {t('Clear all')}
      </button>
    </div>
  );
}

/** The waiting message still open for editing, or null once its row has gone (read, taken back, the turn over). */
export function editingStill(id: string | null, queued: readonly QueuedInput[]): string | null {
  return id && queued.some((q) => q.id === id) ? id : null;
}

interface BarProps {
  model: string;
  onPickModel: (ref: string) => void;
  efforts: Effort[];
  effort: Effort;
  mode: Mode;
  simple: boolean;
  busy: boolean;
  /** The model is at work: a turn under way or a compaction, not a turn waiting for the user. */
  working: boolean;
  background: number;
  stoppable: boolean;
  /** Words, pictures, pastes or pointed elements in the box: something to send. */
  filled: boolean;
  connection: ConnectionState;
  /** `interrupt`: stop the step under way so the agent reads the message now. */
  onSend: (opts?: SendOptions) => void;
  onFiles: (files: File[]) => void;
}

export interface SendOptions {
  interrupt?: boolean;
}

/**
 * What a key in the message box sends. Enter sends; while the agent works it queues for the agent's next step, and
 * Ctrl+Enter (Cmd+Enter) stops the step under way and sends now. Shift+Enter is a new line, and a key typed into an
 * input method's composition is the method's.
 */
export function sendKey(e: { key: string; shiftKey: boolean; ctrlKey: boolean; metaKey: boolean; isComposing?: boolean }, busy: boolean): SendOptions | null {
  if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return null;
  return busy && (e.ctrlKey || e.metaKey) ? { interrupt: true } : {};
}

/**
 * The composer's lower edge: what goes with the message, how it runs, and the send. Its own component, kept from
 * re-rendering while the text changes: every key had rendered the model picker, three menus and the gauge again.
 */
export const ComposerBar = memo(function ComposerBar({ model, onPickModel, efforts, effort, mode, simple, busy, working, background, stoppable, filled, connection, onSend, onFiles }: BarProps) {
  const t = useT();
  const bar = useRef<HTMLDivElement>(null);
  useComposerFit(bar);
  // A send with the connection down would fail: it waits, the text stays in the box, and the send's tip gives the
  // reason the title bar shows.
  const offline = connection !== 'open';
  const reason = connection === 'unauthorized' && !desktop ? t('This page lost its access') : t('Reconnecting…');
  // While the agent works, a message in the box has two ways in: on its next step (the filled square, Enter), or now,
  // stopping the step under way (Steer now, Ctrl+Enter). Stop stays beside them, so stopping never costs the draft.
  const steering = busy && filled;
  return (
    <div className="composer-bar" ref={bar}>
      <label className="icon-btn" data-tip={t('Attach images or files')} aria-label={t('Attach images or files')}>
        <Paperclip size={16} />
        <input type="file" multiple hidden onChange={(e) => e.target.files && (onFiles([...e.target.files]), (e.target.value = ''))} />
      </label>
      <ModelPicker value={model} onPick={onPickModel} />
      {efforts.length > 0 && <EffortControl efforts={efforts} value={effort} running={working} label={t('Reasoning effort')} onChange={saveEffort} />}
      {(!simple || mode !== 'build') && <ModeSelect mode={mode} />}
      {!simple && <GuardSelect />}
      <span className="composer-fill" />
      <ContextGauge />
      {stoppable && (!filled || steering) && (
        <button
          type="button"
          className={`send is-stop ${steering ? 'is-paired' : ''}`}
          onClick={() => actions.abort()}
          disabled={offline}
          aria-label={busy ? t('Stop') : t('Stop the sub-agents in the background')}
          data-tip={offline ? reason : busy ? (background ? t('Stop, with every sub-agent') : t('Stop')) : fill(t('Stop the {n} sub-agents in the background'), background)}
          data-keys={offline ? undefined : 'Esc'}
        >
          <Stop size={steering ? 12 : 14} weight="fill" />
        </button>
      )}
      {steering && (
        <button
          type="button"
          className="steer-now-btn"
          onClick={() => onSend({ interrupt: true })}
          disabled={offline}
          aria-label={t('Steer now')}
          data-tip={offline ? reason : t('Interrupt current step and steer now (Ctrl+Enter)')}
        >
          {t('Steer now')}
        </button>
      )}
      {(!stoppable || filled) && (
        <button
          type="button"
          className="send"
          onClick={() => onSend()}
          disabled={offline || !filled}
          aria-label={busy ? t('Queue') : t('Send')}
          data-tip={offline ? reason : busy ? t("Send on the agent's next step (Enter)") : t('Send')}
          data-keys={offline || busy ? undefined : 'Enter'}
        >
          <ArrowUp size={16} weight="bold" />
        </button>
      )}
    </div>
  );
});

export const Composer = memo(function Composer({ variant = 'dock' }: { variant?: 'dock' | 'hero' }) {
  const t = useT();
  const hasSession = useStore((s) => !!s.session);
  // A turn the window only drew as the message went, before the server says it started, leaves the box as it was:
  // what it sends and stops follows what the server says.
  const status = useStore((s) => (s.session?.preparing?.local ? 'idle' : (s.session?.status ?? 'idle')));
  const sessionProvider = useStore((s) => s.session?.meta.provider);
  const sessionModel = useStore((s) => s.session?.meta.model);
  const sessionEffort = useStore((s) => s.session?.meta.effort);
  const sessionMode = useStore((s) => s.session?.meta.mode);
  const sessionEfforts = useStore((s) => s.session?.model.efforts);
  const sessionHeld = useStore((s) => s.session?.held);
  const queued = useStore((s) => s.session?.queued ?? EMPTY_QUEUED);
  const draft = useStore((s) => s.draft);
  const info = useStore((s) => s.info);
  const folder = useStore((s) => s.session?.meta.cwd ?? s.folder);
  const sessionId = useStore((s) => s.activeId);
  const busy = status !== 'idle';
  // The ember burns while the model works, when the conversation shows its Working line; a turn waiting for the user
  // keeps Stop and the queue but has no model at work.
  const working = status === 'running' || status === 'compacting';
  // Between turns, sub-agents can still be at work in the background: Stop and Esc reach them too.
  const background = useStore((s) => s.background.length);
  const stoppable = busy || background > 0;
  // The phone's simple layout keeps the model, the effort and the context gauge. Plan mode shows only while it is on (the
  // bar's menu turns it on); approvals stay as set in Settings.
  const simple = useSimple();
  const slot = composerDraft(sessionId);
  const { text, images, points, pastes } = useSyncExternalStore(subscribeComposerDraft, () => draftValue(slot));
  const setText = (value: SetStateAction<string>) => editComposerDraft(slot, 'text', value);
  const setImages = (value: SetStateAction<typeof images>) => editComposerDraft(slot, 'images', value);
  const setPoints = (value: SetStateAction<typeof points>) => editComposerDraft(slot, 'points', value);
  const setPastes = (value: SetStateAction<typeof pastes>) => editComposerDraft(slot, 'pastes', value);
  // Long pastes wait as chips. `viewing` is the one opened to read.
  const [viewing, setViewing] = useState(-1);
  const [suggest, setSuggest] = useState<Suggest | null>(null);
  const [dragging, setDragging] = useState(false);
  // The waiting message whose words are being changed in its own row.
  const [editingQueueId, setEditingQueueId] = useState<string | null>(null);
  const [clearing, setClearing] = useState(false);
  // An edit belongs to its row and its session: it closes when another session opens, and when the row goes (the agent
  // read it, the turn ended or failed, it was taken back), so no stale edit opens on a row that comes later.
  useEffect(() => {
    setEditingQueueId(null);
  }, [sessionId]);
  useEffect(() => {
    if (editingQueueId && !editingStill(editingQueueId, queued)) setEditingQueueId(null);
  }, [editingQueueId, queued]);
  const ref = useRef<HTMLTextAreaElement>(null);
  // The box is one line high in the dock: in a narrow one (a phone, a window with both side columns docked) the
  // long placeholders wrapped to a second line the box cut in half, so there they have a short form.
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || variant !== 'dock' || typeof ResizeObserver === 'undefined') return;
    const watch = new ResizeObserver(([e]) => setNarrow(e.contentRect.width < NARROW_BOX));
    watch.observe(el);
    return () => watch.disconnect();
  }, [variant]);
  const commands = useSlashCommands();

  const modelRef = hasSession ? `${sessionProvider}/${sessionModel}` : (draft.model ?? info?.config.model ?? '');
  const model = useModel(modelRef);
  // Whether the model the pictures go to can see them: the providers' list says, with the user's own setting for the
  // model in it, and an open session knows its model when the list does not (yet).
  const sessionSees = useStore((s) => s.session?.model.vision);
  const sees = model?.vision ?? sessionSees;
  const efforts = sessionEfforts ?? model?.efforts ?? NO_EFFORTS;
  const connection = useSteadyConnection();
  const effort = efforts.length === 1 ? efforts[0] : sessionEffort ?? draft.effort ?? info?.config.effort ?? model?.defaultEffort ?? 'medium';
  const mode = sessionMode ?? draft.mode ?? 'build';

  useEffect(() => {
    const el = ref.current;
    if (!el || SIZES_ITSELF) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, variant === 'hero' ? 320 : 300)}px`;
  }, [text, variant]);

  useEffect(() => {
    setViewing(-1);
    ref.current?.focus();
  }, [sessionId]);

  // Pre-warm local code-index lookup and upstream connection pool on a brief typing pause (zero model tokens).
  const lastWarmedRef = useRef('');
  useEffect(() => {
    if (connection !== 'open' || busy) return;
    const raw = [text, ...pastes.map(pasteText)].join('\n').trim();
    if (raw.length < 6 || raw.startsWith('/')) return;
    const clipped = raw.slice(0, 2000);
    const key = `${sessionId ?? ''}|${folder ?? ''}|${modelRef}|${clipped}`;
    if (key === lastWarmedRef.current) return;
    const timer = setTimeout(() => {
      lastWarmedRef.current = key;
      void api('/warmup', {
        method: 'POST',
        body: {
          ...(sessionId ? { sessionId } : {}),
          ...(folder ? { cwd: folder } : {}),
          ...(modelRef ? { model: modelRef } : {}),
          text: clipped,
        },
      }).catch(() => {});
    }, 400);
    return () => clearTimeout(timer);
  }, [text, pastes, sessionId, folder, modelRef, connection, busy]);

  // Messages the agent never read (the turn was interrupted or failed) come back into the box.
  const returned = useStore((s) => s.returned);
  useEffect(() => {
    if (!returned) return;
    setState({ returned: null });
    const taken = returned.items.map((i) => takePasted(i.text));
    const back = taken.map((x) => x.text).filter((x) => x.trim()).join('\n\n');
    if (back) setText((tx) => (tx.trim() ? `${back}\n\n${tx}` : back));
    if (taken.some((x) => x.pastes.length)) setPastes((xs) => [...taken.flatMap((x) => x.pastes), ...xs]);
    const imgs = intoBox(returned.items.flatMap((i) => i.images));
    if (imgs.length) setImages((xs) => [...imgs, ...xs]);
    toast(t('The agent did not read your last message; it is back in the box.'), 'info');
    requestAnimationFrame(() => ref.current?.focus());
  }, [returned]);

  /**
   * Take a waiting message back into the box. Its words come back as typed and its pastes as chips; the blocks of what
   * else it carried (pointed elements) stay out of the text, where their markup would be sent as the user's words.
   */
  async function takeBack(q: QueuedInput): Promise<void> {
    try {
      const back = await actions.unqueue(q.id);
      if (!back) {
        toast(t('The agent has already read it.'), 'info');
        return;
      }
      const taken = takePasted(back.text);
      const words = typedPart(taken.text).trim();
      if (words) setText((tx) => (tx.trim() ? `${words}\n\n${tx}` : words));
      if (taken.pastes.length) setPastes((xs) => [...taken.pastes, ...xs]);
      if (back.images.length) setImages((xs) => [...intoBox(back.images), ...xs]);
      requestAnimationFrame(() => ref.current?.focus());
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  }
  /** Every waiting message back into the box (the store keeps the words already there); none when the agent read them all. */
  async function clearAll(): Promise<void> {
    if (clearing) return;
    setClearing(true);
    try {
      const n = await actions.clearAllQueued(sessionId);
      if (!n) toast(t('The agent has already read it.'), 'info');
      setEditingQueueId(null);
      requestAnimationFrame(() => ref.current?.focus());
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setClearing(false);
    }
  }
  /** A waiting message in its row: the words typed; for one that is only attachments, what they are. */
  const queuedWords = (raw: string) => {
    const words = typedPart(raw).trim();
    if (words) return words;
    const n = takePasted(raw).pastes.length;
    return n ? count(t, n, '{n} pasted text', '{n} pasted texts') : t('(images only)');
  };

  // Window events use the draft that is open when they arrive, even after switching sessions.
  const compose = useEffectEvent((text: string) => {
    setText(text);
    requestAnimationFrame(() => {
      const el = ref.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    });
  });
  const attach = useEffectEvent((files: File[]) => addFiles(files));
  const point = useEffectEvent((value: Pointed) => {
    setPoints((xs) => [...xs, value].slice(-4));
    ref.current?.focus();
  });
  useEffect(() => {
    const onCompose = (e: Event) => compose((e as CustomEvent<string>).detail);
    const onAttach = (e: Event) => attach((e as CustomEvent<File[]>).detail);
    const onPointed = (e: Event) => point((e as CustomEvent<Pointed>).detail);
    window.addEventListener('favilla:compose', onCompose);
    window.addEventListener('favilla:attach', onAttach);
    window.addEventListener(POINTED, onPointed);
    return () => {
      window.removeEventListener('favilla:compose', onCompose);
      window.removeEventListener('favilla:attach', onAttach);
      window.removeEventListener(POINTED, onPointed);
    };
  }, []);

  async function updateSuggest(value: string, caret: number): Promise<void> {
    if (/^\/[\w ]*$/.test(value) && caret === value.length) {
      const q = value.slice(1).toLowerCase();
      const items = commands.filter((c) => c.name.startsWith(q) || (q.length > 1 && c.name.includes(q)));
      return setSuggest(items.length ? { kind: 'command', items, sel: 0 } : null);
    }
    let start = caret;
    while (start > 0 && !/\s/.test(value[start - 1])) start--;
    const token = value.slice(start, caret);
    if (!token.startsWith('@')) return setSuggest(null);
    try {
      const items = await api<string[]>(`/files?cwd=${encodeURIComponent(folder)}&q=${encodeURIComponent(token.slice(1))}`);
      setSuggest(items.length ? { kind: 'file', items: items.slice(0, 8), sel: 0, start } : null);
    } catch {
      setSuggest(null);
    }
  }

  function accept(index: number): void {
    if (!suggest || !ref.current) return;
    if (suggest.kind === 'command') {
      const c = suggest.items[index];
      setText('');
      setSuggest(null);
      c.run('');
      return;
    }
    const item = suggest.items[index];
    const caret = ref.current.selectionStart;
    const quoted = /\s/.test(item) ? `"${item}"` : item;
    const next = `${text.slice(0, suggest.start)}@${quoted} ${text.slice(caret)}`;
    setText(next);
    setSuggest(null);
    requestAnimationFrame(() => {
      const pos = suggest.start + quoted.length + 2;
      ref.current?.setSelectionRange(pos, pos);
      ref.current?.focus();
    });
  }

  async function submit(opts?: SendOptions): Promise<void> {
    const body = text.trim();
    if (!body && !images.length && !points.length && !pastes.length) return;
    // With the connection down the message waits in the box: the bar says why.
    if (connection !== 'open') return;
    const slash = /^\/(\w+)(?:\s+(.*))?$/.exec(body);
    const cmd = slash && commands.find((c) => c.name === slash[1] || c.name === `${slash[1]} ${slash[2] ?? ''}`.trim());
    if (cmd) {
      setText('');
      setSuggest(null);
      cmd.run(slash![2] ?? '');
      return;
    }
    // No model set up yet: the provider settings, where one is set up, and the words stay in the box. Sending had
    // shown the command line's "No model configured" in a toast.
    const providers = getState().providers;
    if (providers.length && !providers.some((p) => p.configured && p.models.length)) {
      setUi({ settings: 'providers' });
      return;
    }
    setViewing(-1);
    setSuggest(null);
    try {
      await submitComposerDraft(slot, (sent, restore) => actions.send(
        withAttached(sent.text.trim(), sent.points.map(pointedBlock), sent.pastes), sent.images,
        () => {
          restore();
          toast(t('The agent did not read your last message; it is back in the box.'), 'info');
        },
        // Only while the agent works is there a step to stop.
        opts?.interrupt && busy ? { interrupt: true } : undefined,
      ));
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  }

  async function addFiles(files: File[]): Promise<void> {
    const { pictures, paths } = await takeFiles(files, t);
    if (pictures.length) setImages((xs) => [...xs, ...pictures]);
    if (paths.length) setText((tx) => withPaths(tx, paths));
    ref.current?.focus();
  }

  const dropPaste = (i: number) => {
    setPastes((xs) => xs.filter((_, k) => k !== i));
    setViewing((v) => (v === i ? -1 : v > i ? v - 1 : v));
  };
  /** A paste back into the box as plain text, at the caret, for editing it there. */
  const intoText = (i: number) => {
    const el = ref.current;
    const at = el ? el.selectionStart : text.length;
    const pasted = pastes[i];
    setText((tx) => `${tx.slice(0, at)}${pasted}${tx.slice(at)}`);
    dropPaste(i);
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(at + pasted.length, at + pasted.length);
    });
  };

  const lastUserText = () => {
    const last = [...(getState().session?.messages ?? [])].reverse().find((m) => m.origin === 'user');
    return last ? userWords(last) : '';
  };

  const sel = suggest?.sel ?? 0;
  const filled = !!text.trim() || images.length > 0 || points.length > 0 || pastes.length > 0;
  const onPickModel = useLatest((picked: string) =>
    actions
      .settings({ model: picked })
      // Picked while the agent works: the server keeps it and puts it in once the turn ends or is stopped.
      .then(() => busy && picked !== modelRef && toast(fill(t('{n} takes over once this turn stops.'), picked.slice(picked.indexOf('/') + 1))))
      .catch((err) => toast(String(err), 'error')),
  );
  const onSend = useLatest(submit);
  const onFiles = useLatest(addFiles);
  return (
    <div
      className={`composer is-${variant} ${dragging ? 'is-drop' : ''} ${mode === 'plan' ? 'is-plan' : ''}`}
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node) && setDragging(false)}
      onDrop={(e) => {
        e.preventDefault();
        e.stopPropagation();
        setDragging(false);
        if (e.dataTransfer.files.length) addFiles([...e.dataTransfer.files]);
      }}
    >
      {suggest && (
        <ul className="suggest" role="listbox" aria-label={suggest.kind === 'file' ? t('Files') : t('Commands')}>
          {suggest.kind === 'file'
            ? suggest.items.map((it, i) => (
                <li key={it} role="option" aria-selected={i === sel} className={i === sel ? 'is-sel' : ''} onMouseDown={(e) => (e.preventDefault(), accept(i))}>
                  <FileText size={14} />
                  <span className="mono">{it}</span>
                </li>
              ))
            : suggest.items.map((c, i) => (
                // Each command written as it is typed, slash and all: the same lightning mark on every row said nothing.
                <li key={c.name} role="option" aria-selected={i === sel} className={i === sel ? 'is-sel' : ''} onMouseDown={(e) => (e.preventDefault(), accept(i))}>
                  <span className="mono">/{c.name}</span>
                  <span className="suggest-hint">{c.hint}</span>
                </li>
              ))}
        </ul>
      )}
      {queued.length > 0 && (
        <div className="queued-list">
          {queued.length >= 2 && <QueuedHead n={queued.length} clearing={clearing} onClearAll={() => void clearAll()} />}
          <ol className="queued" aria-label={t('Waiting for the agent')}>
            {queued.map((q) => (
              <QueuedRow key={q.id} q={q} words={queuedWords(q.text)} editing={editingQueueId === q.id} onEdit={setEditingQueueId} onTakeBack={takeBack} />
            ))}
          </ol>
        </div>
      )}
      {(images.length > 0 || pastes.length > 0 || points.length > 0) && (
        // What goes with the message, in one row of one height: pictures, long pastes, elements pointed at.
        <div className="attachments">
          {images.map((img, i) => (
            <Thumb key={`image${i}`} src={img.data ? `data:${img.mediaType};base64,${img.data}` : (img.url ?? '')} name={img.name} onRemove={() => setImages((xs) => xs.filter((_, k) => k !== i))} />
          ))}
          {pastes.map((p, i) => (
            <PasteChip key={`paste${i}`} n={i + 1} text={p} open={viewing === i} onToggle={() => setViewing(viewing === i ? -1 : i)} onRemove={() => dropPaste(i)} />
          ))}
          {points.map((p, i) => (
            <PointChip key={`point${i}`} name={p.text ? p.text.slice(0, 32) : p.tag} meta={p.text ? p.tag : undefined} selector={p.selector} onRemove={() => setPoints((xs) => xs.filter((_, k) => k !== i))} />
          ))}
        </div>
      )}
      {images.length > 0 && sees === false && <p className="thumbs-note">{t('This model cannot see images, so it gets only their names.')}</p>}
      {viewing >= 0 && viewing < pastes.length && <PasteView text={pastes[viewing]} onIntoText={() => intoText(viewing)} />}
      <textarea
        ref={ref}
        rows={variant === 'hero' ? 3 : 1}
        value={text}
        aria-label={t('Message')}
        placeholder={
          busy
            ? t(narrow ? 'Add to what the agent is doing' : 'Add to what the agent is doing; it reads this at its next step')
            : mode === 'plan'
              ? t(narrow ? 'What should change?' : 'What should change? Nothing is touched until you approve the plan.')
              : variant === 'hero'
                ? t('Describe a change, ask about the code, or paste an error')
                : // The keys say themselves where they are typed: a line of hints under the box had said them on every screen.
                  t(narrow ? 'Message Favilla' : 'Message Favilla, @ to add a file, / for commands')
        }
        onChange={(e) => {
          setText(e.target.value);
          updateSuggest(e.target.value, e.target.selectionStart);
        }}
        onPaste={(e) => {
          const files = [...e.clipboardData.files];
          if (files.some((f) => f.type.startsWith('image/'))) {
            e.preventDefault();
            addFiles(files);
            return;
          }
          const pasted = pasteText(e.clipboardData.getData('text/plain'));
          if (isLongPaste(pasted)) {
            e.preventDefault();
            setPastes((xs) => [...xs, pasted]);
          }
        }}
        onKeyDown={(e) => {
          if (suggest) {
            const n = suggest.items.length;
            if (e.key === 'ArrowDown') return e.preventDefault(), setSuggest({ ...suggest, sel: (sel + 1) % n } as Suggest);
            if (e.key === 'ArrowUp') return e.preventDefault(), setSuggest({ ...suggest, sel: (sel - 1 + n) % n } as Suggest);
            if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) return e.preventDefault(), accept(sel);
            if (e.key === 'Escape') return e.preventDefault(), setSuggest(null);
          }
          if (e.key === 'Tab' && e.shiftKey) {
            e.preventDefault();
            // Build and plan, as the mode menu lists them.
            actions.settings({ mode: nextMode(mode) }).catch((err) => toast(String(err), 'error'));
            return;
          }
          if (e.key === 'ArrowUp' && !text && !e.shiftKey) {
            const last = lastUserText();
            if (last) {
              e.preventDefault();
              setText(last);
            }
            return;
          }
          const how = sendKey({ key: e.key, shiftKey: e.shiftKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey, isComposing: e.nativeEvent.isComposing }, busy);
          if (how) {
            e.preventDefault();
            submit(how);
          }
          if (e.key === 'Escape' && stoppable && connection === 'open') {
            e.preventDefault();
            actions.abort();
          }
        }}
      />
      <ComposerBar
        model={sessionHeld ?? modelRef}
        onPickModel={onPickModel}
        efforts={efforts}
        effort={effort}
        mode={mode}
        simple={simple}
        busy={busy}
        working={working}
        background={background}
        stoppable={stoppable}
        filled={filled}
        connection={connection}
        onSend={onSend}
        onFiles={onFiles}
      />
    </div>
  );
});
