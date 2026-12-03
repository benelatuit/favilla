import fs from 'node:fs';
import { structuredPatch } from 'diff';
import type { DiffFile } from '../types';
import { parseVirtualImageId } from '../context/images';
import { outsideArgs, sensitivePathReason } from '../guard/guard';
import { displayPath, normalizeForCompare, resolvePath } from '../util/paths';
import { countLines, type TextEncoding } from '../util/text';
import { checkBrokenReferences, formatDiagnostics, syntaxCheck } from './diagnostics';
import { makeDiff } from './diffutil';
import {
  changedRegions,
  err,
  firstChangedLine,
  plainReadPath,
  readText,
  staleEdit,
  suggest,
  unreadOptions,
  unwritable,
  writeText,
} from './fs-tools';
import { applyChunks, parsePatch, PatchError, type PatchOp } from './patch';
import { applyReplace } from './replace';
import type { ToolDef } from './types';
import { snapshotMissingDirs, workspaceLayoutNote } from './workspace-layout';

const EARLY_EDIT_NEW_FLOOR = 120;
const EARLY_EDIT_MAX_BYTES = 2 * 1024 * 1024;

type ScannedJsonField =
  | { kind: 'string'; value: string; closed: true }
  | { kind: 'string'; rawLen: number; closed: false }
  | { kind: 'primitive'; raw: string; closed: boolean }
  | { kind: 'complex'; closed: boolean };

function scanJsonString(raw: string, quoteIdx: number): { value: string; end: number; closed: true } | { rawLen: number; closed: false } {
  let i = quoteIdx + 1;
  let hasEscape = false;
  while (i < raw.length) {
    const ch = raw.charCodeAt(i);
    if (ch === 34) {
      const slice = raw.slice(quoteIdx + 1, i);
      if (!hasEscape) return { value: slice, end: i + 1, closed: true };
      try {
        return { value: JSON.parse(raw.slice(quoteIdx, i + 1)) as string, end: i + 1, closed: true };
      } catch {
        return { rawLen: i - quoteIdx - 1, closed: false };
      }
    }
    if (ch === 92) {
      hasEscape = true;
      i += 2;
      continue;
    }
    i++;
  }
  return { rawLen: Math.max(0, raw.length - quoteIdx - 1), closed: false };
}

function skipBalancedJson(raw: string, start: number): { end: number; closed: boolean } {
  let depth = 0;
  let i = start;
  while (i < raw.length) {
    const ch = raw.charCodeAt(i);
    if (ch === 34) {
      const s = scanJsonString(raw, i);
      if (!s.closed) return { end: raw.length, closed: false };
      i = s.end;
      continue;
    }
    if (ch === 123 || ch === 91) depth++;
    else if (ch === 125 || ch === 93) {
      depth--;
      if (depth === 0) return { end: i + 1, closed: true };
    }
    i++;
  }
  return { end: raw.length, closed: false };
}

function scanTopLevelEditFields(raw: string): Map<string, ScannedJsonField> | null {
  const fields = new Map<string, ScannedJsonField>();
  let i = 0;
  while (i < raw.length && /\s/.test(raw[i])) i++;
  if (raw[i] !== '{') return null;
  i++;
  while (i < raw.length) {
    while (i < raw.length && /\s/.test(raw[i])) i++;
    if (i >= raw.length || raw[i] === '}') break;
    if (raw[i] !== '"') return fields;
    const keyRes = scanJsonString(raw, i);
    if (!keyRes.closed) return fields;
    const key = keyRes.value;
    i = keyRes.end;
    while (i < raw.length && /\s/.test(raw[i])) i++;
    if (raw[i] !== ':') return fields;
    i++;
    while (i < raw.length && /\s/.test(raw[i])) i++;
    if (i >= raw.length) return fields;
    const vch = raw[i];
    if (vch === '"') {
      const valRes = scanJsonString(raw, i);
      if (!valRes.closed) {
        fields.set(key, { kind: 'string', rawLen: valRes.rawLen, closed: false });
        return fields;
      }
      fields.set(key, { kind: 'string', value: valRes.value, closed: true });
      i = valRes.end;
    } else if (vch === '[' || vch === '{') {
      const skipped = skipBalancedJson(raw, i);
      fields.set(key, { kind: 'complex', closed: skipped.closed });
      if (!skipped.closed) return fields;
      i = skipped.end;
    } else {
      const start = i;
      while (i < raw.length && !/[\s,}]/.test(raw[i])) i++;
      const closed = i < raw.length;
      fields.set(key, { kind: 'primitive', raw: raw.slice(start, i), closed });
      if (!closed) return fields;
    }
    while (i < raw.length && /\s/.test(raw[i])) i++;
    if (raw[i] === ',') {
      i++;
      continue;
    }
    break;
  }
  return fields;
}

/**
 * Inspect an in-flight streaming `edit` JSON payload once `path` and `old_string` are closed and `new_string` has
 * passed `EARLY_EDIT_NEW_FLOOR` chars:
 * - `ready: false` while waiting for `path`/`old_string` to close or `new_string` to pass the floor.
 * - `ready: true, error: null` when the edit matches (across all 6 `applyReplace` strategies) or cannot be safely rejected early.
 * - `ready: true, error: string` when the file is missing or `old_string` misses every strategy in `applyReplace`.
 */
export function probeStreamingEditMiss(
  rawJson: string,
  cwd: string,
  opts: { priorChangedAbs?: ReadonlySet<string>; confine?: boolean } = {},
): { ready: boolean; error: string | null } {
  const fields = scanTopLevelEditFields(rawJson);
  if (!fields) return { ready: false, error: null };
  const pathField = fields.get('path') ?? fields.get('file_path');
  if (fields.has('edits')) {
    if (!pathField || pathField.kind !== 'string' || !pathField.closed) return { ready: false, error: null };
    const editsField = fields.get('edits');
    if (editsField?.closed || rawJson.length < EARLY_EDIT_NEW_FLOOR) return { ready: false, error: null };
    const rawPath = pathField.value;
    if (!rawPath || parseVirtualImageId(rawPath)) return { ready: true, error: null };
    const abs = resolvePath(cwd, rawPath);
    if (opts.priorChangedAbs?.has(normalizeForCompare(abs))) return { ready: true, error: null };
    if (outsideArgs({ path: rawPath }, cwd, cwd) || sensitivePathReason(abs, cwd)) return { ready: true, error: null };
    try {
      if (!fs.existsSync(abs)) {
        const shown = displayPath(cwd, abs);
        return {
          ready: true,
          error: `File not found: ${shown}.${suggest(abs, cwd)}\n(Stopped streaming edits batch early once target path missed.)`,
        };
      }
    } catch {
      /* ignore stat errors */
    }
    return { ready: true, error: null };
  }
  const oldField = fields.get('old_string') ?? fields.get('old');
  const newField = fields.get('new_string') ?? fields.get('new');
  if (!pathField || pathField.kind !== 'string' || !pathField.closed) return { ready: false, error: null };
  if (!oldField || oldField.kind !== 'string' || !oldField.closed) return { ready: false, error: null };
  if (!newField || newField.kind !== 'string' || newField.closed || newField.rawLen < EARLY_EDIT_NEW_FLOOR) {
    return { ready: false, error: null };
  }
  const rawPath = pathField.value;
  const oldStr = oldField.value;
  if (!rawPath || !oldStr) return { ready: true, error: null };
  if (parseVirtualImageId(rawPath)) return { ready: true, error: null };
  const abs = resolvePath(cwd, rawPath);
  if (opts.priorChangedAbs?.has(normalizeForCompare(abs))) return { ready: true, error: null };
  if (outsideArgs({ path: rawPath }, cwd, cwd) || sensitivePathReason(abs, cwd)) return { ready: true, error: null };
  const shown = displayPath(cwd, abs);
  try {
    if (!fs.existsSync(abs)) {
      // Let degenerate short-placeholder token loops reach RepeatWatch so the whole looping turn is dropped cleanly.
      if (!oldStr.includes('\n') && oldStr.length < 16) return { ready: true, error: null };
      return {
        ready: true,
        error: `File not found: ${shown}.${suggest(abs, cwd)}\n(Stopped streaming new_string early once target path missed.)`,
      };
    }
    const st = fs.statSync(abs);
    if (!st.isFile() || st.size > EARLY_EDIT_MAX_BYTES) return { ready: true, error: null };
    const { text } = readText(abs);
    const lf = text.replace(/\r\n/g, '\n');
    const allField = fields.get('replace_all') ?? fields.get('replaceAll') ?? fields.get('all');
    const explicitAll =
      allField?.kind === 'primitive' && allField.closed
        ? allField.raw === 'true'
          ? true
          : allField.raw === 'false'
            ? false
            : undefined
        : undefined;
    const probeNew = oldStr === '\0' ? '\0\0' : '\0';
    const r = applyReplace(lf, oldStr, probeNew, explicitAll ?? true);
    if (!r.ok) {
      return {
        ready: true,
        error: `${r.error}\n(Stopped streaming new_string early once old_string missed.)`,
      };
    }
    return { ready: true, error: null };
  } catch {
    return { ready: true, error: null };
  }
}

export interface PatchInput {
  patch: string;
}

interface Planned {
  op: PatchOp;
  abs: string;
  dest?: string;
  original?: Buffer;
  before: string | null;
  after: string | null;
  bom: boolean;
  encoding: TextEncoding;
}

export const patchTool: ToolDef<PatchInput> = {
  kind: 'patch',
  readOnly: false,
  title: (i) => {
    const files = [...i.patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map((m) => m[1].trim());
    return `Patch ${files.slice(0, 3).join(', ')}${files.length > 3 ? ` +${files.length - 3}` : ''}`;
  },
  async execute(input, ctx) {
    let ops: PatchOp[];
    try {
      ops = parsePatch(input.patch);
    } catch (e) {
      return err(`Invalid patch: ${(e as Error).message}`);
    }
    const planned: Planned[] = [];
    const problems: string[] = [];
    const failedPaths = new Set<string>();
    const hasStructuralOp = ops.some((op) => op.type === 'delete' || (op.type === 'update' && !!op.moveTo));
    const state = new Map<string, { text: string | null; bom: boolean; encoding: TextEncoding }>();
    const current = (abs: string): { text: string | null; bom: boolean; encoding: TextEncoding; buf?: Buffer } => state.get(abs) ?? (fs.existsSync(abs) ? readText(abs) : { text: null, bom: false, encoding: 'utf8' as const });
    for (const op of ops) {
      const abs = resolvePath(ctx.cwd, op.path);
      const shown = displayPath(ctx.cwd, abs);
      const destAbs = op.type === 'update' && op.moveTo ? resolvePath(ctx.cwd, op.moveTo) : undefined;
      const refused = ctx.mayChange?.(abs) ?? (destAbs ? ctx.mayChange?.(destAbs) : null);
      if (refused) {
        problems.push(refused);
        failedPaths.add(normalizeForCompare(abs));
        if (destAbs) failedPaths.add(normalizeForCompare(destAbs));
        continue;
      }
      let staleWhy: string | null = null;
      for (const target of destAbs ? [abs, destAbs] : [abs]) {
        staleWhy = staleEdit(ctx, target, false);
        if (staleWhy) break;
      }
      if (staleWhy) {
        if (ops.length === 1 || hasStructuralOp) return err(staleWhy);
        problems.push(staleWhy);
        failedPaths.add(normalizeForCompare(abs));
        if (destAbs) failedPaths.add(normalizeForCompare(destAbs));
        continue;
      }
      if (failedPaths.has(normalizeForCompare(abs)) || (destAbs && failedPaths.has(normalizeForCompare(destAbs)))) {
        failedPaths.add(normalizeForCompare(abs));
        if (destAbs) failedPaths.add(normalizeForCompare(destAbs));
        continue;
      }
      try {
        if (op.type === 'delete') {
          const staged = state.get(abs);
          if (staged ? staged.text === null : !fs.existsSync(abs)) throw new PatchError(`Cannot delete ${shown}: file not found.`);
          planned.push({ op, abs, original: staged ? undefined : fs.readFileSync(abs), before: staged?.text ?? null, after: null, bom: false, encoding: 'utf8' });
          state.set(abs, { text: null, bom: false, encoding: 'utf8' });
          continue;
        }
        const now = current(abs);
        if (op.type === 'add') {
          if (now.text) throw new PatchError(`${shown} already exists; use "*** Update File:" to change it.`);
          planned.push({ op, abs, original: now.buf, before: now.text === null ? null : '', after: op.content, bom: false, encoding: 'utf8' });
          state.set(abs, { text: op.content, bom: false, encoding: 'utf8' });
        } else {
          if (now.text === null) throw new PatchError(`Cannot update ${shown}: file not found.${suggest(abs, ctx.cwd)}`);
          const after = op.chunks.length ? applyChunks(now.text, op.chunks, shown) : now.text;
          const lost = unwritable(shown, after, now.encoding);
          if (lost) throw new PatchError(lost);
          const dest = destAbs;
          planned.push({ op, abs, original: now.buf, dest, before: now.text, after, bom: now.bom, encoding: now.encoding });
          if (dest) {
            state.set(abs, { text: null, bom: false, encoding: 'utf8' });
            state.set(dest, { text: after, bom: now.bom, encoding: now.encoding });
          } else state.set(abs, { text: after, bom: now.bom, encoding: now.encoding });
        }
      } catch (e) {
        problems.push((e as Error).message);
        failedPaths.add(normalizeForCompare(abs));
        if (destAbs) failedPaths.add(normalizeForCompare(destAbs));
      }
    }
    const toApply =
      problems.length === 0
        ? planned
        : !hasStructuralOp && ops.length >= 2
          ? planned.filter((p) => !failedPaths.has(normalizeForCompare(p.abs)) && (!p.dest || !failedPaths.has(normalizeForCompare(p.dest))))
          : [];
    if (problems.length && !toApply.length) return err(`Patch not applied; no files were changed.\n${problems.join('\n')}`);

    const summary: string[] = [];
    const diffs: DiffFile[] = [];
    const diagnostics: string[] = [];
    const updates = new Map<string, { before: string; after: string; hadSyntaxErr: boolean }>();
    const layoutNotes = new Set<string>();
    const missingByTarget = new Map<string, string[]>();
    for (const p of toApply) {
      if (p.op.type === 'delete') continue;
      const target = p.dest ?? p.abs;
      if (p.op.type === 'add' || p.dest) missingByTarget.set(target, snapshotMissingDirs(ctx.cwd, target));
    }
    for (const p of toApply) {
      const shown = displayPath(ctx.cwd, p.abs);
      ctx.checkpoints.capture(ctx.turn, p.abs);
      const previous = p.original ?? (p.before === null ? null : fs.readFileSync(p.abs));
      if (p.op.type === 'delete') {
        fs.rmSync(p.abs, { force: true });
        ctx.checkpoints.written?.(ctx.turn, p.abs, previous, null, ctx.sessionId);
        ctx.files.forget(p.abs);
        const diff = makeDiff(shown, previous, null, 'delete');
        summary.push(`D ${shown}`);
        diffs.push(diff);
        continue;
      }
      const target = p.dest ?? p.abs;
      if (p.dest) ctx.checkpoints.capture(ctx.turn, p.dest);
      const caseOnly = !!p.dest && p.dest !== p.abs && p.dest.toLowerCase() === p.abs.toLowerCase();
      const hadCoverage = !p.dest && p.before !== null && p.after !== null && ctx.files.hasCurrentCoverage(target);
      if (caseOnly) fs.renameSync(p.abs, target);
      const bytes = writeText(target, p.after ?? '', p.bom, p.encoding);
      ctx.checkpoints.written?.(ctx.turn, target, p.dest && !caseOnly ? null : previous, bytes, ctx.sessionId);
      if (!p.dest && p.before !== null && p.after !== null) {
        ctx.files.recordEdit(target, firstChangedLine(p.before.replace(/\r\n/g, '\n'), p.after.replace(/\r\n/g, '\n')), countLines(p.after), hadCoverage, bytes);
      } else {
        ctx.files.recordWrite(target, bytes);
        if (p.op.type === 'add' && p.after && plainReadPath(target)) {
          const addedLines = p.after.replace(/\r\n/g, '\n').split('\n');
          if (addedLines[addedLines.length - 1] === '') addedLines.pop();
          if (addedLines.length >= 20 && addedLines.every((l) => l.length <= 2000)) {
            ctx.files.recordSnapshot?.(target, ctx.callId, 1, addedLines.length, addedLines);
          }
        }
      }
      if (p.dest && p.dest !== p.abs) {
        if (!caseOnly) {
          fs.rmSync(p.abs, { force: true });
          ctx.checkpoints.written?.(ctx.turn, p.abs, previous, null, ctx.sessionId);
        }
        ctx.files.forget(p.abs);
      }
      const targetShown = displayPath(ctx.cwd, target);
      const diff = makeDiff(shown, previous, bytes, p.op.type === 'add' ? 'add' : p.dest ? 'move' : 'update', p.dest ? targetShown : undefined);
      diffs.push(diff);
      const totalAfter = countLines(p.after ?? '');
      let locTag = '';
      if (p.op.type === 'add') {
        locTag = ` (${totalAfter} line${totalAfter === 1 ? '' : 's'})`;
      } else if (p.before !== null && p.after !== null) {
        const net = structuredPatch('a', 'b', p.before.replace(/\r\n/g, '\n'), p.after.replace(/\r\n/g, '\n'), undefined, undefined, { context: 0 } as never) as { hunks: { newStart: number; newLines: number }[] } | undefined;
        const spans = (net?.hunks ?? []).map((h) => {
          const end = h.newLines > 0 ? h.newStart + h.newLines - 1 : h.newStart;
          return h.newStart === end ? `${h.newStart}` : `${h.newStart}-${end}`;
        });
        if (spans.length) {
          locTag = ` (line${spans.length === 1 && !spans[0].includes('-') ? '' : 's'} ${spans.slice(0, 4).join(', ')}${spans.length > 4 ? `, +${spans.length - 4} more` : ''})`;
        }
      }
      summary.push(`${p.op.type === 'add' ? 'A' : 'M'} ${targetShown}${locTag}`);
      const errs = await syntaxCheck(target, p.after ?? '');
      if (errs.length) diagnostics.push(formatDiagnostics(targetShown, errs).trim());
      if (!p.dest && p.op.type === 'update' && p.before !== null && p.after !== null) {
        updates.set(target, { before: updates.get(target)?.before ?? p.before, after: p.after, hadSyntaxErr: errs.length > 0 });
      }
      if (p.op.type === 'add' || (p.dest && !caseOnly)) {
        const note = workspaceLayoutNote(ctx.cwd, target, true, missingByTarget.get(target) ?? []);
        if (note) layoutNotes.add(note.trim());
      }
    }
    const radar = unreadOptions(ctx, new Set([...updates.keys()].map(normalizeForCompare)));
    const regionPreviews: string[] = [];
    for (const [target, u] of updates) {
      if (state.get(target)?.text !== u.after) continue;
      if (!u.hadSyntaxErr) {
        const note = await checkBrokenReferences(ctx.cwd, target, u.before, u.after, radar);
        if (note) diagnostics.push(note.trim());
      }
      if (!problems.length && updates.size <= 3) {
        const region = changedRegions(u.before.replace(/\r\n/g, '\n'), u.after.replace(/\r\n/g, '\n'), !u.hadSyntaxErr);
        if (region) {
          const targetShown = displayPath(ctx.cwd, target);
          regionPreviews.push(updates.size === 1 ? `The edited region now reads:\n${region}` : `==> ${targetShown} <==\n${region}`);
        }
      }
    }
    const extra = [...regionPreviews, ...diagnostics, ...layoutNotes];
    if (problems.length) {
      return {
        content: `Partially applied patch (${summary.length} file${summary.length === 1 ? '' : 's'} updated; ${problems.length} failed and left untouched):\n${summary.join('\n')}\n\nFailed section${problems.length === 1 ? '' : 's'} (patch or edit only ${problems.length === 1 ? 'this file' : 'these files'} next):\n${problems.join('\n')}${extra.length ? `\n\n${extra.join('\n\n')}` : ''}`,
        isError: true,
        display: { kind: 'diff', files: diffs },
      };
    }
    return {
      content: `Success. Updated the following files:\n${summary.join('\n')}${extra.length ? `\n\n${extra.join('\n\n')}` : ''}`,
      display: { kind: 'diff', files: diffs },
    };
  },
};
