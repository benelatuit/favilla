import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MenuEntry } from '../src/components/ui/Menu';
import type { ToolDisplay } from '../src/lib/types';

// A picture of a session that the model opened by the path that stands for it (.favilla/images/img-08.png, core
// context/images.ts) is no file on disk. Its row offered "Open file" and "Show in folder", and the desktop app
// answered with the system's own "Failed to open path" (2026-11-18). The row now offers the picture itself: open it in
// the viewer, copy it, save it where the person picks, all from the blob store. A row whose file is gone says so in a
// few words, from the desktop app's own check on the click, so a right click asks nothing.
const mock = vi.hoisted(() => ({ toasts: [] as [string, string][], api: vi.fn() }));
vi.mock('../src/lib/store', async (original) => ({ ...(await original<typeof import('../src/lib/store')>()), toast: (text: string, kind: string) => void mock.toasts.push([text, kind]) }));
vi.mock('../src/lib/api', async (original) => ({ ...(await original<typeof import('../src/lib/api')>()), api: mock.api }));

const t = (key: string) => key;
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const fetched: string[] = [];

type Desktop = { platform: string; openPath: ReturnType<typeof vi.fn>; showItem: ReturnType<typeof vi.fn>; savePicture?: ReturnType<typeof vi.fn> };
function fakeDesktop(): Desktop {
  return { platform: 'win32', openPath: vi.fn(async () => 'No such file'), showItem: vi.fn(async () => 'No such file'), savePicture: vi.fn(async () => ({ saved: true })) };
}

/** The modules as a page loads them, in the desktop app (with its bridge) or in a browser (with what it has). */
async function load(page: { desktop?: Desktop; showSaveFilePicker?: unknown } = {}) {
  vi.resetModules();
  vi.stubGlobal('window', { matchMedia: () => ({ matches: true }), getSelection: () => ({ toString: () => '' }), favillaDesktop: page.desktop, showSaveFilePicker: page.showSaveFilePicker });
  const picture = await import('../src/lib/picture');
  const { contextEntries } = await import('../src/components/contextMenu');
  return { ...picture, contextEntries };
}

/** A spot in the page a right click lands on: what each `closest` finds from it. */
const spot = (found: Record<string, object>) => ({ closest: (selector: string) => found[selector] ?? null }) as unknown as Element;
const ids = (entries: MenuEntry[]) => entries.flatMap((e) => (e.kind === 'separator' ? [] : [e.id]));
const pick = (entries: MenuEntry[], id: string) => entries.find((e): e is Extract<MenuEntry, { id: string }> => e.kind !== 'separator' && e.id === id)!;

beforeEach(() => {
  mock.toasts.length = 0;
  mock.api.mockReset();
  fetched.length = 0;
  vi.stubGlobal('fetch', async (url: string) => {
    fetched.push(url);
    return new Response(new Blob([PNG], { type: 'image/png' }));
  });
});
afterEach(() => vi.unstubAllGlobals());

describe('a read that shows a picture of the session', () => {
  const read = (path: string, image = true): ToolDisplay => ({ kind: 'file', path, startLine: 1, lineCount: 0, totalLines: 0, preview: '', image });

  it('is told by the path that stands for it, whole or a part of it', async () => {
    const { isStandIn } = await load();
    expect(isStandIn(read('.favilla/images/img-08.png'))).toBe(true);
    expect(isStandIn(read(String.raw`.\.favilla\images\img-12.jpg`))).toBe(true);
    // A part the model looked at closer names the picture's path, with the part beside it.
    expect(isStandIn({ ...read('.favilla/images/img-03.png'), size: [1280, 960], region: [0, 0, 640, 480] })).toBe(true);
    expect(isStandIn(read('design/icon.png'))).toBe(false);
    expect(isStandIn(read('.favilla/images/notes.png'))).toBe(false);
    expect(isStandIn(read('src/.favilla/images/img-08.png'))).toBe(false);
    // The same path read as text, and a step with nothing to show.
    expect(isStandIn(read('.favilla/images/img-08.png', false))).toBe(false);
    expect(isStandIn(undefined)).toBe(false);
  });

  it('is saved under its own name, with an ending', async () => {
    const { savedName } = await load();
    expect(savedName('img-08.png')).toBe('img-08.png');
    expect(savedName('Screenshot 2026-11-18.jpeg')).toBe('Screenshot 2026-11-18.jpeg');
    expect(savedName('img-03 [0, 0, 640, 480]')).toBe('img-03 [0, 0, 640, 480].png');
  });
});

describe('the menu of a row that shows a picture of the session', () => {
  it('offers the picture, opened in the page, copied and saved, and never a file to open or show', async () => {
    const desktop = fakeDesktop();
    const { contextEntries, keepPicture } = await load({ desktop });
    const row = {};
    const open = vi.fn();
    keepPicture(row as Element, { src: '/api/blob/9f2c', name: 'img-08.png', open });
    const entries = contextEntries(spot({ '[data-ctx="picture"]': row, '[data-ctx="tool"]': { dataset: { copy: '.favilla/images/img-08.png' } } }), t);
    expect(ids(entries)).toEqual(['open-picture', 'copy-picture', 'save-picture', 'copy-tool']);
    expect(entries.map((e) => (e.kind === 'separator' ? '-' : e.label))).toEqual(['Open', 'Copy image', 'Save as…', '-', 'Copy']);
    pick(entries, 'open-picture').onSelect();
    expect(open).toHaveBeenCalledOnce();
    // Nothing is asked of the desktop app or the server to draw the menu.
    expect(desktop.openPath).not.toHaveBeenCalled();
    expect(desktop.showItem).not.toHaveBeenCalled();
    expect(mock.api).not.toHaveBeenCalled();
  });

  it('copies the picture from the blob store, as PNG, and says so', async () => {
    const written: Record<string, Promise<Blob>>[] = [];
    vi.stubGlobal('ClipboardItem', class {
      constructor(items: Record<string, Promise<Blob>>) {
        written.push(items);
      }
    });
    const write = vi.fn(async () => {});
    vi.stubGlobal('navigator', { platform: 'Win32', clipboard: { write } });
    const { copyPicture } = await load();
    expect(await copyPicture('/api/blob/9f2c', t)).toBe(true);
    expect(fetched).toEqual(['/api/blob/9f2c']);
    expect(Object.keys(written[0])).toEqual(['image/png']);
    expect(new Uint8Array(await (await written[0]['image/png']).arrayBuffer())).toEqual(PNG);
    expect(mock.toasts).toEqual([['Copied', 'info']]);
    write.mockRejectedValueOnce(new Error('denied'));
    expect(await copyPicture('/api/blob/9f2c', t)).toBe(false);
    expect(mock.toasts.at(-1)).toEqual(['Could not use the clipboard', 'error']);
  });

  it('saves it in the desktop app through its save dialog, with the bytes from the blob store', async () => {
    const desktop = fakeDesktop();
    const { savePicture } = await load({ desktop });
    expect(await savePicture('/api/blob/9f2c', 'img-08.png', t)).toBe(true);
    expect(desktop.savePicture).toHaveBeenCalledWith('img-08.png', PNG);
    expect(mock.toasts).toEqual([['Saved', 'info']]);
    // Closed without a place picked: nothing to say. Refused by the app's check: its words.
    desktop.savePicture!.mockResolvedValueOnce({ saved: false });
    expect(await savePicture('/api/blob/9f2c', 'img-08.png', t)).toBe(false);
    expect(mock.toasts).toHaveLength(1);
    desktop.savePicture!.mockResolvedValueOnce({ saved: false, error: 'A file that runs is not saved' });
    await savePicture('/api/blob/9f2c', 'img-08.png', t);
    expect(mock.toasts.at(-1)).toEqual(['A file that runs is not saved', 'error']);
  });

  it('saves it in a browser where the person picks, or to the downloads when the browser cannot ask', async () => {
    const chunks: Blob[] = [];
    const picker = vi.fn(async (_: { suggestedName?: string }) => ({ createWritable: async () => ({ write: async (b: Blob) => void chunks.push(b), close: async () => {} }) }));
    const clicked: { href: string; download: string }[] = [];
    vi.stubGlobal('document', { querySelector: () => null, createElement: () => ({ href: '', download: '', click() { clicked.push(this); } }) });
    const { savePicture } = await load({ showSaveFilePicker: picker });
    expect(await savePicture('/api/blob/9f2c', 'img-08.png', t)).toBe(true);
    expect(picker).toHaveBeenCalledWith({ suggestedName: 'img-08.png' });
    expect(chunks).toHaveLength(1);
    expect(mock.toasts).toEqual([['Saved', 'info']]);
    picker.mockRejectedValueOnce(Object.assign(new Error('closed'), { name: 'AbortError' }));
    expect(await savePicture('/api/blob/9f2c', 'img-08.png', t)).toBe(false);
    expect(clicked).toEqual([]);
    picker.mockRejectedValueOnce(Object.assign(new Error('no click'), { name: 'SecurityError' }));
    await savePicture('/api/blob/9f2c', 'img-08.png', t);
    expect(clicked.map(({ href, download }) => ({ href, download }))).toEqual([{ href: '/api/blob/9f2c', download: 'img-08.png' }]);
  });
});

describe('the menu of a row whose file is gone', () => {
  it('says so in a few words when it is opened or shown, and asks nothing to draw the menu', async () => {
    const desktop = fakeDesktop();
    const { contextEntries } = await load({ desktop });
    const entries = contextEntries(spot({ '[data-ctx="file"]': { dataset: { path: 'C:/work/notes/old-plan.md' } } }), t);
    expect(ids(entries)).toEqual(['open-file', 'show-file', 'copy-path']);
    expect(desktop.openPath).not.toHaveBeenCalled();
    expect(desktop.showItem).not.toHaveBeenCalled();
    pick(entries, 'show-file').onSelect();
    pick(entries, 'open-file').onSelect();
    await vi.waitFor(() => expect(mock.toasts).toHaveLength(2));
    expect(desktop.showItem).toHaveBeenCalledWith('C:/work/notes/old-plan.md');
    expect(mock.toasts).toEqual([['No such file', 'error'], ['No such file', 'error']]);
  });

  it('says so too for a file an answer names that the server found nowhere', async () => {
    const desktop = fakeDesktop();
    const { contextEntries } = await load({ desktop });
    // The api module the menu loaded, so the refusal is its own kind.
    const { ApiError } = await import('../src/lib/api');
    mock.api.mockRejectedValue(new ApiError(404, 'No such file', undefined, false, { error: 'No such file', code: 'file_not_found', path: 'notes/old-plan.md', searched: ['session_tools'] }));
    const entries = contextEntries(spot({ '[data-ctx="file"]': { dataset: { file: 'notes/old-plan.md', session: 's1' } } }), t);
    pick(entries, 'show-file').onSelect();
    await vi.waitFor(() => expect(mock.toasts).toHaveLength(1));
    expect(mock.toasts).toEqual([['No such file', 'error']]);
    expect(desktop.showItem).not.toHaveBeenCalled();
  });
});
