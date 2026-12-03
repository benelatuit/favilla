import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { blobUrl } from '../../lib/api';
import { useFind } from '../../lib/find';
import { computeRevealPath, revealFoldPath, syncFoldAliases } from '../../lib/fold-state';
import { useFollow } from '../../lib/follow';
import { handsOn, holdHands, whenRest } from '../../lib/hands';
import { fill, useT } from '../../lib/i18n';
import type { Picture } from '../../lib/messages';
import { motion } from '../../lib/motion';
import { actions, preparingOf, toast, useStore, type Failure, type State } from '../../lib/store';
import { openProviderSettings } from '../../lib/providers';
import { cachedTimeline, keysOf, type Item } from '../../lib/timeline';
import type { Draft, Message, RunningTool, ToolResultPart } from '../../lib/types';
import { startsTurn } from '../../lib/turns';
import { wakeWords, type Wake } from '../../lib/wake';
import { SWITCH_MIN_ITEMS, SWITCH_TAIL, TAIL, drawn as drawnPart, earlier as earlierPart, later as laterPart, toShow, type Win } from '../../lib/window';
import { ArrowsClockwise, Stop } from '../icons';
import { Pen, type PenMode } from '../Pen';
import { useElapsed } from '../TitleBar';
import { SessionScopeProvider } from '../tools/SessionScope';
import { Keys } from '../ui/Keys';
import { LatestButton } from '../ui/LatestButton';
import { useCodeCopy, useMarkdownImages } from './MarkdownView';
import { SentCard } from './UserCard';
import { renderTimelineItem } from './WorkFold';

const NO_PICTURES: Picture[] = [];

/**
 * The user's message while the turn gets it ready: there at once, as it will stand. Its pictures load from the copies
 * the server keeps, as a waiting message's do, so every window shows them, a phone and a reloaded page too.
 */
function Preparing() {
  const prep = useStore((s) => preparingOf(s.session));
  const attachments = prep?.attachments;
  // A message the window drew itself as it was sent shows its pictures from their own bytes until the server keeps them.
  const images = useMemo(() => attachments?.map((a): Picture => ({ src: a.preview ?? blobUrl(a.blob), name: a.name })) ?? NO_PICTURES, [attachments]);
  if (!prep) return null;
  return (
    <div className="turn-user is-preparing">
      <SentCard id="preparing" raw={prep.text} images={images} />
    </div>
  );
}

function failureAdvice(f: Failure): { say: string; settings: boolean } | null {
  switch (f.kind) {
    case 'auth':
      return /no api key/i.test(f.text)
        ? { say: 'This provider has no API key yet. Add one in the provider settings.', settings: true }
        : { say: 'The provider turned down the API key. Check it in the provider settings.', settings: true };
    case 'model_not_found':
      return { say: 'The provider does not have this model, or cannot reach it just now. Check the model name, or pick another model below.', settings: true };
    case 'network':
      return { say: 'Could not reach the provider. Check its address, that a model server on this computer is running, and the HTTPS proxy.', settings: true };
    case 'overloaded':
    case 'server':
    case 'stream_stalled':
      return { say: 'The provider is busy or failing just now. Try again in a while, or pick another model below.', settings: false };
    case 'rate_limit':
      return { say: 'The provider is limiting requests. Wait a moment and try again.', settings: false };
    // The settings say which key ran out and take a new one.
    case 'quota':
      return { say: 'This account has used up its quota with the provider. Check its usage or billing there.', settings: true };
    default:
      return null;
  }
}

/**
 * A turn that ended on an error, said at the end of the conversation until the next turn starts, or a quiet line
 * when it was stopped. Every failure can be tried again: after a request the provider refused, the model or effort
 * below may have been changed.
 */
export function Failed() {
  const t = useT();
  const failed = useStore((s) => s.failed);
  const idle = useStore((s) => (s.session?.status ?? 'idle') === 'idle');
  // The provider of the model the turn ran on: its settings open at it, where its state and its key are.
  const provider = useStore((s) => s.session?.model.provider);
  if (!failed || !idle) return null;
  if (failed.kind === 'aborted') {
    return (
      <div className="turn-stopped" role="status">
        <Stop size={13} /> {t('Stopped by you')}
      </div>
    );
  }
  const advice = failureAdvice(failed);
  // The engine's own sentences (a stalled stream, a gateway that timed out) are keys the page translates; a provider's
  // words are not, and t gives them back as they came.
  const detail = t(failed.text.replace(/\s*\(no answer after \d+ tries:[^)]*\)\s*$/, ''));
  return (
    <div className="notice is-error turn-failed" role="status">
      {advice ? (
        <>
          <p className="turn-failed-say">{t(advice.say)}</p>
          <p className="turn-failed-detail mono">{detail}</p>
        </>
      ) : (
        <p className="turn-failed-say">{fill(t('This turn did not finish: {n}'), t(failed.text))}</p>
      )}
      <div className="turn-failed-actions">
        <button type="button" className="btn is-small" onClick={() => actions.retry().catch((e) => toast((e as Error).message, 'error'))}>
          <ArrowsClockwise size={14} /> {t('Try again')}
        </button>
        {advice?.settings && (
          <button type="button" className="btn is-small btn-quiet" onClick={() => openProviderSettings(provider)}>
            {t('Open provider settings')}
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * What the turn is doing now, for its pen: a word only when it changes, so a streamed delta draws nothing here. A tool
 * at work is not the pen's to show: the step's own icon moves then, and the pen rests (lib/stir.ts).
 */
function penMode(s: State): PenMode {
  if (s.session?.status === 'compacting') return 'fold';
  const detail = s.session?.statusDetail;
  if (detail === 'retrying') return 'wait';
  if (detail === 'thinking') return 'think';
  // The part being written now: the newest one of the newest message.
  let last: Draft | undefined;
  for (const d of s.drafts.values()) last = d;
  let at = -1;
  let kind: string | undefined;
  if (last) for (const [i, p] of last.parts) if (i > at) [at, kind] = [i, p.kind];
  return kind === 'reasoning' ? 'think' : 'write';
}

/**
 * The working line. A turn the session started because background work came back says so here too, where the eye
 * waits for the turn at the bottom: "Background shell job_1 returned · carrying on", not a bare "Working".
 */
function Working({ wake }: { wake?: Wake }) {
  const t = useT();
  const status = useStore((s) => s.session?.status ?? 'idle');
  const detail = useStore((s) => s.session?.statusDetail);
  const mode = useStore(penMode);
  const elapsed = useElapsed();
  if (status === 'idle' || status === 'waiting') return null;
  const label =
    status === 'compacting'
      ? t('Compacting context')
      : detail === 'checking'
        ? t('Checking the answer covers every request')
        : detail === 'shadow-tests'
          ? t('Running the shadow tests another model wrote from the request')
          : detail === 'auditing'
            ? t('Measuring the page at desktop and phone width')
            : detail === 'retrying'
              ? t('Retrying')
              : detail === 'thinking'
                ? t('Thinking; this model does not show its thoughts')
                : wake && status === 'running'
                  ? wakeWords(wake, t).going
                  : t('Working');
  return (
    <div className="working" aria-live="polite">
      <Pen mode={mode} width={24} claim="turn" />
      <span>{label}</span>
      {elapsed && <span className="num muted">{elapsed}</span>}
      <span className="working-hint">
        <Keys combo="Esc" /> {t('to stop')}
      </span>
    </div>
  );
}

/** The item that started the last turn, when it is a wake: what came back in the background and set the agent going. */
function wakeAtWork(items: readonly Item[]): Extract<Item, { kind: 'wake' }> | undefined {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (startsTurn(it.kind)) return it.kind === 'wake' ? it : undefined;
  }
  return undefined;
}

/** The lines above and below a shortened conversation draw more of it on their own when reached. */
function MoreHistory({ count, onMore, later = false }: { count: number; onMore: () => void; later?: boolean }) {
  const t = useT();
  const ref = useRef<HTMLButtonElement>(null);
  const rootMargin = later ? '0px 0px 200px 0px' : '200px 0px 0px 0px';
  const remaining = later ? count : undefined;
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const seen = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && onMore(), { rootMargin });
    seen.observe(el);
    return () => seen.disconnect();
  }, [onMore, rootMargin, remaining]);
  return (
    <button type="button" ref={ref} className={later ? 'link earlier later' : 'link earlier'} onClick={onMore}>
      {fill(later ? t('Show later ({n} more)') : t('Show earlier ({n} more)'), count)}
    </button>
  );
}

/** Kept in lib/timeline.ts, so a session's timeline can be built before it is opened (warmRender in the store). */
export { cachedTimeline };

export interface TimelineProps {
  messages: Message[];
  results: Map<string, ToolResultPart>;
  drafts: Map<string, Draft>;
  running: Map<string, RunningTool>;
  footer?: ReactNode;
  /** Another session's work shown inside a sheet (a sub-agent's): whether it is still working, and no working line of this one's. */
  embedded?: { live: boolean };
  /** The session these messages belong to, when it is not the open one (a sub-agent's): what its steps load comes from it. */
  sessionId?: string;
}

export const Timeline = memo(function Timeline({ messages, results, drafts, running, footer, embedded, sessionId }: TimelineProps) {
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);
  const runwayRef = useRef<HTMLDivElement>(null);
  const sessionBusy = useStore((s) => (s.session?.status ?? 'idle') !== 'idle');
  const busy = embedded ? embedded.live : sessionBusy;
  const openSession = useStore((s) => s.session?.meta.id);
  const replaces = useStore((s) => s.session?.meta.replaces);
  const carried = useStore((s) => s.session?.carried);
  const owner = sessionId ?? openSession;
  const expanded = !!embedded;
  useCodeCopy(ref, t('Copied'));
  useMarkdownImages(ref, t('Picture not found'));

  // `soon`: a session was just opened or switched to, or cut back in place, and its first frame draws only the end of
  // it (SWITCH_TAIL).
  const [shown, setShown] = useState(() => ({ owner, followKey: owner, win: TAIL, soon: !embedded && !!owner }));
  if (shown.owner !== owner) {
    // The same conversation drawn on: one that replaced it, or a branch just made from it that holds its messages.
    const same = !embedded && shown.owner && (replaces?.includes(shown.owner) || carried === shown.owner);
    setShown(same ? { ...shown, owner } : { owner, followKey: owner, win: TAIL, soon: !embedded && !!owner });
  }
  const { win, followKey } = shown;
  // A stand-in drawn while the view loads has nothing to draw yet: the first frame is the one its view comes in.
  const viewLoading = useStore((s) => !embedded && !!s.session?.sessionLoading);
  // Another session's conversation fades in where the last one stood, rather than taking its place in one frame.
  // Opacity alone, on the compositor: the switch costs no layout, and the scroll it opens at is set underneath.
  const fadedFor = useRef(followKey);
  useLayoutEffect(() => {
    if (embedded || fadedFor.current === followKey) return;
    fadedFor.current = followKey;
    const m = motion();
    if (!m.still) ref.current?.animate([{ opacity: 0 }, { opacity: 1 }], { duration: m.fast, easing: m.ease });
  }, [followKey, embedded]);
  const setWin = useCallback((update: Win | ((before: Win) => Win)) => {
    setShown((before) => {
      const win = typeof update === 'function' ? update(before.win) : update;
      return win === before.win ? before : { ...before, win };
    });
  }, []);
  const atEnd = win.to === null;
  const { away, follow } = useFollow(() => ref.current?.parentElement, {
    enabled: !embedded && atEnd,
    key: followKey,
    live: busy,
    content: () => ref.current,
    spacer: () => runwayRef.current,
  });

  const built = useMemo(
    () => cachedTimeline({ messages, results, running, drafts, live: busy, embedded: expanded, sessionId: owner }, embedded ? undefined : carried),
    [messages, results, running, drafts, busy, expanded, owner, embedded, carried],
  );
  const { items } = built;
  // A conversation cut back in place (a question sent again, a branch made from an earlier turn) brings older turns
  // into the end it draws: those are drawn like a switch too, the end first and the rest in the next frame.
  const drawnFor = useRef({ owner, length: items.length });
  if (drawnFor.current.owner === owner && items.length < drawnFor.current.length && !embedded && win === TAIL && !shown.soon) {
    setShown({ ...shown, soon: true });
  }
  drawnFor.current = { owner, length: items.length };
  // Only the end as it is first drawn after a switch; a window moved anywhere else (find, more, the outline) is
  // drawn as it is asked.
  const switching = shown.soon && win === TAIL && items.length > SWITCH_MIN_ITEMS;
  const { start, end } = drawnPart(items, switching ? SWITCH_TAIL : win);
  useEffect(() => {
    if (!shown.soon || viewLoading) return;
    const done = () => setShown((before) => (before.soon ? { ...before, soon: false } : before));
    if (!switching) {
      done();
      return;
    }
    // The rest of the end in the next frame, under the follow that keeps the view at the bottom.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const frame = requestAnimationFrame(() => {
      timer = setTimeout(done, 0);
    });
    return () => {
      cancelAnimationFrame(frame);
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [shown.soon, switching, viewLoading]);
  const visible = useMemo(() => items.slice(start, end), [items, start, end]);
  useLayoutEffect(() => {
    // A fold can be toggled only once its window is drawn. Register older aliases on scroll or find.
    syncFoldAliases(owner, visible);
  }, [built, owner, visible]);
  // The turn that has just ended in this view gathers its steps into the line above its answer. Only that once: the
  // same fold drawn again (the view scrolled back to it, the session opened later) is drawn as a line.
  const ending = useRef({ busy, owner, key: '', at: 0 });
  if (ending.current.busy !== busy || ending.current.owner !== owner) {
    let key = '';
    if (!busy && ending.current.busy && ending.current.owner === owner && !embedded) {
      for (let i = items.length - 1; i >= 0 && !startsTurn(items[i].kind); i--) {
        if (items[i].kind === 'work') {
          key = items[i].key;
          break;
        }
      }
    }
    ending.current = { busy, owner, key, at: key ? performance.now() : 0 };
  }
  const gather = ending.current.key && performance.now() - ending.current.at < 1000 ? ending.current.key : undefined;
  // The wake that started the turn at work now, when one did: its line says the agent is going on from it.
  const liveWake = useMemo(() => (busy && !embedded ? wakeAtWork(items) : undefined), [items, busy, embedded]);
  const lastItem = items[items.length - 1];
  const lastProcess = lastItem?.kind === 'process' ? lastItem : undefined;
  const itemsNow = useRef(items);
  itemsNow.current = items;

  // The box keeps track of a finger on it even while the view does not follow, its drawn part away from the end.
  useEffect(() => {
    const box = ref.current?.parentElement;
    if (!box || embedded) return;
    return holdHands(box);
  }, [embedded]);
  const keyNow = useRef(followKey);
  keyNow.current = followKey;
  const kept = useRef<{ el: Element; top: number } | null>(null);
  const moreAtRest = useRef(false);
  const more = useCallback(() => {
    const box = ref.current?.parentElement;
    // Under a finger, or while what it threw coasts, what came before waits for the box to rest: drawn then, its
    // place is written back under the finger, and on a phone that stops the coast dead.
    if (box && handsOn(box)) {
      if (moreAtRest.current) return;
      moreAtRest.current = true;
      const asked = keyNow.current;
      whenRest(box, () => {
        moreAtRest.current = false;
        if (keyNow.current === asked) more();
      });
      return;
    }
    const first = ref.current?.querySelector(':scope > :not(.earlier):not(.jump-anchor):not(.follow-runway)');
    if (first) kept.current = { el: first, top: first.getBoundingClientRect().top };
    setWin((w) => earlierPart(itemsNow.current, w));
  }, [setWin]);
  useLayoutEffect(() => {
    const k = kept.current;
    kept.current = null;
    const box = ref.current?.parentElement;
    if (!k || !box || !k.el.isConnected) return;
    // The browser's scroll anchoring has mostly kept it in place already: written only where it has not.
    const moved = k.el.getBoundingClientRect().top - k.top;
    if (Math.abs(moved) > 0.5) box.scrollTop += moved;
  }, [start]);
  const fewer = useCallback(() => setWin((w) => laterPart(itemsNow.current, w)), [setWin]);

  const reveal = useFind((_, r) => (embedded ? null : r));
  useLayoutEffect(() => {
    if (!reveal) return;
    const i = items.findIndex((it) => keysOf(it).includes(reveal.block));
    if (i >= 0) setWin((w) => toShow(items, w, i));
    const path = computeRevealPath(items, reveal.block, { openStep: reveal.open });
    if (path.length) revealFoldPath(owner, path);
    // Each request once, on the items of its moment.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reveal?.nonce]);

  return (
    <SessionScopeProvider sessionId={owner} results={results}>
      <div className="timeline" ref={ref}>
        {/* Not in a switch's first frame: in view over a short end, it would draw a window more at once. */}
        {start > 0 && !switching && <MoreHistory count={start} onMore={more} />}
        {visible.map((item) => renderTimelineItem(item, expanded, busy, lastProcess, t, gather, liveWake?.key))}
        {end < items.length && <MoreHistory count={items.length - end} onMore={fewer} later />}
        {!embedded && atEnd && <Preparing />}
        {!embedded && atEnd && <Working wake={liveWake?.wake} />}
        {!embedded && atEnd && <Failed />}
        {footer}
        {/* Below everything, the working line included: the room steps give up as they fold is never a hole between
            the last step and the line that says the turn is still going. */}
        {!embedded && atEnd && <div ref={runwayRef} className="follow-runway" aria-hidden />}
        {/* Always there, with the button only when it is wanted: the newest entries are counted from the end of the
            timeline (styles/timeline/turns.css), so a child that comes or goes there restyles every entry. It came and went on
            each fold toggle away from the end. */}
        {!embedded && (
          <div className="jump-anchor">
            {(away || !atEnd) && (
              <LatestButton
                onClick={() => {
                  setWin(TAIL);
                  follow(!atEnd);
                }}
              />
            )}
          </div>
        )}
      </div>
    </SessionScopeProvider>
  );
});
