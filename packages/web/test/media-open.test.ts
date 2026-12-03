import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

// The media view's code is fetched apart from the page's first script (media-open.tsx): until it is in, the panel
// shows the file's header and the pen, and when it does not come, what the view says of a failed read, with a way to
// ask again. The view itself is stood in for.
vi.mock('../src/lib/desktop', () => ({ desktop: undefined, isMac: false }));
vi.mock('../src/lib/store', () => ({ toast: () => {}, useStore: () => undefined }));
vi.mock('../src/lib/docs', () => ({ openDoc: () => {}, closeDoc: () => {}, keyForDoc: () => false, takesKeys: () => false }));
// Drawn on the server here, where the language's own store is not read: the words as they are written.
vi.mock('../src/lib/i18n', async (original) => ({ ...(await original<typeof import('../src/lib/i18n')>()), useT: () => (key: string) => key }));

const open = await import('../src/components/media-open');
const doc = { id: 'd1', kind: 'media' as const, path: 'art/paper-light.png' };
const panel = () => renderToStaticMarkup(createElement(open.MediaPanel, { doc, inline: true }));
const facts = () => renderToStaticMarkup(createElement(open.MediaFacts, { path: 'dist/build.zip' }));

describe('the media view, fetched apart', () => {
  it('shows the header and the pen, says when the code did not come, and draws the view once it is in', async () => {
    expect(panel()).toContain('paper-light.png');
    expect(panel()).toContain('media-stage is-wait');
    expect(facts()).toContain('media-stage is-wait');

    vi.doMock('../src/components/MediaView', () => {
      throw new Error('offline');
    });
    await expect(open.loadMediaView()).rejects.toThrow();
    for (const html of [panel(), facts()]) {
      expect(html).toContain('data-problem="failed"');
      expect(html).toContain('Try again');
    }

    vi.doMock('../src/components/MediaView', () => ({
      MediaView: ({ doc }: { doc: { path: string } }) => createElement('p', null, `view of ${doc.path}`),
      FileFacts: ({ path }: { path: string }) => createElement('p', null, `facts of ${path}`),
    }));
    // Asked again, as Try again or the next file opened does; asked twice, fetched once.
    const [code, again] = await Promise.all([open.loadMediaView(), open.loadMediaView()]);
    expect(again).toBe(code);
    expect(panel()).toBe('<p>view of art/paper-light.png</p>');
    expect(facts()).toBe('<p>facts of dist/build.zip</p>');
  });
});
