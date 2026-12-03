import type { Message, TextPart, ToolCallPart, ToolResultPart } from '../types';
import type { BlobStore } from '../store/blobs';
import { fullSaid, fullText } from '../store/pack';
import { estimateMessageTokens } from '../util/tokens';
import { stableStringify } from '../util/json';
export { cliffRescuePays } from './cache-cut';
import { cliffRescuePays, selectOptimalPrefixCut, type PrefixCacheContext } from './cache-cut';

/**
 * Light compaction: the conversation stays as it is (every user message, every word the model wrote,
 * every tool call), and only tool output that has stopped being useful is cut down to a stub: output a
 * later call superseded (the same file read again, the same command run again) and large output from
 * earlier steps. The full text stays in the blob store, so recall brings any of it back word for word.
 */

export interface PruneItem {
  msgIndex?: number;
  superseded?: boolean;
  callId: string;
  /** What the model keeps seeing in place of the output. */
  stub: string;
  /** Length of the output the stub stands for. */
  chars: number;
}

/** Results this long or longer from before the recent steps are cut down even when nothing superseded them. */
const LARGE = 6000;
/** Structured/repetitive shell logs or tables from earlier steps fold above this size while keeping head, rare lines, and tail. */
const REPETITIVE_SHELL = 2200;
/** Sibling batch commands (3+ old runs of the same normalized command family) fold above this size. */
const SIBLING_SHELL = 1400;
const SIBLING_MIN_COUNT = 3;
/** Below this, a superseded result is too small to be worth a stub. */
const SMALL = 800;
const HEAD = 500;
const SHELL_STUB_BUDGET = 520;
const SHELL_TAIL_BUDGET = 160;

const lineShape = (line: string): string =>
  line
    .toLowerCase()
    .replace(/^\s*(?:\[?(?:\d{4}-\d\d-\d\d[T ])?\d\d:\d\d:\d\d(?:[.,]\d+)?(?:Z|[+-]\d\d:\d\d)?\]?[ \t]+|\d+\s*[:|\t ]\s*)/, '')
    .replace(/[\p{L}\p{N}_]+/gu, (word) => (/\d/.test(word) || /^[a-f]{8,}$/i.test(word) ? '#' : word))
    .replace(/\s+/g, ' ')
    .trim();

const isSubstantiveShape = (s: string): boolean => s.length >= 12 && /\p{L}/u.test(s);

/** Whether `text` is dominated by repeated structured log or table rows (>= 50% repeated substantive templates). */
export function hasRepetitiveTemplate(text: string): boolean {
  const sample = text.length > 32_768 ? text.slice(0, 32_768) : text;
  const lines = sample.split(/\r?\n/);
  if (lines.length < 12) return false;
  const freq = new Map<string, number>();
  const shapes: string[] = [];
  for (const line of lines) {
    const s = lineShape(line);
    if (!s) continue;
    freq.set(s, (freq.get(s) ?? 0) + 1);
    shapes.push(s);
  }
  if (shapes.length < 12 || freq.size < 2 || freq.size >= shapes.length * 0.65) return false;
  let repeated = 0;
  for (const s of shapes) {
    if (isSubstantiveShape(s) && (freq.get(s) ?? 0) >= 3) repeated++;
  }
  return repeated >= shapes.length * 0.5;
}

/**
 * Normalized command family key for batch-sibling detection across earlier tool rounds
 * (e.g. `python -B -m pkg.cli replay --step 1 --slice a`..`h` or `pytest tests/a.py`..`d.py`).
 * Compound multi-statement scripts return null so ad-hoc shell blocks never merge into a family.
 */
function shellFamilyKey(call: ToolCallPart | undefined): string | null {
  if (!call || !SHELLS.test(call.name)) return null;
  const i = (call.input ?? {}) as Record<string, unknown>;
  const raw = (Array.isArray(i.command) ? (i.command as unknown[]).join(' ') : typeof i.command === 'string' ? i.command : '').trim();
  if (!raw || /[\r\n]|&&|\|\||[;|`]|\$\(/.test(raw)) return null;
  const unquoted = raw.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '*');
  const tokens = unquoted.split(/\s+/).filter(Boolean);
  if (tokens.length < 2) return null;
  const wd = typeof i.workdir === 'string' ? i.workdir : typeof i.cwd === 'string' ? i.cwd : '';
  const norm: string[] = [];
  let fixedPositionalKept = false;
  for (let idx = 0; idx < tokens.length; idx++) {
    const tok = tokens[idx];
    if (idx === 0) {
      norm.push(tok.replace(/^.*[\\/]/, '').toLowerCase());
      continue;
    }
    if (tok === '-m' && idx + 1 < tokens.length) {
      norm.push('-m', tokens[++idx]);
      continue;
    }
    if (/^--[A-Za-z0-9_-]+=/.test(tok)) {
      norm.push(`${tok.slice(0, tok.indexOf('='))}=*`);
      continue;
    }
    if (/^-[A-Za-z]$/.test(tok)) {
      norm.push(tok);
      if (idx + 1 < tokens.length && !tokens[idx + 1].startsWith('-') && !/^-[BbuvVqEesx]+$/.test(tok)) {
        norm.push('*');
        idx++;
      }
      continue;
    }
    if (/^--[A-Za-z0-9_-]+$/.test(tok)) {
      norm.push(tok);
      if (idx + 1 < tokens.length && !tokens[idx + 1].startsWith('-')) {
        norm.push('*');
        idx++;
      }
      continue;
    }
    if (!fixedPositionalKept && /^[a-z][a-z0-9_-]*$/i.test(tok) && !/[./\\:\d]/.test(tok)) {
      fixedPositionalKept = true;
      norm.push(tok.toLowerCase());
    } else {
      norm.push('*');
    }
  }
  return norm.includes('*') ? `${wd}|${norm.join(' ')}` : null;
}

/**
 * Summarize a long output within `maxChars`. When substantive repeated log/table templates dominate (>= 50% of
 * non-empty lines), keep the opening line and the rarest distinct lines in original order so diagnostics, overrides,
 * and errors survive light pruning; otherwise return a clean line-bounded head slice so source code stays intact.
 */
export function excerptLines(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const cap = 262_144;
  const sample = text.length > cap ? text.slice(0, cap) : text;
  const lines = sample.split(/\r?\n/);
  const rows: { i: number; line: string; s: string }[] = [];
  const freq = new Map<string, number>();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const s = lineShape(line);
    if (!s) continue;
    freq.set(s, (freq.get(s) ?? 0) + 1);
    rows.push({ i, line, s });
  }
  let repeatedSubstantive = 0;
  for (const r of rows) {
    if (isSubstantiveShape(r.s) && (freq.get(r.s) ?? 0) >= 3) repeatedSubstantive++;
  }
  if (rows.length >= 6 && freq.size >= 2 && repeatedSubstantive >= rows.length * 0.5 && freq.size < rows.length * 0.65) {
    const first = rows[0];
    const firstCap = Math.floor(maxChars * 0.45);
    const firstText = first.line.length > firstCap ? `${first.line.slice(0, firstCap)}…` : first.line;
    const picked: { i: number; line: string }[] = [{ i: first.i, line: firstText }];
    let used = firstText.length;
    const rest = rows.slice(1).sort((a, b) => (freq.get(a.s)! - freq.get(b.s)!) || a.i - b.i);
    for (const r of rest) {
      const gap = 3; // "\n…" worst-case separator
      if (used + r.line.length + gap > maxChars) continue;
      picked.push({ i: r.i, line: r.line });
      used += r.line.length + gap;
      if (used >= maxChars - 8) break;
    }
    if (picked.length >= 2) {
      picked.sort((a, b) => a.i - b.i);
      const out: string[] = [];
      let prevIdx = -1;
      for (const p of picked) {
        if (prevIdx >= 0 && p.i > prevIdx + 1) out.push('…');
        out.push(p.line);
        prevIdx = p.i;
      }
      if (prevIdx < rows[rows.length - 1].i || text.length > sample.length) out.push('…');
      const joined = out.join('\n');
      if (joined.length <= maxChars) return joined;
    }
  }
  const cut = text.lastIndexOf('\n', maxChars);
  return `${text.slice(0, cut > 100 ? cut : maxChars)}\n…`;
}

const READS = /^(read|read_file|Read|view_image)$/;
const WRITES = /^(write|write_file|Write)$/;
const UNCHANGED = /^\[Unchanged since earlier read in active context|^\S.* lines \d+-\d+ have not changed since call \S+ showed them/;
const SHELLS = /^(shell|shell_command|Bash)$/;
const SEARCHES = /^(search|Grep|Glob)$/;
const WEB_FETCHES = /^(web_fetch|WebFetch)$/;
const WEB_SEARCHES = /^(web_search|WebSearch)$/;

/** Strip trailing `:start-end` / `:-N` / `:full` selector from a read path while preserving Windows `C:/` drive colons. */
function splitReadTarget(raw: string): { base: string; ranged: boolean } {
  const norm = raw.trim().replace(/\\/g, '/');
  const m = /^(.*?):(\d+(?:-\d+)?|-\d+|full)$/.exec(norm);
  if (!m || /^[A-Za-z]$/.test(m[1])) return { base: norm, ranged: false };
  return { base: m[1], ranged: m[2] !== 'full' };
}

/**
 * The keys a call's output answers. A later call answers one only with exactly the same key, and a result goes only
 * when every key of it was answered: a read of other lines of a file, or of one file of several, replaces nothing.
 */
function keys(call: ToolCallPart | undefined): string[] {
  if (!call) return [];
  const i = (call.input ?? {}) as Record<string, unknown>;
  const str = (k: string) => (typeof i[k] === 'string' ? (i[k] as string) : '');
  if (READS.test(call.name)) {
    const paths = Array.isArray(i.paths) ? (i.paths as unknown[]).map(String) : [str('path') || str('file_path')];
    const range = i.offset !== undefined || i.limit !== undefined || i.tail !== undefined ? `@${String(i.offset ?? '')}+${String(i.limit ?? '')}+${String(i.tail ?? '')}` : '';
    return paths.filter(Boolean).map((p) => {
      const t = splitReadTarget(p);
      return t.ranged || range ? `read:${p.replace(/\\/g, '/')}${range}` : `read:${t.base}`;
    });
  }
  if (SHELLS.test(call.name)) {
    const c = Array.isArray(i.command) ? (i.command as unknown[]).join(' ') : str('command');
    return c ? [`cmd:${str('workdir') || str('cwd')}|${c.trim()}`] : [];
  }
  if (SEARCHES.test(call.name)) return [`search:${call.name}:${stableStringify(i)}`];
  if (call.name === 'check') return [`check:${JSON.stringify(i.only ?? null)}|${str('path')}`];
  // The same page or search asked again (after a compaction, by a model that lost track): the newer answer stands.
  if (WEB_FETCHES.test(call.name)) return str('url') ? [`fetch:${str('url').trim().replace(/#.*$/, '')}|${String(i.start ?? '')}|${str('prompt').trim()}`] : [];
  if (WEB_SEARCHES.test(call.name)) return str('query') ? [`websearch:${str('query').trim()}|${JSON.stringify(i.allowed_domains ?? null)}|${str('recency')}`] : [];
  if (/^(browser|Screenshot|screenshot)$/.test(call.name)) return ['browser'];
  return [];
}

/** Input paths for successful mutation results, including both sides of a rename. */
export function mutationPaths(call: ToolCallPart): string[] {
  const i = (call.input ?? {}) as Record<string, unknown>;
  if (WRITES.test(call.name) || /^(edit|Edit)$/.test(call.name)) {
    const file = i.path ?? i.file_path;
    return typeof file === 'string' ? [file] : [];
  }
  if (call.name !== 'apply_patch') return [];
  const patch = typeof i.patch === 'string' ? i.patch : typeof i.input === 'string' ? i.input : call.raw ?? '';
  return [...patch.matchAll(/^\*\*\* (?:Update File|Delete File|Move to|Add File): (.+)$/gm)].map(m => m[1].trim());
}

/** An earlier multi-file read goes only if every file has a newer complete source or mutation. */
export function supersededReads(messages: Message[], from = 0, indexed?: Map<string, ToolCallPart>) {
  const calls = indexed ?? new Map(messages.slice(from).flatMap(m => m.parts.flatMap(p => p.type === 'tool_call' ? [[p.id, p] as const] : [])));
  const later = new Map<string, 'read' | 'edit' | 'write'>();
  const stale = new Map<ToolResultPart, { file: string; edited: boolean }>();
  for (let n = messages.length - 1; n >= from; n--) for (let j = messages[n].parts.length - 1; j >= 0; j--) {
    const p = messages[n].parts[j];
    if (p.type !== 'tool_result' || p.isError) continue;
    const call = calls.get(p.callId);
    if (!call) continue;
    if (!READS.test(call.name)) {
      for (const path of mutationPaths(call)) later.set(path.replace(/\\/g, '/'), WRITES.test(call.name) ? 'write' : 'edit');
      continue;
    }
    if (p.pruned || !p.content || UNCHANGED.test(p.content) || p.images?.length) continue;
    const i = (call.input ?? {}) as Record<string, unknown>;
    const paths = Array.isArray(i.paths) ? i.paths : [i.path ?? i.file_path];
    const targets = paths.filter((path): path is string => typeof path === 'string' && !!path).map(splitReadTarget);
    if (targets.length && targets.every(t => later.has(t.base))) stale.set(p, { file: targets.map(t => t.base).join(', '), edited: targets.some(t => later.get(t.base) === 'edit') });
    if (i.offset !== undefined || i.limit !== undefined || i.tail !== undefined || i.outline || i.region || /\[Showing (?:lines|final lines|pages) |\[Lines 1-\d+ of \d+\./.test(p.content)) continue;
    for (const t of targets) if (!t.ranged && !t.base.includes('#')) later.set(t.base, 'read');
  }
  return stale;
}

/**
 * Which tool results of `messages[from..]` to cut down. The results of the last `keepRecent` tool rounds
 * are never touched: they are what the model is working with now.
 */
export function planPrune(messages: Message[], from: number, keepRecent: number): PruneItem[] {
  const calls = new Map<string, ToolCallPart>();
  for (let i = from; i < messages.length; i++) for (const p of messages[i].parts) if (p.type === 'tool_call') calls.set(p.id, p);
  // Rounds, newest last: each message that carries tool results.
  const rounds: number[] = [];
  for (let i = from; i < messages.length; i++) if (messages[i].parts.some((p) => p.type === 'tool_result')) rounds.push(i);
  // With no more rounds than that, everything is recent and nothing is cut.
  if (rounds.length <= keepRecent) return [];
  const cutoff = rounds[rounds.length - keepRecent];
  // The newest index at which each key (or whole file via full read / overwrite) was answered.
  const latest = new Map<string, number>();
  const staleReads = supersededReads(messages, from, calls);
  rounds.forEach((i) => {
    for (const p of messages[i].parts) {
      if (p.type !== 'tool_result') continue;
      const call = calls.get(p.callId);
      // A read that failed answers nothing; a command that failed is still the newest word on that command.
      if (p.isError && !SHELLS.test(call?.name ?? '') && call?.name !== 'check') continue;
      // A read that only points back to an earlier one (fs-tools: "have not changed since call X") holds no lines:
      // counted as newer, it cut the very read it points to.
      if (UNCHANGED.test(p.content) || (p.pruned && READS.test(p.name))) continue;
      for (const k of keys(call)) latest.set(k, i);
    }
  });
  const items: PruneItem[] = [];
  const oldShellFamilies = new Map<string, number>();
  for (const i of rounds) {
    if (i >= cutoff) break;
    for (const p of messages[i].parts) {
      if (p.type !== 'tool_result' || p.pruned || p.isError) continue;
      const fam = shellFamilyKey(calls.get(p.callId));
      if (fam) oldShellFamilies.set(fam, (oldShellFamilies.get(fam) ?? 0) + 1);
    }
  }
  for (const i of rounds) {
    if (i >= cutoff) break;
    for (const p of messages[i].parts) {
      if (p.type !== 'tool_result' || p.pruned) continue;
      const call = calls.get(p.callId);
      const answered = keys(call);
      let superseded = answered.length > 0 && answered.every((k) => (latest.get(k) ?? -1) > i);
      const replacement = staleReads.get(p);
      const stale = replacement?.edited && p.content.length < 1600 ? undefined : replacement;
      if (stale) superseded = true;
      const size = p.content.length;
      const images = (p.images ?? []).filter((img) => img.data).length;
      const isOldShell = !!call && SHELLS.test(call.name);
      const fam = isOldShell && !p.isError ? shellFamilyKey(call) : null;
      const foldableOldShell =
        isOldShell &&
        ((size >= REPETITIVE_SHELL && hasRepetitiveTemplate(p.content)) ||
          (fam !== null && (oldShellFamilies.get(fam) ?? 0) >= SIBLING_MIN_COUNT && size >= SIBLING_SHELL));
      // Non-superseded image reads/screenshots stay governed by the unified image budget and compaction boundary rather
      // than getting wiped out by light text pruning at 50% context.
      if (!(superseded && (size >= SMALL || images > 0)) && size < LARGE && !foldableOldShell) continue;
      const stub = stale?.edited ? `[Earlier read of ${stale.file} (${p.content.split('\n').length} lines) superseded by later edit; read again for current lines or recall call_id=${p.callId}]` : stubFor(p, superseded, images);
      items.push({ callId: p.callId, msgIndex: i, superseded, chars: size, stub });
    }
  }
  return items;
}



/**
 * Whether a round is worth the provider's prompt cache. A round rewrites early messages and the cache keeps only
 * what a request appends, so the invalidated suffix of the next request is fresh (ChatGPT backend, 2026-11-02). Near
 * the summary mark, a round that brings context back below the background-draft mark (`0.75 * compactAt`) puts full
 * compaction off meaningfully; before that the round has to pay back its cache invalidation over the remaining steps.
 */
export function prunePays(o: { context: number; saving: number; compactAt: number; requests: number; cachedShare: number; invalidated?: number; stepGrowth?: number }): boolean {
  if (cliffRescuePays(o)) return true;
  const bustTokens = o.invalidated ?? o.context;
  return o.requests * o.cachedShare * o.saving >= (1 - o.cachedShare) * bustTokens;
}

/**
 * Filter candidate `PruneItem`s to the suffix `[cutIndex..]` whose cache-weighted token savings exceed the one-time
 * prefix-cache invalidation penalty. Drops tiny early cuts that would otherwise invalidate tens of thousands of cached
 * tokens ahead of a large recent tool output.
 */
export function filterPruneByPrefixCut(
  messages: Message[],
  from: number,
  items: PruneItem[],
  cache: PrefixCacheContext,
): { items: PruneItem[]; invalidatedTokens: number } | null {
  if (!items.length) return null;
  const scale = Math.max(0.4, cache.tokenScale ?? 1);
  const byCallId = new Map(items.map((it) => [it.callId, it]));
  const msgOfCall = new Map<string, number>();
  const savingsByMessage = new Map<number, number>();
  for (let i = Math.max(0, from); i < messages.length; i++) {
    for (const p of messages[i].parts) {
      if (p.type !== 'tool_result') continue;
      const it = byCallId.get(p.callId);
      if (!it) continue;
      msgOfCall.set(p.callId, i);
      const saved = Math.max(0, ((it.chars - it.stub.length) / 3.5) * scale);
      if (saved > 0) savingsByMessage.set(i, (savingsByMessage.get(i) ?? 0) + saved);
    }
  }
  const cut = selectOptimalPrefixCut(messages, from, savingsByMessage, cache);
  if (!cut) return null;
  return {
    items: items.filter((it) => (msgOfCall.get(it.callId) ?? -1) >= cut.cutIndex),
    invalidatedTokens: cut.invalidatedTokens,
  };
}

function extractShellTail(text: string, maxChars: number): { headSource: string; tail: string } | null {
  const trimmed = text.replace(/(?:\r?\n)+$/, '');
  const lines = trimmed.split(/\r?\n/);
  if (lines.length < 4) return null;
  const picked: string[] = [];
  let used = 0;
  let cutLineIdx = lines.length;
  for (let i = lines.length - 1; i >= 2 && picked.length < 3; i--) {
    const rawLine = lines[i].trimEnd();
    if (!rawLine.trim()) continue;
    const line = rawLine.length > maxChars - 8 ? `…${rawLine.slice(-(maxChars - 9))}` : rawLine;
    const add = line.length + (picked.length ? 1 : 0);
    if (picked.length > 0 && used + add > maxChars) break;
    if (picked.length === 0 && line.length > maxChars) return null;
    picked.unshift(line);
    used += add;
    cutLineIdx = i;
  }
  if (!picked.length) return null;
  const headSource = lines.slice(0, cutLineIdx).join('\n');
  if (!headSource.trim()) return null;
  return { headSource, tail: picked.join('\n') };
}

function stubFor(p: ToolResultPart, superseded: boolean, images: number): string {
  // A repeated status line can occupy the entire preview. Spend the same space on
  // consecutive runs only once, in order, with the count so a repeated event is not lost.
  const isShell = SHELLS.test(p.name);
  let preview = p.content;
  if (!superseded && isShell && preview.length > HEAD) {
    const cap = 64_000;
    const cut = preview.length > cap ? preview.lastIndexOf('\n', cap) : -1;
    const sample = preview.length <= cap ? preview : preview.slice(0, cut > 0 ? cut : cap) + '\n…';
    const lines = sample.split('\n');
    const runs: string[] = [];
    const clock = /^\[?(?:\d{4}-\d\d-\d\d[T ])?\d\d:\d\d:\d\d(?:[.,]\d+)?(?:Z|[+-]\d\d:\d\d)?\]?[ \t]+/;
    let used = 0;
    for (let i = 0; i < lines.length && used <= HEAD;) {
      let end = i + 1;
      const body = lines[i].replace(clock, '');
      while (end < lines.length && (lines[end] === lines[i] ||
        (body !== lines[i] && clock.test(lines[end]) && lines[end].replace(clock, '') === body))) end++;
      const last = lines[end - 1];
      const line = end - i > 2
        ? `${lines[i]}\n[${end - i} consecutive occurrences in sample]${last !== lines[i] ? `\n${last}` : ''}`
        : lines.slice(i, end).join('\n');
      runs.push(line);
      used += line.length + 1;
      i = end;
      if (i < lines.length && used > HEAD) runs.push('…');
    }
    const collapsed = runs.join('\n');
    if (collapsed.length <= HEAD) preview = collapsed;
  }
  let head: string;
  if (isShell && preview.length > HEAD) {
    const split = extractShellTail(p.content, SHELL_TAIL_BUDGET);
    if (split) {
      const headBudget = Math.max(180, SHELL_STUB_BUDGET - split.tail.length - 4);
      const top = excerptLines(split.headSource, headBudget).replace(/\n…$/, '');
      head = top.includes(split.tail) ? excerptLines(preview, SHELL_STUB_BUDGET) : `${top}\n…\n${split.tail}`;
    } else {
      head = excerptLines(preview, HEAD);
    }
  } else {
    head = preview.length > HEAD ? excerptLines(preview, HEAD) : preview;
  }
  const why = superseded ? 'a later call has newer output' : 'it is from earlier steps';
  const ids = (p.images ?? []).map((i) => i.id).filter(Boolean);
  const pics = images ? `, ${images} image${images === 1 ? '' : 's'}${ids.length ? ` (${ids.join(', ')})` : ''}` : '';
  return `${head}\n[Cut to save context (${p.content.length} chars${pics}; ${why}). recall with call_id ${p.callId} returns it in full.]`;
}

/** A message as a request may carry it: images whose data left memory (pruned or released) are left out. */
export function sendable(m: Message): Message {
  const blank = m.parts.some((p) => (p.type === 'image' && !p.data) || (p.type === 'tool_result' && p.images?.some((i) => !i.data)));
  if (!blank) return m;
  return {
    ...m,
    parts: m.parts.filter((p) => p.type !== 'image' || !!p.data).map((p) => (p.type === 'tool_result' && p.images ? { ...p, images: p.images.filter((i) => !!i.data) } : p)),
  };
}

export const UNSTORED_TOOL_OUTPUT = 'The tool ran, but its output was not stored and its effects may be in place.';

/** What a call that never got its result is answered with, in what is sent. */
export const UNANSWERED = 'Favilla stopped before this call finished (it was closed, stopped or crashed while the call waited or ran), so there is no result. Check the state it would have changed before relying on it.';

/**
 * Every tool call answered in the message right after it, and every result next to its call, as providers require.
 * A history can end in calls that never ran (the process ended while a tool ran) or hold results whose call a summary
 * replaced, and sent as it was, every later request failed with a 400. Only what is sent changes, and as little as
 * that: missing answers go into the message that follows (a new one only where none or an assistant follows), a result
 * without its call becomes a line of text in its place. `at` maps an index of `messages` to its index in the result.
 */
export function pairToolCalls(messages: Message[]): { messages: Message[]; at: (i: number) => number } {
  const out: Message[] = [];
  const index: number[] = [];
  let open: ToolCallPart[] = [];
  const answers = (calls: ToolCallPart[]): ToolResultPart[] => calls.map((c) => ({ type: 'tool_result', callId: c.id, name: c.name, content: UNANSWERED, isError: true }));
  messages.forEach((m, i) => {
    if (m.role === 'assistant') {
      if (open.length) out.push({ id: `${m.id}:answers`, role: 'user', origin: 'tool', parts: answers(open), time: m.time });
      index[i] = out.length;
      out.push(m);
      open = m.parts.filter((p): p is ToolCallPart => p.type === 'tool_call');
      return;
    }
    const asked = new Map(open.map((c) => [c.id, c]));
    open = [];
    const seen = new Set<string>();
    let changed = false;
    const parts = m.parts.map((p) => {
      if (p.type !== 'tool_result') return p;
      if (asked.has(p.callId) && !seen.has(p.callId)) {
        seen.add(p.callId);
        return p;
      }
      changed = true;
      return { type: 'text' as const, text: `[A result of ${p.name} whose call is not shown here: ${p.content.length > 400 ? `${p.content.slice(0, 400)}…` : p.content}]`, synthetic: true };
    });
    const missing = [...asked.values()].filter((c) => !seen.has(c.id));
    index[i] = out.length;
    if (!changed && !missing.length) return void out.push(m);
    // The answers go before the message's other parts, after the results it has.
    const results = parts.filter((p) => p.type === 'tool_result');
    out.push({ ...m, parts: [...results, ...answers(missing), ...parts.filter((p) => p.type !== 'tool_result')] });
  });
  if (open.length) out.push({ id: `${messages.at(-1)?.id ?? 'end'}:answers`, role: 'user', origin: 'tool', parts: answers(open), time: Date.now() });
  return { messages: out, at: (i) => index[i] ?? out.length };
}

/**
 * Most of the user's words a summary carries; past it the rest stay in the history for recall. A tenth of the window
 * on a large one, with a single-message ceiling so one giant log or table paste never starves earlier turns or bloats
 * every post-compaction request.
 */
const SAID_CHARS = 16_000;
const SAID_SHARE = 0.1;
const CHARS_PER_TOKEN = 3.5;
const PER_MESSAGE_CAP = 12_000;
const MIN_ENTRY_CHARS = 420;
const LEFT_OUT = 'Earlier messages are left out here; recall finds them.';
const LEFT_OUT_RE = /^Earlier messages (?:\(#\d+\.\.#\d+\) )?are left out here; recall finds them/;

function textOf(m: Message, blobs?: BlobStore): string {
  return m.parts
    .filter((p): p is TextPart => p.type === 'text' && !p.synthetic)
    .map((p) => fullText(p, blobs))
    .join('\n')
    .trim();
}

function collapseUserPastes(text: string, messageIndex: number | undefined, minCut: number): string | null {
  if (messageIndex === undefined || text.length <= minCut + 320) return null;
  const cuts: { from: number; to: number }[] = [];
  const fenceSpans: { start: number; end: number }[] = [];

  if (/<pasted\b[^>]*>/i.test(text)) {
    for (const pm of text.matchAll(/<pasted\b[^>]*>([\s\S]*?)<\/pasted>/gi)) {
      const openEnd = pm.index + pm[0].indexOf('>') + 1;
      const closeStart = pm.index + pm[0].length - '</pasted>'.length;
      fenceSpans.push({ start: pm.index, end: pm.index + pm[0].length });
      const from = openEnd + 256;
      const to = closeStart - 256;
      if (to - from > minCut) cuts.push({ from, to });
    }
  }

  if (/^(?: {0,3})(?:`{3}|~{3})/m.test(text)) {
    const markers = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)\r?$/gm;
    let open: { fence: string; matchStart: number; bodyStart: number } | undefined;
    for (const match of text.matchAll(markers)) {
      const fence = match[1];
      if (!open) {
        if (fence[0] !== '`' || !match[2].includes('`')) {
          open = { fence, matchStart: match.index, bodyStart: match.index + match[0].length };
        }
      } else if (fence[0] === open.fence[0] && fence.length >= open.fence.length && !match[2].trim()) {
        fenceSpans.push({ start: open.matchStart, end: match.index + match[0].length });
        const from = open.bodyStart + 256;
        const to = match.index - 256;
        if (to - from > minCut) cuts.push({ from, to });
        open = undefined;
      }
    }
  }

  // Also collapse contiguous unfenced runs (>= 16 lines) of repetitive log/dump templates outside closed fences,
  // keeping prose before, between, and after pastes (plus any rare diagnostic lines inside the paste) verbatim.
  const lineEntries: { start: number; end: number; s: string; substantive: boolean; inFence: boolean }[] = [];
  const freq = new Map<string, number>();
  let pos = 0;
  let fencePtr = 0;
  while (pos <= text.length) {
    const nl = text.indexOf('\n', pos);
    const rawEnd = nl < 0 ? text.length : nl;
    const end = rawEnd > pos && text[rawEnd - 1] === '\r' ? rawEnd - 1 : rawEnd;
    while (fencePtr < fenceSpans.length && fenceSpans[fencePtr].end <= pos) fencePtr++;
    const inFence = fencePtr < fenceSpans.length && pos >= fenceSpans[fencePtr].start && end <= fenceSpans[fencePtr].end;
    if (!inFence) {
      const s = lineShape(text.slice(pos, end));
      const substantive = isSubstantiveShape(s);
      if (substantive) freq.set(s, (freq.get(s) ?? 0) + 1);
      lineEntries.push({ start: pos, end, s, substantive, inFence: false });
    } else {
      lineEntries.push({ start: pos, end, s: '', substantive: false, inFence: true });
    }
    if (nl < 0) break;
    pos = nl + 1;
  }

  if (lineEntries.length >= 16) {
    let runStart = -1;
    const flushRun = (runEnd: number) => {
      if (runStart >= 0 && runEnd - runStart + 1 >= 16) {
        const from = lineEntries[runStart + 1].end;
        const to = lineEntries[runEnd - 1].start;
        if (to - from > minCut) cuts.push({ from, to });
      }
      runStart = -1;
    };
    for (let i = 0; i < lineEntries.length; i++) {
      const e = lineEntries[i];
      if (!e.inFence && e.substantive && (freq.get(e.s) ?? 0) >= 5) {
        if (runStart < 0) runStart = i;
      } else {
        flushRun(i - 1);
      }
    }
    flushRun(lineEntries.length - 1);
  }

  if (!cuts.length) return null;
  cuts.sort((a, b) => a.from - b.from);
  const pieces: string[] = [];
  let copied = 0;
  for (const c of cuts) {
    if (c.from < copied || c.to <= c.from) continue;
    pieces.push(text.slice(copied, c.from), `\n[… ${c.to - c.from} chars cut; recall with message=${messageIndex}, from=${c.from}]\n`);
    copied = c.to;
  }
  return copied ? pieces.join('') + text.slice(copied) : null;
}

export function cutUserEntry(text: string, alloc: number, messageIndex?: number): string {
  // Collapse oversized closed fences and repetitive log dumps (> ~1.5k chars) even under budget so raw pastes do not
  // bloat every post-compaction request or crowd out earlier user conventions.
  const preCompact = text.length <= alloc ? collapseUserPastes(text, messageIndex, 1200) : null;
  if (preCompact && preCompact.length <= alloc) return preCompact;
  if (text.length <= alloc) return text;
  // Keep prose between pasted examples in its original order. Only shorten closed fences or repetitive dump runs,
  // and use original offsets for every omitted range.
  const compact = collapseUserPastes(text, messageIndex, 512);
  if (compact && compact.length <= alloc) return compact;
  // A correction or decision often follows a paste. Reserve part of the same
  // allocation for those last words and keep the offset at the first gap.
  const tailLen = Math.floor(Math.max(0, alloc - 96) / 4);
  const suffixFor = (keptLen: number) => {
    const cut = text.length - keptLen - tailLen;
    return messageIndex !== undefined
      ? `… (${cut} more chars cut; recall finds the rest with message=${messageIndex}, from=${keptLen})`
      : `… (${cut} more chars cut; recall finds the rest)`;
  };
  const headBudget = alloc - tailLen;
  let keptLen = Math.max(1, headBudget - 96);
  let suffix = suffixFor(keptLen);
  keptLen = Math.max(1, headBudget - suffix.length);
  suffix = suffixFor(keptLen);
  while (keptLen > 1 && keptLen + suffix.length > headBudget) {
    keptLen--;
    suffix = suffixFor(keptLen);
  }
  return `${text.slice(0, keptLen)}${suffix}${tailLen ? text.slice(-tailLen) : ''}`;
}

/**
 * Everything the user has said across the session, oldest first, bounded both per message (`PER_MESSAGE_CAP`) and in
 * total (`max(16_000, window * 0.10 * 3.5)`):
 * - When `messages` is the full session history (`0..end`), every user turn is read directly from its original message
 *   (including `textBlob` when clipped in context), so a large paste in a later turn never erases earlier turns.
 * - When many user turns exceed the total budget, earliest turns shorten first (or omit `#0..#X` at extreme turn
 *   counts), and unused slack from short turns redistributes newest-first up to `PER_MESSAGE_CAP`.
 * - Every omission or truncation names how much was cut and the exact `recall` `message` / `from` parameters.
 */
export function userWords(messages: Message[], window = 0, blobs?: BlobStore): string[] {
  const entries: { text: string; messageIndex?: number }[] = [];
  let leftOut = false;
  let omittedLast: number | undefined;

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (i === 0 && m.origin === 'compaction' && m.carried) {
      for (const item of m.carried) {
        if (LEFT_OUT_RE.test(item)) leftOut = true;
        else entries.push({ text: item });
      }
      continue;
    }
    if (m.role === 'user' && !m.replay && m.origin !== 'compaction') {
      const t = m.origin === 'user' ? textOf(m, blobs) : '';
      if (t) entries.push({ text: t, messageIndex: i });
      // What they sent while the agent worked rides in a note beside tool results.
      for (const p of m.parts) {
        if (p.type === 'text' && p.said !== undefined) {
          const s = (fullSaid(p, blobs) ?? p.said).trim();
          if (s) entries.push({ text: s, messageIndex: i });
        }
      }
    }
  }

  const floor = window > 0 ? Math.min(SAID_CHARS, Math.max(4_200, Math.floor(window * 0.14 * CHARS_PER_TOKEN))) : SAID_CHARS;
  const totalBudget = Math.floor(Math.max(floor, window * SAID_SHARE * CHARS_PER_TOKEN));
  if (!entries.length) return leftOut ? [LEFT_OUT] : [];

  const makeHeader = (lastIdx: number | undefined) =>
    lastIdx !== undefined
      ? `Earlier messages (#0..#${lastIdx}) are left out here; recall finds them (pass message=N).`
      : LEFT_OUT;

  let keptEntries = entries;
  if (entries.length > 10) {
    const bare = /^(?:继续|继续吧|请继续|接着做|continue|go on|keep going)[。！!.\s]*$/i;
    keptEntries = entries.filter((e, i) => i === 0 || i >= entries.length - 6 || !bare.test(e.text.trim()) || !bare.test(entries[i - 1].text.trim()));
  }
  const maxHeaderLen = 96;
  if (keptEntries.length * MIN_ENTRY_CHARS + (leftOut ? maxHeaderLen : 0) > totalBudget) {
    const maxKept = Math.max(1, Math.floor((totalBudget - maxHeaderLen) / MIN_ENTRY_CHARS));
    if (maxKept < keptEntries.length) {
      const droppedCount = keptEntries.length - maxKept;
      omittedLast = keptEntries[droppedCount - 1].messageIndex ?? droppedCount - 1;
      keptEntries = keptEntries.slice(droppedCount);
      leftOut = true;
    }
  }

  const header = leftOut ? makeHeader(omittedLast) : '';
  const avail = Math.max(MIN_ENTRY_CHARS, totalBudget - header.length);
  const count = keptEntries.length;
  const perCap = Math.min(PER_MESSAGE_CAP, avail);
  let want = keptEntries.map((e) => {
    const pre = collapseUserPastes(e.text, e.messageIndex, 1200);
    return Math.min((pre ?? e.text).length, perCap);
  });
  let totalWant = want.reduce((n, w) => n + w, 0);
  if (totalWant > avail) {
    // Tighten pasted blocks to 512-char threshold before taking space from any user prose.
    want = keptEntries.map((e) => {
      const pre = collapseUserPastes(e.text, e.messageIndex, 512);
      return Math.min((pre ?? e.text).length, perCap);
    });
    totalWant = want.reduce((n, w) => n + w, 0);
  }

  let alloc: number[];
  if (totalWant <= avail) {
    alloc = want;
  } else {
    // Recency-weighted base shares (oldest 0.6x -> newest 1.4x), each >= MIN_ENTRY_CHARS, sum <= avail.
    const rawWeights = keptEntries.map((_, j) => (count === 1 ? 1 : 0.6 + (0.8 * j) / (count - 1)));
    const weightSum = rawWeights.reduce((n, w) => n + w, 0);
    const floor = Math.min(MIN_ENTRY_CHARS, Math.floor(avail / count));
    const base = rawWeights.map((w) => Math.max(floor, Math.floor((avail * w) / weightSum)));
    let over = base.reduce((n, b) => n + b, 0) - avail;
    for (let j = 0; j < count && over > 0; j++) {
      const room = base[j] - floor;
      if (room > 0) {
        const take = Math.min(room, over);
        base[j] -= take;
        over -= take;
      }
    }

    alloc = new Array<number>(count);
    let slack = avail - base.reduce((n, b) => n + b, 0);
    for (let j = 0; j < count; j++) {
      if (want[j] <= base[j]) {
        alloc[j] = want[j];
        slack += base[j] - want[j];
      } else {
        alloc[j] = base[j];
      }
    }
    // Redistribute unused slack from shorter turns newest-first up to `want[j]` (`<= perCap`).
    for (let j = count - 1; j >= 0 && slack > 0; j--) {
      if (alloc[j] < want[j]) {
        const add = Math.min(slack, want[j] - alloc[j]);
        alloc[j] += add;
        slack -= add;
      }
    }
  }

  const out = keptEntries.map((e, j) => cutUserEntry(e.text, alloc[j], e.messageIndex));
  return header ? [header, ...out] : out;
}

/**
 * Rounds of the latest work kept word for word after a summary. From the same summary the next step went where the
 * real work went in 74% of asks with the last 4 rounds, 74% with 8, 85% with 12 and 88% from the whole history (one model,
 * 40 recorded coding trajectories asked three times each; 12 over 4: 11 points, 3 to 18 at 95%): a summary
 * keeps the facts, rounds keep the thread. Twelve rounds took about 8k tokens there; the window's share caps them
 * where outputs run long.
 */
const TAIL_ROUNDS = 12;

/**
 * The recent work to keep word for word after a summary: whole tool rounds from the end, as many as fit in
 * `maxTokens` (at most TAIL_ROUNDS), starting at an assistant message so calls and their results stay together.
 * When not even the last round fits, it is kept all the same up to twice that room: the next step works from what it
 * just showed (a file, old code from git), and leaving it to the summary had the model fetch it again.
 */
export function tailOf(active: Message[], maxTokens: number): Message[] {
  let start = active.length;
  let tokens = 0;
  let rounds = 0;
  for (let i = active.length - 1; i > 0; i--) {
    const m = active[i];
    if (m.origin === 'compaction') break;
    tokens += estimateMessageTokens(sendable(m));
    if (tokens > maxTokens) break;
    start = i;
    if (m.role === 'assistant' && ++rounds >= TAIL_ROUNDS) break;
  }
  while (start < active.length && active[start].role !== 'assistant') start++;
  if (start < active.length) return active.slice(start);
  let last = active.length - 1;
  while (last > 0 && active[last].role !== 'assistant') last--;
  if (last <= 0 || active.slice(last).some((m) => m.origin === 'compaction')) return [];
  const round = active.slice(last);
  return round.reduce((n, m) => n + estimateMessageTokens(sendable(m)), 0) <= maxTokens * 2 ? round : [];
}

