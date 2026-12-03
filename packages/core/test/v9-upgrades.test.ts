import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readSelector } from '../src/util/paths';
import { findSymbolRange } from '../src/tools/outline';
import { readManyTool } from '../src/tools/favilla-tools';
import { unreadFailureSourceSlices } from '../src/tools/failure-context';
import { FileTracker } from '../src/tools/filestate';
import { cliffRescuePays, prunePays } from '../src/context/prune';
import { extractCarriedSummaryAnchors } from '../src/agent/sidecar-facts';
import type { ToolContext } from '../src/tools/types';

const tmpDirs: string[] = [];
function makeTmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fav-v9-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('v9 engine upgrades', () => {
  it('parses path#symbol and path#L10-L20 selectors while preserving literal # filenames', () => {
    const cwd = makeTmp();
    fs.mkdirSync(path.join(cwd, 'src'), { recursive: true });
    fs.writeFileSync(path.join(cwd, 'src/days.ts'), 'export function dayBounds() {}\n');
    fs.writeFileSync(path.join(cwd, 'src/literal#name.ts'), 'export const x = 1;\n');

    expect(readSelector('src/days.ts#dayBounds', cwd)).toEqual({ path: 'src/days.ts', symbol: 'dayBounds' });
    expect(readSelector('src/days.ts#L12-L24', cwd)).toEqual({ path: 'src/days.ts', offset: 12, limit: 13 });
    expect(readSelector('src/literal#name.ts', cwd)).toEqual({ path: 'src/literal#name.ts' });
  });

  it('resolves TypeScript and Python symbol spans directly via read(paths: ["file#symbol"]) and records shown lines', async () => {
    const cwd = makeTmp();
    fs.mkdirSync(path.join(cwd, 'src'), { recursive: true });
    const tsLines = [
      ...Array.from({ length: 120 }, (_, i) => `export const pad_${i} = ${i};`),
      '/** Computes inclusive UTC day bounds for a date string. */',
      'export function dayBounds(dateStr: string): [number, number] {',
      '  const start = Date.parse(`${dateStr}T00:00:00Z`);',
      '  return [start, start + 86_400_000 - 1];',
      '}',
      ...Array.from({ length: 80 }, (_, i) => `export const tail_${i} = ${i};`),
    ];
    fs.writeFileSync(path.join(cwd, 'src/days.ts'), tsLines.join('\n') + '\n');

    const pyLines = [
      'import math',
      '',
      'class HoldBook:',
      '    def active_count(self) -> int:',
      '        return 0',
      '',
      '    @staticmethod',
      '    def expire_holds(now: int, items: list[int]) -> list[int]:',
      '        kept = [x for x in items if x > now]',
      '        return kept',
      '',
      '    def clear(self) -> None:',
      '        pass',
    ];
    fs.writeFileSync(path.join(cwd, 'src/holds.py'), pyLines.join('\n') + '\n');

    const files = new FileTracker();
    const ctx = {
      cwd,
      sessionId: 's1',
      callId: 'c1',
      signal: new AbortController().signal,
      outputChars: 20_000,
      outputDir: path.join(cwd, '.out'),
      files,
      inContext: () => true,
    } as unknown as ToolContext;

    const r = await readManyTool.execute({ paths: ['src/days.ts#dayBounds', 'src/holds.py#HoldBook.expire_holds'] }, ctx);
    expect(r.content).toContain('==> src/days.ts#dayBounds <==');
    expect(r.content).toContain('export function dayBounds(dateStr: string): [number, number]');
    expect(r.content).toContain('86_400_000 - 1');
    expect(r.content).not.toContain('pad_0');
    expect(r.content).toContain('==> src/holds.py#HoldBook.expire_holds <==');
    expect(r.content).toContain('def expire_holds(now: int, items: list[int])');
    expect(r.content).not.toContain('def clear(self)');
    expect(files.earlierRead(path.join(cwd, 'src/days.ts'), 122, 125, () => true)).toBe('c1');

    const pyRange = findSymbolRange(pyLines.join('\n'), '.py', 'expire_holds');
    expect(pyRange?.exact).toBe(true);
    expect(pyRange?.start).toBe(7);
  });

  it('attaches compact unread local source slices on failing stack traces and skips already-shown files', () => {
    const cwd = makeTmp();
    fs.mkdirSync(path.join(cwd, 'src'), { recursive: true });
    fs.mkdirSync(path.join(cwd, 'tests'), { recursive: true });
    fs.writeFileSync(
      path.join(cwd, 'src/cidr.ts'),
      [
        'export function parseCidr(raw: string) {',
        '  const [ip, bitsStr] = raw.split("/");',
        '  const bits = Number(bitsStr);',
        '  if (bits < 0 || bits > 31) throw new RangeError("bad prefix");',
        '  return { ip, bits };',
        '}',
      ].join('\n') + '\n',
    );
    fs.writeFileSync(
      path.join(cwd, 'tests/cidr.test.ts'),
      [
        'import { parseCidr } from "../src/cidr";',
        'test("/32 host route", () => {',
        '  expect(parseCidr("10.0.0.1/32").bits).toBe(32);',
        '});',
      ].join('\n') + '\n',
    );

    const files = new FileTracker();
    const trace = [
      'FAIL tests/cidr.test.ts > /32 host route',
      'RangeError: bad prefix',
      '    at parseCidr (src/cidr.ts:4:36)',
      '    at tests/cidr.test.ts:3:10',
    ].join('\n');

    const first = unreadFailureSourceSlices(trace, cwd, { cwd, callId: 'sh-1', files, inContext: () => true });
    expect(first).toContain('[Unread source around failure:]');
    expect(first).toContain('src/cidr.ts:1-6');
    expect(first).toContain('bits > 31');
    expect(first.length).toBeLessThanOrEqual(520);

    // Second failure on the same lines produces empty string because FileTracker now knows `sh-1` is in context.
    const second = unreadFailureSourceSlices(trace, cwd, { cwd, callId: 'sh-2', files, inContext: (id) => id === 'sh-1' });
    expect(second).toBe('');
  });

  it('rescues imminent/over-line compactions dynamically via stepGrowth while keeping static prunePays thresholds intact', () => {
    // Legacy callers without stepGrowth preserve exact historical behavior:
    expect(prunePays({ context: 92_000, saving: 16_000, compactAt: 100_000, requests: 1, cachedShare: 0.1 })).toBe(false);
    expect(prunePays({ context: 190_000, saving: 20_000, compactAt: 200_000, requests: 1, cachedShare: 0.1 })).toBe(false);

    // Dynamic cliff rescue on 32k (`compactAt = 23_552`, `stepGrowth = 2_600`):
    // 1) Pre-cliff (`19_800` < `0.9 * 23_552 = 21_197`, saving `5_200` -> `14_600 < 0.78 * 23_552`) rescues before jumping past compactAt!
    expect(cliffRescuePays({ context: 19_800, saving: 5_200, compactAt: 23_552, stepGrowth: 2_600 })).toBe(true);
    // 2) Over-line (`24_100 > 23_552`, saving `5_000` -> `19_100 <= 0.86 * 23_552 = 20_254`) rescues instead of full LLM compaction!
    expect(prunePays({ context: 24_100, saving: 5_000, compactAt: 23_552, requests: 1, cachedShare: 0.1, stepGrowth: 2_600 })).toBe(true);
  });

  it('deterministically carries forward dropped hard constraints and identifiers across multi-hop compactions', () => {
    const prevSummary = [
      '## 1. User Constraints',
      '- DO NOT modify `packages/legacy/auth.ts` or change port 8443.',
      '- Keep compatibility with `v1.2.36` wire frames.',
      '- [img-01]: screenshot of header.',
    ].join('\n');

    const driftedNext = [
      '## 1. User Constraints',
      '- Keep compatibility with `v1.2.36` wire frames.',
    ].join('\n');

    const carried = extractCarriedSummaryAnchors(prevSummary, driftedNext);
    expect(carried).toHaveLength(1);
    expect(carried[0]).toContain('DO NOT modify `packages/legacy/auth.ts` or change port 8443');
  });
});
