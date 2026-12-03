/**
 * Disk-backed incremental code index using Node 24's built-in `node:sqlite` + FTS5.
 * Stores piece metadata, contentless FTS5 postings, top-level symbol definitions, lightweight imports,
 * and past-only (`<= HEAD`) git co-change / commit-message bridges under `appPath('cache', 'code-index')`.
 * Keeps idle V8 heap near zero and scales past tens of thousands of files without alphabetical cutoff.
 */
import fs from 'node:fs';
import path from 'node:path';
import { setImmediate as nextTick } from 'node:timers/promises';
import type { DatabaseSync } from 'node:sqlite';
import { appPath, ensureDir, projectSlug } from '../util/paths';
import { capture } from '../util/proc';
import { runRipgrep } from './ripgrep';
import {
  classifyRole,
  codeTerms,
  cutFilePieces,
  extractDefSymbol,
  extractImports,
  extractQuerySignals,
  GENERIC_SYM,
  normalizedStem,
  pathTerms,
  ROLE_DOC,
  ROLE_IMPL,
  ROLE_META,
  ROLE_TEST,
  splitIdentifiers,
  type FileRole,
  type PieceSpan,
  type QuerySignals,
} from './codeindex-signals';

export {
  classifyRole,
  codeTerms,
  cutFilePieces,
  extractDefSymbol,
  extractImports,
  extractQuerySignals,
  GENERIC_SYM,
  normalizedStem,
  ROLE_DOC,
  ROLE_IMPL,
  ROLE_META,
  ROLE_TEST,
  splitIdentifiers,
  type FileRole,
  type PieceSpan,
  type QuerySignals,
};

export const MAX_FILES = 60_000;
const MAX_BYTES = 256 * 1024;
const SCHEMA_VERSION = '4';
const DB_FILE_TAG = 'v3';
const READ_BATCH = 32;
const COMMIT_BATCH = 128;
const GIT_MAX_COMMITS = 1200;
const GIT_MAX_FILES_PER_COMMIT = 25;

export const CODE_EXT = new Set([
  '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs',
  '.py', '.go', '.rs', '.java', '.kt', '.scala', '.cs', '.rb', '.php', '.swift',
  '.c', '.cc', '.cpp', '.cxx', '.h', '.hpp', '.hh',
  '.sh', '.bash', '.zsh', '.ps1', '.sql', '.graphql', '.proto',
  '.vue', '.svelte', '.astro', '.css', '.scss', '.less', '.html',
  '.md', '.mdx', '.yaml', '.yml', '.toml',
]);

const SKIP_DIR = new Set([
  '.git', 'node_modules', 'vendor', 'dist', 'build', 'target', 'out',
  '.next', '.nuxt', '.svelte-kit', '__pycache__', '.venv', 'venv', 'coverage',
  '.turbo', '.cache', '.gradle', '.idea', '.worktrees',
]);

function isIndexableRel(rel: string): boolean {
  const f = rel.replace(/\\/g, '/');
  const ext = path.posix.extname(f).toLowerCase();
  if (!CODE_EXT.has(ext)) return false;
  const parts = f.split('/');
  for (let i = 0; i < parts.length - 1; i++) {
    if (SKIP_DIR.has(parts[i])) return false;
  }
  return true;
}

const ENTRY_STEM = new Set(['index', 'main', 'mod', 'lib', 'app', 'server', 'router', 'schema', 'types', 'config']);

/** Order pending files by query-affinity Tier 0, then role bucket (IMPL -> TEST -> DOC -> META), round-robin across top-2 path groups. */
export function prioritizeFiles(rels: string[], queryHint?: string): string[] {
  const hintTokens = new Set<string>();
  if (queryHint && rels.length > 120) {
    const sig = extractQuerySignals(queryHint);
    for (const t of [...sig.highTerms, ...sig.compounds, ...sig.allTerms, ...sig.exactStrings]) {
      if (t.length >= 3) hintTokens.add(t.toLowerCase());
    }
  }
  const tier0: { rel: string; score: number }[] = [];
  const rest: string[] = [];
  if (hintTokens.size > 0) {
    for (const rel of rels) {
      const role = classifyRole(rel);
      if (role !== ROLE_IMPL) {
        rest.push(rel);
        continue;
      }
      const ptoks = pathTerms(rel, 24);
      let hits = 0;
      for (const t of ptoks) {
        if (hintTokens.has(t)) hits += 2;
      }
      const stem = normalizedStem(rel);
      if (hintTokens.has(stem)) hits += 3;
      const depth = rel.split('/').length;
      if (hits === 0 && ENTRY_STEM.has(stem) && depth <= 3) hits = 1;
      if (hits > 0) tier0.push({ rel, score: hits * 10 - depth });
      else rest.push(rel);
    }
    tier0.sort((a, b) => b.score - a.score);
  } else {
    for (const rel of rels) rest.push(rel);
  }

  const buckets: Map<string, string[]>[] = [new Map(), new Map(), new Map(), new Map()];
  for (const rel of rest) {
    const role = classifyRole(rel);
    const parts = rel.split('/');
    const group = parts.length >= 3 ? `${parts[0]}/${parts[1]}` : parts[0];
    let arr = buckets[role].get(group);
    if (!arr) {
      arr = [];
      buckets[role].set(group, arr);
    }
    arr.push(rel);
  }
  const out: string[] = tier0.map((x) => x.rel);
  for (const bucket of buckets) {
    const queues = [...bucket.values()];
    let idx = 0;
    let remaining = true;
    while (remaining) {
      remaining = false;
      for (const q of queues) {
        if (idx < q.length) {
          out.push(q[idx]);
          remaining = true;
        }
      }
      idx++;
    }
  }
  return out;
}

export interface StoredPiece {
  id: number;
  file: string;
  start: number;
  end: number;
  def: number;
  head: string;
  role: FileRole;
  sym: string;
  bm25: number;
}

export interface FileMetaRow {
  path: string;
  role: FileRole;
  dir: string;
  stem: string;
  imports: string;
  symbols: string;
}

let sqliteModPromise: Promise<typeof import('node:sqlite')> | null = null;
let sqliteWarnSilenced = false;

function silenceSqliteExperimentalWarning(): void {
  if (sqliteWarnSilenced) return;
  sqliteWarnSilenced = true;
  const orig = process.emitWarning.bind(process) as (...args: unknown[]) => void;
  process.emitWarning = ((warning: unknown, ...rest: unknown[]) => {
    const msg = typeof warning === 'string' ? warning : warning instanceof Error ? warning.message : '';
    const type = typeof rest[0] === 'string' ? rest[0] : (rest[0] as { type?: string } | undefined)?.type ?? '';
    if ((type === 'ExperimentalWarning' || msg.includes('ExperimentalWarning')) && msg.includes('SQLite is an experimental feature')) {
      return;
    }
    return orig(warning, ...rest);
  }) as typeof process.emitWarning;
}

function loadSqlite() {
  silenceSqliteExperimentalWarning();
  return (sqliteModPromise ??= import('node:sqlite'));
}

export class CodeIndexHandle {
  readonly root: string;
  readonly dbPath: string;
  db: DatabaseSync;
  lastUsed = Date.now();
  private closed = false;
  private readonly stmts = new Map<string, ReturnType<DatabaseSync['prepare']>>();
  private readonly stCountFiles;
  private readonly stCountPieces;
  private readonly stSelPieceIds;
  private readonly stDelFts;
  private readonly stDelPieces;
  private readonly stDelSym;
  private readonly stDelFile;
  private readonly stInsFile;
  private readonly stInsPiece;
  private readonly stInsFts;
  private readonly stInsSym;

  constructor(root: string, dbPath: string, db: DatabaseSync) {
    this.root = root;
    this.dbPath = dbPath;
    this.db = db;
    this.stCountFiles = db.prepare('SELECT COUNT(*) AS c FROM files');
    this.stCountPieces = db.prepare('SELECT COUNT(*) AS c FROM pieces');
    this.stSelPieceIds = db.prepare('SELECT id FROM pieces WHERE file = ?');
    this.stDelFts = db.prepare('DELETE FROM pieces_fts WHERE rowid = ?');
    this.stDelPieces = db.prepare('DELETE FROM pieces WHERE file = ?');
    this.stDelSym = db.prepare('DELETE FROM sym_defs WHERE file = ?');
    this.stDelFile = db.prepare('DELETE FROM files WHERE path = ?');
    this.stInsFile = db.prepare('INSERT INTO files(path, mtime, size, role, dir, stem, imports, symbols) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    this.stInsPiece = db.prepare('INSERT INTO pieces(file, start_line, end_line, def_line, head, role, sym) VALUES (?, ?, ?, ?, ?, ?, ?)');
    this.stInsFts = db.prepare('INSERT INTO pieces_fts(rowid, path_tok, name_tok, body_tok) VALUES (?, ?, ?, ?)');
    this.stInsSym = db.prepare('INSERT OR IGNORE INTO sym_defs(sym, file) VALUES (?, ?)');
  }

  get isClosed(): boolean { return this.closed; }

  private stmt(sql: string) {
    let st = this.stmts.get(sql);
    if (!st) {
      st = this.db.prepare(sql);
      this.stmts.set(sql, st);
    }
    return st;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.stmts.clear();
    if (handles.get(this.dbPath) === this) handles.delete(this.dbPath);
    try {
      this.db.close();
    } catch {
      // Ignore already closed handles.
    }
  }

  getMeta(key: string): string | null {
    const row = this.stmt('SELECT val FROM meta WHERE key = ?').get(key) as { val: string } | undefined;
    return row ? row.val : null;
  }

  setMeta(key: string, val: string) {
    this.stmt('INSERT INTO meta(key, val) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET val = excluded.val').run(key, val);
  }

  counts(): { files: number; pieces: number } {
    const f = this.stCountFiles.get() as { c: number };
    const p = this.stCountPieces.get() as { c: number };
    return { files: f.c, pieces: p.c };
  }

  private removeFileRows(rel: string) {
    const ids = this.stSelPieceIds.all(rel) as { id: number }[];
    if (ids.length) {
      for (const r of ids) this.stDelFts.run(r.id);
      this.stDelPieces.run(rel);
    }
    this.stDelSym.run(rel);
    this.stDelFile.run(rel);
  }

  private upsertParsedFile(
    rel: string,
    mtime: number,
    size: number,
    text: string,
    isExisting: boolean,
  ) {
    if (isExisting) this.removeFileRows(rel);
    const f = rel.replace(/\\/g, '/');
    const ext = path.posix.extname(f).toLowerCase();
    const role = classifyRole(f);
    const dir = path.posix.dirname(f);
    const stem = normalizedStem(f);
    const lines = text.split(/\r?\n/);
    const spans = cutFilePieces(lines, ext);
    const imports = extractImports(text, f, ext);
    const syms = new Set<string>();
    for (const sp of spans) {
      if (sp.sym) syms.add(sp.sym);
    }

    const pathTok = pathTerms(f, 80).join(' ');
    this.stInsFile.run(f, mtime, size, role, dir, stem, imports.join(' '), [...syms].join(' '));

    for (const sp of spans) {
      const body = lines.slice(sp.start, sp.end).join('\n');
      const nameTok = codeTerms(sp.head, 60).join(' ');
      const bodyTok = codeTerms(body, 600).join(' ');
      if (!pathTok && !nameTok && !bodyTok) continue;
      const info = this.stInsPiece.run(f, sp.start + 1, sp.end, sp.def + 1, sp.head, role, sp.sym ?? '');
      this.stInsFts.run(Number(info.lastInsertRowid), pathTok, nameTok, bodyTok);
    }

    for (const s of syms) this.stInsSym.run(s, f);
  }

  private async indexFileBatch(
    rels: string[],
    signal: AbortSignal,
    existingSet?: Set<string>,
    deadlineAt?: number,
  ): Promise<boolean> {
    let completed = true;
    let inTx = false;
    let sinceCommit = 0;
    const ensureTx = () => {
      if (!inTx) {
        this.db.exec('BEGIN');
        inTx = true;
      }
    };
    const flushTx = () => {
      if (inTx) {
        this.db.exec('COMMIT');
        inTx = false;
        sinceCommit = 0;
      }
    };
    try {
      for (let i = 0; i < rels.length; i += READ_BATCH) {
        if (signal.aborted || (deadlineAt !== undefined && i >= READ_BATCH * 2 && Date.now() >= deadlineAt)) {
          completed = false;
          break;
        }
        const chunk = rels.slice(i, i + READ_BATCH);
        const loaded = await Promise.all(
          chunk.map(async (rel) => {
            const abs = path.join(this.root, rel);
            try {
              const st = await fs.promises.stat(abs);
              if (!st.isFile()) return { rel, missing: true as const };
              if (st.size > MAX_BYTES) return { rel, skip: true as const, mtime: st.mtimeMs, size: st.size };
              const buf = await fs.promises.readFile(abs);
              const checkLen = Math.min(buf.length, 4096);
              for (let k = 0; k < checkLen; k++) {
                if (buf[k] === 0) return { rel, skip: true as const, mtime: st.mtimeMs, size: st.size };
              }
              const text = buf.toString('utf8');
              const nl = text.indexOf('\n');
              if ((nl === -1 ? text.length : nl) > 2000 && text.length / Math.max(1, text.split('\n').length) > 500) {
                return { rel, skip: true as const, mtime: st.mtimeMs, size: st.size };
              }
              return { rel, mtime: st.mtimeMs, size: st.size, text };
            } catch {
              return { rel, missing: true as const };
            }
          }),
        );
        if (signal.aborted) {
          completed = false;
          break;
        }
        ensureTx();
        for (const item of loaded) {
          const existed = existingSet ? existingSet.has(item.rel) : true;
          if ('missing' in item || 'skip' in item) {
            if (existed) this.removeFileRows(item.rel);
          } else {
            this.upsertParsedFile(item.rel, item.mtime, item.size, item.text, existed);
          }
          sinceCommit++;
        }
        if (sinceCommit >= COMMIT_BATCH) flushTx();
        await nextTick();
      }
      flushTx();
    } catch (e) {
      if (inTx) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          // Ignore rollback error.
        }
      }
      throw e;
    }
    return completed;
  }

  /** Fast incremental sync: uses git HEAD + status when available, falls back to ripgrep listing. */
  async sync(signal: AbortSignal, opts?: { queryHint?: string; budgetMs?: number }): Promise<void> {
    this.lastUsed = Date.now();
    const deadlineAt = opts?.budgetMs && opts.budgetMs > 0 ? Date.now() + opts.budgetMs : undefined;
    const isGit = fs.existsSync(path.join(this.root, '.git'));
    const complete = this.getMeta('indexed_complete') === '1';
    const cachedHead = this.getMeta('git_head');

    // Fast path for warm git repos: O(changed files) instead of O(all files) statSync
    if (isGit && complete && cachedHead) {
      const headRes = await capture('git', ['-C', this.root, 'rev-parse', 'HEAD'], { timeoutMs: 1500 });
      if (headRes.code === 0 && !signal.aborted) {
        const head = headRes.stdout.trim();
        const statusRes = await capture('git', ['-C', this.root, 'status', '--porcelain=v1', '-uall', '--no-renames'], {
          timeoutMs: 2500,
        });
        if (statusRes.code === 0 && !signal.aborted) {
          const dirty = new Set<string>();
          for (const line of statusRes.stdout.split(/\r?\n/)) {
            if (line.length < 4) continue;
            let p = line.slice(3).trim();
            if (p.startsWith('"') && p.endsWith('"')) p = p.slice(1, -1);
            p = p.replace(/\\/g, '/');
            if (p && isIndexableRel(p)) dirty.add(p);
          }
          const toRefresh = new Set<string>(dirty);
          const prevDirtyRaw = this.getMeta('dirty_files') ?? '';
          for (const p of prevDirtyRaw.split('\n')) {
            if (p) toRefresh.add(p);
          }
          if (head !== cachedHead) {
            const diffRes = await capture('git', ['-C', this.root, 'diff', '--name-only', cachedHead, head], {
              timeoutMs: 2500,
            });
            if (diffRes.code === 0) {
              for (const line of diffRes.stdout.split(/\r?\n/)) {
                const p = line.trim().replace(/\\/g, '/');
                if (p && isIndexableRel(p)) toRefresh.add(p);
              }
            } else {
              // Shallow/rebased history: fall through to full listing below.
              await this.fullSync(signal, head, opts, deadlineAt);
              return;
            }
          }
          if (toRefresh.size > 0) {
            const ok = await this.indexFileBatch([...toRefresh], signal, undefined, deadlineAt);
            if (!ok) return;
          }
          this.setMeta('git_head', head);
          this.setMeta('dirty_files', [...dirty].join('\n'));
          return;
        }
      }
    }

    let head: string | null = null;
    if (isGit && !signal.aborted) {
      const h = await capture('git', ['-C', this.root, 'rev-parse', 'HEAD'], { timeoutMs: 1500 });
      if (h.code === 0) head = h.stdout.trim();
    }
    await this.fullSync(signal, head, opts, deadlineAt);
  }

  private async fullSync(
    signal: AbortSignal,
    gitHead: string | null,
    opts?: { queryHint?: string; budgetMs?: number },
    deadlineAt?: number,
  ): Promise<void> {
    const skipGlobs = [...SKIP_DIR].flatMap((d) => ['--glob', `!${d}`]);
    const listed = await runRipgrep(['--files', '--hidden', ...skipGlobs], this.root, signal, 16_000_000);
    if (signal.aborted || listed.timedOut) return;
    if (!listed.truncated && listed.code !== 0 && !(listed.code === 1 && !listed.stdout.trim())) return;

    const stdoutText = listed.truncated
      ? listed.stdout.slice(0, Math.max(0, listed.stdout.lastIndexOf('\n')))
      : listed.stdout;
    const raw = (listed.code === 0 || listed.truncated) ? stdoutText.split(/\r?\n/).filter(Boolean) : [];
    const candidates: string[] = [];
    for (const line of raw) {
      const f = line.replace(/\\/g, '/');
      if (isIndexableRel(f)) candidates.push(f);
    }
    const capped = candidates.length > MAX_FILES ? prioritizeFiles(candidates, opts?.queryHint).slice(0, MAX_FILES) : candidates;
    const seen = new Set(capped);

    // Load existing file mtimes from SQLite in one fast query
    const existing = new Map<string, { mtime: number; size: number }>();
    for (const row of this.db.prepare('SELECT path, mtime, size FROM files').all() as { path: string; mtime: number; size: number }[]) {
      existing.set(row.path, { mtime: row.mtime, size: row.size });
    }

    // Prune deleted/ignored files immediately when listing was not truncated
    const removed: string[] = [];
    if (!listed.truncated) {
      for (const f of existing.keys()) {
        if (!seen.has(f)) removed.push(f);
      }
    }
    if (removed.length > 0) {
      this.db.exec('BEGIN');
      try {
        for (const f of removed) this.removeFileRows(f);
        this.db.exec('COMMIT');
      } catch (e) {
        this.db.exec('ROLLBACK');
        throw e;
      }
    }
    if (capped.length === 0) {
      this.setMeta('indexed_complete', '1');
      if (gitHead) this.setMeta('git_head', gitHead);
      return;
    }

    // Determine new vs potentially modified files
    const missingFromDb: string[] = [];
    const presentInDb: string[] = [];
    for (const f of capped) {
      if (existing.has(f)) presentInDb.push(f);
      else missingFromDb.push(f);
    }

    const changed: string[] = [];
    // Stat existing files in parallel batches to detect edits without blocking event loop
    for (let i = 0; i < presentInDb.length; i += 64) {
      if (signal.aborted) break;
      const slice = presentInDb.slice(i, i + 64);
      const stats = await Promise.all(
        slice.map(async (rel) => {
          try {
            const st = await fs.promises.stat(path.join(this.root, rel));
            return { rel, mtime: st.mtimeMs, size: st.size };
          } catch {
            return { rel, missing: true as const };
          }
        }),
      );
      for (const s of stats) {
        if ('missing' in s) {
          changed.push(s.rel);
        } else {
          const prev = existing.get(s.rel);
          if (!prev || prev.mtime !== s.mtime || prev.size !== s.size) changed.push(s.rel);
        }
      }
      if (i > 0 && i % 256 === 0) await nextTick();
    }

    const pending = prioritizeFiles([...changed, ...missingFromDb], opts?.queryHint);
    if (pending.length > 0) {
      this.setMeta('indexed_complete', '0');
      const existingSet = new Set(changed);
      const ok = await this.indexFileBatch(pending, signal, existingSet, deadlineAt);
      if (!ok) return;
    }

    if (listed.truncated || candidates.length > MAX_FILES) return;
    this.setMeta('indexed_complete', '1');
    if (gitHead) {
      this.setMeta('git_head', gitHead);
      // Record currently dirty files so subsequent fast git sync knows what to re-check if reverted
      const stRes = await capture('git', ['-C', this.root, 'status', '--porcelain=v1', '-uall', '--no-renames'], {
        timeoutMs: 1500,
      });
      if (stRes.code === 0) {
        const dirty: string[] = [];
        for (const line of stRes.stdout.split(/\r?\n/)) {
          if (line.length < 4) continue;
          const p = line.slice(3).trim().replace(/^"|"$/g, '').replace(/\\/g, '/');
          if (p && isIndexableRel(p)) dirty.push(p);
        }
        this.setMeta('dirty_files', dirty.join('\n'));
      }
    }
  }

  /** Lazily index past-only (`<= HEAD`) git co-change graph + commit messages once per HEAD SHA. */
  async ensureGitHistory(signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return false;
    if (!fs.existsSync(path.join(this.root, '.git'))) return false;
    const head = this.getMeta('git_head');
    if (!head) return false;
    const logHead = this.getMeta('git_log_head');
    if (logHead === head) {
      return this.getMeta('git_has_history') === '1';
    }

    // Quick check: skip 1-commit snapshots (zero co-change signal, saves time!)
    const cnt = await capture('git', ['-C', this.root, 'rev-list', '--count', '--max-count=2', 'HEAD'], {
      timeoutMs: 1000,
    });
    if (cnt.code !== 0 || Number(cnt.stdout.trim()) < 2) {
      this.setMeta('git_log_head', head);
      this.setMeta('git_has_history', '0');
      return false;
    }

    const logRes = await capture(
      'git',
      ['-C', this.root, 'log', '--no-merges', `-n`, String(GIT_MAX_COMMITS), '--name-only', '--format=COMMIT:%H%x09%s', 'HEAD'],
      { timeoutMs: 2500 },
    );
    if (logRes.code !== 0 || signal.aborted) return false;

    const existingFiles = new Set(
      (this.db.prepare('SELECT path FROM files').all() as { path: string }[]).map((r) => r.path),
    );
    const pairWeight = new Map<string, number>();
    const commits: { files: string[]; msg: string }[] = [];

    let curMsg = '';
    let curFiles: string[] = [];
    const flushCommit = (idx: number) => {
      if (curFiles.length === 0) return;
      const live = [...new Set(curFiles)].filter((f) => existingFiles.has(f));
      if (live.length > 0 && live.length <= GIT_MAX_FILES_PER_COMMIT) {
        if (curMsg) commits.push({ files: live, msg: curMsg });
        if (live.length >= 2) {
          const decay = 1 / (1 + idx / 200);
          const w = decay / Math.sqrt(live.length);
          for (let i = 0; i < live.length; i++) {
            for (let j = i + 1; j < live.length; j++) {
              const a = live[i] < live[j] ? live[i] : live[j];
              const b = live[i] < live[j] ? live[j] : live[i];
              const key = `${a}\0${b}`;
              pairWeight.set(key, (pairWeight.get(key) ?? 0) + w);
            }
          }
        }
      }
      curFiles = [];
    };

    let commitIdx = 0;
    for (const line of logRes.stdout.split(/\r?\n/)) {
      if (line.startsWith('COMMIT:')) {
        flushCommit(commitIdx++);
        const tab = line.indexOf('\t');
        curMsg = tab >= 0 ? line.slice(tab + 1).trim() : '';
      } else {
        const f = line.trim().replace(/\\/g, '/');
        if (f) curFiles.push(f);
      }
    }
    flushCommit(commitIdx);

    this.db.exec('BEGIN');
    try {
      this.db.exec('DELETE FROM git_cochange');
      this.db.exec('DELETE FROM git_commits_fts');
      const insCo = this.db.prepare('INSERT INTO git_cochange(file_a, file_b, weight) VALUES (?, ?, ?)');
      for (const [k, w] of pairWeight) {
        if (w < 0.35) continue;
        const [a, b] = k.split('\0');
        insCo.run(a, b, w);
        insCo.run(b, a, w);
      }
      const insMsg = this.db.prepare('INSERT INTO git_commits_fts(files, msg_tok) VALUES (?, ?)');
      for (const c of commits) {
        const tok = codeTerms(c.msg, 40).join(' ');
        if (tok) insMsg.run(c.files.join('\n'), tok);
      }
      this.setMeta('git_log_head', head);
      this.setMeta('git_has_history', '1');
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    return true;
  }

  /** Run an FTS5 BM25 query with quoted safe tokens and optional path prefix filter. */
  searchFts(queryTerms: string[], limit: number, underPrefix?: string): StoredPiece[] {
    const safe = [...new Set(queryTerms.map((t) => t.replace(/[^a-z0-9_\u4e00-\u9fff]/g, '')).filter((t) => t.length >= 2))];
    if (safe.length === 0) return [];
    const expr = safe.map((t) => `"${t}"`).join(' OR ');
    const sql = underPrefix
      ? `SELECT p.id, p.file, p.start_line AS start, p.end_line AS end, p.def_line AS def, p.head, p.role, p.sym,
                bm25(pieces_fts, 2.2, 2.8, 1.0) AS score
         FROM pieces_fts
         JOIN pieces p ON p.id = pieces_fts.rowid
         WHERE pieces_fts MATCH ? AND (p.file = ? OR p.file LIKE ?)
         ORDER BY score
         LIMIT ?`
      : `SELECT p.id, p.file, p.start_line AS start, p.end_line AS end, p.def_line AS def, p.head, p.role, p.sym,
                bm25(pieces_fts, 2.2, 2.8, 1.0) AS score
         FROM pieces_fts
         JOIN pieces p ON p.id = pieces_fts.rowid
         WHERE pieces_fts MATCH ?
         ORDER BY score
         LIMIT ?`;
    try {
      const rows = (
        underPrefix
          ? this.stmt(sql).all(expr, underPrefix, `${underPrefix}/%`, limit)
          : this.stmt(sql).all(expr, limit)
      ) as { id: number; file: string; start: number; end: number; def: number; head: string; role: number; sym: string; score: number }[];
      return rows.map((r) => ({
        id: r.id,
        file: r.file,
        start: r.start,
        end: r.end,
        def: r.def,
        head: r.head,
        role: r.role as FileRole,
        sym: r.sym,
        bm25: Math.max(0.01, -r.score),
      }));
    } catch {
      return [];
    }
  }

  /** Query past commit messages (`<= HEAD`) for symptom-to-file boosts. */
  searchCommitMessages(queryTerms: string[], limit = 25): Map<string, number> {
    const out = new Map<string, number>();
    const safe = [...new Set(queryTerms.map((t) => t.replace(/[^a-z0-9_\u4e00-\u9fff]/g, '')).filter((t) => t.length >= 2))].slice(0, 16);
    if (safe.length === 0) return out;
    const expr = safe.map((t) => `"${t}"`).join(' OR ');
    try {
      const rows = this.stmt('SELECT files, bm25(git_commits_fts, 0.0, 1.0) AS score FROM git_commits_fts WHERE git_commits_fts MATCH ? ORDER BY score LIMIT ?')
        .all(expr, limit) as { files: string; score: number }[];
      for (const r of rows) {
        const s = Math.max(0.01, -r.score);
        for (const f of r.files.split('\n')) {
          if (f) out.set(f, (out.get(f) ?? 0) + s);
        }
      }
    } catch {
      // Ignore empty or uninitialized commit table.
    }
    return out;
  }

  /** Fetch metadata rows for a batch of file paths. */
  getFileMetaBatch(files: string[]): Map<string, FileMetaRow> {
    const out = new Map<string, FileMetaRow>();
    if (files.length === 0) return out;
    const placeholders = files.map(() => '?').join(',');
    const rows = this.db
      .prepare(`SELECT path, role, dir, stem, imports, symbols FROM files WHERE path IN (${placeholders})`)
      .all(...files) as unknown as FileMetaRow[];
    for (const r of rows) out.set(r.path, r);
    return out;
  }

  /** Find IMPL files sharing a stem (used for Test-to-Impl, Doc-to-Impl, and exact query stem boosts). */
  findImplByStem(stems: string[]): Map<string, string[]> {
    const out = new Map<string, string[]>();
    const uniq = [...new Set(stems.filter((s) => s.length >= 2))];
    if (uniq.length === 0) return out;
    const placeholders = uniq.map(() => '?').join(',');
    const rows = this.db
      .prepare(`SELECT stem, path FROM files WHERE role = 0 AND stem IN (${placeholders})`)
      .all(...uniq) as { stem: string; path: string }[];
    for (const r of rows) {
      let arr = out.get(r.stem);
      if (!arr) {
        arr = [];
        out.set(r.stem, arr);
      }
      arr.push(r.path);
    }
    return out;
  }

  /** Fast piece-level document frequency for a batch of terms via FTS5 postings count. */
  getTermPieceCounts(terms: string[]): Map<string, number> {
    const out = new Map<string, number>();
    const st = this.stmt('SELECT COUNT(*) AS c FROM pieces_fts WHERE pieces_fts MATCH ?');
    const seen = new Set<string>();
    for (const raw of terms) {
      const t = raw.replace(/[^a-z0-9_\u4e00-\u9fff]/g, '');
      if (t.length < 2 || seen.has(t)) continue;
      seen.add(t);
      try {
        const row = st.get(`"${t}"`) as { c: number } | undefined;
        out.set(t, row?.c ?? 0);
      } catch {
        out.set(t, 0);
      }
    }
    return out;
  }

  /** Count indexed pieces per file (used to dampen hub/monolith files in graph diffusion). */
  getFilePieceCounts(files: string[]): Map<string, number> {
    const out = new Map<string, number>();
    const uniq = [...new Set(files)];
    if (uniq.length === 0) return out;
    const placeholders = uniq.map(() => '?').join(',');
    const rows = this.db
      .prepare(`SELECT file, COUNT(*) AS c FROM pieces WHERE file IN (${placeholders}) GROUP BY file`)
      .all(...uniq) as { file: string; c: number }[];
    for (const r of rows) out.set(r.file, r.c);
    return out;
  }

  /** Search pieces within ONE specific file to pick the best function/definition matching a query. */
  searchFilePieces(file: string, queryTerms: string[], limit = 2): StoredPiece[] {
    const safe = [...new Set(queryTerms.map((t) => t.replace(/[^a-z0-9_\u4e00-\u9fff]/g, '')).filter((t) => t.length >= 2))];
    if (safe.length === 0) return [];
    const expr = safe.map((t) => `"${t}"`).join(' OR ');
    try {
      const rows = this
        .stmt(
          `SELECT p.id, p.file, p.start_line AS start, p.end_line AS end, p.def_line AS def, p.head, p.role, p.sym,
                  bm25(pieces_fts, 0.2, 3.2, 1.2) AS score
           FROM pieces_fts
           JOIN pieces p ON p.id = pieces_fts.rowid
           WHERE pieces_fts MATCH ? AND p.file = ?
           ORDER BY (CASE WHEN p.sym != '' THEN 0 ELSE 1 END), score
           LIMIT ?`,
        )
        .all(expr, file, limit) as {
        id: number;
        file: string;
        start: number;
        end: number;
        def: number;
        head: string;
        role: number;
        sym: string;
        score: number;
      }[];
      return rows.map((r) => ({
        id: r.id,
        file: r.file,
        start: r.start,
        end: r.end,
        def: r.def,
        head: r.head,
        role: r.role as FileRole,
        sym: r.sym,
        bm25: Math.max(0.01, -r.score),
      }));
    } catch {
      return [];
    }
  }

  /** Find IMPL files matching an import target suffix or exact stem path. */
  findImplByImportTargets(targets: string[]): Map<string, string[]> {
    const out = new Map<string, string[]>();
    const uniq = [...new Set(targets.filter((t) => t.length >= 3))].slice(0, 60);
    if (uniq.length === 0) return out;
    // Match by stem first (O(log N) via idx_files_stem)
    const stems = [...new Set(uniq.map((t) => path.posix.basename(t)))];
    const byStem = this.findImplByStem(stems);
    for (const target of uniq) {
      const base = path.posix.basename(target);
      const candidates = byStem.get(base) ?? [];
      const matched = candidates.filter((p) => {
        const noExt = p.replace(/\.[^.]+$/, '').toLowerCase();
        return noExt === target || noExt.endsWith(`/${target}`) || path.posix.basename(noExt) === target;
      });
      if (matched.length > 0 && matched.length <= 6) {
        out.set(target, matched);
      } else if (target.includes('/')) {
        // Directory import (e.g. Go package "internal/headerlist" or TS "./folder/index")
        const dirRows = this.db
          .prepare('SELECT path FROM files WHERE role = 0 AND (dir = ? OR dir LIKE ?) LIMIT 6')
          .all(target, `%/${target}`) as { path: string }[];
        if (dirRows.length > 0) out.set(target, dirRows.map((r) => r.path));
      }
    }
    return out;
  }

  /** Find IMPL files defining rare symbols (`df <= maxDf`) from a set of referenced identifiers. */
  findRareSymbolDefiners(idents: string[], maxDf = 5): Map<string, string[]> {
    const out = new Map<string, string[]>();
    const uniq = [...new Set(idents.filter((s) => s.length >= 4 && !GENERIC_SYM.has(s)))].slice(0, 120);
    if (uniq.length === 0) return out;
    const placeholders = uniq.map(() => '?').join(',');
    const rows = this.db
      .prepare(`SELECT s.sym, s.file FROM sym_defs s JOIN files f ON f.path = s.file WHERE f.role = 0 AND s.sym IN (${placeholders})`)
      .all(...uniq) as { sym: string; file: string }[];
    const grouped = new Map<string, string[]>();
    for (const r of rows) {
      let arr = grouped.get(r.sym);
      if (!arr) {
        arr = [];
        grouped.set(r.sym, arr);
      }
      arr.push(r.file);
    }
    for (const [sym, files] of grouped) {
      if (files.length > 0 && files.length <= maxDf) out.set(sym, files);
    }
    return out;
  }

  /** Look up git co-change neighbors for a set of seed files. */
  getCoChangeNeighbors(files: string[]): Map<string, { file: string; weight: number }[]> {
    const out = new Map<string, { file: string; weight: number }[]>();
    if (files.length === 0) return out;
    const placeholders = files.map(() => '?').join(',');
    const rows = this.db
      .prepare(
        `SELECT g.file_a, g.file_b, g.weight FROM git_cochange g
         JOIN files f ON f.path = g.file_b
         WHERE g.file_a IN (${placeholders}) AND f.role = 0
         ORDER BY g.weight DESC`,
      )
      .all(...files) as { file_a: string; file_b: string; weight: number }[];
    for (const r of rows) {
      let arr = out.get(r.file_a);
      if (!arr) {
        arr = [];
        out.set(r.file_a, arr);
      }
      if (arr.length < 8) arr.push({ file: r.file_b, weight: r.weight });
    }
    return out;
  }

  /** Fetch the primary definition piece of a file, skipping file-header/license comments when definitions exist. */
  getPrimaryPiece(file: string): StoredPiece | null {
    const row = (this.db
      .prepare(
        "SELECT id, file, start_line AS start, end_line AS end, def_line AS def, head, role, sym FROM pieces WHERE file = ? AND sym != '' ORDER BY id LIMIT 1",
      )
      .get(file) ??
      this.db
        .prepare('SELECT id, file, start_line AS start, end_line AS end, def_line AS def, head, role, sym FROM pieces WHERE file = ? ORDER BY id LIMIT 1')
        .get(file)) as
      | { id: number; file: string; start: number; end: number; def: number; head: string; role: number; sym: string }
      | undefined;
    if (!row) return null;
    return { ...row, role: row.role as FileRole, bm25: 0 };
  }

  /**
   * Build a compact structural architecture map of the repository (or a subtree):
   * module directories by implementation density + highest import-centrality hub files with key symbols.
   */
  buildRepoMap(opts?: { subdir?: string; maxDirs?: number; maxHubs?: number }): string {
    const maxDirs = opts?.maxDirs ?? 8;
    const maxHubs = opts?.maxHubs ?? 6;
    const prefix = opts?.subdir ? opts.subdir.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '') : '';
    const rows = (prefix
      ? this.stmt('SELECT path, role, dir, stem, imports, symbols FROM files WHERE path = ? OR path LIKE ?').all(prefix, `${prefix}/%`)
      : this.stmt('SELECT path, role, dir, stem, imports, symbols FROM files').all()) as unknown as FileMetaRow[];
    if (rows.length === 0) return '';

    const dirCounts = new Map<string, { impl: number; test: number; doc: number }>();
    const byNoExt = new Map<string, FileMetaRow>();
    const byStem = new Map<string, FileMetaRow[]>();

    for (const r of rows) {
      const parts = r.path.split('/');
      const relParts = prefix ? r.path.slice(prefix.length).replace(/^\/+/, '').split('/').filter(Boolean) : parts;
      const bucketDir = prefix
        ? (relParts.length >= 2 ? `${prefix}/${relParts[0]}` : prefix)
        : (parts.length >= 3 ? `${parts[0]}/${parts[1]}` : parts.length === 2 ? parts[0] : '.');
      let dc = dirCounts.get(bucketDir);
      if (!dc) {
        dc = { impl: 0, test: 0, doc: 0 };
        dirCounts.set(bucketDir, dc);
      }
      if (r.role === ROLE_IMPL) dc.impl++;
      else if (r.role === ROLE_TEST) dc.test++;
      else dc.doc++;

      if (r.role === ROLE_IMPL) {
        const noExt = r.path.replace(/\.[^.]+$/, '').toLowerCase();
        byNoExt.set(noExt, r);
        let sArr = byStem.get(r.stem);
        if (!sArr) {
          sArr = [];
          byStem.set(r.stem, sArr);
        }
        sArr.push(r);
      }
    }

    const fanIn = new Map<string, number>();
    for (const r of rows) {
      if (!r.imports) continue;
      const seenForImporter = new Set<string>();
      for (const imp of r.imports.split(' ')) {
        if (!imp) continue;
        const exact = byNoExt.get(imp) ?? byNoExt.get(`${imp}/index`) ?? byNoExt.get(`${imp}/__init__`) ?? byNoExt.get(`${imp}/mod`);
        if (exact && exact.path !== r.path) {
          seenForImporter.add(exact.path);
          continue;
        }
        if (imp.includes('/')) {
          const suffix = `/${imp}`;
          for (const [k, target] of byNoExt) {
            if (target.path !== r.path && (k.endsWith(suffix) || k.endsWith(`${suffix}/index`))) {
              seenForImporter.add(target.path);
            }
          }
        } else {
          const stemHits = byStem.get(imp);
          if (stemHits && stemHits.length <= 2) {
            for (const target of stemHits) {
              if (target.path !== r.path) seenForImporter.add(target.path);
            }
          }
        }
      }
      for (const targetPath of seenForImporter) {
        fanIn.set(targetPath, (fanIn.get(targetPath) ?? 0) + 1);
      }
    }

    const sortedDirs = [...dirCounts.entries()]
      .filter(([, c]) => c.impl + c.test > 0)
      .sort((a, b) => (b[1].impl * 2 + b[1].test) - (a[1].impl * 2 + a[1].test))
      .slice(0, maxDirs);

    const hubs = [...fanIn.entries()]
      .filter(([, count]) => count >= 2)
      .sort((a, b) => b[1] - a[1])
      .slice(0, maxHubs);

    const lines: string[] = [];
    if (sortedDirs.length > 0) {
      const dirParts = sortedDirs.map(([d, c]) => `${d} (${c.impl} impl${c.test ? `, ${c.test} test` : ''})`);
      lines.push(`Modules (${rows.length} indexed files): ${dirParts.join(' · ')}`);
    }
    if (hubs.length > 0) {
      const metaByPath = new Map(rows.map((r) => [r.path, r]));
      const hubParts = hubs.map(([p, n]) => {
        const syms = (metaByPath.get(p)?.symbols ?? '').split(' ').filter(Boolean).slice(0, 3);
        return `${p} (${n} importers${syms.length ? `: ${syms.join(', ')}` : ''})`;
      });
      lines.push(`Core hubs: ${hubParts.join(' · ')}`);
    }
    return lines.join('\n');
  }
}

const handles = new Map<string, CodeIndexHandle>();
process.once('exit', () => {
  for (const h of handles.values()) h.close();
  handles.clear();
});

function initSchema(db: DatabaseSync) {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA temp_store = MEMORY;
    PRAGMA cache_size = -8000;
    PRAGMA busy_timeout = 2000;
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, val TEXT NOT NULL);
  `);
  const ver = (db.prepare("SELECT val FROM meta WHERE key = 'schema_version'").get() as { val: string } | undefined)?.val;
  if (ver !== SCHEMA_VERSION) {
    db.exec(`
      DROP TABLE IF EXISTS files;
      DROP TABLE IF EXISTS pieces;
      DROP TABLE IF EXISTS pieces_fts;
      DROP TABLE IF EXISTS sym_defs;
      DROP TABLE IF EXISTS git_cochange;
      DROP TABLE IF EXISTS git_commits_fts;
      DELETE FROM meta;
      CREATE TABLE files (
        path TEXT PRIMARY KEY,
        mtime REAL NOT NULL,
        size INTEGER NOT NULL,
        role INTEGER NOT NULL,
        dir TEXT NOT NULL,
        stem TEXT NOT NULL,
        imports TEXT NOT NULL,
        symbols TEXT NOT NULL
      );
      CREATE INDEX idx_files_stem ON files(stem);
      CREATE INDEX idx_files_dir ON files(dir);
      CREATE TABLE pieces (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        file TEXT NOT NULL,
        start_line INTEGER NOT NULL,
        end_line INTEGER NOT NULL,
        def_line INTEGER NOT NULL,
        head TEXT NOT NULL,
        role INTEGER NOT NULL,
        sym TEXT NOT NULL
      );
      CREATE INDEX idx_pieces_file ON pieces(file);
      CREATE VIRTUAL TABLE pieces_fts USING fts5(
        path_tok,
        name_tok,
        body_tok,
        content='',
        contentless_delete=1,
        tokenize='unicode61'
      );
      CREATE TABLE sym_defs (
        sym TEXT NOT NULL,
        file TEXT NOT NULL,
        PRIMARY KEY (sym, file)
      );
      CREATE TABLE git_cochange (
        file_a TEXT NOT NULL,
        file_b TEXT NOT NULL,
        weight REAL NOT NULL,
        PRIMARY KEY (file_a, file_b)
      );
      CREATE VIRTUAL TABLE git_commits_fts USING fts5(
        files UNINDEXED,
        msg_tok,
        tokenize='unicode61'
      );
    `);
    db.prepare("INSERT INTO meta(key, val) VALUES ('schema_version', ?)").run(SCHEMA_VERSION);
  }
}

function codeIndexPath(root: string): string {
  return path.join(appPath('cache', 'code-index'), `${projectSlug(path.resolve(root))}-${DB_FILE_TAG}.sqlite`);
}

/** A ranking hint only: an edit must never open or synchronize an index. */
export function peekWarmImporters(root: string, relFile: string, symbols?: string[]): string[] | null {
  const handle = handles.get(codeIndexPath(root));
  if (!handle || handle.isClosed) return null;
  try {
    if (!handle.counts().files) return null;
    if (path.isAbsolute(relFile)) relFile = path.relative(root, relFile).replaceAll('\\', '/');
    if (!symbols) {
      const defs = handle.db.prepare('SELECT sym FROM sym_defs WHERE file = ? LIMIT 8').all(relFile);
      const stem = path.parse(relFile).name;
      symbols = [...new Set([...defs.map(r => String(r.sym)), ...(stem.length >= 3 && stem !== 'index' ? [stem] : [])])].slice(0, 8);
    }
    if (!symbols.length) return null;
    const query = symbols.map(s => `"${s.toLowerCase().replace(/"/g, '')}"`).join(' OR ');
    const rows = handle.db.prepare('SELECT DISTINCT p.file FROM pieces_fts f JOIN pieces p ON p.id = f.rowid WHERE pieces_fts MATCH ? AND p.file != ? LIMIT 60').all(query, relFile);
    return rows.map(r => String(r.file));
  } catch {
    return null;
  }
}

/** Synchronous fan-in estimate from an already-open code index (0 when cold). */
export function peekWarmFanIn(root: string, relFile: string): number {
  return peekWarmImporters(root, relFile)?.length ?? 0;
}

export async function openCodeIndex(root: string): Promise<CodeIndexHandle> {
  const absRoot = path.resolve(root);
  const dbPath = codeIndexPath(absRoot);
  const cacheDir = path.dirname(dbPath);
  const existing = handles.get(dbPath);
  if (existing) {
    existing.lastUsed = Date.now();
    return existing;
  }

  const { DatabaseSync: DbCtor } = await loadSqlite();
  let db: DatabaseSync;
  try {
    ensureDir(cacheDir);
    db = new DbCtor(dbPath);
    initSchema(db);
  } catch {
    try {
      for (const suffix of ['', '-wal', '-shm']) fs.rmSync(dbPath + suffix, { force: true });
      ensureDir(cacheDir);
      db = new DbCtor(dbPath);
      initSchema(db);
    } catch {
      db = new DbCtor(':memory:');
      initSchema(db);
    }
  }
  const handle = new CodeIndexHandle(absRoot, dbPath, db);
  handles.set(dbPath, handle);
  return handle;
}

export function closeAllCodeIndexes(): void {
  for (const h of handles.values()) h.close();
  handles.clear();
}

export function closeIdleCodeIndexes(idleMs: number, now = Date.now()): number {
  let closed = 0;
  for (const [k, h] of handles) {
    if (now - h.lastUsed < idleMs) continue;
    h.close();
    handles.delete(k);
    closed++;
  }
  return closed;
}
