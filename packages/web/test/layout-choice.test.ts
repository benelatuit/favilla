import { afterEach, beforeEach, expect, it, vi } from 'vitest';

let local: Map<string, string>;
/** A touch screen or not: without a choice, a touch screen gets the simple layout. */
const screen = (touch: boolean) => vi.stubGlobal('window', { matchMedia: () => ({ matches: touch }) });

beforeEach(() => {
  vi.resetModules();
  local = new Map();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => local.get(key) ?? null,
    setItem: (key: string, value: string) => void local.set(key, value),
    removeItem: (key: string) => void local.delete(key),
  });
  screen(false);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

it('keeps the layout chosen for a narrow screen apart from the docked columns', async () => {
  // What the store keeps once a wide window opens or shuts a docked column.
  const columns = JSON.stringify({ sidebar: false, panel: true });
  local.set('favilla.layout', columns);
  (await import('../src/lib/layout')).setLayout('simple');
  expect(local.get('favilla.layout')).toBe(columns);
  // The columns kept again afterwards leave the choice as it was.
  local.set('favilla.layout', JSON.stringify({ sidebar: true, panel: true }));
  vi.resetModules();
  expect((await import('../src/lib/layout')).layoutChoice()).toBe('simple');
});

it('moves a choice kept under the key it shared, once, and leaves that key to the columns', async () => {
  local.set('favilla.layout', 'full');
  screen(true);
  expect((await import('../src/lib/layout')).layoutChoice()).toBe('full');
  expect(local.get('favilla.narrow-layout')).toBe('full');
  expect(local.has('favilla.layout')).toBe(false);
});

it('does not take the docked columns for a choice', async () => {
  const columns = JSON.stringify({ sidebar: true, panel: false });
  local.set('favilla.layout', columns);
  screen(true);
  expect((await import('../src/lib/layout')).layoutChoice()).toBe('simple');
  expect(local.get('favilla.layout')).toBe(columns);
  expect(local.has('favilla.narrow-layout')).toBe(false);
});
