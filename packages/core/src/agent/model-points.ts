import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Shadow } from './shadow';
import { makeDiff } from '../tools/diffutil';
import { localFileName } from '../server/editor-file';
import type { DiffFile } from '../types';

export interface Bookmark { kind: 'bookmark'; id: string; turn: string; at: number; tree?: string; undo?: boolean }
export interface Basis { kind: 'basis'; turn: string; path: string; blob: string | null; ctime?: number }
interface Receipt { kind: 'receipt'; turn: string; path: string; before: string | null; after: string | null; stamp: string }
export type ModelRow = Bookmark | Basis | Receipt;
const hash = (b: Buffer | null) => b && crypto.createHash('sha256').update(b).digest('base64url');
const stamp = (s?: fs.Stats) => s ? `${s.dev}:${s.ino}:${s.ctimeMs}:${s.mtimeMs}:${s.size}` : 'absent';

// Never traverse links, Git metadata (including Windows aliases), devices, or a nested repository.
function target(cwd: string, rel: string) {
  localFileName(rel);
  if (rel.includes('\\') || rel.includes(':') || /[\x00-\x1f]/.test(rel)) throw Error('unsafe_path');
  let file = fs.realpathSync(cwd);
  if (file.split(path.sep).some(part => part.toLowerCase() === '.git')) throw Error('unsafe_path');
  const parts = rel.split('/');
  for (const [i, part] of parts.entries()) {
    if (!part || part === '.' || part === '..' || /[. ]$|^\.git$|^git~\d+$/i.test(part)) throw Error('unsafe_path');
    file = path.join(file, part);
    const s = fs.lstatSync(file, { throwIfNoEntry: false });
    if (s && (s.isSymbolicLink() || (i === parts.length - 1 ? !s.isFile() || s.nlink !== 1 : !s.isDirectory()))) throw Error('unsafe_path');
    if (i < parts.length - 1 && fs.existsSync(path.join(file, '.git'))) throw Error('nested_repository');
  }
  return file;
}
const relative = (cwd: string, file: string) => path.relative(cwd, file).split(path.sep).join('/');
const same = (a: Buffer | null, b: Buffer | null) => a === null ? b === null : b !== null && a.equals(b);

export class ModelPoints {
  private marks = new Map<string, Bookmark & { offset: number }>();
  private rows: (Basis | Receipt)[] = [];
  private segment = new Set<string>();
  private manual = false;
  constructor(private append: (row: ModelRow) => void, private readBlob: (id: string) => Buffer | null, private shadow: Shadow | null) {}

  ingest(row: ModelRow) {
    if (row.kind !== 'bookmark') {
      if (!this.marks.has(row.turn)) this.ingest({ kind: 'bookmark', id: row.turn, turn: row.turn, at: 0 });
      this.rows.push(row);
      if (row.kind === 'basis') this.segment.add(row.path);
      return;
    }
    const old = this.marks.get(row.id);
    if (old) { if (!old.at) Object.assign(old, row); return; }
    this.marks.set(row.id, { ...row, offset: this.rows.length });
    this.manual = row.id !== row.turn;
    this.segment.clear();
  }
  needsBasis(file: string) { return this.manual && !this.segment.has(file); }
  record(row: ModelRow) { this.append(row); this.ingest(row); }
  written(turn: string, file: string, before: Buffer | null, after: Buffer | null) {
    this.record({ kind: 'receipt', turn, path: file, before: hash(before), after: hash(after), stamp: stamp(fs.lstatSync(file, { throwIfNoEntry: false })) });
  }
  private async snapshot() {
    if (!this.shadow || this.shadow.disabled || this.shadow.warming) return undefined;
    const tree = await this.shadow.snapshot('model restore point');
    if (!tree && !this.shadow.disabled) throw Error('Cannot take a folder snapshot');
    return tree ?? undefined;
  }
  private create(turn: string, tree?: string, undo?: boolean) {
    const row: Bookmark = { kind: 'bookmark', turn, id: crypto.randomUUID(), at: Date.now(), tree, undo };
    this.record(row);
    return row.id;
  }
  async use(input: { action: 'list' | 'create' | 'diff' | 'restore'; point?: string; paths?: string[]; force?: boolean }, ctx: {
    cwd: string; turn: string; message: (turn: string) => string | null; blocked: (file: string) => string | null; capture: (file: string) => void; forget: (file: string) => void; others: (since: number) => Set<string>; signal: AbortSignal;
  }) {
    const { cwd, turn } = ctx;
    const tree = await this.snapshot();
    const describe = (p: Bookmark) => ({ id: p.id, time: p.at, turn: p.turn, messageId: ctx.message(p.turn), coverage: p.tree && tree ? 'folder' : 'file_tools' });
    const sources = async (p: Bookmark & { offset: number }) => {
      const files = new Map<string, { blob?: string | null; ctime?: number; mode?: string; oid?: string; proofs: Receipt[] }>();
      for (let i = p.offset; i < this.rows.length; i++) {
        const row = this.rows[i], rel = relative(cwd, row.path);
        if (rel.startsWith('../') || !rel || path.isAbsolute(rel)) continue;
        const f = files.get(rel) ?? { proofs: [] as Receipt[] };
        if (row.kind === 'basis' && f.blob === undefined) { f.blob = row.blob; f.ctime = row.ctime; }
        if (row.kind === 'receipt') f.proofs.push(row);
        files.set(rel, f);
      }
      if (p.tree && tree) {
        const changed = await this.shadow!.changedModes(p.tree, tree);
        const unchanged = [...files.keys()].filter(rel => !changed.has(rel));
        for (const rel of await this.shadow!.tracked(p.tree, unchanged)) files.delete(rel);
        for (const [rel, entry] of changed) {
          const f = files.get(rel) ?? { proofs: [] as Receipt[] };
          if (!p.undo || f.blob === undefined) Object.assign(f, entry);
          files.set(rel, f);
        }
      }
      return files;
    };
    if (input.action === 'create') return { point: describe(this.marks.get(this.create(turn, tree))!) };
    if (input.action === 'list') {
      const points = [];
      for (const p of this.marks.values()) {
        try { points.push({ ...describe(p), files: [...(await sources(p)).keys()] }); }
        catch { points.push({ ...describe(p), coverage: 'unavailable', files: [] }); }
      }
      return { points };
    }
    const p = this.marks.get(input.point!);
    if (!p) throw Error('Unknown restore point');
    const files = await sources(p);
    const undoPoint = input.action === 'restore' ? this.create(turn, tree, true) : undefined;
    const foreign = undoPoint && !input.force ? ctx.others(p.at) : undefined;
    const changes: DiffFile[] = [], restored: string[] = [], skipped: {path: string; reason: string}[] = [];
    for (const rel of new Set(input.paths ?? files.keys())) {
      if (ctx.signal.aborted && restored.length) { skipped.push({path: rel, reason: 'interrupted'}); continue; }
      ctx.signal.throwIfAborted();
      try {
        const file = target(cwd, rel), f = files.get(rel);
        if (!f) throw Error('no_change_recorded');
        const blocked = ctx.blocked(file);
        if (blocked) throw Error(blocked);
        if (f.mode && !['000000', '100644', '100755'].includes(f.mode)) throw Error('unsupported_file_type');
        if (!p.undo && !f.mode && f.ctime !== undefined && f.ctime >= p.at + 1) throw Error('point_version_unavailable');
        let original = f.blob && f.mode !== '000000' ? this.readBlob(f.blob) : null;
        // The capture may be from a later write. Reuse it only if it is exactly the original Git object.
        if (f.mode && f.mode !== '000000' && (!original || crypto.createHash(f.oid?.length === 64 ? 'sha256' : 'sha1')
          .update(`blob ${original.length}\0`).update(original).digest('hex') !== f.oid)) original = await this.shadow!.show(p.tree!, rel);
        if (original === null && (f.mode ? f.mode !== '000000' : f.blob !== null)) throw Error('original_unavailable');
        target(cwd, rel);
        const st = fs.lstatSync(file, { throwIfNoEntry: false });
        if (st && st.size > 20 * 1024 * 1024) throw Error('too_large');
        const current = st ? fs.readFileSync(file) : null;
        if (same(original, current)) continue;
        if (!undoPoint) { changes.push(makeDiff(rel, original, current, !st ? 'delete' : original === null ? 'add' : 'update')); continue; }
        if (!input.force) {
          if (foreign?.has(rel.toLowerCase())) throw Error('another_writer');
          let expected = hash(original);
          for (const proof of f.proofs) {
            if (proof.before !== expected) throw Error('another_writer');
            expected = proof.after;
          }
          const last = f.proofs.at(-1);
          if (!last || expected !== hash(current) || last.stamp !== stamp(st)) throw Error('unverified_writer');
        }
        // Preserve the exact bytes inspected even if Git ignored this path or the folder is too large.
        ctx.capture(file);
        const verify = () => {
          if (target(cwd, rel) !== file || stamp(fs.lstatSync(file, { throwIfNoEntry: false })) !== stamp(st)) throw Error('changed_during_restore');
        };
        if (original !== null) {
          fs.mkdirSync(path.dirname(file), { recursive: true });
          const tmp = path.join(path.dirname(file), `.favilla-${crypto.randomUUID()}.tmp`);
          const fd = fs.openSync(tmp, 'wx', st?.mode ?? (f.mode === '100755' ? 0o755 : 0o644));
          try {
            try { fs.writeFileSync(fd, original); } finally { fs.closeSync(fd); }
            verify(); fs.renameSync(tmp, file);
          } finally { fs.rmSync(tmp, { force: true }); }
        } else { verify(); fs.unlinkSync(file); }
        restored.push(rel); ctx.forget(file); this.written(turn, file, current, original);
      } catch (e) { skipped.push({ path: rel, reason: (e as Error).message }); }
    }
    return undoPoint ? { point: p.id, pointAt: { time: p.at, turn: p.turn, messageId: ctx.message(p.turn) }, undoPoint, restored, skipped } : { point: p.id, changes, skipped };
  }
}
