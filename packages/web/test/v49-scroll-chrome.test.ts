import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installScrollChrome } from '../src/lib/scroll-chrome';
import { readStyles } from './styles';

/** Just the parts of an element the controller reads, with a box and scroll sizes set by the test. */
class Box {
  dataset: Record<string, string> = {};
  parentElement: Box | null = null;
  scrollHeight = 100;
  clientHeight = 100;
  scrollWidth = 100;
  clientWidth = 100;
  constructor(
    readonly tagName: string,
    readonly rect: { left: number; top: number; right: number; bottom: number },
  ) {}
  getBoundingClientRect() {
    return { ...this.rect, width: this.rect.right - this.rect.left, height: this.rect.bottom - this.rect.top, x: this.rect.left, y: this.rect.top };
  }
  closest() {
    return null;
  }
  in(parent: Box): this {
    this.parentElement = parent;
    return this;
  }
}

type Listener = (e: unknown) => void;

/** An event target that hands each listener the object it is given, so a test sets the event's target itself. */
class Hub {
  listeners = new Map<string, Set<Listener>>();
  addEventListener(type: string, fn: Listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }
  removeEventListener(type: string, fn: Listener) {
    this.listeners.get(type)?.delete(fn);
  }
  fire(type: string, e: Record<string, unknown> = {}) {
    for (const fn of this.listeners.get(type) ?? []) fn(e);
  }
  count(): number {
    return [...this.listeners.values()].reduce((n, s) => n + s.size, 0);
  }
}

class FakeDoc extends Hub {
  scrollingElement: Box | null = null;
}

class FakeWin extends Hub {
  requestAnimationFrame(fn: () => void) {
    return setTimeout(fn, 16) as unknown as number;
  }
  cancelAnimationFrame(id: number) {
    clearTimeout(id);
  }
  getComputedStyle() {
    return { overflowX: 'auto', overflowY: 'auto' };
  }
}

let doc: FakeDoc;
let win: FakeWin;
let stop: () => void;
// The conversation sheet, and a code block in it that scrolls on its own.
let scroll: Box;
let pre: Box;
let inner: Box;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('HTMLElement', Box);
  doc = new FakeDoc();
  win = new FakeWin();
  scroll = new Box('DIV', { left: 0, top: 0, right: 800, bottom: 600 });
  scroll.scrollHeight = 4000;
  scroll.clientHeight = 600;
  pre = new Box('PRE', { left: 100, top: 200, right: 500, bottom: 400 }).in(scroll);
  pre.scrollHeight = 900;
  pre.clientHeight = 200;
  inner = new Box('CODE', { left: 100, top: 200, right: 500, bottom: 1100 }).in(pre);
  stop = installScrollChrome(doc as unknown as Document, win as unknown as Window);
});

afterEach(() => {
  stop();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const move = (target: Box, x: number, y: number) => {
  doc.fire('pointermove', { pointerType: 'mouse', target, clientX: x, clientY: y });
  vi.advanceTimersByTime(16);
};

describe('installScrollChrome', () => {
  it('lights a pane that scrolls, not one that cannot, and lets it go once the pane is still', () => {
    const still = new Box('DIV', { left: 0, top: 0, right: 100, bottom: 100 });
    doc.fire('scroll', { target: still });
    expect(still.dataset.scrolling).toBeUndefined();

    doc.fire('scroll', { target: scroll });
    expect(scroll.dataset.scrolling).toBe('');
    vi.advanceTimersByTime(500);
    doc.fire('scroll', { target: scroll });
    vi.advanceTimersByTime(500);
    // Each scroll pushes the idle time back.
    expect(scroll.dataset.scrolling).toBe('');
    vi.advanceTimersByTime(300);
    expect(scroll.dataset.scrolling).toBeUndefined();
  });

  it('takes the document scrolling as its scrolling element', () => {
    doc.scrollingElement = scroll;
    doc.fire('scroll', { target: doc });
    expect(scroll.dataset.scrolling).toBe('');
  });

  it('leaves a field of a few lines alone, so typing never flashes a bar', () => {
    const field = new Box('TEXTAREA', { left: 0, top: 0, right: 300, bottom: 60 });
    field.clientHeight = 60;
    field.scrollHeight = 62;
    doc.fire('scroll', { target: field });
    expect(field.dataset.scrolling).toBeUndefined();
    field.scrollHeight = 200;
    doc.fire('scroll', { target: field });
    expect(field.dataset.scrolling).toBe('');
  });

  it('marks no pane near while the pointer is in the middle of them', () => {
    move(inner, 300, 300);
    expect(scroll.dataset.sbNear).toBeUndefined();
    expect(pre.dataset.sbNear).toBeUndefined();
    move(scroll, 400, 500);
    expect(scroll.dataset.sbNear).toBeUndefined();
  });

  it('marks only the innermost pane whose rail is under the pointer', () => {
    move(inner, 495, 300);
    expect(pre.dataset.sbNear).toBe('');
    expect(scroll.dataset.sbNear).toBeUndefined();

    // To the sheet's own rail: the mark moves there and off the code block.
    move(scroll, 795, 500);
    expect(scroll.dataset.sbNear).toBe('');
    expect(pre.dataset.sbNear).toBeUndefined();

    doc.fire('pointerleave');
    expect(scroll.dataset.sbNear).toBeUndefined();
  });

  it('finds a horizontal rail along the bottom edge', () => {
    const table = new Box('DIV', { left: 100, top: 450, right: 500, bottom: 550 }).in(scroll);
    table.scrollWidth = 900;
    table.clientWidth = 400;
    move(table, 300, 540);
    expect(table.dataset.sbNear).toBe('');
    expect(scroll.dataset.sbNear).toBeUndefined();
  });

  it('ignores touch, which has no rail to reach for', () => {
    doc.fire('pointermove', { pointerType: 'touch', target: inner, clientX: 495, clientY: 300 });
    vi.advanceTimersByTime(16);
    expect(pre.dataset.sbNear).toBeUndefined();
  });

  it('holds the drag mark from the press on the rail until the press is let go', () => {
    move(inner, 495, 300);
    doc.fire('pointerdown', { pointerType: 'mouse', target: inner, clientX: 495, clientY: 300, offsetX: 395, offsetY: 100 });
    expect(pre.dataset.sbDrag).toBe('');
    expect(scroll.dataset.sbDrag).toBeUndefined();

    // Dragged well off the rail, and scrolling as it goes.
    move(scroll, 700, 100);
    doc.fire('scroll', { target: pre });
    vi.advanceTimersByTime(2000);
    expect(pre.dataset.sbDrag).toBe('');
    expect(pre.dataset.scrolling).toBe('');

    win.fire('pointerup');
    expect(pre.dataset.sbDrag).toBeUndefined();
    vi.advanceTimersByTime(800);
    expect(pre.dataset.scrolling).toBeUndefined();
  });

  it('ends a drag when the window loses focus', () => {
    move(inner, 495, 300);
    doc.fire('pointerdown', { pointerType: 'mouse', target: inner, clientX: 495, clientY: 300 });
    win.fire('blur');
    expect(pre.dataset.sbDrag).toBeUndefined();
    expect(pre.dataset.sbNear).toBeUndefined();
  });

  it('does not mark a press in the middle of a pane', () => {
    doc.fire('pointerdown', { pointerType: 'mouse', target: inner, clientX: 300, clientY: 300, offsetX: 200, offsetY: 100 });
    expect(pre.dataset.sbDrag).toBeUndefined();
    expect(scroll.dataset.sbDrag).toBeUndefined();
  });

  it('takes off its listeners, timers and marks when unmounted', () => {
    expect(doc.count()).toBe(4);
    expect(win.count()).toBe(3);
    doc.fire('scroll', { target: scroll });
    move(inner, 495, 300);
    doc.fire('pointerdown', { pointerType: 'mouse', target: inner, clientX: 495, clientY: 300 });
    // A move still waiting for its frame.
    doc.fire('pointermove', { pointerType: 'mouse', target: scroll, clientX: 795, clientY: 10 });
    stop();
    stop = () => {};
    expect(doc.count()).toBe(0);
    expect(win.count()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    for (const el of [scroll, pre]) {
      expect(el.dataset.scrolling).toBeUndefined();
      expect(el.dataset.sbNear).toBeUndefined();
      expect(el.dataset.sbDrag).toBeUndefined();
    }
  });
});

describe('the scrollbar sheets', () => {
  const css = readStyles({ comments: false });
  const base = css['base.css'];

  it('registers --sb-alpha as a number that does not inherit', () => {
    const rule = /@property\s+--sb-alpha\s*\{([^}]*)\}/.exec(base);
    expect(rule).not.toBeNull();
    expect(rule![1]).toMatch(/syntax:\s*'<number>'/);
    expect(rule![1]).toMatch(/inherits:\s*false/);
    expect(rule![1]).toMatch(/initial-value:\s*0/);
    // The thumb takes its own element's value explicitly, as a non-inheriting property would not reach it.
    expect(base).toMatch(/::-webkit-scrollbar-thumb\s*\{[^}]*--sb-alpha:\s*inherit/);
  });

  it('lights bars by state, never by hover on every ancestor, and never breathes', () => {
    for (const text of Object.values(css)) {
      expect(text).not.toMatch(/--scroll-now/);
      expect(text).not.toMatch(/\*:hover/);
      expect(text).not.toMatch(/@keyframes\s+breathe/);
    }
    expect(base).toMatch(/\[data-scrolling\]\s*\{\s*--sb-alpha:/);
    expect(base).toMatch(/\[data-sb-near\]\s*\{\s*--sb-alpha:/);
    expect(base).toMatch(/\[data-sb-drag\]\s*\{\s*--sb-alpha:/);
  });

  it('keeps no gutter on .scroll on a phone', () => {
    const shell = css['shell.css'];
    const phone = /@media \(max-width: 820px\)\s*\{\s*\.scroll\s*\{([^}]*)\}/.exec(shell);
    expect(phone?.[1]).toMatch(/scrollbar-gutter:\s*auto/);
  });

  it('sets Chinese prose at 1.62 or taller', () => {
    const chinese = Object.values(css)
      .flatMap((text) => [...text.matchAll(/:root:is\(:lang\(zh-CN\), :lang\(zh-TW\)\)[^{]*\{([^}]*)\}/g)])
      .map((m) => m[1]);
    expect(chinese.length).toBeGreaterThan(0);
    for (const body of chinese) {
      const lh = /(?:line-height|--user-lh):\s*([\d.]+)/.exec(body);
      expect(Number(lh?.[1])).toBeGreaterThanOrEqual(1.62);
    }
  });

  it('eases only the ink strength, which is no colour, so a theme switch still repaints at once', () => {
    // test/repaint.test.ts holds every colour transition to the repaint list; the fade must not need a place on it.
    const COLOUR = /^(all|background(-color)?|color|border(-\w+)?(-color)?|box-shadow|outline(-color)?|fill|stroke)$/;
    const eases = [...base.matchAll(/([^{}]+)\{([^{}]*--sb-alpha[^{}]*)\}/g)]
      .flatMap(([, , body]) => [...body.matchAll(/transition(?:-property)?\s*:\s*([^;]+)/g)].map((m) => m[1]))
      .filter((value) => /--sb-alpha/.test(value));
    expect(eases.length).toBeGreaterThan(0);
    for (const value of eases) {
      const parts = value.split(',').map((part) => part.trim().split(' ')[0]);
      expect(parts.filter((part) => part.startsWith('--sb')).length).toBe(1);
      // A list that eases colours too (the controls') is held to the repaint list by repaint.test.ts itself.
      if (!/color/.test(value)) expect(parts.some((part) => COLOUR.test(part))).toBe(false);
    }
    expect(base).toMatch(/\.is-repainting \[data-scrolling\][^{]*\{\s*transition: none !important/);
  });
});
