import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { dismissToast, getState, setUi, useStore } from '../../lib/store';
import { cleanPath, isAbsolutePath } from '../../lib/paths';
import { useT } from '../../lib/i18n';
import { CheckCircle, Info as InfoIcon, Warning, WarningOctagon, X } from '../icons';
import { Keys } from './Keys';
import { MenuList } from './Menu';
import { anchorOf, place, Popover, type Anchor } from './Popover';
import { useReturnFocus } from '../../lib/focus';

/**
 * Bound raw tooltip text before mounting into the DOM so an unbounded path, script, or error string
 * never turns into a full-screen tooltip or leaves hidden overflow lines below a CSS line clamp.
 */
export function clampTooltip(text: string, lines = false): string {
  if (lines) {
    // Three lines at most: past three, two rows and how many more.
    const rows = text.split(/\r?\n/).filter((row) => row.trim());
    const kept = (rows.length > TIP_LINES ? rows.slice(0, TIP_LINES - 1) : rows).map((row) => (row.length > 64 ? `${row.slice(0, 63).trimEnd()}…` : row));
    if (rows.length > TIP_LINES) kept.push(`+${rows.length - TIP_LINES + 1}`);
    return kept.join('\n');
  }
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= TIP_CHARS) return clean;
  const slice = clean.slice(0, TIP_CHARS - 1);
  const cut = Math.max(slice.lastIndexOf(' '), slice.lastIndexOf('/'), slice.lastIndexOf('\\'));
  return `${(cut > TIP_CHARS * 0.6 ? slice.slice(0, cut) : slice).trimEnd()}…`;
}

/** A tip is a few words: three lines of its width at most, and about what fits in them. */
const TIP_LINES = 3;
const TIP_CHARS = 140;
/** A pointer rests this long before the first tip; while tips are being read, the next comes sooner. */
export const TIP_DELAY_MS = 500;
export const TIP_WARM_MS = 220;
const TIP_WARM_WINDOW_MS = 600;

/** What draws a tip: its own words, words for when it is cut short, or a path to clean when it shows. */
const TIP_SOURCES = '[data-tip],[data-tip-cut],[data-tip-path]';

/** Whether an element or one of its first descendants is cut short by its box (an ellipsis, a hidden overflow). */
export function isCut(el: Element): boolean {
  const boxes = [el, ...Array.from(el.querySelectorAll('*')).slice(0, 8)];
  return boxes.some((b) => b.clientWidth > 0 && b.scrollWidth > b.clientWidth + 1);
}

/**
 * The words of an element's tip, or null for none. `data-tip` always shows; `data-tip-cut` only when the element is
 * cut short, so a line that shows its words whole has no tip repeating them; `data-tip-path` is a path, cleaned for
 * the open session's folder, shown only when that says more than the element does.
 */
export function tipText(el: Element): string | null {
  const own = el.getAttribute('data-tip');
  if (own) return own;
  const s = getState();
  const clean = (p: string) => cleanPath(p, s.session?.meta.cwd ?? s.folder, s.info?.home ?? '');
  const cut = el.getAttribute('data-tip-cut');
  // A whole path is cleaned for the open session's folder; words, and a path already cleaned, show as they are.
  if (cut && isCut(el)) return isAbsolutePath(cut) ? clean(cut) : cut;
  const path = el.getAttribute('data-tip-path');
  if (!path) return null;
  const cleaned = clean(path);
  const shown = (el.textContent ?? '').replace(/\s+/g, '').replace(/:\d+(?:[–-]\d+)?$/, '');
  return cleaned && cleaned.replace(/\s+/g, '') !== shown ? cleaned : null;
}

/**
 * Tooltips for every element with data-tip (and optional data-keys for a shortcut). One layer serves the
 * whole app, so no element needs the browser's own title tooltip.
 */
export function TooltipLayer() {
  const [tip, setTip] = useState<{ text: string; keys?: string; lines?: boolean; anchor: Anchor } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let current: Element | null = null;
    let warm = 0;
    const hide = () => {
      clearTimeout(timer);
      if (current) warm = Date.now();
      current = null;
      setTip(null);
    };
    const show = (el: Element) => {
      const raw = el.isConnected ? tipText(el) : null;
      if (!raw) return;
      const lines = el.hasAttribute('data-tip-lines');
      const text = clampTooltip(raw, lines);
      if (!text) return;
      setTip({ text, keys: el.getAttribute('data-keys') ?? undefined, lines, anchor: anchorOf(el) });
    };
    const arm = (el: Element | null) => {
      if (el === current) return;
      clearTimeout(timer);
      setTip(null);
      current = el;
      if (el) timer = setTimeout(() => show(el), Date.now() - warm < TIP_WARM_WINDOW_MS ? TIP_WARM_MS : TIP_DELAY_MS);
    };
    const over = (e: PointerEvent) => {
      if (e.pointerType === 'touch') return;
      arm((e.target as Element).closest?.(TIP_SOURCES) ?? null);
    };
    const focus = (e: FocusEvent) => {
      const el = e.target as Element;
      if (el.matches?.(':focus-visible')) arm(el.closest(TIP_SOURCES));
    };
    document.addEventListener('pointerover', over);
    document.addEventListener('focusin', focus);
    document.addEventListener('focusout', hide);
    document.addEventListener('pointerdown', hide, true);
    document.addEventListener('keydown', hide, true);
    window.addEventListener('scroll', hide, true);
    // A turned wheel hides the tip before the scroll it starts: nothing hangs over moving text.
    window.addEventListener('wheel', hide, { capture: true, passive: true });
    window.addEventListener('blur', hide);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('wheel', hide, true);
      document.removeEventListener('pointerover', over);
      document.removeEventListener('focusin', focus);
      document.removeEventListener('focusout', hide);
      document.removeEventListener('pointerdown', hide, true);
      document.removeEventListener('keydown', hide, true);
      window.removeEventListener('scroll', hide, true);
      window.removeEventListener('blur', hide);
    };
  }, []);

  useLayoutEffect(() => {
    if (!tip || !box.current) return setPos(null);
    const size = { width: box.current.offsetWidth, height: box.current.offsetHeight };
    const centered = { ...tip.anchor, x: tip.anchor.x + tip.anchor.w / 2 - size.width / 2, w: size.width };
    setPos(place(centered, size, 'top-start', 6));
  }, [tip]);

  if (!tip) return null;
  return createPortal(
    <div ref={box} className={`tooltip ${tip.lines ? 'is-lines' : ''}`} role="tooltip" style={pos ?? { left: -9999, top: 0, visibility: 'hidden' }}>
      <span>{tip.text}</span>
      {tip.keys && <Keys combo={tip.keys} />}
    </div>,
    document.body,
  );
}

/** The right-click menu, opened by the app's context-menu handler. */
export function ContextMenuLayer() {
  const menu = useStore((s) => s.ui.menu);
  if (!menu) return null;
  return (
    <Popover anchor={{ x: menu.x, y: menu.y, w: 0, h: 0 }} placement="point" onClose={() => setUi({ menu: null })} className="context-menu">
      <MenuList entries={menu.entries} onDone={() => setUi({ menu: null })} />
    </Popover>
  );
}

/** Confirmation dialog: Enter confirms, Escape cancels; the destructive choice is never the default focus. */
export function DialogLayer() {
  const dialog = useStore((s) => s.ui.dialog);
  useReturnFocus(!!dialog);
  const cancel = useRef<HTMLButtonElement>(null);
  const ok = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!dialog) return;
    (dialog.danger ? cancel : ok).current?.focus();
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') e.preventDefault(), e.stopPropagation(), dialog.resolve(false);
    };
    document.addEventListener('keydown', key, true);
    return () => document.removeEventListener('keydown', key, true);
  }, [dialog]);
  if (!dialog) return null;
  return createPortal(
    <div className="scrim is-dialog" onPointerDown={(e) => e.target === e.currentTarget && dialog.resolve(false)}>
      <section className="dialog" role="alertdialog" aria-modal="true" aria-label={dialog.title}>
        <h2>{dialog.title}</h2>
        {dialog.body && <p>{dialog.body}</p>}
        <div className="dialog-actions">
          <button ref={cancel} type="button" className="btn" onClick={() => dialog.resolve(false)}>
            {dialog.cancel}
          </button>
          <button ref={ok} type="button" className={`btn ${dialog.danger ? 'btn-danger' : 'btn-primary'}`} onClick={() => dialog.resolve(true)}>
            {dialog.confirm}
          </button>
        </div>
      </section>
    </div>,
    document.body,
  );
}

const TOAST_ICONS = { info: InfoIcon, warn: Warning, error: WarningOctagon } as const;

export function ToastLayer() {
  const t = useT();
  const toasts = useStore((s) => s.toasts);
  return createPortal(
    <div className="toasts" aria-live="polite">
      {toasts.map((x) => {
        const Icon = x.level === 'info' && /^(Saved|Done|Copied|已)/.test(x.text) ? CheckCircle : TOAST_ICONS[x.level];
        return (
          <div key={x.id} className={`toast is-${x.level}`} role={x.level === 'error' ? 'alert' : 'status'}>
            <Icon size={16} weight={x.level === 'info' ? 'regular' : 'fill'} className="toast-icon" />
            <span className="toast-text">{x.text}{x.load && <> <button type="button" className="link" onClick={() => { dismissToast(x.id); x.load?.(); }}>{t('Load file values')}</button></>}</span>
            <button type="button" className="icon-btn is-small" aria-label={t('Close')} onClick={() => dismissToast(x.id)}>
              <X size={14} />
            </button>
          </div>
        );
      })}
    </div>,
    document.body,
  );
}
