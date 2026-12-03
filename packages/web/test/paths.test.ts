import { describe, expect, it } from 'vitest';
import { fullPath, nameOf, namesText, pathParts, placePath, rangeOf, shownCount, splitRange } from '../src/lib/paths';
import { searchTerms, stepFiles, stepPaths, stepWhat, titleFiles } from '../src/lib/steps';

const WIN = 'C:\\src\\ledger';
const WIN_HOME = 'C:\\Users\\ana';
const NIX = '/home/ana/code';
const NIX_HOME = '/home/ana';

describe('where a path is, as a step line says it', () => {
  it('gives a file in the project its folders from the top, the last two when it is deep', () => {
    expect(placePath('src/app.ts', WIN, WIN_HOME)).toMatchObject({ name: 'app.ts', dir: 'src', inProject: true, full: 'C:\\src\\ledger\\src\\app.ts' });
    expect(placePath('README.md', NIX, NIX_HOME)).toMatchObject({ name: 'README.md', dir: '', inProject: true, full: '/home/ana/code/README.md' });
    expect(placePath('packages/core/src/music/arrange.ts', NIX, NIX_HOME)).toMatchObject({ name: 'arrange.ts', dir: '…/src/music', inProject: true });
    // An absolute path inside the project reads as a relative one, whatever its case and separators on Windows.
    expect(placePath('c:/SRC/LEDGER/packages/web/src/lib/paths.ts', WIN, WIN_HOME)).toMatchObject({ name: 'paths.ts', dir: '…/src/lib', inProject: true });
    expect(placePath('.\\src\\..\\test\\a.test.ts', WIN, WIN_HOME)).toMatchObject({ name: 'a.test.ts', dir: 'test', full: 'C:\\src\\ledger\\test\\a.test.ts' });
  });

  it('says a worktree beside the project from here, with its name and its last folder, never the drive', () => {
    const at = placePath('C:/src/ledger-next/packages/core/src/music/arrange.ts', 'C:/src/ledger', WIN_HOME);
    expect(at).toMatchObject({ name: 'arrange.ts', dir: '../ledger-next/…/music', inProject: false, full: 'C:/src/ledger-next/packages/core/src/music/arrange.ts' });
    expect(placePath('../notes/todo.md', NIX, NIX_HOME)).toMatchObject({ name: 'todo.md', dir: '~/notes', inProject: false });
    expect(placePath('/srv/work/other/src/x.ts', '/srv/work/code')).toMatchObject({ dir: '../other/src' });
    expect(placePath('/srv/work/plan.md', '/srv/work/code')).toMatchObject({ dir: '..' });
  });

  it('says a file in the home folder from ~, without the account name, with or without the server naming home', () => {
    const skill = 'C:\\Users\\ana\\.favilla\\skills\\deploy\\SKILL.md';
    expect(placePath(skill, WIN, WIN_HOME)).toMatchObject({ name: 'SKILL.md', dir: '~/.favilla/…/deploy', inProject: false, full: skill });
    expect(placePath(skill, WIN)).toMatchObject({ dir: '~/.favilla/…/deploy' });
    expect(placePath('/Users/ana/Library/Logs/app.log', '/Users/ana/code')).toMatchObject({ dir: '~/Library/Logs' });
    expect(placePath('~/.config/favilla.json', NIX, NIX_HOME)).toMatchObject({ name: 'favilla.json', dir: '~/.config', full: '/home/ana/.config/favilla.json' });
    expect(placePath('C:/Users/ana/notes.txt', WIN, WIN_HOME).dir).toBe('~');
    expect(placePath('C:/Users/ana/notes.txt', WIN, WIN_HOME).dir).not.toContain('ana');
  });

  it('says any other place from the root, its first folder and its last', () => {
    expect(placePath('/etc/nginx/nginx.conf', NIX, NIX_HOME)).toMatchObject({ name: 'nginx.conf', dir: '/etc/nginx' });
    expect(placePath('C:\\Windows\\System32\\drivers\\etc\\hosts', WIN, WIN_HOME)).toMatchObject({ name: 'hosts', dir: '/Windows/…/etc' });
    expect(placePath('D:\\data\\exports\\2026\\nov\\big.csv', WIN, WIN_HOME)).toMatchObject({ name: 'big.csv', dir: '/data/…/nov', full: 'D:\\data\\exports\\2026\\nov\\big.csv' });
    expect(placePath('//nas/share/media/clip.mp4', WIN, WIN_HOME)).toMatchObject({ name: 'clip.mp4', dir: '//nas/share/media' });
  });

  it('places a path once for each folder and home it is seen from', () => {
    const at = placePath('src/once.ts', WIN, WIN_HOME);
    expect(placePath('src/once.ts', WIN, WIN_HOME)).toBe(at);
    expect(placePath('src/once.ts', NIX, NIX_HOME)).not.toBe(at);
    expect(placePath('src/once.ts', NIX, NIX_HOME).full).toBe('/home/ana/code/src/once.ts');
    expect(placePath('src/once.ts', WIN).full).toBe(at.full);
  });

  it('keeps names in any script whole', () => {
    expect(placePath('文档/设计/首页草图.md', NIX, NIX_HOME)).toMatchObject({ name: '首页草图.md', dir: '文档/设计', full: '/home/ana/code/文档/设计/首页草图.md' });
    expect(placePath('D:/资料/项目/甲/乙/说明.txt', WIN, WIN_HOME)).toMatchObject({ name: '说明.txt', dir: '/资料/…/乙' });
  });

  it('tells whether files share a folder by the whole folder, not its short form', () => {
    const a = placePath('C:/src/one/src/music/a.ts', 'C:/src/ledger');
    const b = placePath('C:/src/two/src/music/b.ts', 'C:/src/ledger');
    const c = placePath('c:\\SRC\\ONE\\src\\music\\c.ts', 'C:/src/ledger');
    expect(a.parent).not.toBe(b.parent);
    expect(a.parent).toBe(c.parent);
  });
});

describe('a path whole', () => {
  it('puts the session folder in front of a relative path, in its separators, with dots worked out', () => {
    expect(fullPath(WIN, 'src/app.ts')).toBe('C:\\src\\ledger\\src\\app.ts');
    expect(fullPath('C:/src/ledger', 'src\\app.ts')).toBe('C:/src/ledger/src/app.ts');
    expect(fullPath(NIX, './a/../b.ts')).toBe('/home/ana/code/b.ts');
    expect(fullPath(WIN, 'C:/src/other/x.ts')).toBe('C:\\src\\other\\x.ts');
    expect(fullPath(NIX, '/etc/hosts')).toBe('/etc/hosts');
    expect(fullPath('', 'src/app.ts')).toBe('src/app.ts');
    expect(fullPath(NIX, '~/x.md', NIX_HOME)).toBe('/home/ana/x.md');
  });

  it('parses roots and keeps a climb out of a relative path', () => {
    expect(pathParts('c:\\a\\b')).toEqual({ root: 'C:/', parts: ['a', 'b'], windows: true });
    expect(pathParts('/a/./b/../c')).toEqual({ root: '/', parts: ['a', 'c'], windows: false });
    expect(pathParts('../../x')).toEqual({ root: '', parts: ['..', '..', 'x'], windows: false });
    expect(pathParts('/../x').parts).toEqual(['x']);
  });
});

describe('line ranges', () => {
  it('reads the read tool’s selectors and leaves a drive or a plain name alone', () => {
    expect(splitRange('src/app.ts:120-200')).toEqual({ path: 'src/app.ts', range: ':120-200' });
    expect(splitRange('src/app.ts:7')).toEqual({ path: 'src/app.ts', range: ':7' });
    expect(splitRange('log.txt:-40')).toEqual({ path: 'log.txt', range: ':-40' });
    expect(splitRange('big.ts:full')).toEqual({ path: 'big.ts', range: '' });
    expect(splitRange('C:/x/app.ts')).toEqual({ path: 'C:/x/app.ts', range: '' });
    expect(splitRange('C:/x/app.ts:1-450')).toEqual({ path: 'C:/x/app.ts', range: ':1-450' });
  });

  it('turns an offset and a limit into the same words', () => {
    expect(rangeOf(120, 81)).toBe(':120-200');
    expect(rangeOf(30, undefined)).toBe(':30');
    expect(rangeOf(undefined, 50)).toBe(':1-50');
    expect(rangeOf(0, 0)).toBe('');
  });
});

describe('the files a step names', () => {
  it('takes every file of a read of several, with its range, each once', () => {
    const paths = ['C:/src/next/packages/core/src/music/arrange.ts:1-450', 'C:/src/next/packages/core/src/music/voice.ts:1-200', 'a.ts', 'a.ts', 'b.ts:full'];
    expect(stepFiles('read', { paths })).toEqual([
      { path: 'C:/src/next/packages/core/src/music/arrange.ts', range: ':1-450' },
      { path: 'C:/src/next/packages/core/src/music/voice.ts', range: ':1-200' },
      { path: 'a.ts', range: '' },
      { path: 'b.ts', range: '' },
    ]);
    expect(stepFiles('read', { paths: ['log.txt', 'b.ts:3-4'], tail: 20 })).toEqual([
      { path: 'log.txt', range: ':-20' },
      { path: 'b.ts', range: ':3-4' },
    ]);
  });

  it('takes the file of one read from each tool family, and its offset and limit', () => {
    expect(stepFiles('read', { file_path: 'C:\\code\\a.ts', offset: 10, limit: 5 })).toEqual([{ path: 'C:\\code\\a.ts', range: ':10-14' }]);
    expect(stepFiles('read', { path: 'src/a.ts', offset: 30 })).toEqual([{ path: 'src/a.ts', range: ':30' }]);
    expect(stepFiles('read', { path: 'src/a.ts:5-9' })).toEqual([{ path: 'src/a.ts', range: ':5-9' }]);
    expect(stepFiles('read', { path: 'C:/code/a.ts' })).toEqual([{ path: 'C:/code/a.ts', range: '' }]);
  });

  it('takes the file of a write or an edit as given, and every file of a patch', () => {
    expect(stepFiles('write', { path: 'notes:1' })).toEqual([{ path: 'notes:1', range: '' }]);
    expect(stepFiles('edit', { file_path: 'src/a.ts', old_string: 'x', new_string: 'y' })).toEqual([{ path: 'src/a.ts', range: '' }]);
    const patch = '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-x\n+y\n*** Add File: 文档/新.md\n+hi\n*** Delete File: old.ts\n*** End Patch';
    expect(stepFiles('patch', { input: patch }).map((f) => f.path)).toEqual(['src/a.ts', '文档/新.md', 'old.ts']);
    expect(stepFiles('patch', { patch }).map((f) => f.path)).toEqual(['src/a.ts', '文档/新.md', 'old.ts']);
    expect(stepPaths({ patch })).toEqual(['src/a.ts', '文档/新.md', 'old.ts']);
    expect(stepFiles('shell', { command: 'ls' })).toEqual([]);
    expect(stepFiles('read', {})).toEqual([]);
  });

  it('falls back to the files a server title names, and its count of the rest', () => {
    expect(titleFiles('read', 'Read a.ts, b/c.ts:4-9 (+3 more)')).toEqual({ files: [{ path: 'a.ts', range: '' }, { path: 'b/c.ts', range: ':4-9' }], more: 3 });
    expect(titleFiles('patch', 'Patch a.ts, b.ts, c.ts +2')).toEqual({ files: ['a.ts', 'b.ts', 'c.ts'].map((path) => ({ path, range: '' })), more: 2 });
    expect(titleFiles('write', 'Write src/new.ts')).toEqual({ files: [{ path: 'src/new.ts', range: '' }], more: 0 });
  });

  it('names two or three files and counts the rest', () => {
    expect(shownCount(1)).toBe(1);
    expect(shownCount(3)).toBe(3);
    expect(shownCount(4)).toBe(2);
    const four = ['C:/p/a.ts', 'C:/p/b.ts', 'C:/p/c.ts', 'C:/p/d.ts'].map((path, i) => ({ path, range: i ? '' : ':1-450' }));
    expect(namesText(four)).toBe('a.ts:1-450, b.ts, +2');
    expect(namesText(four.slice(0, 3))).toBe('a.ts:1-450, b.ts, c.ts');
  });

  it('reads a name from the end of its path, and works out the odd ones in full', () => {
    for (const p of ['src/app.ts', 'C:\\src\\ledger\\说明.md', '/home/ana/notes/', 'name.ts', 'src/lib/..', 'src/.', 'C:/', 'C:', '/', '//host/share/f.txt']) {
      expect(nameOf(p)).toBe(pathParts(p).parts.pop() ?? p.trim());
    }
  });

  it('says what a folded step did by names, and a search by what it looked for', () => {
    const paths = ['C:/src/next/packages/core/src/music/arrange.ts:1-450', 'C:/src/next/x/b.ts', 'c.ts', 'd.ts'];
    expect(stepWhat('read', 'Read ' + paths.join(', '), { paths })).toBe('arrange.ts:1-450, b.ts, +2');
    expect(stepWhat('Grep', 'Search "readSelector" in packages/core (*.ts)', { pattern: 'readSelector', path: 'packages/core', glob: '*.ts' })).toBe('"readSelector"');
    expect(stepWhat('Glob', 'Find **/*.md', { pattern: '**/*.md' })).toBe('**/*.md');
    expect(searchTerms('glob', { pattern: '**/*.md', path: 'docs' })).toEqual({ pattern: '', query: '', glob: '**/*.md', path: 'docs' });
    expect(searchTerms('grep', { query: 'where sessions are saved' })).toMatchObject({ query: 'where sessions are saved' });
    expect(searchTerms('grep', {})).toBeNull();
  });
});
