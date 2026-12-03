import { closestHint, remapIndentLines, similarity } from './replace';

/**
 * The `apply_patch` format GPT models are trained on:
 *
 *   *** Begin Patch
 *   *** Update File: src/app.py
 *   @@ def main():
 *   -    old()
 *   +    new()
 *   *** End Patch
 *
 * Parsing is lenient about the wrappers models sometimes add (heredocs, missing markers,
 * blank context lines without their leading space); applying is strict about ambiguity.
 */

export interface Chunk {
  context?: string;
  hintLine?: number;
  oldLines: string[];
  oldKinds?: ('context' | 'del')[];
  newLines: string[];
  eof: boolean;
}

export type PatchOp =
  | { type: 'add'; path: string; content: string }
  | { type: 'delete'; path: string }
  | { type: 'update'; path: string; moveTo?: string; chunks: Chunk[] };

export class PatchError extends Error {}

const OP_RE = /^\*\*\* (Add File|Delete File|Update File): (.+)$/;

function normalizeUnifiedHeaders(text: string): string {
  const src = text.split('\n');
  const out: string[] = [];
  for (let idx = 0; idx < src.length; idx++) {
    const cur = src[idx];
    if (/^diff --git\s+/.test(cur) || /^index [0-9a-f]{6,}\.\.[0-9a-f]{6,}/.test(cur) || /^(?:new|deleted) file mode \d+/.test(cur)) {
      continue;
    }
    const mOld = /^--- (?:a\/)?([^\t\n]+?)(?:\t.*)?$/.exec(cur);
    const mNew = mOld && idx + 1 < src.length ? /^\+\+\+ (?:b\/)?([^\t\n]+?)(?:\t.*)?$/.exec(src[idx + 1]) : null;
    if (mOld && mNew) {
      const prevNonEmpty = [...out].reverse().find((l) => l.trim() !== '');
      if (prevNonEmpty && OP_RE.test(prevNonEmpty.trim())) {
        idx++;
        continue;
      }
      const oldP = mOld[1].trim();
      const newP = mNew[1].trim();
      idx++;
      if (oldP === '/dev/null') {
        out.push(`*** Add File: ${newP}`);
        while (idx + 1 < src.length && src[idx + 1].startsWith('@@')) idx++;
      } else if (newP === '/dev/null') {
        out.push(`*** Delete File: ${oldP}`);
        while (idx + 1 < src.length && (src[idx + 1].startsWith('@@') || src[idx + 1].startsWith('-') || src[idx + 1].startsWith('\\'))) idx++;
      } else {
        out.push(`*** Update File: ${oldP}`);
        if (newP !== oldP) out.push(`*** Move to: ${newP}`);
      }
      continue;
    }
    if (cur === '\\ No newline at end of file') continue;
    out.push(cur);
  }
  return out.join('\n');
}

export function parsePatch(input: string): PatchOp[] {
  let text = input.replace(/\r\n/g, '\n');
  const heredoc = /^\s*(?:apply_patch\s*)?<<\s*['"]?(\w+)['"]?\s*\n([\s\S]*?)\n\s*\1\s*$/.exec(text);
  if (heredoc) text = heredoc[2];
  text = text.replace(/^\s*```(?:diff|patch)?\s*\n/, '').replace(/\n```\s*$/, '');
  text = normalizeUnifiedHeaders(text);
  const lines = text.split('\n');
  let i = lines.findIndex((l) => l.trim() === '*** Begin Patch');
  i = i === -1 ? lines.findIndex((l) => OP_RE.test(l.trim())) : i + 1;
  if (i === -1) throw new PatchError('No patch operations found. Start with "*** Begin Patch" followed by "*** Update File: <path>", "*** Add File: <path>" or "*** Delete File: <path>".');

  const ops: PatchOp[] = [];
  while (i < lines.length) {
    const line = lines[i].trimEnd();
    if (line.trim() === '*** End Patch') break;
    if (!line.trim()) {
      i++;
      continue;
    }
    const m = OP_RE.exec(line.trim());
    if (!m) throw new PatchError(`Unexpected line ${i + 1}: "${line}". Expected "*** Add File:", "*** Update File:", "*** Delete File:" or "*** End Patch".`);
    const [, kind, rawPath] = m;
    const path = rawPath.trim();
    i++;
    if (kind === 'Delete File') {
      ops.push({ type: 'delete', path });
      continue;
    }
    if (kind === 'Add File') {
      const body: string[] = [];
      while (i < lines.length && !isOpLine(lines[i])) {
        const l = lines[i];
        body.push(l.startsWith('+') ? l.slice(1) : l);
        i++;
      }
      while (body.length && body[body.length - 1] === '' && !lines[i - 1]?.startsWith('+')) body.pop();
      ops.push({ type: 'add', path, content: body.length ? `${body.join('\n')}\n` : '' });
      continue;
    }
    let moveTo: string | undefined;
    const mv = /^\*\*\* Move to: (.+)$/.exec(lines[i]?.trim() ?? '');
    if (mv) {
      moveTo = mv[1].trim();
      i++;
    }
    const chunks: Chunk[] = [];
    let cur: Chunk | null = null;
    while (i < lines.length && !isOpLine(lines[i])) {
      const l = lines[i];
      if (!cur && ((l.startsWith('--- ') && lines[i + 1]?.startsWith('+++ ')) || (l.startsWith('+++ ') && lines[i - 1]?.startsWith('--- ')) || /^index [0-9a-f]{6,}\.\.[0-9a-f]{6,}/.test(l))) {
        i++;
        continue;
      }
      if (l.startsWith('@@')) {
        const rawCtx = l.slice(2).trim();
        const unified = /^-(\d+)(?:,\d+)?\s+\+\d+(?:,\d+)?\s*@@(.*)$/.exec(rawCtx);
        const ctx = (unified ? unified[2] : rawCtx.replace(/\s*@@$/, '')).trim();
        const hintLine = unified ? Number(unified[1]) : undefined;
        cur = { context: ctx || undefined, ...(hintLine ? { hintLine } : {}), oldLines: [], oldKinds: [], newLines: [], eof: false };
        chunks.push(cur);
      } else if (l.trim() === '*** End of File') {
        if (cur) cur.eof = true;
      } else {
        if (!cur) {
          cur = { oldLines: [], oldKinds: [], newLines: [], eof: false };
          chunks.push(cur);
        }
        if (l.startsWith('+')) cur.newLines.push(l.slice(1));
        else if (l.startsWith('-')) {
          cur.oldKinds!.push('del');
          cur.oldLines.push(l.slice(1));
        }
        else {
          const ctx = l.startsWith(' ') ? l.slice(1) : l;
          cur.oldLines.push(ctx);
          cur.oldKinds!.push('context');
          cur.newLines.push(ctx);
        }
      }
      i++;
    }
    for (const c of chunks) {
      while (c.oldLines.length && c.newLines.length && c.oldLines[c.oldLines.length - 1] === '' && c.newLines[c.newLines.length - 1] === '') {
        c.oldLines.pop();
        c.oldKinds!.pop();
        c.newLines.pop();
      }
    }
    const real = chunks.filter((c) => c.oldLines.length || c.newLines.length);
    if (!real.length && !moveTo) throw new PatchError(`Update for ${path} contains no changes.`);
    ops.push({ type: 'update', path, moveTo, chunks: real });
  }
  if (!ops.length) throw new PatchError('The patch contains no operations.');
  return ops;
}

function isOpLine(line: string): boolean {
  const t = line.trim();
  return t === '*** End Patch' || OP_RE.test(t);
}

const PUNCT: Record<string, string> = {
  '‐': '-',
  '‑': '-',
  '‒': '-',
  '–': '-',
  '—': '-',
  '―': '-',
  '−': '-',
  '‘': "'",
  '’': "'",
  '‚': "'",
  '‛': "'",
  '“': '"',
  '”': '"',
  '„': '"',
  '‟': '"',
  ' ': ' ',
  ' ': ' ',
  ' ': ' ',
  ' ': ' ',
  ' ': ' ',
};

function normPunct(s: string): string {
  return s.replace(/[‐-―−‘-‟     ]/g, (c) => PUNCT[c] ?? c).trim();
}

const PASSES: ((s: string) => string)[] = [(s) => s, (s) => s.trimEnd(), (s) => s.trim(), normPunct];

function matchesAt(lines: string[], pattern: string[], at: number, f: (s: string) => string): boolean {
  for (let k = 0; k < pattern.length; k++) if (f(lines[at + k]) !== f(pattern[k])) return false;
  return true;
}

/** Find `pattern` in `lines` at or after `start`, trying progressively looser comparisons. */
export function seekSequence(lines: string[], pattern: string[], start: number, eof: boolean): number {
  return seekSequenceWithPass(lines, pattern, start, eof).index;
}

function seekSequenceWithPass(lines: string[], pattern: string[], start: number, eof: boolean) {
  const hits: number[] = [];
  if (!pattern.length) return { index: start, pass: 0, hits };
  const last = lines.length - pattern.length;
  for (const from of start ? [start, 0] : [0]) {
    for (const [pass, f] of PASSES.entries()) {
      if (from === start && eof && last >= start && matchesAt(lines, pattern, last, f)) return { index: last, pass, hits };
      for (let i = from; i <= last && hits.length < 2; i++) {
        if (!matchesAt(lines, pattern, i, f)) continue;
        if (from === start && pass < 2) return { index: i, pass, hits };
        hits.push(i);
      }
      if (hits.length) return { index: hits.length === 1 ? hits[0] : -1, pass, hits };
    }
  }
  return { index: -1, pass: -1, hits };
}

function seekAnchor(lines: string[], pattern: string[], kinds: Chunk['oldKinds'], from: number) {
  const hits: { at: number; len: number }[] = [];
  const trimmed = pattern.map(s => s.trim());
  if (pattern.length < 3 || !trimmed[0] || !trimmed.at(-1)) return hits;
  const deletes = pattern.filter((_, k) => !kinds || kinds[k] === 'del').map(normPunct);
  const expected = trimmed.join('\n');
  for (let at = from; at < lines.length && hits.length < 2; at++) {
    if (lines[at].trim() !== trimmed[0]) continue;
    for (const len of [pattern.length, pattern.length - 1, pattern.length + 1]) {
      if (lines[at + len - 1]?.trim() !== trimmed.at(-1)) continue;
      const span = lines.slice(at, at + len);
      let deleted = 0;
      for (const line of span) if (normPunct(line) === deletes[deleted]) deleted++;
      if (deleted === deletes.length && similarity(expected, span.map(s => s.trim()).join('\n')) >= 0.85) {
        hits.push({ at, len });
        break;
      }
    }
  }
  return hits;
}

/** Apply update chunks to file content; throws PatchError with the lines it could not find. */
export function applyChunks(content: string, chunks: Chunk[], path: string): string {
  return applyChunksDetailed(content, chunks, path).content;
}

export function applyChunksDetailed(
  content: string,
  chunks: Chunk[],
  path: string,
): { content: string; ranges: { start: number; end: number }[] } {
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  let lines = content.replace(/\r\n/g, '\n').split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines = lines.slice(0, -1);
  const normalized = lines.join('\n');
  const replacements: [number, number, string[]][] = [];
  let cursor = 0;
  for (const chunk of chunks) {
    if (chunk.context) {
      const { index: at, hits } = seekSequenceWithPass(lines, [chunk.context], cursor, false);
      if (at === -1) {
        if (hits.length > 1) {
          const near = chunk.hintLine !== undefined ? hits.filter((h) => Math.abs(h + 1 - chunk.hintLine!) <= 20) : [];
          const far = chunk.hintLine !== undefined && hits.every((h) => near.includes(h) || Math.abs(h + 1 - chunk.hintLine!) > 50);
          if (near.length === 1 && far) {
            cursor = near[0] + 1;
          } else {
            const locs = hits.slice(0, 8).map((i) => i + 1).join(', ');
            throw new PatchError(`Context "${chunk.context}" in ${path} matches multiple locations (lines ${locs}). Include surrounding context lines in the hunk to disambiguate.`);
          }
        } else {
          throw new PatchError(`Failed to find context "${chunk.context}" in ${path}.${closestHint(normalized, chunk.context, 'the @@ context or hunk')}`);
        }
      } else {
        cursor = at + 1;
      }
    }
    if (!chunk.oldLines.length) {
      const at = chunk.context ? cursor : chunk.hintLine ? Math.max(0, Math.min(lines.length, chunk.hintLine - 1)) : lines.length;
      replacements.push([at, 0, chunk.newLines]);
      continue;
    }
    let pattern = chunk.oldLines;
    let replacement = chunk.newLines;
    let match = seekSequenceWithPass(lines, pattern, cursor, chunk.eof);
    if (match.index === -1 && !match.hits.length && pattern[pattern.length - 1] === '') {
      pattern = pattern.slice(0, -1);
      if (replacement[replacement.length - 1] === '') replacement = replacement.slice(0, -1);
      match = seekSequenceWithPass(lines, pattern, cursor, chunk.eof);
    }
    let { index: at, hits } = match;
    let len = pattern.length;
    if (at === -1 && !hits.length) {
      const anchors = seekAnchor(lines, pattern, chunk.oldKinds, chunk.context ? cursor : 0);
      if (anchors.length === 1) ({ at, len } = anchors[0]);
      else hits = anchors.map(a => a.at);
    }
    if (at === -1 && hits.length > 1 && chunk.hintLine !== undefined) {
      const near = hits.filter((h) => Math.abs(h + 1 - chunk.hintLine!) <= 20);
      const far = hits.every((h) => near.includes(h) || Math.abs(h + 1 - chunk.hintLine!) > 50);
      if (near.length === 1 && far) at = near[0];
    }
    if (at === -1) {
      if (hits.length > 1) {
        const locs = hits.slice(0, 8).map((i) => i + 1).join(', ');
        throw new PatchError(
          `Hunk matches multiple locations in ${path} (lines ${locs}):\n${chunk.oldLines.map((l) => `  ${l}`).join('\n')}\nAdd an "@@ <header>" line or 3 surrounding context lines to disambiguate.`,
        );
      }
      throw new PatchError(
        `Failed to find the expected lines in ${path}:\n${chunk.oldLines.map((l) => `  ${l}`).join('\n')}\n${closestHint(normalized, pattern.join('\n'), 'the patch hunk').trimStart()}`,
      );
    }
    if (match.pass >= 2 || match.index < 0) replacement = remapIndentLines(replacement, pattern, lines.slice(at, at + len));
    replacements.push([at, len, replacement]);
    cursor = at + len;
  }
  const asc = [...replacements].sort((a, b) => a[0] - b[0]);
  const ranges: { start: number; end: number }[] = [];
  let delta = 0;
  for (const [at, len, seg] of asc) {
    const start = at + delta + 1;
    const end = seg.length > 0 ? start + seg.length - 1 : Math.max(1, start);
    ranges.push({ start, end });
    delta += seg.length - len;
  }
  replacements.sort((a, b) => b[0] - a[0]);
  for (const [at, len, seg] of replacements) lines.splice(at, len, ...seg);
  return { content: `${lines.join(eol)}${eol}`, ranges };
}
