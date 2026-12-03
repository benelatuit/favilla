import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { wantsCodeLocate } from '../src/agent/turn-checks';
import { extractQuerySignals } from '../src/tools/codeindex';
import { forgetCodeIndexes, forgetIdleCodeIndexes, searchCode, splitIdentifiers } from '../src/tools/codesearch';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-codesearch-'));
const write = (rel: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};
write(
  'src/upload.ts',
  `import { sleep } from './time';

/** Sends one file to the bucket. */
export async function putObject(key: string, body: Buffer) {
  return fetch(\`https://bucket/\${key}\`, { method: 'PUT', body });
}

/** Tries a failed upload again, waiting longer each time (backoff). */
export async function retryUpload(key: string, body: Buffer, attempts = 5) {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await putObject(key, body);
    } catch {
      await sleep(2 ** attempt * 100);
    }
  }
  throw new Error('upload failed');
}
`,
);
write('src/config.py', 'import json\n\n\ndef load_config_file(path):\n    """Reads the JSON settings file."""\n    with open(path) as f:\n        return json.load(f)\n');
write('README.md', '# Uploader\n\nUploads files to the bucket.\n');
write('dist/bundle.min.js', `${'var a=1;'.repeat(2000)}\n`);
fs.writeFileSync(path.join(root, '.gitignore'), 'dist/\n');

describe('code search by what it does', () => {
  it('splits identifiers into words and keeps the name', () => {
    expect(splitIdentifiers('aB a-b __x__')).toBe('aB a-b __x__');
    expect(splitIdentifiers('retryUpload load_config_file HTTPServer')).toBe('retryUpload retry Upload load_config_file load config file HTTPServer HTTP Server');
  });

  it('finds the definition that does what the query says, with its doc comment', async () => {
    forgetCodeIndexes();
    const signal = new AbortController().signal;
    const r = await searchCode(root, 'retry a failed upload with backoff', { limit: 3, signal });
    expect(r.hits[0]).toMatchObject({ file: 'src/upload.ts', start: 8, head: 'export async function retryUpload(key: string, body: Buffer, attempts = 5) {' });
    expect(r.hits[0].lines.map((l) => l.n)).toContain(8);
    const py = await searchCode(root, 'read the settings file', { limit: 1, signal });
    expect(py.hits[0]).toMatchObject({ file: 'src/config.py', head: 'def load_config_file(path):' });
    // Ignored and minified files are not read.
    expect(r.files).toBe(3);
  });

  it('reads a file again when it changes', async () => {
    const signal = new AbortController().signal;
    write('src/upload.ts', 'export function deleteObject(key: string) {\n  return fetch(key, { method: "DELETE" });\n}\n');
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(path.join(root, 'src/upload.ts'), later, later);
    const r = await searchCode(root, 'retry a failed upload', { limit: 3, signal });
    expect(r.hits.some((h) => h.head.includes('retryUpload'))).toBe(false);
    const del = await searchCode(root, 'delete an object', { limit: 1, signal });
    expect(del.hits[0].head).toContain('deleteObject');
  });

  it('lets the thread go while a big folder is read, stops at its limit, and goes on from there next time', async () => {
    const big = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-codesearch-big-'));
    for (let i = 0; i < 1500; i++) {
      const body = Array.from({ length: 40 }, (_, k) => `export function step${i}x${k}(value: number): number {\n  return value * ${k} + ${i};\n}\n`).join('\n');
      fs.mkdirSync(path.join(big, `m${i % 30}`), { recursive: true });
      fs.writeFileSync(path.join(big, `m${i % 30}`, `f${i}.ts`), body);
    }
    forgetCodeIndexes();
    // The longest the thread went without a tick of this timer, while the folder was read.
    let longest = 0;
    let last = performance.now();
    const tick = setInterval(() => {
      longest = Math.max(longest, performance.now() - last);
      last = performance.now();
    }, 5);
    const t0 = performance.now();
    const cut = await searchCode(big, 'step 7 value', { limit: 3, signal: AbortSignal.timeout(150) });
    const cutMs = performance.now() - t0;
    const whole = await searchCode(big, 'step 7 value', { limit: 3, signal: new AbortController().signal });
    clearInterval(tick);
    fs.rmSync(big, { recursive: true, force: true });
    expect(longest).toBeLessThan(150);
    expect(cut.files).toBeLessThan(1500);
    expect(cutMs).toBeLessThan(1000);
    expect(whole.files).toBe(1500);
  }, 60_000);

  it('lets go of an index no search has used for a while, and builds it again when one comes', async () => {
    forgetCodeIndexes();
    const signal = new AbortController().signal;
    await searchCode(root, 'delete an object', { limit: 1, signal });
    expect(forgetIdleCodeIndexes(60_000)).toBe(0);
    expect(forgetIdleCodeIndexes(60_000, Date.now() + 61_000)).toBe(1);
    expect(forgetIdleCodeIndexes(60_000, Date.now() + 61_000)).toBe(0);
    const again = await searchCode(root, 'delete an object', { limit: 1, signal });
    expect(again.hits[0].head).toContain('deleteObject');
  });

  it('downweights issue templates and bridges test phrasing to the implementation file', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-codesearch-bridge-'));
    const put = (rel: string, text: string) => {
      fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
      fs.writeFileSync(path.join(repo, rel), text);
    };
    put('.github/ISSUE_TEMPLATE/bug-report.yaml', 'name: Bug report\nbody:\n  - label: Describe the bug\n  - label: Expected behavior\n  - label: Actual behavior\n');
    put('src/ansi_painter.ts', 'export class AnsiPainter {\n  flushSgrBeforeAdvance() { return "\\x1b[0m"; }\n}\n');
    put(
      'src/ansi_painter.test.ts',
      'import { AnsiPainter } from "./ansi_painter";\nexport function testHighlightBackgroundBleedsOnTerminalScroll() {\n  // Bug report: highlight background stays active when terminal scrolls\n  return new AnsiPainter().flushSgrBeforeAdvance();\n}\n',
    );
    try {
      const r = await searchCode(repo, 'Bug report: Expected behavior highlight background stays active when terminal scrolls', {
        limit: 3,
        signal: new AbortController().signal,
      });
      expect(r.hits[0]?.file).toBe('src/ansi_painter.ts');
      expect(r.hits.some((h) => h.file.startsWith('.github/'))).toBe(false);
    } finally {
      forgetCodeIndexes();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('links cross-language files via past git co-change and incrementally refreshes git edits', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-codesearch-git-'));
    const put = (rel: string, text: string) => {
      fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
      fs.writeFileSync(path.join(repo, rel), text);
    };
    const git = (args: string[]) => execFileSync('git', ['-C', repo, ...args], { stdio: 'ignore' });
    try {
      put('web/quota_banner.tsx', 'export function QuotaBanner() { return "Daily burst allowance reached"; }\n');
      put('server/quota_guard.go', 'package server\nfunc EnforceSlidingWindow(tenant string) bool { return len(tenant) > 0 }\n');
      git(['init', '-q']);
      git(['config', 'user.email', 'test@local']);
      git(['config', 'user.name', 'Test']);
      git(['add', '.']);
      git(['commit', '-q', '-m', 'init']);
      for (let i = 1; i <= 4; i++) {
        fs.appendFileSync(path.join(repo, 'web/quota_banner.tsx'), `// r${i}\n`);
        fs.appendFileSync(path.join(repo, 'server/quota_guard.go'), `// r${i}\n`);
        git(['add', '.']);
        git(['commit', '-q', '-m', `fix: daily burst allowance threshold v${i}`]);
      }
      const r = await searchCode(repo, 'daily burst allowance reached', { limit: 5, signal: new AbortController().signal });
      expect(r.hits.map((h) => h.file)).toContain('server/quota_guard.go');

      // Filter with glob and test fast git incremental edit detection
      put('server/quota_guard.go', 'package server\nfunc EnforceZebraLimiter(tenant string) bool { return len(tenant) > 0 }\n');
      const r2 = await searchCode(repo, 'zebra limiter', { limit: 3, glob: '*.go', signal: new AbortController().signal });
      expect(r2.hits[0]?.file).toBe('server/quota_guard.go');
      expect(r2.hits[0]?.head).toContain('EnforceZebraLimiter');
    } finally {
      forgetCodeIndexes();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  async function inGoRepo(files: Record<string, string>, run: (repo: string) => Promise<void>) {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-codesearch-spans-'));
    try {
      for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(repo, file), text);
      await run(repo);
    } finally {
      forgetCodeIndexes();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  }

  it('returns a split definition once, anchored at the best interior window', async () => {
    const lines = Array<string>(260).fill('  tick()');
    lines[0] = 'package app';
    lines[1] = 'func Advance() {';
    lines[25] = '  reconcile()';
    lines[178] = '  reconcileLedger()';
    lines[259] = '}';
    await inGoRepo({ 'worker.go': lines.join('\n') }, async (repo) => {
      const { hits } = await searchCode(repo, 'reconcile ledger', { limit: 8, signal: new AbortController().signal });
      expect(hits.map((h) => h.line)).toEqual([2]);
      expect(hits[0].start).toBeGreaterThan(25);
      expect(hits[0].lines.map((l) => l.n)).toContain(179);
    });
  });

  it('spells identifier compounds from adjacent words and only allows short connectors in the middle', () => {
    const compounds = extractQuerySignals('rate limit category; numbers in table; mutually exclusive flags').compounds;
    expect(compounds).toEqual(expect.arrayContaining(['ratelimit', 'ratelimitcategory', 'numbersintable', 'mutuallyexclusiveflags', 'mutuallyexclusiveflag']));
    expect(compounds).not.toContain('numberstable');
    expect(extractQuerySignals('numbers is table ```rate limit category```').compounds).toEqual([]);
  });

  it('returns complementary definitions rather than two accessors for the same query concept', async () => {
    const lines = Array<string>(350).fill('');
    lines[0] = 'package app';
    lines[1] = 'func WithBaseURL(baseURL string) { configure(baseURL) }';
    lines[149] = 'func BaseURL() string { return configured }';
    lines[299] = 'func GetRateLimitCategory(method, path string) string { return category(method, path) }';
    await inGoRepo({ 'client.go': lines.join('\n') }, async (repo) => {
      const { hits } = await searchCode(repo, 'Rate limit category is wrong when BaseURL has a path prefix', {
        limit: 2, signal: new AbortController().signal,
      });
      expect(hits).toHaveLength(2);
      expect(hits.some((h) => h.head.includes('BaseURL('))).toBe(true);
      expect(hits.some((h) => h.line === 300 && h.head.includes('GetRateLimitCategory('))).toBe(true);
    });
  });

  it('skips adjacent wrapper twins unless the second body covers another query term', async () => {
    const wrappers = 'package app\nfunc ParseFrame() {\n  inflate()\n}\nfunc parseFrame() {\n  checksum()\n}';
    await inGoRepo({ 'frames.go': wrappers }, async (repo) => {
      const options = { limit: 2, signal: new AbortController().signal };
      const redundant = await searchCode(repo, '`ParseFrame`', options);
      expect(redundant.hits).toHaveLength(1);
      const distinct = await searchCode(repo, '`ParseFrame` inflate checksum', options);
      expect(distinct.hits.map((h) => h.line).sort()).toEqual([2, 5]);
    });
  });

  it('bridges calls inside a winning piece beyond the first 32 KB', async () => {
    const lines = Array.from({ length: 1000 }, (_, i) => `func InitializeBuffer${i}() { prepareStorage(${i}) }`);
    lines[0] = 'package app';
    lines[919] = 'func ServeHTTP() { dispatchRadixRoute() }';
    expect(lines.slice(0, 919).join('\n').length).toBeGreaterThan(40_000);
    await inGoRepo({
      'server.go': lines.join('\n'),
      'radix_router.go': 'package app\nfunc dispatchRadixRoute() { descendCompressedTrie() }',
    }, async (repo) => {
      // The exact-only query also rules out a coincidental lexical match on the split token "route".
      for (const query of ['`ServeHTTP` panics on escaped route', '`ServeHTTP`']) {
        const { hits } = await searchCode(repo, query, { limit: 8, signal: new AbortController().signal });
        expect(hits[0]).toMatchObject({ file: 'server.go', line: 920 });
        expect(hits.flatMap((h) => [h.file, ...(h.related ?? [])])).toContain('radix_router.go');
      }
    });
  });

  it('bridges a rare definition to its caller even when only the definition matches the symptom', async () => {
    await inGoRepo({
      'flag_mutex.go': [
        'package app',
        'type MutuallyExclusiveFlags struct { Required bool }',
        'func (g MutuallyExclusiveFlags) ValidateGroup() error {',
        '  // Required mutually exclusive flags must not be enforced too early.',
        '  return nil',
        '}',
      ].join('\n'),
      'command_runner.go': [
        'package app',
        'func runBeforeSubcommand(cmd *Command) {',
        '  for _, grp := range cmd.MutuallyExclusiveFlags { grp.ValidateGroup() }',
        '}',
      ].join('\n'),
      'palette.go': 'package app\nfunc DefaultPalette() string { return "blue" }',
      'archive.go': 'package app\nfunc ArchiveLogs() {}',
    }, async (repo) => {
      const options = { limit: 4, signal: new AbortController().signal };
      // The symptom-only variant cannot reach the caller lexically or use it as a forward-hop seed.
      for (const query of ['Required mutually exclusive flags are enforced too early', 'enforced too early']) {
        const { hits } = await searchCode(repo, query, options);
        expect(hits[0]?.file).toBe('flag_mutex.go');
        expect(hits.map((h) => h.file)).toContain('command_runner.go');
      }
    });
  });

  it('recognizes natural-language bug-locate asks without firing on short chat', () => {
    expect(wantsCodeLocate('Fix the terminal highlight scroll issue in this project')).toBe(true);
    expect(wantsCodeLocate('帮我定位一下大仓库里搜索卡顿的原因并修复')).toBe(true);
    expect(wantsCodeLocate('hello')).toBe(false);
    expect(wantsCodeLocate('Make the page nicer.')).toBe(false);
  });

  it('bridges 2-char module stems, skips license headers on bridged files, and ignores unrelated 2-char locale files', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-codesearch-v4-'));
    const put = (rel: string, text: string) => {
      fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
      fs.writeFileSync(path.join(repo, rel), text);
    };
    put(
      'fs.go',
      [
        '// Copyright Banner Line 1',
        '// Copyright Banner Line 2',
        '// Copyright Banner Line 3',
        '// Copyright Banner Line 4',
        '// Copyright Banner Line 5',
        '// Copyright Banner Line 6',
        'package app',
        'func ServeCompressedRootFile(path string) int { return 404 }',
      ].join('\n'),
    );
    put(
      'fs_test.go',
      'package app\nfunc TestFSRootCompressedFileReturns404() {\n  _ = ServeCompressedRootFile("index.gz")\n}\n',
    );
    put('translations/ar/ar.go', 'package ar\nfunc RegisterLocale() string { return "arabic" }\n');
    try {
      const r = await searchCode(repo, 'FS with a file as Root answers compressed AR requests with 404', {
        limit: 2,
        signal: new AbortController().signal,
      });
      expect(r.hits[0]?.file).toBe('fs.go');
      expect(r.hits[0]?.head).toContain('ServeCompressedRootFile');
      expect(r.hits[0]?.line).toBeGreaterThan(6);
      expect(r.hits.some((h) => h.file === 'translations/ar/ar.go')).toBe(false);
    } finally {
      forgetCodeIndexes();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});
