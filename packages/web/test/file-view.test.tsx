import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ToolResultPart } from '../src/lib/types';

// The file view drawn once, as the panel draws it or over the page, around a file it was shown before (the docs' keep)
// and the session's results: its bar, its title over the page and its views, with no server and no clicks. Effects do
// not run in a static render, so what it shows is what it opens with.
const shown = new Map<string, unknown>();
const results = new Map<string, ToolResultPart>();

vi.mock('../src/lib/desktop', () => ({ desktop: null, showInFolder: async () => '', isMac: false }));
vi.mock('../src/lib/api', () => ({ ApiError: class extends Error {}, api: async () => ({}) }));
// The interface's words in English, as written: the store says so, whatever the machine's own languages are.
const state = { results, info: { config: { language: 'en' } } };
vi.mock('../src/lib/store', () => ({ toast: () => {}, useStore: (pick: (s: typeof state) => unknown) => pick(state) }));
// A narrow screen's media query, which only a browser answers: a wide one here.
const quiet = () => {};
vi.stubGlobal('window', { matchMedia: () => ({ matches: false, addEventListener: quiet, removeEventListener: quiet }), addEventListener: quiet, removeEventListener: quiet, setTimeout, clearTimeout });
// Over the page the view is a portal into the body; drawn here where it stands.
vi.mock('react-dom', async (actual) => ({ ...(await actual<typeof import('react-dom')>()), createPortal: (node: unknown) => node }));
vi.mock('../src/lib/docs', () => ({
  openDoc: () => {},
  closeDoc: () => {},
  keyForDoc: () => false,
  takesKeys: () => false,
  places: new Map(),
  lastShown: (doc: { path: string }) => shown.get(doc.path),
  keepShown: () => {},
}));

const { FileView } = await import('../src/components/FileView');
const { MarkdownPreview, SvgPreview, TablePreview } = await import('../src/components/file/FilePreviews');

function view(relative: string, content: string, opts: { line?: number; inline?: boolean } = {}) {
  const path = `/project/${relative}`;
  shown.set(path, { file: { path, relative, content, others: 0 } });
  return renderToStaticMarkup(<FileView doc={{ id: `d-${relative}`, kind: 'file', path, line: opts.line, owner: 's', at: 1 } as never} inline={opts.inline ?? true} />);
}

const text = (html: string) => html.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"');

/** The pieces of the bar's left side, in order: the folder, the line opened at, the facts (the dots between are drawn). */
const where = (html: string) => {
  const inner = /<div class="doc-bar-where"[^>]*>(.*?)<\/div>/.exec(html)![1];
  return [...inner.matchAll(/<span class="doc-bar-[a-z]+[^"]*">([^<]*)<\/span>/g)].map((m) => m[1]);
};

describe('the file view in the side panel', () => {
  it('has one quiet line over the file, and no title of its own: the tab names the file and closes it', () => {
    const html = view('packages/web/src/app.ts', 'const a = 1;\nconst b = 2;\n');
    expect(html.startsWith('<div class="file-view is-inline" role="region" aria-label="app.ts">')).toBe(true);
    // No title line, no name or icon said again, no cross: the tab has them.
    expect(html).not.toContain('doc-title');
    expect(html).not.toMatch(/>app\.ts</);
    expect(html).not.toContain('aria-label="Close"');
    expect((html.match(/class="doc-bar"/g) ?? []).length).toBe(1);
    // Its folder as plain words, then its lines and size; the file's own menu (show in folder, copy path) on a right
    // click there, and nothing on it to click.
    const left = /<div class="doc-bar-where"([^>]*)>(.*?)<\/div>/.exec(html)!;
    // The folder and the tab say the path: a tip only when the bar cuts it short (data-tip-cut).
    expect(left[1]).toBe(' data-ctx="file" data-path="/project/packages/web/src/app.ts" data-tip-cut="/project/packages/web/src/app.ts"');
    expect(left[2]).not.toContain('<button');
    expect(where(html)).toEqual(['packages/web/src/', '3 lines', '26 B']);
    // Find in it, wrap its lines, copy it: nothing else in a narrow panel's bar.
    const tools = [...html.matchAll(/<button type="button" class="icon-btn[^"]*"[^>]*aria-label="([^"]*)"/g)].map((m) => m[1]);
    expect(tools).toEqual(['Find in this file', 'Wrap long lines', 'Copy the file']);
    // No other view for a file with none.
    expect(html).not.toContain('view-switch');
  });

  it('says the line it was opened at, and marks it', () => {
    const html = view('README.md', '# A\nb\nc\nd', { line: 2 });
    expect(where(html)).toEqual(['Line 2', '4 lines', '9 B']);
    expect((html.match(/dl-row is-ctx is-mark/g) ?? []).length).toBe(1);
  });

  it('marks the lines this session changed in the gutter, and puts nothing about them in the bar', () => {
    results.set('edit-1', {
      type: 'tool_result',
      callId: 'edit-1',
      name: 'edit',
      content: '',
      display: { kind: 'diff', files: [{ path: 'src/x.ts', op: 'modify', added: 2, removed: 1, patch: '@@ -1,6 +1,6 @@\n a\n-b\n+B\n c\n d\n e\n+f' }] },
    } as unknown as ToolResultPart);
    try {
      const html = view('src/x.ts', 'a\nB\nc\nd\ne\nf');
      expect((html.match(/dl-row is-ctx is-edit/g) ?? []).length).toBe(2);
      expect(where(html)).toEqual(['src/', '6 lines', '11 B']);
      expect(html).not.toMatch(/change/i);
    } finally {
      results.clear();
    }
  });
});

describe('the file view over the page', () => {
  it('is a sheet with the file named in its title and a cross, over the same bar', () => {
    // Asked for only as the portal is made, once the modules are in.
    vi.stubGlobal('document', { body: {} });
    const html = view('docs/guide.md', '# Guide\n', { inline: false });
    expect(html).toContain('<div class="scrim is-sheet file-view-scrim">');
    expect(html).toContain('<div class="file-view" role="dialog" aria-modal="true" aria-label="guide.md">');
    expect(text(/<h2 class="doc-title-name">(.*?)<\/h2>/.exec(html)![1])).toBe('guide.md');
    expect(html).toMatch(/<button type="button" class="icon-btn is-small doc-title-close" aria-label="Close"/);
    expect(where(html)).toEqual(['docs/', '2 lines', '8 B']);
    // The title first, then the bar, then the lines.
    expect(html.indexOf('doc-title')).toBeLessThan(html.indexOf('doc-bar'));
    expect(html.indexOf('doc-bar')).toBeLessThan(html.indexOf('file-view-code'));
  });
});

describe('the views of a file', () => {
  it('opens a page as its source, its preview mounted only when asked for', () => {
    const html = view('site/index.html', '<!doctype html><script>alert(1)</script><p>hi</p>');
    expect(html).toContain('file-view-code');
    expect(html).not.toContain('html-sandbox');
    expect(html).not.toContain('<iframe');
    expect(html).toMatch(/<button type="button" class="view-switch-btn is-on" aria-pressed="true">Source code</);
    expect(html).toMatch(/<button type="button" class="view-switch-btn" aria-pressed="false">Preview</);
    // As words in the bar, not a framed control of its own.
    expect(html).not.toContain('seg-');
  });

  it('offers each sort of file its own view by name beside the source', () => {
    const names = (rel: string, content: string) => [...view(rel, content).matchAll(/class="view-switch-btn[^"]*"[^>]*>([^<]*)</g)].map((m) => m[1]);
    expect(names('README.md', '# Hi')).toEqual(['Source code', 'Rendered']);
    expect(names('docs/page.mdx', '# Hi')).toEqual(['Source code', 'Rendered']);
    expect(names('data/rows.csv', 'a,b')).toEqual(['Source code', 'Table']);
    expect(names('data/rows.tsv', 'a\tb')).toEqual(['Source code', 'Table']);
    expect(names('package.json', '{}')).toEqual(['Source code', 'Formatted']);
    expect(names('art/mark.svg', '<svg/>')).toEqual(['Source code', 'Preview']);
  });

  it('renders Markdown without letting its HTML through', () => {
    const html = renderToStaticMarkup(<MarkdownPreview text={'# Title\n\nSome **bold** words.\n\n<script>alert(1)</script>\n\n| a | b |\n|---|---|\n| 1 | 2 |'} />);
    expect(html).toContain('<h1');
    expect(html).toContain('<strong>bold</strong>');
    expect(html).toContain('<table');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
  });

  it('draws an SVG as a picture in the middle of the view, with no controls of its own', () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="32"><script>alert(1)</script><rect width="64" height="32"/></svg>';
    const html = renderToStaticMarkup(<SvgPreview text={svg} name="mark.svg" />);
    // As an <img> from a data address: its scripts do not run, it loads nothing, and none of it is in the page.
    expect(html).toMatch(/^<div class="file-preview file-preview-svg"><img class="svg-picture" src="data:image\/svg\+xml;charset=utf-8,%3Csvg[^"]*" alt="mark.svg" draggable="false"\/><\/div>$/);
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<rect');
    expect(html).not.toContain('<button');
    // One with no size of its own fills the view instead.
    expect(renderToStaticMarkup(<SvgPreview text={'<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>'} name="dot.svg" />)).toContain('data-unsized="true"');
  });

  it('lays out a table with its figures set right, and cuts a long one at 200 rows with a note', () => {
    const csv = ['city,people,share', ...Array.from({ length: 250 }, (_, i) => `Town ${i},${1000 + i},${(i / 3).toFixed(2)}%`)].join('\n');
    const html = renderToStaticMarkup(<TablePreview text={csv} path="towns.csv" />);
    expect((html.match(/<tr>/g) ?? []).length).toBe(1 + 200);
    expect([...html.matchAll(/<th class="is-num" scope="col">([^<]*)</g)].map((m) => m[1])).toEqual(['people', 'share']);
    expect(html).toContain('<td class="is-num num">1000</td>');
    expect(text(/<p class="sheet-more">.*?<\/p>/.exec(html)![0])).toBe('Showing the first 200 rows. 50 more rows are in the source.');
    expect(renderToStaticMarkup(<TablePreview text="" path="none.csv" />)).toContain('This table is empty.');
  });
});
