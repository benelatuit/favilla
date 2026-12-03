import { afterEach, describe, expect, it, vi } from 'vitest';

// Pictures could not be added when a sent message was edited (2026-11-19): the composer and the editor of a sent
// message now take files the same way, through lib/attach.ts.
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const picture = (name: string) => new File([Buffer.from(PNG, 'base64')], name, { type: 'image/png' });
/** A picture of 5 MB, which is over the line. */
const scan = new File([new Uint8Array(5 * 1024 * 1024)], 'scan.png', { type: 'image/png' });
const notes = new File(['# Notes\n'], 'notes.md', { type: 'text/markdown' });
const plan = new File(['# Plan\n'], 'my plan.md', { type: 'text/markdown' });
const say = (key: string) => key;

afterEach(() => {
  vi.doUnmock('../src/lib/desktop');
  vi.resetModules();
});

describe('files given to a message', () => {
  it('reads the pictures under 5 MB, leaves out larger ones and says so, and in a browser says to name other files with @', async () => {
    const { takeFiles } = await import('../src/lib/attach');
    const { getState } = await import('../src/lib/store');
    const { pictures, paths } = await takeFiles([picture('april.png'), scan, notes, picture('may.png')], say);
    expect(pictures).toEqual([
      { mediaType: 'image/png', data: PNG, name: 'april.png' },
      { mediaType: 'image/png', data: PNG, name: 'may.png' },
    ]);
    expect(paths).toEqual([]);
    expect(getState().toasts.map((x) => [x.level, x.text])).toEqual([
      ['warn', 'Images over 5 MB are left out.'],
      ['info', 'Mention files with @ to attach them.'],
    ]);
  });

  it('says nothing for pictures that all fit', async () => {
    const { takeFiles } = await import('../src/lib/attach');
    const { getState } = await import('../src/lib/store');
    expect((await takeFiles([picture('april.png')], say)).pictures).toHaveLength(1);
    expect(getState().toasts).toEqual([]);
  });

  it('gives other files by their paths where the desktop app has them', async () => {
    vi.doMock('../src/lib/desktop', () => ({ desktop: { pathForFile: (f: File) => `/work/ledger/${f.name}` } }));
    const { takeFiles, withPaths } = await import('../src/lib/attach');
    const { getState } = await import('../src/lib/store');
    const { pictures, paths } = await takeFiles([notes, picture('april.png'), plan], say);
    expect(pictures.map((p) => p.name)).toEqual(['april.png']);
    expect(paths).toEqual(['/work/ledger/notes.md', '/work/ledger/my plan.md']);
    expect(getState().toasts).toEqual([]);
    expect(withPaths('Compare these', paths)).toBe('Compare these @/work/ledger/notes.md @"/work/ledger/my plan.md" ');
  });

  it('names files after the words with one space between, and leaves words alone with no files', async () => {
    const { withPaths } = await import('../src/lib/attach');
    expect(withPaths('', ['src/a.ts'])).toBe('@src/a.ts ');
    expect(withPaths('see ', ['src/a.ts'])).toBe('see @src/a.ts ');
    expect(withPaths('see', [])).toBe('see');
  });
});
