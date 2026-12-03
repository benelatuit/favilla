import { useEffect, useLayoutEffect, useSyncExternalStore, type KeyboardEvent, type PointerEvent, type RefObject } from 'react';
import { hasDocs } from '../lib/docs';
import { expectGlide, glide, isDragging, setDragging, settleGlide, watchGlides } from '../lib/glide';
import { useT } from '../lib/i18n';
import { matches, simpleNow, WIDE_PANEL, WIDE_SIDEBAR } from '../lib/layout';
import { dragTo, getApplied, getWidths, keyTo, layoutWidths, onApplied, onWidths, PANEL, resetWidth, setApplied, setWidth, SIDEBAR, widthKey, type Frame, type Pane } from '../lib/panes';
import { getState, setUi, useStore } from '../lib/store';

/** The window as it is now, read when the widths are worked out rather than from the last render. */
function frameNow(): Frame {
  const s = getState();
  const simple = simpleNow();
  return {
    viewport: window.innerWidth,
    dockSidebar: !simple && matches(WIDE_SIDEBAR),
    sidebarOpen: s.ui.sidebar,
    dockPanel: !simple && matches(WIDE_PANEL),
    panelOpen: s.ui.panel && !!s.session,
    docs: hasDocs(s),
    max: s.ui.panelMax,
  };
}

/** The parts that take a column's width, by class: the column, and the title bar's part above it. */
const PARTS: Record<Pane, { column: string; bar: string; variable: string }> = {
  sidebar: { column: 'sidebar', bar: 'titlebar-lead', variable: '--sidebar-w' },
  panel: { column: 'workpanel', bar: 'titlebar-tools', variable: '--panel-w' },
};

/**
 * Only the window, title bar and panel column contain these parts. Searching the whole window used to walk
 * past every element in the conversation to find the panel on each render.
 */
function partOf(app: HTMLElement, name: string): HTMLElement | null {
  for (const child of app.children) {
    if (child.classList.contains(name)) return child as HTMLElement;
    if (child.classList.contains('titlebar') || child.classList.contains('panel-column')) {
      for (const sub of child.children) if (sub.classList.contains(name)) return sub as HTMLElement;
    }
  }
  return null;
}

/**
 * Writes the columns' widths (--sidebar-w and --panel-w) after each of the window's renders, which follow what decides
 * them: a column opened or shut, the panel holding documents or none, maximized, the layout docked or in drawers; and
 * when a width is set or the window resized. They are written on the parts that take them, each only when it changed:
 * a variable on the window restyled every element, the whole conversation each time a file widened the panel. The
 * parts mount and unmount only in the window's renders, so each one is written as it appears. A hook of the window's
 * own rather than a child: a child's layout effect runs before the window's element is in its ref, since refs are set
 * children first. A change that moves the panel's edge then glides there (lib/glide.ts).
 */
export function usePaneWidths(app: RefObject<HTMLDivElement | null>): void {
  // Switching sessions changes the widths only if the new session needs the other kind of panel.
  useStore(hasDocs);
  const apply = () => {
    const el = app.current;
    if (!el) return;
    const l = layoutWidths(getWidths(), frameNow());
    for (const pane of ['sidebar', 'panel'] as const) {
      const { column, bar, variable } = PARTS[pane];
      const px = `${pane === 'sidebar' ? l.sidebar : l.panel}px`;
      for (const name of [column, bar]) {
        const part = partOf(el, name);
        if (part && part.style.getPropertyValue(variable) !== px) part.style.setProperty(variable, px);
      }
    }
    setApplied(l);
    // The class a drag puts on the window is gone when a render writes the window's classes: a drag that opens or
    // shuts the column renders it.
    if (el.classList.contains('is-resizing') !== isDragging()) el.classList.toggle('is-resizing', isDragging());
    glide(el);
  };
  useLayoutEffect(apply);
  useEffect(() => {
    let frame = 0;
    const resized = () => {
      if (!frame)
        frame = requestAnimationFrame(() => {
          frame = 0;
          apply();
        });
    };
    window.addEventListener('resize', resized);
    const stop = onWidths(apply);
    const unwatch = watchGlides(() => app.current);
    return () => {
      window.removeEventListener('resize', resized);
      cancelAnimationFrame(frame);
      stop();
      unwatch();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- apply reads everything when it runs.
  }, [app]);
}

const isOpen = (pane: Pane) => (pane === 'sidebar' ? getState().ui.sidebar : getState().ui.panel);
const setOpen = (pane: Pane, open: boolean) => setUi(pane === 'sidebar' ? { sidebar: open } : { panel: open });

/**
 * The edge between a docked column and the conversation, to drag. While it moves, the column's own width is written
 * once a frame, and the title bar's part above it, so nothing else is restyled and nothing is drawn again by React;
 * the width is kept when the drag ends. Dragged narrow enough the column shuts, and dragged back out it
 * opens again. A double click gives the default width back, gliding there; the arrow keys move it, Home and End to
 * either end, at once.
 */
export function ResizeHandle({ edge }: { edge: Pane }) {
  const t = useT();
  const l = useSyncExternalStore(onApplied, getApplied);
  const min = edge === 'sidebar' ? SIDEBAR.min : PANEL.min;
  const now = edge === 'sidebar' ? l.sidebar : l.panel;
  const most = Math.max(min, edge === 'sidebar' ? l.sidebarMost : l.panelMost);

  const keep = (width: number) => {
    // A width set by hand ends the panel's maximized state.
    if (edge === 'panel' && getState().ui.panelMax) setUi({ panelMax: false });
    setWidth(widthKey(edge, hasDocs(getState())), width);
  };

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const handle = e.currentTarget;
    const app = handle.closest<HTMLElement>('.app');
    const { column, bar, variable } = PARTS[edge];
    const pane = app && partOf(app, column);
    if (!app || !pane) return;
    e.preventDefault();
    // A glide still going is put where it was going: the drag starts from the widths it ends on.
    settleGlide();
    handle.setPointerCapture(e.pointerId);
    const head = partOf(app, bar);
    const start = e.clientX;
    const from = now;
    const room = most;
    let raw = from;
    let moved = false;
    let frame = 0;
    handle.classList.add('is-dragging');
    const draw = () => {
      frame = 0;
      const w = dragTo(edge, raw, room);
      if (w === null) {
        if (isOpen(edge)) setOpen(edge, false);
        return;
      }
      if (!isOpen(edge)) setOpen(edge, true);
      pane.style.width = `${w}px`;
      head?.style.setProperty(variable, `${w}px`);
      handle.setAttribute('aria-valuenow', String(w));
    };
    const move = (ev: globalThis.PointerEvent) => {
      const dx = ev.clientX - start;
      if (!moved && Math.abs(dx) < 2) return;
      if (!moved) {
        // The window is restyled once the edge moves: its class reaches every element, and a double click that gives
        // the width back pressed the edge twice, four times the whole page restyled for nothing.
        setDragging(true);
        app.classList.add('is-resizing');
      }
      moved = true;
      raw = edge === 'sidebar' ? from + dx : from - dx;
      if (!frame) frame = requestAnimationFrame(draw);
    };
    const end = () => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', end);
      handle.removeEventListener('pointercancel', end);
      handle.removeEventListener('lostpointercapture', end);
      cancelAnimationFrame(frame);
      if (moved) {
        const w = dragTo(edge, raw, room);
        if (w === null) {
          if (isOpen(edge)) setOpen(edge, false);
        } else {
          if (!isOpen(edge)) setOpen(edge, true);
          // The width kept is written on the parts before the column's own is let go, in the same task: no frame
          // between.
          keep(w);
        }
      }
      pane.style.width = '';
      // The bar's part takes the width the window has now: the one just set, or the one before when the drag shut the
      // column.
      const applied = getApplied();
      head?.style.setProperty(variable, `${edge === 'sidebar' ? applied.sidebar : applied.panel}px`);
      app.classList.remove('is-resizing');
      handle.classList.remove('is-dragging');
      setDragging(false);
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
    handle.addEventListener('lostpointercapture', end);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const w = keyTo(edge, e.key, e.shiftKey, now, most);
    if (w === undefined) return;
    e.preventDefault();
    keep(w);
  };

  const reset = () => {
    expectGlide();
    if (edge === 'panel' && getState().ui.panelMax) setUi({ panelMax: false });
    resetWidth(edge, hasDocs(getState()));
  };

  return (
    <div
      role="separator"
      className="resize-handle"
      data-edge={edge}
      tabIndex={0}
      aria-orientation="vertical"
      aria-label={t(edge === 'sidebar' ? 'Resize the sidebar' : 'Resize the side panel')}
      aria-controls={edge === 'sidebar' ? 'sidebar' : 'side-panel'}
      aria-valuenow={now}
      aria-valuemin={min}
      aria-valuemax={most}
      onPointerDown={onPointerDown}
      onDoubleClick={reset}
      onKeyDown={onKeyDown}
    />
  );
}
