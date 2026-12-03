import { beforeEach, describe, expect, it, vi } from 'vitest';

// What a click on a file an answer named does, as a chip or a link: it opens a view in the side panel, by what the
// file is, and starts nothing. The desktop app's bridge, the server and the panel are stood in for.
const bridge = { openPath: vi.fn(async (_file: string) => ''), showItem: vi.fn((_file: string) => {}) };
const calls = { api: [] as string[], docs: [] as Record<string, unknown>[], viewer: 0 };

vi.mock('../src/lib/desktop', () => ({ desktop: bridge, isMac: false }));
vi.mock('../src/lib/api', () => {
  class ApiError extends Error {
    constructor(
      readonly status: number,
      message: string,
    ) {
      super(message);
    }
  }
  return {
    ApiError,
    api: async (url: string) => {
      calls.api.push(url);
      if (!url.startsWith('/media?stat&')) throw new ApiError(404, 'No such file');
      return { path: 'C:\\work\\x', relative: 'x', kind: 'other', type: '', size: 1, modified: 0, opens: true, others: 0 };
    },
  };
});
vi.mock('../src/components/ui/Viewer', () => ({ openViewer: () => void calls.viewer++ }));
vi.mock('../src/lib/store', () => ({ toast: () => {}, useStore: () => undefined }));
vi.mock('../src/lib/docs', () => ({
  openDoc: (doc: Record<string, unknown>) => calls.docs.push(doc),
  closeDoc: () => {},
  keyForDoc: () => false,
  takesKeys: () => false,
  places: new Map(),
  lastShown: () => undefined,
  keepShown: () => {},
}));

// A picture asked for early, as the view opens: what the page loads, by its address.
const pictures: string[] = [];
globalThis.Image = class {
  set src(url: string) {
    pictures.push(url);
  }
} as unknown as typeof Image;

const { openRef } = await import('../src/components/FileView');

beforeEach(() => {
  bridge.openPath.mockClear();
  bridge.showItem.mockClear();
  calls.api.length = calls.docs.length = calls.viewer = pictures.length = 0;
});

const startedNothing = () => {
  expect(bridge.openPath).not.toHaveBeenCalled();
  expect(bridge.showItem).not.toHaveBeenCalled();
};

describe('a click on a file an answer named', () => {
  it('opens a video in the side panel, asking the server what it is as the panel opens, and plays nothing by itself', () => {
    openRef('候鸟电台/候鸟电台.mp4', { session: 's1' });
    expect(calls.docs).toEqual([{ kind: 'media', path: '候鸟电台/候鸟电台.mp4', session: 's1' }]);
    expect(calls.api).toEqual([`/media?stat&path=${encodeURIComponent('候鸟电台/候鸟电台.mp4')}&session=s1`]);
    startedNothing();
  });

  it('opens a picture, a sound and a PDF in the panel too, never over the page', () => {
    for (const path of ['out/cover.png', 'mix/take 3.wav', 'docs/spec.pdf']) openRef(path, { session: 's1' });
    expect(calls.docs.map((d) => [d.kind, d.path])).toEqual([
      ['media', 'out/cover.png'],
      ['media', 'mix/take 3.wav'],
      ['media', 'docs/spec.pdf'],
    ]);
    expect(calls.viewer).toBe(0);
    // The picture's bytes are asked for with its facts, by the address its view shows it from; nothing else is.
    expect(pictures).toEqual([`/api/media?path=${encodeURIComponent('out/cover.png')}&session=s1`]);
    startedNothing();
  });

  it('describes a program or an archive, and neither starts it nor opens its folder', () => {
    openRef('C:\\work\\dist\\setup.exe', { session: 's1' });
    openRef('dist/build.zip', { session: 's1' });
    expect(calls.docs.map((d) => d.kind)).toEqual(['media', 'media']);
    startedNothing();
  });

  it('opens text in the file view at its lines, scripts included, which are read and never run', () => {
    openRef('src/app.ts', { line: 3, end: 5, session: 's1' });
    openRef('tools/setup.bat', { session: 's1' });
    expect(calls.docs).toEqual([
      { kind: 'file', path: 'src/app.ts', line: 3, end: 5, session: 's1' },
      { kind: 'file', path: 'tools/setup.bat', session: 's1' },
    ]);
    startedNothing();
  });

  it('sends a name of no kind it knows to the file view, which describes the file when the server says it is no text', () => {
    openRef('data/frames.xyz', { session: 's1' });
    expect(calls.docs).toEqual([{ kind: 'file', path: 'data/frames.xyz', session: 's1' }]);
    startedNothing();
  });
});
