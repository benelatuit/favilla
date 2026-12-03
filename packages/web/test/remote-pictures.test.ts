import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// watchPictures on a page streaming a reply: elements as the observer sees them, with the scans into them counted.
class El {
  nodeType = 1;
  isConnected = true;
  children: El[] = [];
  attrs = new Map<string, string>();
  dataset: Record<string, string> = {};
  alt = '';
  scans = 0;
  constructor(readonly tagName: string) {}
  get childElementCount() {
    return this.children.length;
  }
  add(...kids: El[]) {
    this.children.push(...kids);
    return this;
  }
  getElementsByTagName(tag: string): El[] {
    this.scans++;
    const out: El[] = [];
    const walk = (e: El) => e.children.forEach((c) => (c.tagName === tag.toUpperCase() && out.push(c), walk(c)));
    walk(this);
    return out;
  }
  getAttribute(k: string) {
    return this.attrs.get(k) ?? null;
  }
  setAttribute(k: string, v: string) {
    this.attrs.set(k, v);
  }
  removeAttribute(k: string) {
    this.attrs.delete(k);
  }
  hasAttribute(k: string) {
    return this.attrs.has(k);
  }
}
const img = (src: string) => {
  const e = new El('IMG');
  e.setAttribute('src', src);
  return e;
};
const text = () => ({ nodeType: 3 });

let observe: ((records: unknown[]) => void) | null = null;
const added = (...nodes: unknown[]) => ({ type: 'childList', addedNodes: nodes, removedNodes: [] });
const removed = (...nodes: unknown[]) => ({ type: 'childList', addedNodes: [], removedNodes: nodes });

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  observe = null;
  vi.stubGlobal('document', { querySelector: () => null, querySelectorAll: () => [], documentElement: new El('HTML') });
  vi.stubGlobal('window', { setTimeout, clearTimeout, addEventListener: () => {} });
  vi.stubGlobal('requestAnimationFrame', (fn: () => void) => setTimeout(fn, 16) as unknown as number);
  vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));
  vi.stubGlobal(
    'MutationObserver',
    class {
      constructor(fn: (records: unknown[]) => void) {
        observe = fn;
      }
      observe() {}
      disconnect() {
        observe = null;
      }
    },
  );
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function watch() {
  const { remote, watchPictures } = await import('../src/lib/remote');
  remote.state = 'open';
  const request = vi.fn(async () => ({ s: 200, ct: 'image/png', b64: 'aW1hZ2U' }));
  remote.request = request as unknown as typeof remote.request;
  const revoked: string[] = [];
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation((u) => void revoked.push(u));
  return { stop: watchPictures(), request, revoked };
}

it('looks into what a streamed reply adds once a frame, and never into text or empty elements', async () => {
  const { request } = await watch();
  const picture = img('/api/blob/b1');
  const paragraph = new El('P').add(new El('STRONG'));
  const figure = new El('DIV').add(new El('SPAN').add(picture));
  const empty = new El('SPAN');
  // Forty mutation batches inside one frame, the same containers seen again and again.
  for (let i = 0; i < 40; i++) observe!([added(text(), paragraph, empty), added(figure), { type: 'characterData', target: text(), addedNodes: [], removedNodes: [] }]);
  expect(paragraph.scans + figure.scans + empty.scans).toBe(0);
  expect(picture.getAttribute('src')).toBe('/api/blob/b1');

  await vi.advanceTimersByTimeAsync(16);
  expect(paragraph.scans).toBe(1);
  expect(figure.scans).toBe(1);
  expect(empty.scans).toBe(0);
  expect(request).toHaveBeenCalledTimes(1);
  expect(picture.getAttribute('src')).toMatch(/^blob:/);
  expect(picture.dataset.remoteSrc).toBe('/api/blob/b1');
});

it('takes a picture added or pointed elsewhere on its own, and releases it by the shown list, not the removed tree', async () => {
  const { request, revoked } = await watch();
  const a = img('/api/blob/a');
  const b = img('/api/blob/a');
  observe!([added(a)]);
  await vi.advanceTimersByTimeAsync(16);
  expect(a.getAttribute('src')).toMatch(/^blob:/);
  const url = a.getAttribute('src')!;
  // A re-render adds the next image for the same picture before the old one leaves: one request, the same URL.
  b.setAttribute('src', '/api/blob/a');
  const tree = new El('ARTICLE').add(new El('DIV').add(a));
  a.isConnected = false;
  tree.isConnected = false;
  observe!([added(b), removed(tree)]);
  await vi.advanceTimersByTimeAsync(16);
  expect(tree.scans).toBe(0);
  expect(request).toHaveBeenCalledTimes(1);
  expect(b.getAttribute('src')).toBe(url);
  expect(revoked).toEqual([]);
  // The last image leaving lets the picture go.
  b.isConnected = false;
  observe!([removed(b)]);
  await vi.advanceTimersByTimeAsync(16);
  expect(revoked).toEqual([url]);

  // Removals with nothing shown cost no frame at all.
  const quiet = new El('DIV').add(new El('P'));
  observe!([removed(quiet)]);
  expect(vi.getTimerCount()).toBe(0);
});

it('stops with a frame still waiting and leaves nothing behind', async () => {
  const { stop, request } = await watch();
  const box = new El('DIV').add(img('/api/blob/c'));
  observe!([added(box)]);
  stop();
  await vi.advanceTimersByTimeAsync(32);
  expect(box.scans).toBe(0);
  expect(request).not.toHaveBeenCalled();
});
