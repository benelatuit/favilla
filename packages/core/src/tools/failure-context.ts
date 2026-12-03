import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { cleanTerminal, decodeFile, isProbablyBinary, numberLines } from '../util/text';
import { displayPath, isInside, normalizeForCompare, resolvePath } from '../util/paths';
import type { ToolContext } from './types';
import { peekWarmImporters } from './codeindex';

const MAX_LOCATIONS = 2;
const MAX_TOTAL_CHARS = 480;
const HALF_WINDOW = 3;

type FailureSource = 'shell' | 'check';
interface FailureEntry { attempt: number; items: string[]; unchangedStreak: number; lastPivotAttempt: number }
const ledger = new Map<string, Map<string, FailureEntry>>();

export function resetFailureLedger(sessionId?: string): void {
  if (sessionId === undefined) ledger.clear();
  else ledger.delete(sessionId);
}

export function commandFamilyKey(cwd: string, command: string, source: FailureSource): string | null {
  const prefix = normalizeForCompare(cwd);
  const cmd = command.trim();
  if (source === 'check') return `${prefix}::check::${cmd}`;
  const runner = /^(?:(?:pnpm\s+(?:exec\s+)?|npx\s+|python3?\s+-m\s+))?(pytest|vitest|jest|mocha|cargo\s+(?:test|build|check)|go\s+(?:test|vet)|node\s+--test|tsc|(?:npm|pnpm|yarn|bun)\s+test|ruff|mypy|eslint)(?=\s|$)/.exec(cmd);
  if (runner) {
    const args = cmd.slice(runner[0].length).trim().match(/(?:[^\s'"]+|'[^']*'|"[^"]*")+/g) ?? [];
    return `${prefix}::${runner[1].replace(/\s+/g, ' ')}::${args.filter(a => !/^(?:-q|-v+|--quiet|--verbose)$/.test(a)).join(' ')}`;
  }
  const script = /^(python3?|node|tsx|sh|bash)\s+([\s\S]+)$/.exec(cmd);
  if (!script) return null;
  const family = script[1].replace(/^python3$/, 'python');
  if (/(?:^|\s)-c(?:\s|$)|<</.test(script[2])) {
    // Inline scripts can be arbitrarily large and can contain credentials.
    return `${prefix}::${family}::${createHash('sha256').update(script[2]).digest('hex')}`;
  }
  const args = script[2].match(/(?:[^\s'"]+|'[^']*'|"[^"]*")+/g) ?? [];
  const target = args.find(a => !a.startsWith('-'));
  return target && /\.(?:py|[cm]?js|ts|sh)['"]?$/.test(target) ? `${prefix}::${family}::${args.join(' ')}` : null;
}

export function extractFailureSignatures(rawOutput: string): string[] {
  const named = new Set<string>(), compiler = new Set<string>(), exceptions = new Set<string>();
  let fallback = '';
  const add = (set: Set<string>, s: string) => { if (set.size < 24) set.add(s.trim().slice(0, 110)); };
  for (const raw of cleanTerminal(rawOutput).split(/\r?\n/)) {
    const line = raw
      .replace(/\(?\b\d+(?:\.\d+)?\s*(?:ms|s)\b\)?/gi, '')
      .replace(/\b(?:\d{4}-\d\d-\d\d[T ])?\d\d:\d\d:\d\d(?:\.\d+)?Z?\b/g, '')
      .replace(/\b0x[0-9a-f]+\b/gi, '<addr>').replace(/\bpid[=:\s]+\d+|\(node:\d+\)/gi, 'pid')
      .replace(/\b(?:favilla-[\w-]+|tmp[\w-]+)(?=[/\\])/g, '<tmp>')
      .replace(/\s+/g, ' ').trim();
    const test = /^FAILED (.+?::.+?)(?: - .*|$)/.exec(line) ??
      /^(?:FAIL\s+(.+ > .+)|[×✗✕✖]\s+(.+)|--- FAIL: (\S+)|test (.+?) \.\.\. FAILED|not ok \d+ - (.+))$/.exec(line);
    if (test) add(named, test.slice(1).find(Boolean)!);
    else if (/^(?:.+\(\d+,\s*\d+\): error TS\d+:|.+:\d+:\d+: error:|error\[E\d+\]:|SyntaxError:)/i.test(line)) add(compiler, line);
    else if (/^(?:[E>]\s+)?(?:(?:Assertion|Type|Value|Key|Reference)?Error\b|panic:)/.test(line)) add(exceptions, line.replace(/^E\s+/, ''));
    if (/\b(?:failed|failure|error|fatal|exception|panic)\b/i.test(line)) fallback = line.slice(0, 100);
  }
  const items = [...new Set([...named, ...compiler, ...(!named.size ? exceptions : [])])].slice(0, 24);
  return items.length ? items : fallback ? [fallback] : [];
}

export function clearCommandFailure(sessionId: string, cwd: string, command: string, source: FailureSource): void {
  const key = commandFamilyKey(cwd, command, source);
  if (key) ledger.get(sessionId)?.delete(key);
}

type PivotContext = Pick<ToolContext, 'cwd' | 'files'>;

function pivotNote(streak: number, ctx?: PivotContext): string {
  const edited: string[] = [], callers = new Set<string>();
  if (ctx?.files) {
    const workspace = (p: string) => isInside(ctx.cwd, p) && !/(?:^|[\\/])scratch(?:[\\/]|$)/i.test(path.relative(ctx.cwd, p));
    for (const file of (ctx.files.writtenFiles?.() ?? []).slice().reverse()) {
      const abs = resolvePath(ctx.cwd, file);
      if (!workspace(abs)) continue;
      edited.push(displayPath(ctx.cwd, abs));
      if (callers.size < 3) for (const imp of peekWarmImporters(ctx.cwd, abs) ?? []) {
        const other = resolvePath(ctx.cwd, imp);
        if (workspace(other) && !ctx.files.hasRead(other)) callers.add(displayPath(ctx.cwd, other));
        if (callers.size === 3) break;
      }
      if (edited.length === 3) break;
    }
  }
  const names = (xs: string[]) => xs.map(x => x.length > 21 ? '…' + x.slice(-20) : x).join(', ');
  return `\n[Hypothesis pivot radar: ${streak} consecutive runs with 0 failures resolved${edited.length ? '; edited ' + names(edited) : ''}.${callers.size ? ' Unread callers: ' + names([...callers]) + '.' : ''} Probe runtime state at the boundary or read unread callers before editing again.]`;
}

export function recordCommandFailureDelta(sessionId: string, cwd: string, command: string, rawOutput: string, source: FailureSource, ctx?: PivotContext): string {
  const key = commandFamilyKey(cwd, command, source);
  if (!key) return '';
  const items = extractFailureSignatures(rawOutput);
  if (!items.length) return '';
  const entries = ledger.get(sessionId) ?? new Map<string, FailureEntry>();
  ledger.delete(sessionId);
  ledger.set(sessionId, entries);
  if (ledger.size > 64) ledger.delete(ledger.keys().next().value!);
  const prev = entries.get(key), attempt = (prev?.attempt ?? 0) + 1;
  entries.delete(key);
  const entry = { items, attempt, unchangedStreak: 1, lastPivotAttempt: prev?.lastPivotAttempt ?? 0 };
  entries.set(key, entry);
  if (entries.size > 32) entries.delete(entries.keys().next().value!);
  if (!prev) return '';
  const fixed = prev.items.filter(x => !items.includes(x)), added = items.filter(x => !prev.items.includes(x));
  const kept = items.filter(x => prev.items.includes(x));
  let pivot = '';
  if (!fixed.length && kept.length) {
    entry.unchangedStreak = prev.unchangedStreak + 1;
    if (entry.unchangedStreak >= 3 && attempt - prev.lastPivotAttempt >= 3) {
      entry.lastPivotAttempt = attempt;
      pivot = pivotNote(entry.unchangedStreak, ctx);
    }
  }
  const heading = `\n[Failure delta (attempt #${attempt}): `;
  const summary = (xs: string[], budget: number) => {
    const s = xs.slice(0, 2).join(', ') + (xs.length > 2 ? ', …' : '');
    return s.length > budget ? s.slice(0, budget - 1) + '…' : s;
  };
  if (!fixed.length && !added.length) return `${heading}same ${kept.length} failure${kept.length === 1 ? '' : 's'} unchanged (${summary(kept, 145)}); last change did not alter the failure outcome.]${pivot}`;
  const groups = ([['fixed', fixed], ['newly broke', added], ['still failing', kept]] as const).filter(([, xs]) => xs.length);
  const budget = Math.floor((280 - heading.length - 2) / groups.length) - 20;
  return heading + groups.map(([label, xs]) => `${label} ${xs.length} (${summary(xs, budget)})`).join('; ') + '.]' + pivot;
}

const MAX_FILE_BYTES = 512 * 1024;

const SKIP_SEGMENT_RE = /(?:^|\/)(?:node_modules|\.git|\.venv|venv|__pycache__|site-packages|dist-packages|vendor|\.cargo|rustup|internal)(?:\/|$)/i;
const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__|spec)\/|(?:[._-](?:test|spec)|^test_)\.[A-Za-z0-9]+$/i;

interface FrameCandidate {
  rawPath: string;
  line: number;
}

function extractFailureFrames(text: string): FrameCandidate[] {
  const clean = cleanTerminal(text);
  const sample = clean.length > 24_000 ? `${clean.slice(0, 12_000)}\n${clean.slice(-12_000)}` : clean;
  const out: FrameCandidate[] = [];
  const push = (rawPath: string, lineStr: string) => {
    const trimmed = rawPath.trim().replace(/^['"(`]+|['")`,:;]+$/g, '');
    const line = Number(lineStr);
    if (!trimmed || !Number.isSafeInteger(line) || line < 1 || line > 1_000_000) return;
    if (/^(?:https?|node|internal|eval|anonymous|<)/i.test(trimmed)) return;
    if (!/\.[A-Za-z0-9]{1,8}$/.test(trimmed)) return;
    out.push({ rawPath: trimmed, line });
  };

  for (const m of sample.matchAll(/File "([^"\r\n]+)", line (\d+)/g)) push(m[1], m[2]);
  for (const m of sample.matchAll(/-->\s+([^\s:\r\n]+):(\d+)(?::\d+)?/g)) push(m[1], m[2]);
  for (const m of sample.matchAll(/(?:^|[\s(])([A-Za-z0-9_./\\-]+?\.[A-Za-z0-9]{1,8})\((\d+),\s*\d+\)/gm)) push(m[1], m[2]);
  for (const m of sample.matchAll(/(?:^|[\s(])((?:[A-Za-z]:[\\/])?[A-Za-z0-9_./\\-]+?\.[A-Za-z0-9]{1,8}):(\d+)(?::\d+)?(?=$|[\s):,])/gm)) push(m[1], m[2]);
  return out;
}

/**
 * On a failing foreground shell/check run, attach up to 2 compact numbered source slices (`<= 7` lines each,
 * `<= 480` chars total) around unread workspace `file:line` failure frames so the model can diagnose the defect
 * immediately without spending an extra `read` round-trip. Returns `""` when files were already shown in context.
 */
export function unreadFailureSourceSlices(
  rawOutput: string,
  runCwd: string,
  ctx: Pick<ToolContext, 'cwd' | 'callId' | 'files' | 'inContext'>,
): string {
  if (!rawOutput) return '';
  const frames = extractFailureFrames(rawOutput);
  if (!frames.length) return '';

  const inContext = ctx.inContext ?? (() => true);
  const resolved: { abs: string; shown: string; line: number; isTest: boolean }[] = [];
  const seenKeys = new Set<string>();

  for (const frame of frames) {
    let abs = '';
    for (const base of [runCwd, ctx.cwd]) {
      const cand = resolvePath(base, frame.rawPath);
      if (isInside(ctx.cwd, cand)) {
        abs = cand;
        break;
      }
    }
    if (!abs) continue;
    const shown = displayPath(ctx.cwd, abs);
    if (SKIP_SEGMENT_RE.test(shown.replace(/\\/g, '/'))) continue;
    const bucketKey = `${normalizeForCompare(abs)}:${Math.floor(frame.line / 6)}`;
    if (seenKeys.has(bucketKey)) continue;

    let st: fs.Stats;
    try {
      st = fs.lstatSync(abs);
    } catch {
      continue;
    }
    if (!st.isFile() || st.isSymbolicLink() || st.size <= 0 || st.size > MAX_FILE_BYTES) continue;
    seenKeys.add(bucketKey);
    resolved.push({ abs, shown, line: frame.line, isTest: TEST_FILE_RE.test(shown.replace(/\\/g, '/')) });
    if (resolved.length >= 12) break;
  }

  if (!resolved.length) return '';
  // Prefer non-test implementation frames first, then test frames, keeping trace order within each group.
  resolved.sort((a, b) => Number(a.isTest) - Number(b.isTest));

  const files = ctx.files;
  if (!files) return '';
  const blocks: string[] = [];
  let usedChars = 0;

  for (const item of resolved) {
    if (blocks.length >= MAX_LOCATIONS) break;
    let buf: Buffer;
    try {
      buf = fs.readFileSync(item.abs);
    } catch {
      continue;
    }
    if (isProbablyBinary(buf)) continue;
    const decoded = decodeFile(buf);
    if (decoded.encoding === 'unknown') continue;
    const lines = decoded.text.replace(/^\ufeff/, '').replace(/\r\n/g, '\n').split('\n');
    if (lines[lines.length - 1] === '') lines.pop();
    const total = lines.length;
    if (item.line > total) continue;

    const start = Math.max(1, item.line - HALF_WINDOW);
    const end = Math.min(total, item.line + HALF_WINDOW);
    if (files.earlierRead?.(item.abs, Math.max(1, item.line - 1), Math.min(total, item.line + 1), inContext)) continue;

    const slice = lines.slice(start - 1, end);
    if (slice.some((l) => l.length > 180)) continue;
    const body = numberLines(slice, start, 180);
    const block = `${item.shown}:${start}-${end}\n${body}`;
    if (usedChars + block.length + (blocks.length ? 2 : 0) > MAX_TOTAL_CHARS) continue;

    files.recordRead?.(item.abs);
    files.recordShown?.(item.abs, ctx.callId, start, end, total);
    blocks.push(block);
    usedChars += block.length + (blocks.length ? 2 : 0);
  }

  return blocks.length ? `[Unread source around failure:]\n${blocks.join('\n\n')}` : '';
}
