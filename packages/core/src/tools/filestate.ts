import fs from 'node:fs';
import { isUtf8 } from 'node:buffer';
import { structuredPatch } from 'diff';
import { createHash } from 'node:crypto';
import { isProbablyBinary } from '../util/text';
import type { ReadEvidence } from '../types';
import { normalizeForCompare } from '../util/paths';

interface Seen {
  mtimeMs: number;
  size: number;
  at: number;
  order: number;
  /** Written by the agent itself, so its content is known. */
  written: boolean;
  digest?: string;
}

/** Lines of one version of a file that a read showed the model, and which call showed them. */
interface Shown {
  /** Literal parts only when the remaining lines referenced an older call. */
  literal?: [number, number][];
  callId: string;
  start: number;
  end: number;
}

/** What the model has read of a file since it last changed: merged line ranges, kept across compactions. */
interface Coverage {
  path: string;
  mtimeMs: number;
  size: number;
  total: number;
  ranges: [number, number][];
  shown: Shown[];
  digest?: string;
}

/**
 * Tracks which files the model has seen. Edits require a prior read (so the model never edits
 * from a guess) and refuse to overwrite changes made outside the agent since that read. It also
 * remembers which lines each read showed, so a repeated read of unchanged lines can point back to
 * the output still in context, and a compaction can say how much of each file was read.
 */
/** The latest write of each file by any session's tools in this process, to say whose change an edit had not seen. */
const lastWrite = new Map<string, { by: FileTracker; at: number; order: number }>();
let touchOrder = 0; // Two sessions can touch the same file within a clock tick.
const maxWholeBytes = 131_072;
function textLines(bytes: Buffer): string[] {
  const lines = bytes.toString('utf8').replace(/^\uFEFF/, '').split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

export class FileTracker {
  private touched = new Set<string>();

  hasTouched(filePath: string): boolean {
    return this.touched.has(normalizeForCompare(filePath));
  }

  private seen = new Map<string, Seen>();
  private restored = new Set<string>();
  private order: string[] = [];
  private covered = new Map<string, Coverage>();
  private snapshots = new Map<string, (Shown & { lines: string[]; chars: number })[]>();

  private wholeFiles = new Map<string, { digest: string; lines: string[]; bytes: number }>();
  private syncedInBatch?: Set<string>;

  /** Calls already queued together have not seen the first call's delta yet. */
  deferDeltaRetries(): () => void {
    this.syncedInBatch = new Set();
    return () => { this.syncedInBatch = undefined; };
  }

  private rememberWhole(k: string, raw: Buffer, lines?: string[]): void {
    this.wholeFiles.delete(k);
    if (raw.length > maxWholeBytes || raw.includes(0) || !isUtf8(raw) || isProbablyBinary(raw)) return;
    const digest = createHash('sha256').update(raw).digest('hex');
    if (digest !== this.seen.get(k)?.digest) return;
    this.wholeFiles.set(k, { digest, lines: lines ?? textLines(raw), bytes: raw.length });
    let bytes = [...this.wholeFiles.values()].reduce((sum, f) => sum + f.bytes, 0);
    while (bytes > 1_500_000 || this.wholeFiles.size > 24) {
      const [key, file] = this.wholeFiles.entries().next().value!;
      bytes -= file.bytes; this.wholeFiles.delete(key);
    }
  }

  recordSnapshot(p: string, callId: string, start: number, end: number, lines: string[], baseline?: Buffer, folded = false): void {
    // The diff baseline covers the disk version; only the supplied slice was actually shown.
    if (baseline) this.rememberWhole(this.key(p), baseline);
    if (folded || lines.length < 20 || end - start + 1 !== lines.length) return;
    const chars = lines.reduce((n, s) => n + s.length + 1, 0);
    if (chars > 1_500_000) return;
    const key = this.key(p);
    const old = this.snapshots.get(key) ?? [];
    this.snapshots.delete(key);
    this.snapshots.set(key, [...old.slice(-3), { callId, start, end, lines: lines.slice(), chars }]);
    let size = [...this.snapshots.values()].flat().reduce((n, s) => n + s.chars, 0);
    while (size > 1_500_000 || this.snapshots.size > 24) {
      const [first, snaps] = this.snapshots.entries().next().value!;
      size -= snaps.shift()!.chars;
      if (!snaps.length) this.snapshots.delete(first);
    }
  }

  foldAgainstSnapshot(p: string, start: number, slice: string[], total: number, visible: (id: string) => boolean): { content: string; literal: [number, number][] } | undefined {
    const wholeFile = start === 1 && slice.length === total;
    if (slice.length < (wholeFile ? 36 : 60)) return;
    const snap = this.snapshots.get(this.key(p))?.findLast(s => visible(s.callId));
    if (!snap) return;
    const unique = new Map<string, number>();
    snap.lines.forEach((s, i) => unique.set(s, unique.has(s) ? -1 : i));
    const rows: string[] = [], literal: [number, number][] = [];
    let from = 0, folded = 0, next = start - snap.start;
    const minSpan = wholeFile && slice.length < 100 ? 14 : 28;
    const minFolded = wholeFile && slice.length < 100 ? Math.max(18, Math.ceil(slice.length * .35)) : Math.max(40, Math.ceil(slice.length * .35));
    const verbatim = (end: number) => {
      if (end > from) literal.push([start + from, start + end - 1]);
      while (from < end) rows.push(`${String(start + from).padStart(6)}\t${slice[from++]}`);
    };
    for (let i = 0; i < slice.length;) {
      let j = next >= 0 && snap.lines[next] === slice[i] ? next : unique.get(slice[i]) ?? -1;
      if (j < 0) { i++; next++; continue; }
      let left = i;
      while (left > from && j > 0 && slice[left - 1] === snap.lines[j - 1]) { left--; j--; }
      let end = i + 1;
      while (end < slice.length && slice[end] === snap.lines[j + end - left]) end++;
      const a = left + (left === 0 ? 3 : 5), b = end - (end === slice.length ? 3 : 5);
      if (b - a >= minSpan) {
        verbatim(a);
        rows.push(`     …\t[lines ${start+a}-${start+b-1} unchanged since read ${snap.callId} (lines ${snap.start+j+a-left}-${snap.start+j+b-left-1}); pass full: true to expand]`);
        folded += b - a;
        from = b;
      }
      next = j + end - left;
      i = end;
    }
    if (folded < minFolded) return;
    verbatim(slice.length);
    const end = start + slice.length - 1;
    if (start > 1 || end < total) rows.push(`\n[Showing lines ${start}-${end} of ${total}. Read further with a range, e.g. "src/app.ts:START-END".]`);
    return { content: rows.join('\n'), literal };
  }

  private key(p: string): string {
    return normalizeForCompare(p);
  }

  private touch(p: string, written: boolean, observed?: { st: fs.Stats; digest: string }): void {
    const k = this.key(p);
    const order = ++touchOrder;
    this.touched.add(k);
    if (written) {
      lastWrite.delete(k);
      lastWrite.set(k, { by: this, at: Date.now(), order });
      if (lastWrite.size > 5000) lastWrite.delete(lastWrite.keys().next().value!);
    }
    try {
      const st = observed?.st ?? fs.statSync(p);
      this.seen.set(k, { mtimeMs: st.mtimeMs, size: st.size, at: Date.now(), order, written, digest: observed?.digest ?? fileDigest(p) ?? undefined });
    } catch {
      this.seen.delete(k);
    }
    this.order = this.order.filter((x) => x !== p);
    this.order.push(p);
    if (this.order.length > 200) this.order.shift();
  }

  /** When the tools last read or wrote the file, and which. */
  lastTouch(p: string): { at: number; written: boolean } | undefined {
    const s = this.seen.get(this.key(p));
    return s && { at: s.at, written: s.written };
  }

  recordRead(p: string): void {
    this.touch(p, false);
    this.restored.delete(this.key(p));
  }

  afterRestore(p: string): void {
    this.forget(p);
    this.clearCoverage(p);
    this.restored.add(this.key(p));
  }

  restoreGuard(p: string): string | null {
    return this.restored.size && this.restored.has(this.key(p)) && fs.existsSync(p) ? 'This file was restored. Read it again before editing.' : null;
  }

  /** Track touch recency (`recent()`) without marking the file's text as currently shown or editable. */
  recordRecent(p: string): void {
    this.order = this.order.filter((x) => x !== p);
    this.order.push(p);
    if (this.order.length > 200) this.order.shift();
  }

  /** Clear stale read coverage for a file edited since its earlier read, without granting edit permission. */
  clearCoverage(p: string): void {
    this.covered.delete(this.key(p));
  }

  recordWrite(p: string, bytes?: Buffer): void {
    this.touch(p, true);
    if (bytes) this.rememberWhole(this.key(p), bytes);
    // What was read before describes the old content.
    this.covered.delete(this.key(p));
  }

  /** Whether tracked read coverage still matches the file currently on disk (or its pre-read `rawBytes`). */
  hasCurrentCoverage(p: string, rawBytes?: Buffer): boolean {
    const c = this.covered.get(this.key(p));
    if (!c) return false;
    if (rawBytes !== undefined) {
      if (c.size !== rawBytes.length) return false;
      if (c.digest === undefined || rawBytes.length > 4 * 1024 * 1024) return true;
      return createHash('sha256').update(rawBytes).digest('hex') === c.digest;
    }
    try {
      return same(c, fs.statSync(p)) && (c.digest === undefined || fileDigest(p) === c.digest);
    } catch {
      return false;
    }
  }

  /**
   * Record an in-place edit whose earliest modified 1-based line is `firstChangedLine`.
   * When `preservePreEdit` is true, read ranges strictly above `firstChangedLine` (`1 .. firstChangedLine - 1`)
   * remain byte-for-byte identical at the same line numbers and stay eligible for `earlierRead`.
   */
  recordEdit(p: string, firstChangedLine: number, totalLines: number, preservePreEdit: boolean, bytes?: Buffer): void {
    const k = this.key(p);
    const maxUnchanged = firstChangedLine - 1;
    const prev = preservePreEdit && maxUnchanged >= 1 ? this.covered.get(k) : undefined;
    this.touch(p, true);
    if (bytes) this.rememberWhole(k, bytes);
    if (!prev) {
      this.covered.delete(k);
      return;
    }
    const clippedRanges: [number, number][] = [];
    for (const [start, end] of prev.ranges) {
      if (start <= maxUnchanged) clippedRanges.push([start, Math.min(end, maxUnchanged)]);
    }
    const clippedShown = prev.shown
      .filter((s) => s.start <= maxUnchanged)
      .map((s) => (s.end <= maxUnchanged ? s : { callId: s.callId, start: s.start, end: maxUnchanged }));
    const seenNow = this.seen.get(k);
    if (!seenNow || (!clippedRanges.length && !clippedShown.length)) {
      this.covered.delete(k);
      return;
    }
    this.covered.set(k, {
      path: p,
      mtimeMs: seenNow.mtimeMs,
      size: seenNow.size,
      total: totalLines,
      ranges: merge(clippedRanges),
      shown: clippedShown,
      digest: seenNow.digest,
    });
  }

  /** Lines `start`-`end` of a text file of `total` lines, shown to the model by call `callId`. */
  recordShown(p: string, callId: string, start: number, end: number, total: number, literal?: [number, number][]): void {
    let st: fs.Stats;
    try {
      st = fs.statSync(p);
    } catch {
      return;
    }
    const k = this.key(p);
    let c = this.covered.get(k);
    const digest = fileDigest(p) ?? undefined;
    if (!c || !same(c, st) || c.digest !== digest) {
      c = { path: p, mtimeMs: st.mtimeMs, size: st.size, total, ranges: [], shown: [], digest };
    } else {
      this.covered.delete(k);
    }
    this.covered.set(k, c);
    c.total = total;
    c.ranges = merge([...c.ranges, [start, end]]);
    c.shown.push({ callId, start, end, literal });
    if (c.shown.length > 40) c.shown.shift();
  }

  /**
   * The newest call that showed lines `start`-`end` of the file as it is now, if its output is still in
   * the model's context (`visible`): a repeated read can point there instead of adding the text again.
   */
  earlierRead(p: string, start: number, end: number, visible: (callId: string) => boolean): string | undefined {
    const c = this.covered.get(this.key(p));
    if (!c) return undefined;
    try {
      if (!same(c, fs.statSync(p)) || (c.digest !== undefined && fileDigest(p) !== c.digest)) return undefined;
    } catch {
      return undefined;
    }
    for (let i = c.shown.length - 1; i >= 0; i--) {
      const s = c.shown[i];
      if (s.start <= start && s.end >= end && (!s.literal || s.literal.some(([a,b]) => a <= start && b >= end)) && visible(s.callId)) return s.callId;
    }
    return undefined;
  }

  /**
   * Whether the reads recorded of the file cover all its lines. It takes the record as it stands, so it is for a caller
   * that has just checked the file against a digest, as a reopen does read by read: coverage() checks every file on disk
   * again, and called per restored read it had a reopen of 400 reads over 40 files digest 16,000 files.
   */
  readWhole(p: string): boolean {
    const c = this.covered.get(this.key(p));
    return !!c && c.total > 0 && c.ranges.length === 1 && c.ranges[0][0] === 1 && c.ranges[0][1] >= c.total;
  }

  /** Historical ranges survive compaction. Only ranges still shown can authorize a fresh edit on reopen. */
  shownWhole(p: string): boolean {
    const c = this.covered.get(this.key(p));
    if (!c || c.total < 1) return false;
    const ranges = merge(c.shown.map(s => [s.start, s.end]));
    return ranges[0]?.[0] === 1 && ranges[0][1] >= c.total;
  }

  /** Files read and not changed since, with the line ranges the model has seen of each. */
  coverage(): { path: string; total: number; ranges: [number, number][] }[] {
    const out: { path: string; total: number; ranges: [number, number][] }[] = [];
    for (const c of this.covered.values()) {
      try {
        if (same(c, fs.statSync(c.path)) && (c.digest === undefined || fileDigest(c.path) === c.digest)) out.push({ path: c.path, total: c.total, ranges: c.ranges });
      } catch {
        // Deleted since: nothing to say about it.
      }
    }
    return out;
  }

  /** Only this call's actual lines, not a cumulative claim about earlier reads. */
  shownBy(callId: string): ReadEvidence[] {
    return [...this.covered.values()].filter((c) => c.digest && c.shown.some((s) => s.callId === callId)).map((c) => ({
      path: c.path, digest: c.digest!, total: c.total,
      ranges: merge(c.shown.filter((s) => s.callId === callId).flatMap((s) => s.literal ?? [[s.start, s.end]])),
    }));
  }

  /** Restoring knowledge never restores permission to edit or a claim that the old text is still in context. */
  restore(read: ReadEvidence): boolean {
    if (fileDigest(read.path) !== read.digest) return false;
    try {
      const st = fs.statSync(read.path);
      const k = this.key(read.path);
      const old = this.covered.get(k);
      this.covered.set(k, {
        ...read, mtimeMs: st.mtimeMs, size: st.size, shown: [],
        ranges: merge([...(old?.digest === read.digest ? old.ranges : []), ...read.ranges]),
      });
      return true;
    } catch { return false; }
  }

  /**
   * A read whose output the model still has word for word (rounds a compaction kept): while the file is as that read
   * showed it, it stays read, for an edit and for a repeated read to point back to. False when the file changed since.
   */
  keepShown(read: ReadEvidence, callId: string): boolean {
    if (fileDigest(read.path) !== read.digest) return false;
    this.recordRead(read.path);
    for (const [start, end] of read.ranges) this.recordShown(read.path, callId, start, end, read.total);
    return true;
  }

  /** After a compaction: the model has no file's text any more (see keepShown for what it keeps). */
  forgetAll(): void {
    this.wholeFiles.clear();
    this.snapshots.clear();
    this.seen.clear();
    for (const c of this.covered.values()) c.shown = [];
  }

  /** The model no longer has the file's text: edits need a new read, and repeated reads are served again. */
  forget(p: string): void {
    const k = this.key(p);
    this.snapshots.delete(k);
    this.wholeFiles.delete(k);
    this.seen.delete(k);
    const c = this.covered.get(k);
    if (c) c.shown = [];
  }

  /** null when the file may be edited, otherwise the reason it may not. */
  checkEditable(p: string): string | null {
    if (this.syncedInBatch?.has(this.key(p))) return 'Review the external delta from the earlier call in this batch before editing this file.';
    let st: fs.Stats;
    try {
      st = fs.statSync(p);
    } catch {
      return null;
    }
    const s = this.seen.get(this.key(p));
    if (!s) return 'File has not been read yet. Read it first, then edit.';
    if (!same(s, st) || (s.digest !== undefined && fileDigest(p) !== s.digest)) {
      // Whose change it was, when it was another session's in this process (the app runs them all in one engine).
      const w = lastWrite.get(this.key(p));
      if (w && w.by !== this && w.order > s.order) return `Another Favilla session in this folder changed this file ${Math.max(1, Math.round((Date.now() - w.at) / 1000))} s ago, after you last read it. Read it again and build on its change rather than write over it.`;
      return 'File was modified since it was last read (by the user, a formatter or a command). Read it again before editing.';
    }
    return null;
  }

  syncExternalDelta(p: string, displayName = p): string | null {
    const k = this.key(p), prev = this.wholeFiles.get(k), s = this.seen.get(k), w = lastWrite.get(k);
    if (!prev || !s || prev.digest !== s.digest || (w && w.by !== this && w.order > s.order)) return null;
    let st: fs.Stats, raw: Buffer;
    try {
      st = fs.statSync(p);
      if (!st.isFile() || st.size > maxWholeBytes) return null;
      raw = fs.readFileSync(p);
    } catch { return null; }
    if (raw.length !== st.size || raw.includes(0) || !isUtf8(raw) || isProbablyBinary(raw)) return null;
    const digest = createHash('sha256').update(raw).digest('hex');
    if (s.digest === digest) return null;
    const lines = textLines(raw);
    const body = (rows: string[]) => rows.length ? rows.join('\n') + '\n' : '';
    const patch = structuredPatch(displayName, displayName, body(prev.lines), body(lines), undefined, undefined, { context: 2, maxEditLength: 45 });
    if (!patch?.hunks.length || patch.hunks.length > 8) return null;
    const chunks: string[] = [];
    let added = 0, removed = 0;
    for (const h of patch.hunks) {
      chunks.push(`@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`);
      let n = h.newStart;
      for (const row of h.lines) {
        if (row[0] === '-') { removed++; chunks.push(`-:\t${row.slice(1)}`); }
        else {
          if (row[0] === '+') added++;
          chunks.push(`${row[0]}${n++}:\t${row.slice(1)}`);
        }
      }
    }
    const delta = chunks.join('\n');
    // Never authorize a retry against changes that didn't fit in the message.
    if (!added && !removed || added + removed > 45 || delta.length > 2200) return null;
    const wasWhole = this.covered.get(k)?.digest === prev.digest && this.readWhole(p);
    const ranges: [number, number][] = wasWhole && lines.length ? [[1, lines.length]] :
      merge(patch.hunks.filter(h => h.newLines > 0).map(h => [h.newStart, h.newStart + h.newLines - 1]));
    this.touch(p, false, { st, digest });
    this.syncedInBatch?.add(k);
    this.rememberWhole(k, raw, lines);
    this.covered.set(k, { path: p, size: raw.length, mtimeMs: st.mtimeMs, digest, total: lines.length, ranges, shown: [] });
    return `File was modified since it was last read (by the user, a formatter or a command). Synced external delta (+${added}/-${removed} lines; now ${lines.length} lines) — re-apply your edit against these current lines without re-reading the whole file:\n${delta}`;
  }

  /** Files this agent wrote, as absolute paths. */
  written(): string[] {
    return this.order.filter((p) => this.seen.get(this.key(p))?.written);
  }

  /** Re-reading an edited file changes its last touch, but it is still a candidate for pivot diagnostics. */
  writtenFiles(): string[] {
    return this.order.filter(p => lastWrite.get(this.key(p))?.by === this);
  }

  hasRead(p: string): boolean { return this.hasTouched(p); }

  /** Most recently touched files, newest last. */
  recent(limit = 12): string[] {
    return this.order.slice(-limit);
  }
}

/** Digests already taken while withDigests runs, by path as given; null when there is no such run. */
let digestsTaken: Map<string, string | null | undefined> | null = null;

/**
 * Runs `fn` with each file's digest taken once: for work that only reads, such as restoring what a reopened session had
 * read and written, where the same file is checked once per read, per write and again by each tracker call. Nothing
 * may write a file inside it.
 */
export function withDigests<T>(fn: () => T): T {
  if (digestsTaken) return fn();
  digestsTaken = new Map();
  try {
    return fn();
  } finally {
    digestsTaken = null;
  }
}

/** Evidence is deliberately bounded to source-sized files. Unknown is distinct from absent. */
export function fileDigest(p: string): string | null | undefined {
  if (digestsTaken) {
    if (digestsTaken.has(p)) return digestsTaken.get(p);
    const d = digestOf(p);
    digestsTaken.set(p, d);
    return d;
  }
  return digestOf(p);
}

function digestOf(p: string): string | null | undefined {
  try {
    const st = fs.statSync(p);
    if (!st.isFile() || st.size > 4 * 1024 * 1024) return undefined;
    return createHash('sha256').update(fs.readFileSync(p)).digest('hex');
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? null : undefined;
  }
}

function same(c: { mtimeMs: number; size: number }, st: fs.Stats): boolean {
  return Math.abs(st.mtimeMs - c.mtimeMs) <= 1 && st.size === c.size;
}

/** Sorted, with overlapping and touching ranges joined. */
function merge(ranges: [number, number][]): [number, number][] {
  const sorted = ranges.slice().sort((a, b) => a[0] - b[0]);
  const out: [number, number][] = [];
  for (const [a, b] of sorted) {
    const last = out[out.length - 1];
    if (last && a <= last[1] + 1) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

/** "all 980 lines", or "lines 1-120, 300-410 of 980 (not read: 121-299, 411-980)". */
export function describeCoverage(ranges: [number, number][], total: number): string {
  const span = ([a, b]: [number, number]) => (a === b ? `${a}` : `${a}-${b}`);
  const missing: [number, number][] = [];
  let next = 1;
  for (const [a, b] of ranges) {
    if (a > next) missing.push([next, a - 1]);
    next = Math.max(next, b + 1);
  }
  if (next <= total) missing.push([next, total]);
  if (!missing.length) return `all ${total} lines`;
  return `lines ${ranges.map(span).join(', ')} of ${total} (not read: ${missing.map(span).join(', ')})`;
}
