import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

export interface Anchor {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type Placement = 'bottom-start' | 'bottom-end' | 'top-start' | 'point';

export function anchorOf(el: Element): Anchor {
  const r = el.getBoundingClientRect();
  return { x: r.left, y: r.top, w: r.width, h: r.height };
}

/** Where a floating box of the given size goes: beside the anchor, flipped when it would not fit, kept in the window. */
export function place(anchor: Anchor, size: { width: number; height: number }, placement: Placement, gap = 6): { left: number; top: number } {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const m = 8;
  let left: number;
  let top: number;
  if (placement === 'point') {
    left = anchor.x + size.width > vw - m ? anchor.x - size.width : anchor.x;
    top = anchor.y + size.height > vh - m ? anchor.y - size.height : anchor.y;
  } else {
    const below = anchor.y + anchor.h + gap;
    const above = anchor.y - gap - size.height;
    const availAbove = anchor.y - gap - m;
    const availBelow = vh - below - m;
    const fitsBelow = below + size.height <= vh - m;
    const fitsAbove = above >= m;
    const useTop =
      placement === 'top-start'
        ? fitsAbove || availAbove >= availBelow
        : !fitsBelow && (fitsAbove || availAbove > availBelow);
    top = useTop ? above : below;
    left = placement === 'bottom-end' ? anchor.x + anchor.w - size.width : anchor.x;
  }
  return {
    left: Math.round(Math.min(Math.max(m, left), Math.max(m, vw - size.width - m))),
    top: Math.round(Math.min(Math.max(m, top), Math.max(m, vh - size.height - m))),
  };
}

interface PopoverProps {
  anchor: Anchor;
  placement?: Placement;
  onClose: () => void;
  children: ReactNode;
  className?: string;
  /** Presses on this element (usually the trigger) do not count as outside. */
  ignore?: Element | null;
  label?: string;
  /** At least this wide. */
  minWidth?: number;
  /** Exactly this wide: a field's list is as wide as the field, its edges under the field's. */
  width?: number;
  /** Space between the anchor and the plate. */
  gap?: number;
}

/** A floating plate next to an anchor. Closes on a press outside, Escape, resize and window blur. */
export function Popover({ anchor, placement = 'bottom-start', onClose, children, className, ignore, label, minWidth, width, gap }: PopoverProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top?: number; bottom?: number; maxHeight?: number } | null>(null);
  // Which side of the anchor it opened on, so it comes in from there: a list above the composer rises, one under a
  // button drops.
  const [side, setSide] = useState<'top' | 'bottom' | 'point'>('bottom');
  const close = useRef(onClose);
  close.current = onClose;
  // What had the keys before the plate took them: Escape gives them back, so the focus never drops to the page.
  const opener = useRef<Element | null>(null);
  useLayoutEffect(() => {
    opener.current = document.activeElement;
  }, []);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const g = gap ?? 6;
    const m = 8;
    // The trigger where it was when the plate opened: a plate follows it as it moves (the composer grows under it),
    // keeping the place its caller chose beside it, which need not be the trigger's own box (a strip centred over it).
    const start = placement !== 'point' && ignore?.isConnected ? anchorOf(ignore) : null;
    const follow = (): Anchor => {
      if (!start || !ignore?.isConnected) return anchor;
      const now = anchorOf(ignore);
      return { x: anchor.x + now.x - start.x, y: anchor.y + now.y - start.y, w: anchor.w, h: anchor.h };
    };
    const update = () => {
      const node = ref.current;
      if (!node) return;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const liveAnchor = follow();
      const width = node.offsetWidth;
      const height = node.offsetHeight;
      if (placement === 'point') {
        const at = place(liveAnchor, { width, height }, placement, g);
        const maxH = Math.max(120, Math.floor(vh - at.top - m));
        setPos((prev) => (prev && prev.left === at.left && prev.top === at.top && prev.maxHeight === maxH ? prev : { left: at.left, top: at.top, maxHeight: maxH }));
        setSide('point');
        return;
      }
      const below = liveAnchor.y + liveAnchor.h + g;
      const availAbove = liveAnchor.y - g - m;
      const availBelow = vh - below - m;
      const fitsBelow = below + height <= vh - m;
      const fitsAbove = liveAnchor.y - g - height >= m;
      const useTop =
        placement === 'top-start'
          ? fitsAbove || availAbove >= availBelow
          : !fitsBelow && (fitsAbove || availAbove > availBelow);
      const rawLeft = placement === 'bottom-end' ? liveAnchor.x + liveAnchor.w - width : liveAnchor.x;
      const left = Math.round(Math.min(Math.max(m, rawLeft), Math.max(m, vw - width - m)));
      if (useTop && availAbove >= 120) {
        const bottom = Math.round(Math.max(m, vh - liveAnchor.y + g));
        const maxH = Math.floor(availAbove);
        setPos((prev) => (prev && prev.left === left && prev.bottom === bottom && prev.top === undefined && prev.maxHeight === maxH ? prev : { left, bottom, maxHeight: maxH }));
        setSide('top');
      } else {
        const top = Math.round(Math.min(Math.max(m, useTop ? liveAnchor.y - g - height : below), Math.max(m, vh - Math.min(height, Math.max(120, availBelow)) - m)));
        const maxH = Math.max(120, Math.floor(vh - top - m));
        setPos((prev) => (prev && prev.left === left && prev.top === top && prev.bottom === undefined && prev.maxHeight === maxH ? prev : { left, top, maxHeight: maxH }));
        setSide(useTop ? 'top' : 'bottom');
      }
    };
    update();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(update) : null;
    ro?.observe(el);
    if (ignore?.isConnected) ro?.observe(ignore);
    return () => ro?.disconnect();
  }, [anchor.x, anchor.y, anchor.w, anchor.h, placement, gap, ignore]);

  useEffect(() => {
    const down = (e: PointerEvent) => {
      const target = e.target as Node;
      if (ref.current?.contains(target) || ignore?.contains(target)) return;
      close.current();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      const held = !!ref.current?.contains(document.activeElement);
      close.current();
      const back = (ignore ?? opener.current) as HTMLElement | null;
      if (held && back) requestAnimationFrame(() => back.isConnected && back.focus());
    };
    const leave = () => close.current();
    document.addEventListener('pointerdown', down, true);
    document.addEventListener('keydown', key, true);
    window.addEventListener('blur', leave);
    window.addEventListener('resize', leave);
    return () => {
      document.removeEventListener('pointerdown', down, true);
      document.removeEventListener('keydown', key, true);
      window.removeEventListener('blur', leave);
      window.removeEventListener('resize', leave);
    };
  }, [ignore]);

  return createPortal(
    <div
      ref={ref}
      className={`popover ${className ?? ''}`}
      data-side={pos ? side : undefined}
      aria-label={label}
      style={{
        ...(pos
          ? {
              left: pos.left,
              ...(pos.top !== undefined ? { top: pos.top } : {}),
              ...(pos.bottom !== undefined ? { bottom: pos.bottom } : {}),
              // The room the window leaves, as a variable: .popover caps itself at it, and a plate with a cap of its own
              // (the model list) takes the smaller. An inline max-height would beat every class's own cap.
              ...(pos.maxHeight !== undefined ? { '--pop-max-h': `${pos.maxHeight}px` } : {}),
            }
          : { left: -9999, top: 0, visibility: 'hidden' }),
        ...(minWidth ? { minWidth } : {}),
        ...(width ? { width } : {}),
      } as CSSProperties}
    >
      {children}
    </div>,
    document.body,
  );
}
