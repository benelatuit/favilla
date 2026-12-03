import { describe, expect, it } from 'vitest';
import {
  byteSize,
  changedLines,
  findMatches,
  firstFrom,
  formatJson,
  languageOf,
  MAX_MATCHES,
  openingMode,
  parseLineJump,
  parseTable,
  previewKindOf,
  sizeLabel,
  svgSize,
  TABLE_ROWS,
  tableSeparator,
} from '../src/lib/filePreview';
import { lineChanges, MAX_TICKS, rhythm } from '../src/lib/rhythm';
import { moreAround, scrollToShow, tabFromKey } from '../src/lib/tabStrip';
import type { DiffFile, ToolResultPart } from '../src/lib/types';

describe('the other views of a text file', () => {
  it('knows them by the file name', () => {
    expect(['a.md', 'b.MDX', 'c.svg', 'd.json', 'e.csv', 'f.tsv', 'g.html', 'h.htm', 'i.ts'].map(previewKindOf)).toEqual(['markdown', 'markdown', 'svg', 'json', 'table', 'table', 'html', 'html', null]);
  });

  it('opens a page as its source always, and the others as the reader last chose', () => {
    expect(openingMode('html')).toBe('code');
    expect(openingMode('html', { chosen: 'preview' })).toBe('code');
    expect(openingMode('markdown')).toBe('code');
    expect(openingMode('markdown', { chosen: 'preview' })).toBe('preview');
    // Opened at a line: the line is marked in the source.
    expect(openingMode('table', { chosen: 'preview', line: 40 })).toBe('code');
    expect(openingMode(null, { chosen: 'preview' })).toBe('code');
  });
});

describe('the strip under a file name', () => {
  it('names the language, the size and the path in its parts', () => {
    expect(languageOf('src/app.tsx')).toBe('TSX');
    expect(languageOf('Dockerfile')).toBe('Dockerfile');
    expect(languageOf('notes.weird')).toBe('WEIRD');
    expect(languageOf('LICENSE')).toBeNull();
    expect(byteSize('héllo')).toBe(6);
    expect([sizeLabel(812), sizeLabel(4300), sizeLabel(52_000), sizeLabel(3 * 1024 * 1024)]).toEqual(['812 B', '4.2 KB', '51 KB', '3.0 MB']);
  });
});

describe('a table of CSV or TSV', () => {
  it('reads quoted cells, separators and line breaks inside them, and figures', () => {
    const t = parseTable('\ufeffname,price,note\r\n"Smith, J",1200.50,"said ""hi""\nthen left"\nLee,-3,\n\n', ',');
    expect(t.rows).toEqual([
      ['name', 'price', 'note'],
      ['Smith, J', '1200.50', 'said "hi"\nthen left'],
      ['Lee', '-3', ''],
    ]);
    expect(t.total).toBe(3);
    expect(t.numeric).toEqual([false, true, false]);
    expect(tableSeparator('a.tsv')).toBe('\t');
    expect(parseTable('a\tb\n1\t2', '\t').rows).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ]);
  });

  it(`keeps the header and ${TABLE_ROWS} rows of a long one, and counts the rest`, () => {
    const csv = ['n,v', ...Array.from({ length: 1000 }, (_, i) => `${i},${i * 2}`)].join('\n');
    const t = parseTable(csv, ',');
    expect(t.rows).toHaveLength(TABLE_ROWS + 1);
    expect(t.total).toBe(1001);
    expect(t.rows.at(-1)).toEqual([String(TABLE_ROWS - 1), String((TABLE_ROWS - 1) * 2)]);
  });
});

describe('JSON laid out', () => {
  it('lays out JSON written on one line', () => {
    const v = formatJson('{"a":1,"b":[1,2,{"c":null}],"d":"x"}');
    expect(v.ok).toBe(true);
    if (!v.ok) return;
    expect(v.text.split('\n')).toHaveLength(11);
    expect(v.text.split('\n')[1]).toBe('  "a": 1,');
    // Only the text: what it holds is for the reader to see, not a line of its own over it.
    expect(Object.keys(v)).toEqual(['ok', 'text']);
    expect(formatJson('[1,2,3]')).toEqual({ ok: true, text: '[\n  1,\n  2,\n  3\n]' });
  });

  it('takes JSONC comments and trailing commas, and says why broken JSON is shown as it is', () => {
    expect(formatJson('{\n  // the port\n  "port": 80, /* web */\n  "url": "http://x//y",\n}')).toMatchObject({ ok: true, text: '{\n  "port": 80,\n  "url": "http://x//y"\n}' });
    const bad = formatJson('{"a": }');
    expect(bad.ok).toBe(false);
  });
});

describe('an SVG drawn', () => {
  it('takes its size from width and height, else from its viewBox', () => {
    expect(svgSize('<svg xmlns="http://www.w3.org/2000/svg" width="120" height="48px">')).toEqual({ width: 120, height: 48 });
    expect(svgSize('<svg viewBox="0 0 24 16">')).toEqual({ width: 24, height: 16 });
    expect(svgSize('<svg width="100%" viewBox="0,0,300,150">')).toEqual({ width: 300, height: 150 });
    expect(svgSize('<div>')).toEqual({});
  });
});

describe('find in a file', () => {
  const lines = ['const Alpha = 1;', 'alpha(alpha);', 'nothing'];

  it('finds case aside unless the words have a capital, every match on a line', () => {
    expect(findMatches(lines, 'alpha')).toEqual([
      { line: 0, start: 6, end: 11 },
      { line: 1, start: 0, end: 5 },
      { line: 1, start: 6, end: 11 },
    ]);
    expect(findMatches(lines, 'Alpha')).toEqual([{ line: 0, start: 6, end: 11 }]);
    expect(findMatches(lines, '')).toEqual([]);
    expect(findMatches(Array.from({ length: 5000 }, () => 'aa'), 'a')).toHaveLength(MAX_MATCHES);
  });

  it('reads :120 as a line to go to, and starts a search at the line in view', () => {
    expect([':120', ' : 7 ', ':0', '120', ':x'].map(parseLineJump)).toEqual([120, 7, 1, null, null]);
    const m = findMatches(lines, 'alpha');
    expect(firstFrom(m, 1)).toBe(1);
    expect(firstFrom(m, 9)).toBe(0);
  });
});

describe('where this session changed a file', () => {
  const now = ['import a', 'import b', 'const x = 2;', 'const y = 3;', 'keep', 'keep', 'tail();'];
  const diff = (patch: string, path = 'src/x.ts'): DiffFile => ({ path, op: 'modify', patch, added: 0, removed: 0 }) as DiffFile;

  it('finds the lines its edits added in the file as it is', () => {
    const a = diff('--- a/src/x.ts\n+++ b/src/x.ts\n@@ -1,4 +1,4 @@\n import a\n import b\n-const x = 1;\n-const y = 1;\n+const x = 2;\n+const y = 3;\n');
    const b = diff('@@ -5,2 +5,3 @@\n keep\n keep\n+tail();\n');
    const lines = changedLines(now, [a, b], '/project/src/x.ts');
    expect(lines).toEqual([3, 4, 7]);
  });

  it('leaves out an edit a later one overwrote, other files, and binary ones', () => {
    const gone = diff('@@ -1,1 +1,1 @@\n-import a\n+import z\n');
    const other = diff('@@ -1,1 +1,1 @@\n+const x = 2;\n', 'src/other.ts');
    expect(changedLines(now, [gone, other, { ...gone, binary: true } as DiffFile], 'src/x.ts')).toEqual([]);
  });
});

describe('the strip of the panel tabs', () => {
  it('brings a tab into view with a little of the next one, and leaves one in view alone', () => {
    // A strip 300 wide of tabs 900 wide in all, scrolled to 0.
    expect(scrollToShow(100, 80, 0, 300, 900)).toBeNull();
    expect(scrollToShow(400, 80, 0, 300, 900)).toBe(400 + 80 + 28 - 300);
    expect(scrollToShow(100, 80, 300, 300, 900)).toBe(72);
    // At the very end, no room is asked beyond it.
    expect(scrollToShow(820, 80, 0, 300, 900)).toBe(600);
    expect(scrollToShow(0, 80, 200, 300, 900)).toBe(0);
    // Nothing to scroll.
    expect(scrollToShow(100, 80, 0, 300, 280)).toBeNull();
  });

  it('says which sides have tabs out of view, and where the arrows go', () => {
    expect(moreAround(0, 300, 900)).toEqual({ before: false, after: true });
    expect(moreAround(600, 300, 900)).toEqual({ before: true, after: false });
    expect([tabFromKey('ArrowRight', 4, 5), tabFromKey('ArrowLeft', 0, 5), tabFromKey('Home', 3, 5), tabFromKey('End', 0, 5), tabFromKey('a', 0, 5)]).toEqual([0, 4, 0, 4, null]);
  });
});

describe('the rhythm of a folded run of steps', () => {
  const done = (callId: string, name: string, extra: Partial<ToolResultPart> = {}): ToolResultPart => ({ type: 'tool_result', callId, name, content: 'ok', ...extra }) as ToolResultPart;
  const step = (id: string, name: string, result?: ToolResultPart, live?: unknown) => ({ id, name, ...(result && { result }), ...(live !== undefined && { live }) });

  it('draws a tick a step by its sort, a standing failure in the fault ink and the step at work live', () => {
    const steps = [
      step('1', 'read', done('1', 'read')),
      step('2', 'edit', done('2', 'edit', { isError: true, content: 'old_string not found' })),
      step('3', 'shell', done('3', 'shell')),
      step('4', 'screenshot', done('4', 'screenshot')),
      step('5', 'shell', undefined, { output: '' }),
    ];
    const ticks = rhythm(steps);
    expect(ticks.map((t) => t.tone)).toEqual(['look', 'change', 'run', 'media', 'run']);
    expect(ticks.map((t) => !!t.failed)).toEqual([false, true, false, false, false]);
    expect(ticks.at(-1)!.live).toBe(true);
  });

  it(`reads a long run in at most ${MAX_TICKS} even stretches`, () => {
    const steps = Array.from({ length: 200 }, (_, i) => step(String(i), i % 4 === 0 ? 'edit' : 'read', done(String(i), 'read')));
    const ticks = rhythm(steps);
    expect(ticks).toHaveLength(MAX_TICKS);
    expect(ticks.every((t) => t.tone === 'look')).toBe(true);
  });

  it('adds up the lines the steps added and took away', () => {
    const diffResult = (files: Partial<DiffFile>[], isError = false) => ({ result: { type: 'tool_result', callId: 'x', name: 'edit', content: '', isError, display: { kind: 'diff', files } } as unknown as ToolResultPart });
    expect(lineChanges([diffResult([{ added: 3, removed: 1 }, { added: 2, removed: 0 }]), diffResult([{ added: 9, removed: 9, binary: true }]), diffResult([{ added: 5, removed: 5 }], true)])).toEqual({ added: 5, removed: 1 });
    expect(lineChanges([{}])).toBeNull();
  });
});
