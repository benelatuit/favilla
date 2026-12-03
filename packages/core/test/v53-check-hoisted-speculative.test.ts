import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { SpeculativeBatch } from '../src/agent/speculative-tools';
import { FileTracker } from '../src/tools/filestate';
import {
  checkTool,
  detectChecks,
  failureBlocks,
  findHoistedNodeBin,
  quoteFor,
  relatedCommand,
} from '../src/tools/check';
import { folderCommand, withFilter } from '../src/tools/check-detect';
import { readManyTool } from '../src/tools/favilla-tools';
import { readTool } from '../src/tools/fs-tools';
import { detectShell } from '../src/tools/shell';
import type { ToolBinding, ToolContext } from '../src/tools/types';

const roots: string[] = [];
function mkTmp(prefix = 'favilla-v53-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

afterAll(() => {
  for (const r of roots) fs.rmSync(r, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
});

function makeCheckCtx(cwd: string, extra: Partial<ToolContext> = {}): ToolContext {
  return {
    cwd,
    sessionId: 'v53-session',
    callId: 'call-v53',
    turn: 'turn-1',
    signal: new AbortController().signal,
    config: { bashTimeoutMs: 60_000 } as ToolContext['config'],
    shell: detectShell(),
    files: new FileTracker(),
    outputChars: 30_000,
    outputDir: path.join(cwd, '.out'),
    progress: () => {},
    goal: () => undefined,
    setGoal: () => {},
    ...extra,
  } as ToolContext;
}

describe('v53 smart check modularization, hoisted monorepo runners & speculative symbol/range reads', () => {
  it('keeps check.ts compact (< 400 lines) with check-detect.ts cleanly separated', () => {
    const checkSrc = fs.readFileSync(path.resolve(__dirname, '../src/tools/check.ts'), 'utf8');
    const detectSrc = fs.readFileSync(path.resolve(__dirname, '../src/tools/check-detect.ts'), 'utf8');
    expect(checkSrc.split(/\r?\n/).length).toBeLessThan(400);
    expect(detectSrc.split(/\r?\n/).length).toBeGreaterThan(200);
  });

  it('resolves hoisted pnpm/monorepo vitest/jest across filter, folder, related & before-tree while respecting .git boundary', async () => {
    const outer = mkTmp();
    fs.mkdirSync(path.join(outer, 'node_modules', 'vitest'), { recursive: true });
    fs.writeFileSync(path.join(outer, 'node_modules', 'vitest', 'vitest.mjs'), 'process.exit(0);\n');

    const repo = path.join(outer, 'repo');
    const pkg = path.join(repo, 'packages', 'alpha');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.mkdirSync(path.join(pkg, 'src'), { recursive: true });
    fs.mkdirSync(path.join(pkg, 'test'), { recursive: true });
    // Before hoisted install inside repo, .git stops upward search from leaking into outer/node_modules.
    expect(findHoistedNodeBin(pkg, 'vitest/vitest.mjs')).toBeNull();

    const hoistedEntry = path.join(repo, 'node_modules', 'vitest', 'vitest.mjs');
    fs.mkdirSync(path.dirname(hoistedEntry), { recursive: true });
    fs.writeFileSync(
      hoistedEntry,
      `import fs from 'node:fs';
const args = process.argv.slice(2);
const testFile = args.find((a) => a.endsWith('.test.js'));
const src = fs.readFileSync('src/math.js', 'utf8');
const test = testFile ? fs.readFileSync(testFile, 'utf8') : '';
if (test.includes('MUST_ADD') && !src.includes('a + b')) { console.error('FAIL math.test.js'); process.exit(1); }
console.log('Test Files  1 passed (1)');
`,
    );
    fs.writeFileSync(path.join(repo, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n');
    fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: '@x/alpha', scripts: { test: 'vitest run' } }));
    fs.writeFileSync(path.join(pkg, 'src', 'math.js'), 'export const add = (a, b) => a + b;\n');
    fs.writeFileSync(path.join(pkg, 'test', 'math.test.js'), '// MUST_ADD\n');

    const quote = quoteFor('bash');
    const checks = detectChecks(pkg);
    const testCheck = checks.find((c) => c.name === 'test')!;
    expect(testCheck.bin).toBe('node ../../node_modules/vitest/vitest.mjs');
    expect(withFilter(testCheck, 'adds numbers', quote)).toBe('node ../../node_modules/vitest/vitest.mjs run -t "adds numbers"');
    expect(folderCommand(testCheck, 'test/unit', 'fast', quote)?.command).toBe(
      'node ../../node_modules/vitest/vitest.mjs run "test/unit" -t "fast"',
    );
    expect(relatedCommand(testCheck, pkg, [path.join(pkg, 'src', 'math.js')], quote)?.command).toBe(
      'node ../../node_modules/vitest/vitest.mjs related --run "src/math.js"',
    );

    const originals = new Map<string, Buffer | null>([
      [path.join(pkg, 'src', 'math.js'), Buffer.from('export const add = (a, b) => a - b;\n')],
      [path.join(pkg, 'test', 'math.test.js'), null],
    ]);
    const checkpoints = {
      turns: () => ['t1'],
      files: () => [...originals.keys()],
      originals: () => originals,
    };
    const res = await checkTool.execute(
      { only: ['test'], filter: 'adds' },
      makeCheckCtx(pkg, {
        config: { bashTimeoutMs: 60_000, beforeTests: true } as ToolContext['config'],
        checkpoints: checkpoints as never,
      }),
    );
    expect(res.isError).toBe(false);
    expect(res.content).toContain('they catch what you fixed');
  }, 30_000);

  it('expands 1-hop reverse importers for node-test (including barrel index exports) & Cargo workspaces, and extracts node --test failureBlocks', () => {
    const quote = quoteFor('bash');
    const nodeDir = mkTmp();
    fs.mkdirSync(path.join(nodeDir, 'src', 'billing'), { recursive: true });
    fs.mkdirSync(path.join(nodeDir, 'test'), { recursive: true });
    fs.writeFileSync(path.join(nodeDir, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node --test' } }));
    fs.writeFileSync(path.join(nodeDir, 'src', 'billing', 'index.js'), 'export const tax = (n) => n * 2;\n');
    fs.writeFileSync(path.join(nodeDir, 'src', 'checkout.js'), "import { tax } from './billing/index.js';\nexport const total = (n) => n + tax(n);\n");
    fs.writeFileSync(path.join(nodeDir, 'test', 'checkout.test.js'), "import { total } from '../src/checkout.js';\n");
    fs.writeFileSync(path.join(nodeDir, 'test', 'unrelated.test.js'), 'export const noop = 1;\n');

    const nodeTestCheck = detectChecks(nodeDir).find((c) => c.name === 'test')!;
    expect(nodeTestCheck.runner).toBe('node-test');
    const narrowedNode = relatedCommand(nodeTestCheck, nodeDir, [path.join(nodeDir, 'src', 'billing', 'index.js')], quote);
    expect(narrowedNode?.command).toBe('node --test "test/checkout.test.js"');

    const cargoWs = mkTmp();
    fs.mkdirSync(path.join(cargoWs, 'crates', 'ledger-core', 'src'), { recursive: true });
    fs.mkdirSync(path.join(cargoWs, 'crates', 'api-gw', 'src'), { recursive: true });
    fs.mkdirSync(path.join(cargoWs, 'crates', 'cli-unrelated', 'src'), { recursive: true });
    fs.writeFileSync(path.join(cargoWs, 'Cargo.toml'), '[workspace]\nmembers = ["crates/*"]\n');
    fs.writeFileSync(path.join(cargoWs, 'crates', 'ledger-core', 'Cargo.toml'), '[package]\nname = "ledger-core"\nversion = "0.1.0"\n');
    fs.writeFileSync(
      path.join(cargoWs, 'crates', 'api-gw', 'Cargo.toml'),
      '[package]\nname = "api-gw"\nversion = "0.1.0"\n[dependencies]\nledger-core = { path = "../ledger-core" }\n',
    );
    fs.writeFileSync(path.join(cargoWs, 'crates', 'cli-unrelated', 'Cargo.toml'), '[package]\nname = "cli-unrelated"\nversion = "0.1.0"\n');
    const libRs = path.join(cargoWs, 'crates', 'ledger-core', 'src', 'lib.rs');
    fs.writeFileSync(libRs, 'pub fn calc() -> i32 { 42 }\n');

    const cargoCheck = detectChecks(cargoWs).find((c) => c.name === 'test')!;
    const narrowedCargo = relatedCommand(cargoCheck, cargoWs, [libRs], quote);
    expect(narrowedCargo?.command).toBe('cargo test --quiet -p "api-gw" -p "ledger-core"');

    const tapOut = [
      'TAP version 13',
      'not ok 1 - computes invoice tax',
      '  ---',
      '  duration_ms: 1.4',
      "  failureType: 'testCodeFailure'",
      "  error: 'Expected values to be strictly equal:\\n+ actual - expected\\n+ 15\\n- 12'",
      "  code: 'ERR_ASSERTION'",
      '  expected: 12',
      '  actual: 15',
      '  ...',
      'ok 2 - formats receipt',
      '1..2',
    ].join('\n');
    const tapBlocks = failureBlocks(tapOut);
    expect(tapBlocks).toContain('not ok 1 - computes invoice tax');
    expect(tapBlocks).toContain('expected: 12');
    expect(tapBlocks).not.toContain('formats receipt');

    const specOut = [
      '✖ rejects negative balance (2.1ms)',
      '  AssertionError [ERR_ASSERTION]: Expected balance >= 0',
      '      at TestContext.<anonymous> (test/ledger.test.js:18:12)',
      '✔ accepts zero balance (0.4ms)',
      'ℹ tests 2',
      'ℹ fail 1',
    ].join('\n');
    const specBlocks = failureBlocks(specOut);
    expect(specBlocks).toContain('✖ rejects negative balance');
    expect(specBlocks).toContain('Expected balance >= 0');
    expect(specBlocks).not.toContain('accepts zero balance');
  });

  it('runs read-only types & lint checks concurrently while preserving deterministic output order and rejecting before+probe conflict', async () => {
    const dir = mkTmp();
    fs.writeFileSync(
      path.join(dir, 'peer-sync.cjs'),
      [
        "const fs = require('node:fs');",
        'const [mine, peer] = process.argv.slice(2);',
        "fs.writeFileSync(mine, '1');",
        'const deadline = Date.now() + 4000;',
        'const poll = () => {',
        '  if (fs.existsSync(peer)) { console.log(`${mine} ok`); process.exit(0); }',
        '  if (Date.now() > deadline) { console.error(`sequential deadlock waiting for ${peer}`); process.exit(1); }',
        '  setTimeout(poll, 25);',
        '};',
        'poll();',
      ].join('\n'),
    );
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({
        scripts: {
          typecheck: 'node peer-sync.cjs types.lock lint.lock',
          lint: 'node peer-sync.cjs lint.lock types.lock',
          test: 'node -e "if (!require(\'node:fs\').existsSync(\'types.lock\') || !require(\'node:fs\').existsSync(\'lint.lock\')) process.exit(1); console.log(\'1 passed\')"',
        },
      }),
    );
    const conflict = await checkTool.execute({ before: true, probe: true }, makeCheckCtx(dir));
    expect(conflict.isError).toBe(true);

    const res = await checkTool.execute({}, makeCheckCtx(dir));
    expect(res.isError).toBe(false);
    expect(res.display?.kind === 'checks' && res.display.results.map((r) => r.name)).toEqual(['types', 'lint', 'test']);
  }, 20_000);

  it('speculatively executes single-path ranged & symbol reads (including files.hasTouched proxy) while skipping ambiguous colon literals', async () => {
    const dir = mkTmp();
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    const modPath = path.join(dir, 'src', 'service.ts');
    fs.writeFileSync(
      modPath,
      [
        'export const VERSION = 1;',
        'export function computeFee(amount: number): number {',
        '  return Math.round(amount * 0.05);',
        '}',
        '',
      ].join('\n'),
    );
    const stats = { started: 0, hits: 0, savedMs: 0 };
    const tracker = new FileTracker();
    const ctx = makeCheckCtx(dir, { files: tracker });
    const batch = new SpeculativeBatch(new AbortController().signal, stats);

    batch.start('r-range', 'read', { def: readTool } as unknown as ToolBinding, { path: 'src/service.ts:2-4' }, ctx);
    batch.start('r-sym', 'read', { def: readTool } as unknown as ToolBinding, { path: 'src/service.ts#computeFee' }, ctx);
    batch.start('r-many-sym', 'read', { def: readManyTool } as unknown as ToolBinding, { paths: ['src/service.ts#computeFee'] }, ctx);
    batch.start('r-miss-sym', 'read', { def: readTool } as unknown as ToolBinding, { path: 'src/missing.ts#nope' }, ctx);
    expect(stats.started).toBe(3);
    expect(tracker.hasTouched(modPath)).toBe(false);

    const outRange = await batch.take('r-range', 'read', { path: 'src/service.ts:2-4' });
    const outSym = await batch.take('r-sym', 'read', { path: 'src/service.ts#computeFee' });
    const outManySym = await batch.take('r-many-sym', 'read', { paths: ['src/service.ts#computeFee'] });
    expect(outRange?.content).toContain('computeFee');
    expect(outSym?.content).toContain('computeFee');
    expect(outManySym?.content).toContain('computeFee');
    expect(stats.hits).toBe(3);
    expect(tracker.hasTouched(modPath)).toBe(true);
    batch.dispose();
  });
});
