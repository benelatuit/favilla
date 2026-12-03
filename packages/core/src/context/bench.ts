import fs from 'node:fs';
import { normalizeForCompare } from '../util/paths';
import { isProbablyBinary, numberLines } from '../util/text';

/** A file whose text goes into the context after a compaction, numbered as a read shows it. */
export interface BenchFile {
  path: string;
  text: string;
  lines: number;
}

export interface WorkbenchOptions {
  /** Files modified in this session (normalized paths or raw paths). */
  written?: Iterable<string>;
  /** Warm reverse-import fan-in count for `path` (0 when unknown or leaf). */
  importerCount?: (path: string) => number;
}

const CONTRACT_FILE_RE = /(?:^|[\\/])(?:types|schema|models?|contracts?|interfaces?|protocol|config|constants)\.[A-Za-z0-9]+$/i;
const LEAF_TEST_FILE_RE = /(?:^|[\\/])(?:__tests__|tests?|specs?|fixtures?|testdata)(?:[\\/]|$)|\.(?:test|spec)\.[A-Za-z0-9]+$/i;

function scoreBenchCandidate(path: string, recencyIndex: number, writtenSet: Set<string>, importerCount?: (p: string) => number): number {
  let score = Math.max(1, 10 - recencyIndex);
  if (writtenSet.has(normalizeForCompare(path))) score += 4;
  const fanIn = importerCount ? Math.max(0, importerCount(path)) : 0;
  if (fanIn > 0) score += Math.min(6, fanIn * 2);
  if (CONTRACT_FILE_RE.test(path)) score += 2;
  if (LEAF_TEST_FILE_RE.test(path)) score -= 3;
  return score;
}

/**
 * The files the step in progress works on, as they are now: of `paths` (newest first), each one that is text and fits
 * whole in what is left of `maxChars`, `count` at most. After a compaction most reads were of these, each a step that
 * brought back text the model had just had: on a long refactoring task, DeepSeek read files again 6 to 30 times a run
 * (2026-11-06). When `options` is provided, high-fan-in contracts and session-edited source files outrank leaf tests.
 */
export function workbench(paths: string[], maxChars: number, count = 2, options?: WorkbenchOptions): BenchFile[] {
  let ordered = paths;
  if (options && paths.length > 1) {
    const writtenSet = new Set<string>();
    for (const w of options.written ?? []) writtenSet.add(normalizeForCompare(w));
    ordered = paths
      .map((p, idx) => ({ p, idx, score: scoreBenchCandidate(p, idx, writtenSet, options.importerCount) }))
      .sort((a, b) => b.score - a.score || a.idx - b.idx)
      .map((x) => x.p);
  }
  const out: BenchFile[] = [];
  let left = maxChars;
  for (const p of ordered) {
    if (out.length >= count) break;
    let buf: Buffer;
    try {
      const st = fs.statSync(p);
      if (!st.isFile() || st.size > left) continue;
      buf = fs.readFileSync(p);
    } catch {
      continue;
    }
    if (isProbablyBinary(buf)) continue;
    const lines = buf.toString('utf8').replace(/\r?\n$/, '').split(/\r?\n/);
    const text = numberLines(lines, 1);
    if (text.length > left) continue;
    out.push({ path: p, text, lines: lines.length });
    left -= text.length;
  }
  return out;
}
