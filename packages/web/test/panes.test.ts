import { beforeEach, describe, expect, it, vi } from 'vitest';

// The page's storage, stood in for: a module loaded again reads what the last one kept.
const kept = vi.hoisted(() => new Map<string, string>());
vi.mock('../src/lib/store', () => ({
  stored: <T,>(key: string, fallback: T): T => (kept.has(key) ? (JSON.parse(kept.get(key)!) as T) : fallback),
  store: (key: string, value: unknown) => void kept.set(key, JSON.stringify(value)),
}));

const load = async () => {
  vi.resetModules();
  return import('../src/lib/panes');
};
const { BIG_STEP, DOC, MAIN_MIN, PANEL, SIDEBAR, STEP, dragTo, keyTo, layoutWidths, parseWidths } = await load();

/** A wide window with both columns docked and open, the panel on its own tabs. */
const wide = { viewport: 1440, dockSidebar: true, sidebarOpen: true, dockPanel: true, panelOpen: true, docs: false, max: false };
const base = { sidebar: SIDEBAR.base, panel: PANEL.base, doc: null };

beforeEach(() => kept.clear());

describe('the widths the window gives the columns', () => {
  it('gives each docked column its own width, and says how far each could go', () => {
    expect(layoutWidths(base, wide)).toEqual({ sidebar: 264, panel: 340, sidebarMost: 480, panelMost: 1440 - 264 - MAIN_MIN });
    expect(layoutWidths({ sidebar: 400, panel: 600, doc: null }, wide)).toMatchObject({ sidebar: 400, panel: 600 });
  });

  it('keeps the conversation its share, the panel giving way first', () => {
    const l = layoutWidths({ sidebar: 480, panel: 2000, doc: null }, { ...wide, viewport: 1200 });
    expect(l).toMatchObject({ sidebar: 480, panel: 300 });
    expect(1200 - l.sidebar - l.panel).toBe(MAIN_MIN);
    // With the panel in a drawer, the docked sidebar is what gives way.
    expect(layoutWidths({ ...base, sidebar: 480 }, { ...wide, viewport: 860, dockPanel: false }).sidebar).toBe(860 - MAIN_MIN);
    // Never narrower than a column's narrowest, however small the window.
    expect(layoutWidths({ ...base, panel: 100 }, { ...wide, viewport: 600 }).panel).toBe(PANEL.min);
  });

  it('gives a panel holding a document half of what the sidebar leaves, never less than its own width', () => {
    const docs = { ...wide, docs: true };
    expect(layoutWidths(base, docs).panel).toBe(Math.round((1440 - 264) / 2));
    expect(layoutWidths(base, { ...docs, sidebarOpen: false }).panel).toBe(720);
    expect(layoutWidths(base, { ...docs, viewport: 1180 }).panel).toBe(DOC.low);
    expect(layoutWidths(base, { ...docs, viewport: 3000 }).panel).toBe(DOC.high);
    expect(layoutWidths({ ...base, panel: 700 }, docs).panel).toBe(700);
    // A width set for documents is theirs; the panel's own tabs keep theirs.
    expect(layoutWidths({ ...base, doc: 500 }, docs).panel).toBe(500);
    expect(layoutWidths({ ...base, doc: 500 }, wide).panel).toBe(340);
  });

  it('maximized, the panel takes all the conversation can give, only while it is open', () => {
    expect(layoutWidths(base, { ...wide, max: true }).panel).toBe(1440 - 264 - MAIN_MIN);
    expect(layoutWidths(base, { ...wide, max: true, sidebarOpen: false }).panel).toBe(1440 - MAIN_MIN);
    expect(layoutWidths(base, { ...wide, max: true, panelOpen: false }).panel).toBe(340);
  });

  it('keeps the drawers as they were, and gives a document most of a small window', () => {
    const drawers = { ...wide, viewport: 1000, dockSidebar: false, dockPanel: false };
    expect(layoutWidths({ sidebar: 400, panel: 600, doc: 800 }, drawers)).toMatchObject({ sidebar: SIDEBAR.base, panel: PANEL.base });
    expect(layoutWidths(base, { ...drawers, docs: true }).panel).toBe(720);
    expect(layoutWidths(base, { ...drawers, viewport: 500, docs: true }).panel).toBe(DOC.low);
  });
});

describe('dragging an edge', () => {
  it('shuts a column dragged under half its narrowest, and holds it between its narrowest and the room', () => {
    expect(dragTo('sidebar', 99, 480)).toBeNull();
    expect(dragTo('sidebar', 100, 480)).toBe(SIDEBAR.min);
    expect(dragTo('sidebar', 351.6, 480)).toBe(352);
    expect(dragTo('sidebar', 900, 480)).toBe(480);
    expect(dragTo('panel', 139, 900)).toBeNull();
    expect(dragTo('panel', 140, 900)).toBe(PANEL.min);
    expect(dragTo('panel', 1200, 900)).toBe(900);
  });
});

describe('the keys on an edge', () => {
  it('widens a column with the arrow pointing away from it, by a step or with Shift a larger one', () => {
    expect(keyTo('sidebar', 'ArrowRight', false, 300, 480)).toBe(300 + STEP);
    expect(keyTo('sidebar', 'ArrowLeft', false, 300, 480)).toBe(300 - STEP);
    expect(keyTo('sidebar', 'ArrowRight', true, 300, 480)).toBe(300 + BIG_STEP);
    expect(keyTo('panel', 'ArrowLeft', false, 400, 900)).toBe(400 + STEP);
    expect(keyTo('panel', 'ArrowRight', true, 400, 900)).toBe(400 - BIG_STEP);
  });

  it('stops at either end, goes there with Home and End, and leaves other keys alone', () => {
    expect(keyTo('sidebar', 'ArrowRight', true, 470, 480)).toBe(480);
    expect(keyTo('panel', 'ArrowRight', false, 285, 900)).toBe(PANEL.min);
    expect(keyTo('panel', 'Home', false, 500, 900)).toBe(PANEL.min);
    expect(keyTo('panel', 'End', false, 500, 900)).toBe(900);
    expect(keyTo('sidebar', 'Enter', false, 300, 480)).toBeUndefined();
    expect(keyTo('sidebar', 'ArrowUp', false, 300, 480)).toBeUndefined();
  });
});

describe('kept widths', () => {
  it('takes any width that could not be one back to its default', () => {
    expect(parseWidths(null)).toEqual(base);
    expect(parseWidths('wide')).toEqual(base);
    expect(parseWidths({ sidebar: 1e9, panel: -4, doc: 'x' })).toEqual(base);
    expect(parseWidths({ sidebar: Number.NaN, panel: Infinity, doc: 279 })).toEqual(base);
    expect(parseWidths({ sidebar: 300.4, panel: 512, doc: 880 })).toEqual({ sidebar: 300, panel: 512, doc: 880 });
  });

  it('keeps a width set across a reload, and a double click gives the default back', async () => {
    const first = await load();
    const heard = vi.fn();
    first.onWidths(heard);
    first.setWidth('sidebar', 320);
    first.setWidth(first.widthKey('panel', true), 640);
    first.setWidth('sidebar', 320);
    expect(heard).toHaveBeenCalledTimes(2);

    const again = await load();
    expect(again.getWidths()).toEqual({ sidebar: 320, panel: PANEL.base, doc: 640 });
    again.resetWidth('panel', true);
    again.resetWidth('sidebar', false);
    expect(again.getWidths()).toEqual({ sidebar: SIDEBAR.base, panel: PANEL.base, doc: null });
    expect((await load()).getWidths()).toEqual(base);
  });

  it('keeps the panel\'s own width and the documents\' apart', async () => {
    const { widthKey } = await load();
    expect(widthKey('sidebar', true)).toBe('sidebar');
    expect(widthKey('panel', false)).toBe('panel');
    expect(widthKey('panel', true)).toBe('doc');
  });
});
