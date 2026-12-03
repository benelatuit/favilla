import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { flushSync } from 'react-dom';
import { Ember, effortKind, FIELD_H, fitIndex, FLAME_H, FLAME_W, PITCH, SHEET, STOP, STRIP_PITCH } from '../lib/ember';
import type { Effort } from '../lib/types';
import { Popover, type Anchor } from './ui/Popover';

/** One level's width in the opened strip. */
const STOP_PX = STOP * STRIP_PITCH;
/** The strip's border and padding before its field (composer.css, .effort-strip). */
const STRIP_INSET = 7;
/** A press on the control that moves this far sideways opens the strip and drags along it. */
const DRAG_START = 4;
/** Keys and the wheel change the level at once; the choice is saved once they stop for this long. */
const SAVE_AFTER = 300;
/** Dragged from the control, the strip stays this long after the flame is let go, while it settles. */
const LINGER = 350;

const reduce = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null;
const reduced = () => !!reduce?.matches;

interface Props {
  /** The model's levels, lowest first. */
  efforts: Effort[];
  /** The saved level; one the model does not offer shows as the closest it does. */
  value: Effort;
  /**
   * The model is at work, a turn under way or the context being compacted, as the conversation's Working line shows:
   * the ember burns, at every level, and only then.
   */
  running: boolean;
  label: string;
  /** Saves a level; the control shows it until the returned promise settles. */
  onChange: (effort: Effort) => unknown;
}

/**
 * The reasoning effort in the composer: the ember (lib/ember.ts) and the level's name. Pressed, it opens a strip of the
 * model's levels laid along a bed of charcoal, and the flame is dragged along it; pressed and dragged sideways, it opens
 * and drags in one go. Let go, the flame springs onto the nearest level and that level is saved. Keys and the wheel step
 * it. A model with off and one level is a switch; a model with one level only shows it.
 */
export const EffortControl = memo(function EffortControl({ efforts, value, running, label, onChange }: Props) {
  const kind = effortKind(efforts);
  const ladder = efforts.join(' ');
  const [pending, setPending] = useState<Effort | null>(null);
  const shown = pending && efforts.includes(pending) ? pending : efforts[fitIndex(efforts, value)];
  const index = Math.max(0, efforts.indexOf(shown));
  const [strip, setStrip] = useState<{ anchor: Anchor; instant: boolean } | null>(null);
  const ember = useMemo(() => new Ember({ reduced }), []);

  const el = useRef<HTMLSpanElement>(null);
  const pic = useRef<HTMLCanvasElement>(null);
  const track = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLCanvasElement>(null);
  const stops = useRef<HTMLDivElement>(null);
  const press = useRef<{ id: number; x: number } | null>(null);
  const drag = useRef<{ id: number; offset: number; left: number; from: 'control' | 'strip' } | null>(null);
  const swallowClick = useRef(false);
  const linger = useRef(0);
  const shownLadder = useRef(ladder);
  /** The level waiting to be saved, its timer, the count of saves sent, and the level of the save in flight. */
  const save = useRef<{ level: Effort | null; timer: number; seq: number; sent: Effort | null }>({ level: null, timer: 0, seq: 0, sent: null });
  const latest = useRef({ efforts, value, onChange });
  latest.current = { efforts, value, onChange };

  // The strip's level under the flame, by an attribute that changes only its colour, so nothing reflows while the flame
  // is dragged. The control's own name changes once the level is chosen.
  const mark = (i: number) => {
    const row = stops.current;
    if (row) for (let j = 0; j < row.children.length; j++) row.children[j].toggleAttribute('data-on', j === i);
  };

  useLayoutEffect(() => {
    ember.ladder(latest.current.efforts, index);
    // Another model's levels: the strip that was open lays out the old ones.
    if (shownLadder.current !== ladder) setStrip(null);
    shownLadder.current = ladder;
    // Only a new set of levels starts the ember over; a change of level is followed below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ember, ladder]);

  useLayoutEffect(() => {
    ember.picture(pic.current);
    return () => ember.picture(null);
  }, [ember]);

  useLayoutEffect(() => {
    // A level changed from elsewhere (the palette, another window, a new session) is shown at once; one chosen here is
    // already where the flame is going.
    if (Math.round(ember.goal) !== index && !drag.current) ember.jump(index);
    mark(ember.index);
  });

  useEffect(() => {
    ember.onCross = mark;
    return () => {
      ember.destroy();
      clearTimeout(linger.current);
    };
  }, [ember]);

  useEffect(() => ember.run(running), [ember, running]);

  // Save the level now, or once the keys or the wheel stop.
  const flush = () => {
    const s = save.current;
    clearTimeout(s.timer);
    s.timer = 0;
    const level = s.level;
    s.level = null;
    if (!level) return;
    // Back on the level the session has, or will have once the save in flight lands: nothing to send. A switch flicked
    // twice before the first save lands is back on the saved level but not on the one being sent, so it is sent.
    if (level === (s.sent ?? latest.current.value)) {
      if (!s.sent) setPending(null);
      return;
    }
    const seq = ++s.seq;
    s.sent = level;
    Promise.resolve()
      .then(() => latest.current.onChange(level))
      .catch(() => {})
      .finally(() => {
        if (save.current.seq !== seq) return;
        save.current.sent = null;
        setPending(null);
      });
  };
  const choose = (i: number, now: boolean) => {
    const level = latest.current.efforts[i];
    if (!level) return;
    setPending(level);
    const s = save.current;
    s.level = level;
    clearTimeout(s.timer);
    if (now) flush();
    else s.timer = window.setTimeout(flush, SAVE_AFTER);
  };
  useEffect(() => () => flush(), []); // eslint-disable-line react-hooks/exhaustive-deps

  const go = (i: number, now: boolean) => {
    const to = Math.min(efforts.length - 1, Math.max(0, i));
    ember.go(to);
    choose(to, now);
  };
  const step = (d: number) => go(Math.round(ember.goal) + d, false);

  // The strip opens centred over the control. Near an end of the row it sits in, it stops as far in from the composer's
  // edge as the row's own controls stand, and the popover keeps it inside the window. Its width is known before it is
  // drawn (its levels and STRIP_INSET), so it is placed once.
  const open = (instant: boolean) => {
    const c = el.current;
    if (!c) return;
    const box = c.getBoundingClientRect();
    const width = efforts.length * STOP_PX + 2 * STRIP_INSET;
    let x = box.left + box.width / 2 - width / 2;
    const row = c.parentElement;
    if (row) {
      const r = row.getBoundingClientRect();
      const s = getComputedStyle(row);
      const from = r.left + parseFloat(s.borderLeftWidth) + parseFloat(s.paddingLeft);
      const to = r.right - parseFloat(s.borderRightWidth) - parseFloat(s.paddingRight);
      if (to - from >= width) x = Math.min(Math.max(x, from), to - width);
    }
    clearTimeout(linger.current);
    setStrip({ anchor: { x, y: box.top, w: 0, h: box.height }, instant });
  };
  const close = () => {
    clearTimeout(linger.current);
    setStrip(null);
    flush();
  };

  useLayoutEffect(() => {
    if (!strip) return;
    ember.stripCanvas(field.current);
    mark(ember.index);
    return () => ember.stripCanvas(null);
  }, [ember, !!strip]); // eslint-disable-line react-hooks/exhaustive-deps

  // Where the field starts on the screen, read once when a drag starts and from the plate's own place, not from where
  // its opening animation has it, so nothing is laid out while the flame moves.
  const fieldLeft = () => {
    const c = field.current;
    const plate = c?.offsetParent as HTMLElement | null;
    return c && plate ? plate.offsetLeft + plate.clientLeft + c.offsetLeft : 0;
  };
  const startDrag = (id: number, x: number, from: 'control' | 'strip') => {
    const left = fieldLeft();
    const flameX = left + (ember.pos.x + 0.5) * STOP_PX;
    // Taken by the flame, or dragged from the control, it moves on from where it is; pressed elsewhere on the strip it
    // goes to the pointer.
    const offset = from === 'control' || Math.abs(x - flameX) <= STOP_PX / 2 ? flameX - x : 0;
    drag.current = { id, offset, left, from };
    track.current?.setAttribute('data-drag', '');
  };
  const moveDrag = (x: number) => {
    const d = drag.current;
    if (d) ember.follow((x + d.offset - d.left) / STOP_PX - 0.5);
  };
  const endDrag = () => {
    const d = drag.current;
    if (!d) return;
    drag.current = null;
    track.current?.removeAttribute('data-drag');
    choose(ember.release(), true);
    if (d.from === 'control') linger.current = window.setTimeout(() => setStrip(null), reduced() ? 0 : LINGER);
  };

  const toggle = () => go(index === 0 ? 1 : 0, true);

  const onPointerDown = (e: PointerEvent) => {
    swallowClick.current = false;
    if (e.button === 0 && kind === 'slider') press.current = { id: e.pointerId, x: e.clientX };
  };
  const onPointerMove = (e: PointerEvent) => {
    const p = press.current;
    if (!p || e.pointerId !== p.id) return;
    if (!drag.current) {
      if (Math.abs(e.clientX - p.x) < DRAG_START) return;
      // Pressed and moved sideways: the strip opens at once, with no opening animation under the moving pointer.
      if (!strip) flushSync(() => open(true));
      el.current?.setPointerCapture(e.pointerId);
      startDrag(e.pointerId, p.x, 'control');
    }
    if (drag.current?.from === 'control') moveDrag(e.clientX);
  };
  const onPointerUp = (e: PointerEvent) => {
    const p = press.current;
    if (!p || e.pointerId !== p.id) return;
    press.current = null;
    if (drag.current?.from !== 'control') return;
    endDrag();
    swallowClick.current = true;
  };
  const onClick = () => {
    if (swallowClick.current) swallowClick.current = false;
    else if (kind === 'toggle') toggle();
    else if (strip) close();
    else open(false);
  };
  const onKeyDown = (e: KeyboardEvent) => {
    const n = efforts.length;
    const k = e.key;
    if (k === 'ArrowRight' || k === 'ArrowUp' || k === 'PageUp') step(1);
    else if (k === 'ArrowLeft' || k === 'ArrowDown' || k === 'PageDown') step(-1);
    else if (k === 'Home') go(0, false);
    else if (k === 'End') go(n - 1, false);
    else if (/^[1-9]$/.test(k) && Number(k) <= n) go(Number(k) - 1, false);
    else if (k === 'Enter' || k === ' ') {
      if (kind === 'toggle') toggle();
      else if (strip) close();
      else open(false);
    } else {
      if (k === 'Tab' && strip) close();
      return;
    }
    e.preventDefault();
    e.stopPropagation();
  };

  const onStripDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    clearTimeout(linger.current);
    startDrag(e.pointerId, e.clientX, 'strip');
    moveDrag(e.clientX);
  };
  const onStripMove = (e: PointerEvent) => {
    if (drag.current?.from === 'strip' && e.pointerId === drag.current.id) moveDrag(e.clientX);
  };
  const onStripUp = (e: PointerEvent) => {
    if (drag.current?.from === 'strip' && e.pointerId === drag.current.id) endDrag();
  };

  // A mouse notch moves one level; a trackpad's small steps add up to one level per 50 px; a sideways swipe moves the
  // flame the way the fingers go. Never more than one level per event.
  const wheel = useRef({ acc: 0, last: 0, on: (_: WheelEvent) => {} });
  wheel.current.on = (e: WheelEvent) => {
    e.preventDefault();
    const w = wheel.current;
    if (e.timeStamp - w.last > 400) w.acc = 0;
    w.last = e.timeStamp;
    const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? -e.deltaX : e.deltaY;
    w.acc += e.deltaMode === 1 ? delta * 33 : e.deltaMode === 2 ? delta * 300 : delta;
    if (Math.abs(w.acc) < 50) return;
    const up = w.acc < 0;
    w.acc = 0;
    if (kind === 'toggle') go(up ? 1 : 0, false);
    else step(up ? 1 : -1);
  };
  useEffect(() => {
    if (kind === 'fixed') return;
    const targets = [el.current, strip ? track.current : null].filter((x): x is HTMLElement => !!x);
    const listen = (e: WheelEvent) => wheel.current.on(e);
    for (const t of targets) t.addEventListener('wheel', listen, { passive: false });
    return () => {
      for (const t of targets) t.removeEventListener('wheel', listen);
    };
  }, [kind, !!strip]); // eslint-disable-line react-hooks/exhaustive-deps

  const live = kind !== 'fixed';
  return (
    <>
      <span
        ref={el}
        className={`effort is-${kind}${strip ? ' is-open' : ''}`}
        role={kind === 'fixed' ? 'img' : kind === 'toggle' ? 'switch' : 'slider'}
        tabIndex={live ? 0 : undefined}
        aria-label={kind === 'fixed' ? `${label}: ${shown}` : label}
        aria-checked={kind === 'toggle' ? shown !== 'off' : undefined}
        aria-valuemin={kind === 'slider' ? 0 : undefined}
        aria-valuemax={kind === 'slider' ? efforts.length - 1 : undefined}
        aria-valuenow={kind === 'slider' ? index : undefined}
        aria-valuetext={kind === 'slider' ? shown : undefined}
        data-tip={strip ? undefined : label}
        onPointerDown={live ? onPointerDown : undefined}
        onPointerMove={live ? onPointerMove : undefined}
        onPointerUp={live ? onPointerUp : undefined}
        onPointerCancel={live ? onPointerUp : undefined}
        onClick={live ? onClick : undefined}
        onKeyDown={live ? onKeyDown : undefined}
        onBlur={live ? flush : undefined}
      >
        {/* One frame of the picture's sheet shows at a time. Sized here, so the first layout has the picture's size and
            not a bare canvas's 300 by 150. */}
        <span className="effort-frame" style={{ width: FLAME_W * PITCH, height: FLAME_H * PITCH }} aria-hidden="true">
          <canvas ref={pic} className="effort-pic" style={{ width: FLAME_W * PITCH, height: FLAME_H * PITCH * SHEET }} />
        </span>
        <span className="effort-name" aria-hidden="true">
          {shown}
        </span>
      </span>
      {strip && (
        <Popover anchor={strip.anchor} placement="top-start" onClose={close} ignore={el.current} className={`effort-strip${strip.instant ? ' is-instant' : ''}`}>
          {/* A press on the strip leaves the keys with the control. */}
          <div
            ref={track}
            className="effort-track"
            aria-hidden="true"
            onPointerDown={onStripDown}
            onPointerMove={onStripMove}
            onPointerUp={onStripUp}
            onPointerCancel={onStripUp}
            onMouseDown={(e) => e.preventDefault()}
          >
            <canvas ref={field} className="effort-field" style={{ width: efforts.length * STOP_PX, height: FIELD_H * STRIP_PITCH }} />
            <div ref={stops} className="effort-stops">
              {efforts.map((e) => (
                <span key={e} className="effort-stop">
                  {e}
                </span>
              ))}
            </div>
          </div>
        </Popover>
      )}
    </>
  );
});
