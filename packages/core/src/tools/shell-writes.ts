import fs from 'node:fs';
import path from 'node:path';
import { scratchDir } from '../prompt/system';
import { decodeFile, isProbablyBinary } from '../util/text';
import { displayPath, isInside, normalizeForCompare, resolvePath } from '../util/paths';
import { checkBrokenReferences, formatDiagnostics, syntaxCheck } from './diagnostics';
import type { ToolContext } from './types';
import { workspaceLayoutNote } from './workspace-layout';

const IGNORED_DIRS = new Set([
  '.git',
  '.hg',
  '.svn',
  'node_modules',
  'vendor',
  'dist',
  'build',
  'out',
  'target',
  'coverage',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.tox',
  '.nox',
  '.venv',
  'venv',
  'env',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.turbo',
  '.cache',
  '.parcel-cache',
  '.favilla',
  '.worktrees',
]);

const IGNORED_EXTS = new Set([
  '.pyc',
  '.pyo',
  '.pyd',
  '.so',
  '.dll',
  '.dylib',
  '.exe',
  '.o',
  '.obj',
  '.a',
  '.lib',
  '.class',
  '.jar',
  '.wasm',
  '.tsbuildinfo',
  '.log',
  '.lock',
  '.sqlite',
  '.sqlite3',
  '.db',
  '.db-shm',
  '.db-wal',
]);

const IGNORED_BASENAMES = new Set([
  '.ds_store',
  'thumbs.db',
  '.coverage',
  'pnpm-lock.yaml',
  'package-lock.json',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  'cargo.lock',
  'poetry.lock',
  'uv.lock',
  'go.sum',
]);

const MAX_WALK_FILES = 800;
const MAX_WALK_DEPTH = 6;
const MAX_CAPTURE_TEXT_BYTES = 256_000;
const MAX_DIAGNOSE_FILES = 8;
const MAX_RECORD_FILES = 32;

const WRITE_HINT_RE =
  /(?:>>?|<<|\b(?:tee|sed|perl|ruby|awk|cp|mv|patch|gofmt|rustfmt|prettier|eslint|ruff|black)\b|\.write(?:_text|_bytes|FileSync|File)?\s*\(|\bopen\s*\([^)]*['"][wa+]|os\.replace|shutil\.(?:copy|move))/;

const PATH_TOKEN_RE =
  /(?:['"`])([A-Za-z0-9_./\\-]+?\.[A-Za-z][A-Za-z0-9]{0,7})(?:['"`])|(?:>{1,2}\s*|\b(?:tee|cp|mv)\s+(?:-\w+\s+)*)([A-Za-z0-9_./\\-]+?\.[A-Za-z][A-Za-z0-9]{0,7})\b|\b([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\.[A-Za-z][A-Za-z0-9]{0,7})\b/g;

interface FileStamp {
  mtimeMs: number;
  size: number;
  ctimeMs?: number;
}

export interface ShellWorkspaceSnapshot {
  workspaceRoot: string;
  scratchNorm: string;
  complete: boolean;
  stamps: Map<string, FileStamp>;
  candidateAbs: Set<string>;
  beforeTexts: Map<string, string>;
  beforeBufs: Map<string, Buffer>;
}

function shouldIgnoreFile(base: string): boolean {
  const lower = base.toLowerCase();
  if (IGNORED_BASENAMES.has(lower)) return true;
  if (lower.startsWith('.env')) return false;
  const ext = path.extname(lower);
  if (IGNORED_EXTS.has(ext)) return true;
  return false;
}

function walkWorkspace(
  root: string,
  scratchNorm: string,
  into: Map<string, FileStamp>,
): boolean {
  let count = 0;
  let capped = false;

  const visit = (dir: string, depth: number) => {
    if (capped || depth > MAX_WALK_DEPTH) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (capped) return;
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        if (IGNORED_DIRS.has(e.name) || (e.name.startsWith('.') && e.name !== '.github' && e.name !== '.vscode')) continue;
        const fullDir = path.join(dir, e.name);
        if (normalizeForCompare(fullDir).startsWith(scratchNorm)) continue;
        visit(fullDir, depth + 1);
        continue;
      }
      if (!e.isFile()) continue;
      if (shouldIgnoreFile(e.name)) continue;
      const full = path.join(dir, e.name);
      const norm = normalizeForCompare(full);
      if (norm.startsWith(scratchNorm)) continue;
      try {
        const st = fs.statSync(full);
        into.set(full, { mtimeMs: st.mtimeMs, size: st.size, ctimeMs: st.ctimeMs });
        count++;
        if (count >= MAX_WALK_FILES) {
          capped = true;
          return;
        }
      } catch {
        // Ignore transient files disappearing mid-scan.
      }
    }
  };

  visit(root, 0);
  return !capped;
}

function extractCandidatePaths(
  command: string,
  workspaceRoot: string,
  commandCwd: string,
  scratchNorm: string,
): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  PATH_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = PATH_TOKEN_RE.exec(command)) !== null) {
    const raw = (m[1] || m[2] || m[3] || '').trim();
    if (!raw || raw.startsWith('http://') || raw.startsWith('https://') || raw.includes('*')) continue;
    for (const base of [commandCwd, workspaceRoot]) {
      const abs = resolvePath(base, raw);
      if (!isInside(workspaceRoot, abs)) continue;
      const norm = normalizeForCompare(abs);
      if (norm.startsWith(scratchNorm) || seen.has(norm)) continue;
      const parts = path.relative(workspaceRoot, abs).split(/[\\/]/);
      if (parts.some((seg) => IGNORED_DIRS.has(seg))) continue;
      if (shouldIgnoreFile(path.basename(abs))) continue;
      seen.add(norm);
      found.push(abs);
      if (found.length >= 24) return found;
    }
  }
  return found;
}

function readUtf8IfText(abs: string, maxBytes = MAX_CAPTURE_TEXT_BYTES): { text: string; buf: Buffer } | null {
  try {
    const st = fs.statSync(abs);
    if (!st.isFile() || st.size > maxBytes) return null;
    const buf = fs.readFileSync(abs);
    if (isProbablyBinary(buf)) return null;
    const dec = decodeFile(buf);
    if (dec.encoding === 'unknown') return null;
    return { text: dec.text.replace(/^\ufeff/, ''), buf };
  } catch {
    return null;
  }
}

export function snapshotWorkspaceForShell(
  workspaceRoot: string,
  commandCwd: string,
  command: string,
  ctx: Pick<ToolContext, 'checkpoints' | 'turn'>,
): ShellWorkspaceSnapshot {
  const scratchNorm = normalizeForCompare(scratchDir(workspaceRoot));
  const stamps = new Map<string, FileStamp>();
  const complete = walkWorkspace(workspaceRoot, scratchNorm, stamps);
  const candidates = extractCandidatePaths(command, workspaceRoot, commandCwd, scratchNorm);
  const candidateAbs = new Set<string>(candidates);
  const beforeTexts = new Map<string, string>();
  const beforeBufs = new Map<string, Buffer>();

  for (const abs of candidates) {
    if (!stamps.has(abs)) {
      try {
        const st = fs.statSync(abs);
        if (st.isFile()) stamps.set(abs, { mtimeMs: st.mtimeMs, size: st.size, ctimeMs: st.ctimeMs });
      } catch {
        // Candidate may be a file about to be created.
      }
    }
  }

  if (WRITE_HINT_RE.test(command)) {
    let captured = 0;
    for (const abs of candidates) {
      if (captured >= 12) break;
      if (!stamps.has(abs)) {
        captured++;
        continue;
      }
      const read = readUtf8IfText(abs);
      if (read) {
        beforeTexts.set(normalizeForCompare(abs), read.text);
        beforeBufs.set(normalizeForCompare(abs), read.buf);
      }
      captured++;
    }
  }

  return { workspaceRoot, scratchNorm, complete, stamps, candidateAbs, beforeTexts, beforeBufs };
}

export interface ShellWriteEffects {
  writtenAbs: string[];
  writtenDisplay: string[];
  diagnosticsSuffix: string;
}

export async function collectShellWriteEffects(
  snap: ShellWorkspaceSnapshot,
  ctx: ToolContext,
): Promise<ShellWriteEffects> {
  const afterStamps = new Map<string, FileStamp>();
  if (snap.complete) {
    walkWorkspace(snap.workspaceRoot, snap.scratchNorm, afterStamps);
  }
  for (const abs of snap.candidateAbs) {
    if (!afterStamps.has(abs)) {
      try {
        const st = fs.statSync(abs);
        if (st.isFile()) afterStamps.set(abs, { mtimeMs: st.mtimeMs, size: st.size });
      } catch {
        // Not created or deleted.
      }
    }
  }

  // Norm-keyed lookup of pre-run stamps so case normalization on Windows stays consistent.
  const prevByNorm = new Map<string, { abs: string; stamp: FileStamp }>();
  for (const [abs, stamp] of snap.stamps) {
    prevByNorm.set(normalizeForCompare(abs), { abs, stamp });
  }

  const changed: { abs: string; created: boolean }[] = [];
  for (const [abs, cur] of afterStamps) {
    const norm = normalizeForCompare(abs);
    const prev = prevByNorm.get(norm);
    if (!prev) {
      changed.push({ abs, created: true });
      continue;
    }
    if (cur.size === prev.stamp.size && cur.mtimeMs === prev.stamp.mtimeMs) continue;
    const beforeBuf = snap.beforeBufs.get(norm);
    if (beforeBuf && cur.size === beforeBuf.length) {
      try {
        const nowBuf = fs.readFileSync(abs);
        if (nowBuf.equals(beforeBuf)) continue;
      } catch {
        continue;
      }
    }
    changed.push({ abs, created: false });
  }

  if (!changed.length) return { writtenAbs: [], writtenDisplay: [], diagnosticsSuffix: '' };

  // Bulk generators / package installs touching > MAX_RECORD_FILES files: record up to MAX_RECORD_FILES and skip per-file lint noise.
  const bounded = changed.slice(0, MAX_RECORD_FILES);
  const writtenAbs: string[] = [];
  const writtenDisplay: string[] = [];
  for (const item of bounded) {
    writtenAbs.push(item.abs);
    writtenDisplay.push(displayPath(ctx.cwd, item.abs));
    ctx.files?.recordWrite?.(item.abs);
    if (ctx.turn) {
      const norm = normalizeForCompare(item.abs);
      if (item.created) {
        ctx.checkpoints?.stageCommandBefore?.(ctx.turn, item.abs, null);
      } else {
        const beforeBuf = snap.beforeBufs.get(norm);
        if (beforeBuf) {
          ctx.checkpoints?.stageCommandBefore?.(ctx.turn, item.abs, beforeBuf, prevByNorm.get(norm)?.stamp.ctimeMs);
        }
      }
    }
  }

  if (changed.length > MAX_RECORD_FILES) {
    return { writtenAbs, writtenDisplay, diagnosticsSuffix: '' };
  }

  const notes: string[] = [];
  for (const item of bounded.slice(0, MAX_DIAGNOSE_FILES)) {
    const read = readUtf8IfText(item.abs);
    if (!read) continue;
    const norm = normalizeForCompare(item.abs);
    const shown = displayPath(ctx.cwd, item.abs);
    const problems = await syntaxCheck(item.abs, read.text);
    const diag = formatDiagnostics(shown, problems);
    if (diag) notes.push(diag.trim());
    const beforeText = snap.beforeTexts.get(norm);
    if (!item.created && beforeText && !problems.length) {
      const refNote = await checkBrokenReferences(ctx.cwd, item.abs, beforeText, read.text);
      if (refNote.trim()) notes.push(refNote.trim());
    }
    if (item.created) {
      const layout = workspaceLayoutNote(ctx.cwd, item.abs, true, []);
      if (layout.trim()) notes.push(layout.trim());
    }
  }

  return {
    writtenAbs,
    writtenDisplay,
    diagnosticsSuffix: notes.length ? `\n\n${notes.join('\n\n')}` : '',
  };
}
