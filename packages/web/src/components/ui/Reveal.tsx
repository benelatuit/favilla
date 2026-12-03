import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { motion } from '../../lib/motion';

/** How long a fold takes to open or close, in ms; styles/timeline/rail.css says the same (.reveal). */
export const REVEAL_MS = 220;

/** Taller than this share of the window, a fold opens and closes at once: the motion would be off screen anyway. */
const TALL = 1.2;

const tall = (el: HTMLElement) => (el.firstElementChild?.scrollHeight ?? 0) > window.innerHeight * TALL;

/**
 * What a fold opens to: its room opens and closes as grid rows from 0fr to 1fr with a little fade, rather than
 * standing there or gone in one frame. Drawn open at first (history the user had opened, a find that opened it) it is
 * simply there. Closed it keeps nothing: what it holds goes once the room has closed, so a long conversation of
 * folded turns keeps no hidden rows. Under reduced motion, and for what is taller than the window, it opens and closes
 * at once. `children` may be a function, called only while there is something to draw.
 */
export function Reveal({ open, children, className = '' }: { open: boolean; children: ReactNode | (() => ReactNode); className?: string }) {
  const [mounted, setMounted] = useState(open);
  const [expanded, setExpanded] = useState(open);
  // Open and done opening: what it holds may stand out of it again (a focus ring, a menu).
  const [settled, setSettled] = useState(open);
  if (open && !mounted) setMounted(true);
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = box.current;
    const at = !el || motion().still || tall(el);
    if (open) {
      if (expanded) return;
      // The closed room is laid out once before it opens, so the change to open is a transition and not a jump.
      if (!at) void el!.offsetHeight;
      setExpanded(true);
      if (at) return void setSettled(true);
      const done = window.setTimeout(() => setSettled(true), REVEAL_MS + 20);
      return () => window.clearTimeout(done);
    }
    if (!mounted) return;
    setExpanded(false);
    setSettled(false);
    if (at) return void setMounted(false);
    const done = window.setTimeout(() => setMounted(false), REVEAL_MS + 40);
    return () => window.clearTimeout(done);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- each change of `open`, from the state it found.
  }, [open]);
  if (!mounted) return null;
  return (
    <div ref={box} className={`reveal ${expanded ? 'is-open' : ''} ${settled ? 'is-settled' : ''} ${className}`} inert={!open} aria-hidden={open ? undefined : true}>
      <div className="reveal-clip">{typeof children === 'function' ? children() : children}</div>
    </div>
  );
}
