import fs from 'node:fs';
import path from 'node:path';
import { sensitivePathReason } from '../guard/local-paths';
import { readTool, plainReadPath } from '../tools/fs-tools';
import { readManyTool, searchTool } from '../tools/favilla-tools';
import { globTool, grepTool } from '../tools/search-tools';
import { symbolsTool } from '../tools/symbols';
import type { ToolBinding, ToolContext, ToolOutput } from '../tools/types';
import { stableStringify } from '../util/json';
import { isInside, readSelector, resolvePath } from '../util/paths';

export function isCompleteJsonObject(raw: string): boolean {
  const s = raw.trim();
  if (!s.startsWith('{') || !s.endsWith('}')) return false;
  let string = false, depth = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (string && c === '\\') { i++; continue; }
    if (c === '"') string = !string;
    if (string) continue;
    if (c === '{') depth++;
    if (c === '}' && --depth === 0 && i !== s.length - 1) return false;
  }
  return !string && depth === 0;
}

// Check identity, not just kind: recall, media and extensions can also be labelled read-only.
const safe = new Set<ToolBinding['def']>([readTool, readManyTool, searchTool, grepTool, globTool, symbolsTool]);
export function speculativeBinding(b: ToolBinding) { return b.def.readOnly === true && safe.has(b.def); }

function stamp(file: string) {
  const s = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
  return s ? `${s.ino}/${s.ctimeNs}/${s.mtimeNs}/${s.size}` : '';
}

const REASONING_PATH_RE = /(?:^|[\s`"'(\[,:])([A-Za-z0-9_@.-]+(?:\/[A-Za-z0-9_@.-]+)*\.(?:[cm]?[jt]sx?|go|py|rs|json|md|css|scss|html|toml|ya?ml|sql|sh))(?=$|[\s`"'()\].,:;!?])/g;
const MAX_WARM_FILES = 6;
const MAX_WARM_BYTES = 256 * 1024;

function hasSymlinkSegment(root: string, abs: string): boolean {
  for (let at = root; ; ) {
    if (fs.lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink()) return true;
    if (at === abs || !path.relative(at, abs)) return false;
    at = path.join(at, path.relative(at, abs).split(path.sep)[0]);
  }
}

type Result = { output: ToolOutput; commit: () => boolean; ms: number };
export class SpeculativeBatch {
  private controller = new AbortController();
  readonly signal: AbortSignal;
  private entries = new Map<string, { name: string; key: string; start: number; result: Promise<Result | undefined> }>();
  private reasoningTail = '';
  readonly warmedPaths = new Set<string>();
  // A transport stall ends the stream, not the turn: a kept tool call can still claim its read.
  constructor(turnSignal: AbortSignal, private stats: { started: number; hits: number; savedMs: number }) {
    this.signal = AbortSignal.any([turnSignal, this.controller.signal]);
  }
  available(id: string) { return !this.signal.aborted && this.entries.size < 4 && !this.entries.has(id); }
  dispose() { this.controller.abort(); this.entries.clear(); this.reasoningTail = ''; }

  /**
   * While the model streams reasoning tokens, quietly warm the OS page cache and language server for
   * real in-workspace files it names, hiding disk/LSP cold-start latency behind thinking time with zero side effects.
   */
  warmFromReasoning(delta: string, cwd: string, onWarm?: (abs: string) => void): void {
    if (this.signal.aborted || !delta || this.warmedPaths.size >= MAX_WARM_FILES) return;
    const chunk = `${this.reasoningTail}${delta}`;
    this.reasoningTail = chunk.slice(-256);
    REASONING_PATH_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = REASONING_PATH_RE.exec(chunk)) !== null) {
      if (this.warmedPaths.size >= MAX_WARM_FILES) break;
      const rel = m[1];
      if (!rel || rel.includes('..')) continue;
      const abs = resolvePath(cwd, rel);
      if (this.warmedPaths.has(abs) || !isInside(cwd, abs) || hasSymlinkSegment(cwd, abs) || sensitivePathReason(abs, cwd)) continue;
      const st = fs.statSync(abs, { throwIfNoEntry: false });
      if (!st || !st.isFile() || st.size > MAX_WARM_BYTES) continue;
      this.warmedPaths.add(abs);
      void fs.promises.readFile(abs).catch(() => {});
      onWarm?.(abs);
    }
  }

  start(id: string, name: string, b: ToolBinding, input: Record<string, unknown>, ctx: ToolContext) {
    if (!this.available(id) || !speculativeBinding(b)) return;
    // The literal and its selector base may change independently; only execute after the normal path checks.
    if (b.def === readTool && typeof input.path === 'string' && readSelector(input.path, ctx.cwd).path !== readSelector(input.path).path) return;
    const versions = new Map<string, string>();
    const paths = Array.isArray(input.paths)
      ? input.paths.map((s) => readSelector(s, ctx.cwd).path)
      : [typeof input.path === 'string' ? readSelector(input.path, ctx.cwd).path : '.'];
    for (const p of paths) {
      if (typeof p !== 'string') return;
      const abs = resolvePath(ctx.cwd, p);
      if (!isInside(ctx.cwd, abs) || (b.def.kind === 'read' && (input.region || !plainReadPath(abs)))) return;
      if (hasSymlinkSegment(ctx.cwd, abs)) return;
      versions.set(abs, stamp(abs));
    }
    if (Array.isArray(input.paths) && input.paths.some(s => readSelector(s, ctx.cwd).path !== readSelector(s).path)) return;
    const commits: (() => void)[] = [];
    const real = ctx.files;
    const files = new Proxy(real, { get(target, prop) {
      switch (prop) {
        case 'recordRead': case 'recordRecent': return (p: string) => commits.push(() => target[prop](p));
        case 'recordShown': return (...args: Parameters<typeof real.recordShown>) => commits.push(() => target.recordShown(...args));
        case 'recordSnapshot': return (...args: Parameters<typeof real.recordSnapshot>) => commits.push(() => target.recordSnapshot(...args));
        case 'earlierRead': case 'foldAgainstSnapshot': case 'hasCurrentCoverage': case 'hasTouched': case 'lastTouch': case 'restoreGuard': case 'checkEditable': case 'recent': case 'written': case 'coverage': case 'readWhole': case 'shownWhole': case 'shownBy': return typeof target[prop] === 'function' ? (target[prop] as (...a: unknown[]) => unknown).bind(target) : target[prop];
        default: throw new Error('Not available on a speculative read');
      }
    } });
    const start = performance.now();
    const result = Promise.resolve().then(async () => {
      this.signal.throwIfAborted();
      const output = await b.def.execute(input, { ...ctx, files, signal: this.signal, progress: () => {}, show: () => {} });
      return { output, ms: performance.now() - start, commit: () => {
        if (this.signal.aborted || [...versions].some(([p, v]) => stamp(p) !== v)) return false;
        for (const apply of commits) apply();
        return true;
      } };
    }).catch(() => undefined);
    this.entries.set(id, { name, start, key: stableStringify(input), result });
    this.stats.started++;
  }

  async take(id: string, name: string, input: Record<string, unknown>) {
    const entry = this.entries.get(id);
    if (!entry || entry.name !== name || entry.key !== stableStringify(input)) return;
    this.entries.delete(id);
    const overlap = performance.now() - entry.start;
    const r = await entry.result;
    if (!r || r.output.isError || !r.commit()) return;
    this.stats.hits++;
    this.stats.savedMs += Math.round(Math.min(overlap, r.ms));
    return r.output;
  }
}
