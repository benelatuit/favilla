import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// A file an answer names that is nowhere the file view looks: its chip becomes the inline code it was written as, and
// the view, opened on it, says where it was looked for (2026-11-18: an answer wrote `DRAWING.md`, a file outside the
// project the session had read by its full path, and the chip opened on "DRAWING.md is not in this project."). The
// server is stood in for, as it answers: GET /api/file with `stat` and the session, 200 when found, a 404 that names
// the places it looked in when not.
const asked: { url: string; settle: () => void }[] = [];
const answers = new Map<string, 'found' | 'missing' | 'bare404' | 'error'>();
const PLACES = ['session_tools', 'project_path', 'project_filename'];

vi.mock('../src/lib/api', async (original) => {
  const real = await original<typeof import('../src/lib/api')>();
  return {
    ...real,
    api: (url: string) =>
      new Promise((resolve, reject) => {
        const path = new URL(url, 'http://page').searchParams.get('path')!;
        asked.push({
          url,
          settle: () => {
            const a = answers.get(path) ?? 'found';
            if (a === 'found') resolve({ path: `C:/work/${path}`, relative: path });
            else if (a === 'missing') reject(new real.ApiError(404, 'No such file', undefined, false, { error: 'No such file', code: 'file_not_found', path, cwd: 'C:/work', searched: PLACES }));
            // A server from before the places were named; a server that failed.
            else if (a === 'bare404') reject(new real.ApiError(404, 'No such file'));
            else reject(new real.ApiError(500, 'boom'));
          },
        });
      }),
  };
});
// Drawn on the server here, where the language's own store is not read: the words as they are written.
vi.mock('../src/lib/i18n', async (original) => ({ ...(await original<typeof import('../src/lib/i18n')>()), useT: () => (key: string) => key }));

const { ApiError } = await import('../src/lib/api');
const { checkRefs, demoteMissing, forgetRefs, hasMissing, isMissing, notFoundOf, unknownRefs, whenAtRest } = await import('../src/lib/fileCheck');
const { FileMissing } = await import('../src/components/FileMissing');
const { shownFolder } = await import('../src/lib/fileRefs');

const turn = () => new Promise((resolve) => setTimeout(resolve, 0));
/** Answer every lookup asked, and those asked as they are answered, in the order they were asked. */
async function answerAll(): Promise<void> {
  while (asked.length) {
    asked.shift()!.settle();
    await turn();
  }
}

beforeEach(() => {
  forgetRefs();
  asked.length = 0;
  answers.clear();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-19T10:00:00Z'));
});
afterEach(() => vi.useRealTimers());

describe('where the file view looked for a file', () => {
  it('is read from a 404 that names the places, and from nothing else', async () => {
    const body = { error: 'No such file', code: 'file_not_found', path: 'DRAWING.md', cwd: 'C:/work/app', searched: [...PLACES, 7] };
    expect(notFoundOf(new ApiError(404, 'No such file', undefined, false, body))).toEqual({ path: 'DRAWING.md', cwd: 'C:/work/app', searched: PLACES });
    expect(notFoundOf(new ApiError(404, 'No such file'))).toBeNull();
    expect(notFoundOf(new ApiError(403, 'Outside', undefined, false, body))).toBeNull();
    expect(notFoundOf(new ApiError(404, 'No such file', undefined, false, { ...body, code: 'other' }))).toBeNull();
    expect(notFoundOf(new Error('No such file'))).toBeNull();

    // As the page gets it: the server's answer, through the page's own request.
    const real = await vi.importActual<typeof import('../src/lib/api')>('../src/lib/api');
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify(body), { status: 404, statusText: 'Not Found' }));
    try {
      const e = await real.api('/file?path=DRAWING.md&session=s1').catch((err: unknown) => err);
      expect(e).toBeInstanceOf(real.ApiError);
      expect(notFoundOf(e)).toEqual({ path: 'DRAWING.md', cwd: 'C:/work/app', searched: PLACES });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('checking the files an answer names', () => {
  it('asks once a file, the first alone and then four at a time, with the session and without the content', async () => {
    const done = checkRefs('s1', ['src/a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts', 'f.ts', 'src/a.ts']);
    // The first may have the server list the project's files: lookups beside it would list them again.
    expect(asked.map((a) => a.url)).toEqual(['/file?path=src%2Fa.ts&session=s1&stat']);
    asked.shift()!.settle();
    await turn();
    expect(asked).toHaveLength(4);
    let seen = 1;
    while (asked.length) {
      expect(asked.length).toBeLessThanOrEqual(4);
      asked.shift()!.settle();
      seen++;
      await turn();
    }
    await done;
    expect(seen).toBe(6);
    // Asked again, known: nothing is asked.
    await checkRefs('s1', ['src/a.ts', 'f.ts']);
    expect(asked).toHaveLength(0);
    // A session of its own has files of its own.
    void checkRefs('s2', ['src/a.ts']);
    expect(asked.map((a) => a.url)).toEqual(['/file?path=src%2Fa.ts&session=s2&stat']);
    await answerAll();
  });

  it('takes a file for missing only when the server says it looked and found nothing', async () => {
    answers.set('gone.ts', 'missing').set('old.ts', 'bare404').set('flaky.ts', 'error');
    const done = checkRefs('s1', ['here.ts', 'gone.ts', 'old.ts', 'flaky.ts']);
    await answerAll();
    await done;
    expect(isMissing('s1', 'here.ts')).toBe(false);
    expect(isMissing('s1', 'gone.ts')).toBe(true);
    // An older server, or one that failed: nothing known, the chip stays.
    expect(isMissing('s1', 'old.ts')).toBeUndefined();
    expect(isMissing('s1', 'flaky.ts')).toBeUndefined();
    expect(isMissing('s1', 'never-asked.ts')).toBeUndefined();
  });

  it('asks again about a file found nowhere after half a minute, and goes one at a time again after a pause', async () => {
    answers.set('gone.ts', 'missing');
    const first = checkRefs('s1', ['gone.ts', 'here.ts']);
    await answerAll();
    await first;
    vi.setSystemTime(Date.now() + 29_000);
    expect(isMissing('s1', 'gone.ts')).toBe(true);
    vi.setSystemTime(Date.now() + 2000);
    // The next step may have made it; a file found stays found.
    expect(isMissing('s1', 'gone.ts')).toBeUndefined();
    expect(isMissing('s1', 'here.ts')).toBe(false);
    void checkRefs('s1', ['gone.ts', 'x.ts', 'y.ts']);
    expect(asked).toHaveLength(1);
    await answerAll();
  });

  it('asks about sixty files of one answer at a time', async () => {
    const paths = Array.from({ length: 100 }, (_, i) => `f${i}.ts`);
    const done = checkRefs('s1', paths);
    await answerAll();
    await done;
    expect(paths.filter((p) => isMissing('s1', p) === false)).toHaveLength(60);
    expect(isMissing('s1', 'f60.ts')).toBeUndefined();
  });
});

/** An answer's markup as far as the check reads it: its chips, each with the path it names and its words. */
function answer(chips: { file: string; tip: string }[]) {
  const md = {};
  const doc = { createElement: (tag: string) => ({ tagName: tag.toUpperCase(), textContent: '' }) };
  const nodes: unknown[] = [];
  const els = chips.map((c, i) => {
    const el = {
      dataset: { ...c },
      textContent: c.file.split('/').pop(),
      ownerDocument: doc,
      closest: (sel: string) => (sel === '.md' ? md : null),
      replaceWith: (n: unknown) => void (nodes[i] = n),
    };
    nodes.push(el);
    return el;
  });
  const root = { querySelectorAll: () => els.filter((el) => nodes.includes(el)) } as unknown as ParentNode;
  return { root, nodes };
}

describe('a chip for a file found nowhere', () => {
  it('becomes the code it was written as, line and all, and the others stay chips', async () => {
    answers.set('notes/gone.md', 'missing').set('flaky.ts', 'error');
    const { root, nodes } = answer([
      { file: 'src/a.ts', tip: 'src/a.ts:12' },
      { file: 'notes/gone.md', tip: 'notes/gone.md:3-9' },
      { file: 'flaky.ts', tip: 'flaky.ts' },
      { file: 'notes/gone.md', tip: 'notes/gone.md' },
    ]);
    expect(unknownRefs(root, 's1')).toEqual(['src/a.ts', 'notes/gone.md', 'flaky.ts']);
    const done = checkRefs('s1', unknownRefs(root, 's1'));
    await answerAll();
    await done;
    demoteMissing(root, 's1');
    expect(nodes[1]).toEqual({ tagName: 'CODE', textContent: 'notes/gone.md:3-9' });
    expect(nodes[3]).toEqual({ tagName: 'CODE', textContent: 'notes/gone.md' });
    expect((nodes[0] as { dataset: { file: string } }).dataset.file).toBe('src/a.ts');
    expect((nodes[2] as { dataset: { file: string } }).dataset.file).toBe('flaky.ts');
    // What stays unknown is asked about the next time the answer is drawn.
    expect(unknownRefs(root, 's1')).toEqual(['flaky.ts']);
    // In another session the same name is another file.
    const other = answer([{ file: 'notes/gone.md', tip: 'notes/gone.md' }]);
    demoteMissing(other.root, 's2');
    expect((other.nodes[0] as { dataset?: unknown }).dataset).toBeDefined();
    // An answer drawn in a session where nothing was found nowhere is not gone through before it is painted.
    expect(hasMissing('s1')).toBe(true);
    expect(hasMissing('s2')).toBe(false);
  });
});

describe('when the files of an answer are asked about', () => {
  it('once the page is at rest: an idle stretch with no frame due, or after three seconds whatever it is doing', () => {
    const calls: { fn: (d: IdleDeadline) => void; timeout?: number }[] = [];
    vi.stubGlobal('requestIdleCallback', (fn: (d: IdleDeadline) => void, o?: { timeout?: number }) => calls.push({ fn, timeout: o?.timeout }));
    const idle = (left: number, didTimeout = false) => calls.shift()!.fn({ didTimeout, timeRemaining: () => left } as IdleDeadline);
    try {
      const ran: string[] = [];
      whenAtRest(() => ran.push('a'));
      const cancel = whenAtRest(() => ran.push('b'));
      whenAtRest(() => ran.push('c'));
      // One idle callback waits for every answer.
      expect(calls.map((c) => c.timeout)).toEqual([3000]);
      cancel();
      // A frame is due: it waits on.
      idle(12);
      expect(ran).toEqual([]);
      expect(calls).toHaveLength(1);
      idle(48);
      expect(ran).toEqual(['a', 'c']);
      expect(calls).toHaveLength(0);
      // A page that is never at rest has its answers checked all the same.
      whenAtRest(() => ran.push('d'));
      idle(5);
      vi.setSystemTime(Date.now() + 3001);
      idle(5);
      expect(ran).toEqual(['a', 'c', 'd']);
      whenAtRest(() => ran.push('e'));
      idle(0, true);
      expect(ran).toEqual(['a', 'c', 'd', 'e']);
      expect(calls).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('the view of a file not found', () => {
  const draw = (found: Parameters<typeof FileMissing>[0]['found']) => renderToStaticMarkup(createElement(FileMissing, { path: 'DRAWING.md', found }));

  it('names the path, the project and the places looked in, in the order the server looked, and no sentence', () => {
    const html = draw({ path: 'DRAWING.md', cwd: 'C:/work/app', searched: PLACES });
    expect(html).toContain('data-problem="missing"');
    expect(html).toContain('File not found');
    expect(html).toContain('<dd class="mono media-about-where">DRAWING.md</dd>');
    expect(html).toContain('<dd class="mono media-about-where">C:/work/app</dd>');
    expect(html).toContain('<dd class="media-searched"><span>This session&#x27;s files</span><span>Path in project</span><span>File names in project</span></dd>');
    expect(html).toContain('<span class="media-mark-ext mono">md</span>');
    expect(html).not.toMatch(/<p[\s>]/);
    // A full path is looked for as it is, then by its ending; a place the page does not know shows as it came.
    expect(draw({ path: 'C:/elsewhere/DRAWING.md', searched: ['exact_path', 'project_suffix', 'mirror'] })).toContain('<span>Exact path</span><span>Path endings in project</span><span>mirror</span>');
  });

  it('names the path alone when the server did not say where it looked', () => {
    const html = draw(null);
    expect(html).toContain('<dd class="mono media-about-where">DRAWING.md</dd>');
    expect(html).not.toContain('Searched');
    expect(html).not.toContain('Project');
  });
});

describe('the folder a file found is shown in', () => {
  it('is its folder in the project, or the whole folder when it is outside it', () => {
    expect(shownFolder('C:\\work\\app\\src\\lib\\a.ts', 'src/lib/a.ts')).toBe('src/lib');
    expect(shownFolder('C:\\work\\app\\a.ts', 'a.ts')).toBe('');
    expect(shownFolder('C:\\work\\notes\\DRAWING.md', '../notes/DRAWING.md')).toBe('C:\\work\\notes');
    expect(shownFolder('D:\\art\\DRAWING.md', 'D:\\art\\DRAWING.md')).toBe('D:\\art');
    expect(shownFolder('/home/u/notes/DRAWING.md', '/home/u/notes/DRAWING.md')).toBe('/home/u/notes');
    // A folder whose name starts with two dots is in the project.
    expect(shownFolder('C:\\work\\app\\..cache\\x.ts', '..cache/x.ts')).toBe('..cache');
  });
});
