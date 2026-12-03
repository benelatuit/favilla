import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import type { Message, TextPart, ToolCallPart } from '../types';
import type { BlobStore } from '../store/blobs';
import { fullText } from '../store/pack';
import { CODE_FILE, isCheckCommand } from './turn-checks';
import { supersededReads, mutationPaths, cutUserEntry, excerptLines, sendable } from '../context/prune';
import { FACTS_START, mayHaveGitWorktree } from '../prompt/env';
import { newId } from '../util/id';
import { compactShellCommand, oneLine } from '../util/text';
import { mapConcurrent } from '../util/async';
import { estimateInboundTokens, estimateMessageTokens, type Calibrator } from '../util/tokens';
import { extractCarriedSummaryAnchors } from './sidecar-facts';

interface TranscriptContext { history: Message[]; blobs: BlobStore; window: number }

/**
 * Deterministic mechanical summary body used only when both primary and compact-transcript summarization requests
 * stall or fail during an automatic/overflow compaction, so a wedged upstream relay never hangs or aborts a session.
 */
export function ruleBasedSummary(history: Message[], active: Message[], tail: Message[]): string {
  const sections: string[] = [
    '[Context compacted by rule because the summary request stalled or failed. Verbatim user messages, turn directory, work record, current workbench files, recorded checks, and recent rounds follow intact below; use recall(query/call_id/message) for any omitted detail.]',
  ];
  const prev = active[0];
  if (prev?.origin === 'compaction') {
    const prevText = prev.parts.find((p): p is TextPart => p.type === 'text')?.text ?? '';
    const prevBody = /<summary>\n?([\s\S]*?)\n?<\/summary>/.exec(prevText)?.[1]?.trim();
    if (prevBody) {
      const clippedPrev = prevBody.length > 24_000 ? `${prevBody.slice(0, 14_000)}\n…\n${prevBody.slice(-9_000)}` : prevBody;
      sections.push(`Earlier summary:\n${clippedPrev}`);
    }
  }
  const tailIds = new Set(tail.map((m) => m.id));
  const notes: string[] = [];
  let notesChars = 0;
  for (let i = active.length - 1; i >= 0 && notesChars < 14_000; i--) {
    const m = active[i];
    if (m.role !== 'assistant' || m.replay || m.origin === 'compaction' || tailIds.has(m.id)) continue;
    const txt = m.parts
      .filter((p): p is TextPart => p.type === 'text' && !p.synthetic)
      .map((p) => p.text.trim())
      .filter(Boolean)
      .join('\n')
      .trim();
    if (!txt) continue;
    const entry = txt.length > 2_400 ? `${txt.slice(0, 1_400)}\n…\n${txt.slice(-800)}` : txt;
    notes.unshift(`- [msg #${history.indexOf(m)}] ${entry}`);
    notesChars += entry.length;
  }
  if (notes.length) {
    sections.push(`Assistant notes and conclusions before kept recent rounds:\n${notes.join('\n')}`);
  }
  return sections.join('\n\n');
}

/**
 * When `active` as a whole outgrew the reuse ceiling (e.g. a late step produced a huge output or reply),
 * keep the longest complete-round prefix `active.slice(0, cut)` that fits inside 70% of the window so
 * `[system + tools + active[0..cut-1]]` still hits the provider's prompt cache, and render only `active.slice(cut)`
 * as a bounded plain-text excerpt inside the summary instruction.
 */
export function slicedReuseMessages(ctx: TranscriptContext, calibrator: Calibrator, estimatePrefix: () => number, contextTokens: number,
  active: Message[], ask: string, askTokens: number): Message[] | null {
  const prefixBudget = Math.floor(ctx.window * 0.7) - askTokens;
  if (prefixBudget < 4_096) return null;
  const weightOf = (m: Message): number => {
    const sendM = sendable(m);
    const denseTextTokens = sendM.parts.reduce(
      (n, p) =>
        n +
        (p.type === 'text'
          ? estimateInboundTokens(p.text)
          : p.type === 'tool_result'
            ? estimateInboundTokens(p.content)
            : 0),
      4,
    );
    return Math.max(calibrator.adjust(estimateMessageTokens(sendM)), denseTextTokens);
  };
  const baseWeight = calibrator.adjust(estimatePrefix());
  const weights = active.map(weightOf);
  const totalEst = baseWeight + weights.reduce((a, b) => a + b, 0);
  const anchorScale = totalEst > 0 ? Math.max(1, contextTokens / totalEst) : 1;

  let running = Math.ceil(baseWeight * anchorScale);
  let bestCut = 0;
  for (let i = 0; i < active.length - 1; i++) {
    running += Math.ceil(weights[i] * anchorScale);
    if (running > prefixBudget) break;
    if (!active[i + 1].parts.some((p) => p.type === 'tool_result')) {
      bestCut = i + 1;
    }
  }
  if (bestCut < 2) return null;
  const tailBudgetTokens = Math.max(2_048, Math.floor(ctx.window * 0.12));
  const tailExcerpt = renderTranscriptBody(ctx, active.slice(bestCut), Math.floor(tailBudgetTokens * 2.8), tailBudgetTokens);
  const wrappedAsk = `The final steps below were trimmed to plain text so this request fits the context window:\n\n<recent-steps>\n${tailExcerpt}\n</recent-steps>\n\n${ask}`;
  const instruction: Message = {
    id: newId('m'),
    role: 'user',
    origin: 'harness',
    parts: [{ type: 'text', text: wrappedAsk, synthetic: true }],
    time: Date.now(),
  };
  return [...active.slice(0, bestCut), instruction];
}

/** Render `messages` as bounded plain-text lines, enforcing both a character limit and an optional structural token ceiling. */
function renderTranscriptBody(ctx: TranscriptContext, messages: Message[], limit: number, maxTokensBudget?: number): string {
  const stale = supersededReads(messages);
  const substantive = messages.filter(m => !m.parts.length || m.parts.some(p => p.type !== 'tool_result' || !stale.has(p))).length;
  const per = Math.max(400, Math.floor(limit / Math.max(1, substantive) / 2));
  // An earlier compaction's message is the whole of the work before it: it goes in whole and first, and the cut for
  // length falls on the rest. Cut like any note, it had lost its second half, the user's words and the work record
  // among it, and the omission at the start fell on it first.
  const earlier: string[] = [];
  const lines: string[] = [];
  for (const m of messages) {
    for (const p of m.parts) {
      if (p.type === 'text' && m.origin === 'compaction') earlier.push(`EARLIER SUMMARY: ${summaryAndWords(p.text)}`);
      else if (p.type === 'text') {
        const full = fullText(p, ctx.blobs);
        const msgIdx = m.role === 'user' && !p.synthetic ? ctx.history.indexOf(m) : -1;
        const shown =
          m.role === 'user' && !p.synthetic
            ? cutUserEntry(full, per * 3, msgIdx >= 0 ? msgIdx : undefined)
            : full.length > per * 3
              ? `${full.slice(0, per * 2)}…${full.slice(-per)}`
              : full;
        lines.push(`${m.role === 'user' ? (p.synthetic ? 'NOTE' : 'USER') : 'ASSISTANT'}: ${shown}`);
      } else if (p.type === 'image') {
        const dims = p.width && p.height ? `${p.width}×${p.height}` : p.mediaType;
        lines.push(`USER IMAGE [${p.id ?? p.name ?? 'image'}] (${dims})${p.digest ? `: ${p.digest}` : ''}`);
      } else if (p.type === 'tool_call') lines.push(`TOOL CALL ${p.name}: ${oneLine(p.raw ?? JSON.stringify(p.input), 600)}`);
      else if (p.type === 'tool_result') {
        const replaced = stale.get(p);
        if (replaced) {
          lines.push(`[Earlier read of ${replaced.file} superseded later in session]`);
          continue;
        }
        const imgs = p.images?.length ? ` [images: ${p.images.map((i) => `${i.id ?? i.name ?? 'image'}${i.digest ? ` (${i.digest})` : ''}`).join(', ')}]` : '';
        const body = p.content.length > per ? excerptLines(p.content, per) : p.content;
        lines.push(`TOOL RESULT ${p.name}${p.isError ? ' (error)' : ''}${imgs}: ${body}`);
      }
    }
  }
  // Bounded, so an overflow compaction cannot overflow again with it: the rest always gets four tenths.
  let head = earlier.join('\n');
  if (head.length > limit * 0.6) head = `${head.slice(0, Math.floor(limit * 0.6))}…`;
  let text = lines.join('\n');
  const room = Math.max(400, limit - head.length);
  if (text.length > room) text = `…(earliest part omitted)…\n${text.slice(text.length - room)}`;
  let combined = head ? `${head}\n${text}` : text;
  if (maxTokensBudget && maxTokensBudget > 512) {
    const est = estimateInboundTokens(combined);
    if (est > maxTokensBudget) {
      const keepChars = Math.max(600, Math.floor(combined.length * (maxTokensBudget / est) * 0.94));
      if (head && head.length < keepChars * 0.6) {
        const restKeep = Math.max(300, keepChars - head.length);
        combined = `${head}\n…(earliest part omitted)…\n${text.slice(Math.max(0, text.length - restKeep))}`;
      } else {
        combined = `…(earliest part omitted)…\n${combined.slice(Math.max(0, combined.length - keepChars))}`;
      }
    }
  }
  return combined;
}

/** Use completed results in transcript order. Replayed tail copies do not establish a newer run. */
export function latestVerification(history: Message[]): string {
  const calls = new Map<string, ToolCallPart>();
  let last = '', edited = false;
  for (const m of history) {
    if (m.replay) continue;
    for (const p of m.parts) {
      if (p.type === 'tool_call') calls.set(p.id, p);
      if (p.type !== 'tool_result') continue;
      const call = calls.get(p.callId), d = p.display, ev = p.evidence;
      const input = (call?.input ?? {}) as Record<string, unknown>;
      const rawCommand =
        (d?.kind === 'terminal'
          ? d.command
          : d?.kind === 'checks'
            ? d.results.map(r => r.command).join('; ')
            : '') ||
        ev?.run?.command ||
        String(input.command ?? '');
      if (!p.isError && [...(ev?.writes ?? []), ...(call ? mutationPaths(call) : []), ...(d?.kind === 'terminal' ? d.written ?? [] : d?.kind === 'diff' ? d.files.map(f => f.path) : [])].some(f => CODE_FILE.test(f))) edited = true;
      if (p.name !== 'check' && !(/^(shell|Bash|shell_command)$/.test(p.name) && (ev?.run?.isCheck || isCheckCommand(rawCommand) || isCheckCommand(String(input.command ?? ''))))) continue;
      const outcome = ev?.run?.outcome ?? (p.isError || ev?.failure ? 'failed' : d?.kind === 'checks' && d.incomplete || d?.kind === 'terminal' && (d.exitCode === null || d.timedOut || d.stopped) ? 'incomplete' : d?.kind === 'terminal' && d.exitCode !== 0 || d?.kind === 'checks' && d.results.some(r => !r.ok) ? 'failed' : 'passed');
      last = `${compactShellCommand(rawCommand || `check ${JSON.stringify(input)}`, 180)}: ${outcome}${ev?.run?.before || input.before === true ? ' (before-code)' : ''}`;
      edited = false;
    }
  }
  return last ? `Latest verification: ${last}; ${edited ? 'unverified code edits since that run' : 'no later code edits'}.` : 'Latest verification: no recorded run.';
}

/** The conversation rendered as plain text with long outputs cut, for summarizing when it no longer fits. */
export function transcriptMessage(ctx: TranscriptContext, messages: Message[], ask: string, maxTokensOverride?: number): Message {
  const tokenCap = maxTokensOverride ?? Math.min(115_000, Math.floor(ctx.window * 0.5));
  const limit = Math.floor(Math.max(tokenCap, ctx.window * 0.35) * 3.2);
  const text = renderTranscriptBody(ctx, messages, limit, tokenCap);
  return {
    id: newId('m'),
    role: 'user',
    parts: [{ type: 'text', text: `Here is a transcript of a coding session between a user and an AI agent.\n\n<transcript>\n${text}\n</transcript>\n\n${ask}` }],
    time: Date.now(),
  };
}

function expandCoveredImageIds(text: string): Set<string> {
  const covered = new Set<string>();
  for (const m of text.matchAll(/\b(img-(\d+))\b/gi)) {
    covered.add(m[1].toLowerCase());
  }
  for (const m of text.matchAll(/\[?img-(\d+)\]?\s*(?:[-–—]|to|\.{2,3})\s*\[?img-(\d+)\]?/gi)) {
    const start = Number(m[1]);
    const end = Number(m[2]);
    const width = m[1].length;
    if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && end >= start && end - start <= 200) {
      for (let n = start; n <= end; n++) {
        covered.add(`img-${String(n).padStart(width, '0')}`);
        covered.add(`img-${n}`);
      }
    }
  }
  return covered;
}

const RANGE_IMAGE_BULLET_RE = /^(?:[-*•]\s*)?`?\[(img-\d+)\]`?\s*(?:[-–—]|to|\.{2,3})\s*`?\[(img-\d+)\]`?(?:\s*\([^)]*\))?\s*[:\-—–]\s*(.+)$/i;
const SINGLE_IMAGE_BULLET_RE = /^(?:[-*•]\s*)?`?\[(img-\d+)\]`?(?!\s*(?:[-–—]|to|\.{2,3})\s*`?\[?img-\d+)(?:\s*\([^)]*\))?(?:\s*[:\-—–]\s*|\s+)(.+)$/i;

/** Preserve recent genuine `[img-NN]: ...` bullets from an earlier `<summary>` if omitted, bounded to O(1) across compactions. */
export function withCarriedImageNotes(body: string, prev?: Message): string {
  if (!prev || prev.origin !== 'compaction') return body;
  const prevText = prev.parts.find((p): p is TextPart => p.type === 'text')?.text ?? '';
  const prevSummary = /<summary>\n?([\s\S]*?)\n?<\/summary>/.exec(prevText)?.[1];
  if (!prevSummary) return body;
  const coveredInBody = expandCoveredImageIds(body);
  const carriedLines: string[] = [];
  const seenIds = new Set<string>();
  for (const rawLine of prevSummary.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (/^carried (?:image notes|anchors)/i.test(line)) break;
    if (!line || (!SINGLE_IMAGE_BULLET_RE.test(line) && !RANGE_IMAGE_BULLET_RE.test(line))) continue;
    const matches = [...expandCoveredImageIds(line)];
    if (!matches.length) continue;
    const missing = matches.filter((id) => !seenIds.has(id) && !coveredInBody.has(id));
    if (!missing.length) continue;
    for (const id of missing) seenIds.add(id);
    carriedLines.push(line.startsWith('-') || line.startsWith('*') ? line : `- ${line}`);
  }
  const boundedCarried = carriedLines.slice(-8);
  let next = boundedCarried.length ? `${body}\n\nCarried image notes:\n${boundedCarried.join('\n')}` : body;
  const carriedAnchors = extractCarriedSummaryAnchors(prevSummary, next);
  if (carriedAnchors.length) next = `${next}\n\nCarried anchors from earlier summary:\n${carriedAnchors.join('\n')}`;
  return next;
}

export function summaryImageNotes(summaryBody: string, opts?: { exactOnly?: boolean }): Map<string, string> {
  const parsed = new Map<string, string>();
  if (summaryBody) {
    for (const rawLine of summaryBody.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (/^carried (?:image notes|anchors)/i.test(line)) break;
      if (!line) continue;
      const range = RANGE_IMAGE_BULLET_RE.exec(line);
      if (range) {
        if (opts?.exactOnly) continue;
        const ids = [...expandCoveredImageIds(`${range[1]}-${range[2]}`)];
        const clean = oneLine(range[3], 420);
        for (const id of ids) if (clean && !parsed.has(id)) parsed.set(id, clean);
        continue;
      }
      const single = SINGLE_IMAGE_BULLET_RE.exec(line);
      if (single) {
        const id = single[1].toLowerCase();
        const note = oneLine(single[2], 420);
        if (note) parsed.set(id, note);
      }
    }
  }
  return parsed;
}

export function replaySummaryTail(history: Message[], tail: Message[], summarizedCut: number, own: boolean, blobs: BlobStore, imageHint: (id: string) => string): Message[] {
  const lastIdx = history.length - 1;
  const trailingUnansweredUser =
    lastIdx >= 0 && history[lastIdx].role === 'user' && history[lastIdx].origin === 'user' ? lastIdx : -1;
  // Copies, so the history stays append-only; already-summarized images (`< summarizedCut`) shed their raw bytes here
  // while any newer post-draft images (`>= summarizedCut`) keep theirs intact.
  return tail.map((m): Message => {
    const origIdx = history.indexOf(m);
    const copy: Message = { ...structuredClone(m), id: newId('m'), replay: true };
    if (own && origIdx >= 0 && origIdx < summarizedCut && origIdx !== trailingUnansweredUser) {
      const strippedIds: string[] = [];
      for (const p of copy.parts) {
        if (p.type === 'image' && p.data) {
          if (!p.blob) p.blob = blobs.put(Buffer.from(p.data, 'base64'), false);
          p.data = '';
          p.stripped = true;
          if (p.id) strippedIds.push(p.id);
        } else if (p.type === 'tool_result' && p.images?.some((img) => img.data)) {
          const ids: string[] = [];
          for (const img of p.images) {
            if (!img.data) continue;
            if (!img.blob) img.blob = blobs.put(Buffer.from(img.data, 'base64'), false);
            img.data = '';
            img.stripped = true;
            if (img.id) ids.push(img.id);
          }
          if (ids.length) {
            const hints = ids.map(imageHint);
            p.content += `\n[Raw pixels removed after compaction; reopen ${hints.join(', ')}.]`;
          }
        }
      }
      if (strippedIds.length) {
        const hints = strippedIds.map(imageHint);
        copy.parts.push({ type: 'text', text: `[Raw pixels removed after compaction; reopen ${hints.join(', ')}.]`, synthetic: true });
      }
    }
    return copy;
  });
}

/** What git counts as changed under `cwd`, with modification times; null outside a repository or when it is too slow. */
export async function changedInTree(cwd: string): Promise<Map<string, number> | null> {
  if (!mayHaveGitWorktree(cwd)) return null;
  const git = (args: string[]) =>
    new Promise<string | null>((resolve) => {
      execFile('git', args, { cwd, maxBuffer: 16 * 1024 * 1024, timeout: 5000, windowsHide: true }, (e, out) => resolve(e ? null : out));
    });
  const [prefix, status] = await Promise.all([git(['rev-parse', '--show-prefix']), git(['status', '--porcelain', '-z', '--untracked-files=all', '--no-renames', '--', '.'])]);
  if (prefix === null || status === null) return null;
  // Status paths start at the repository's root.
  const start = 3 + prefix.trimEnd().length;
  return new Map(await mapConcurrent(status.split('\0', 2500).filter(Boolean), 32, async entry => {
    const file = entry.slice(start);
    const at = await fs.promises.stat(path.join(cwd, file)).then(s => s.mtimeMs, () => 0);
    return [file, at] as const;
  }));
}

/**
 * An earlier compaction's message as a transcript carries it: its summary and the user's words. Favilla's record of the
 * reads, the work record and the evidence after them are written again, over the whole session, by the compaction
 * under way, and twice over they only took room.
 */
function summaryAndWords(text: string): string {
  const ends = ["\n\nSession images (", "\n\nThe messages after this one are your most recent work", "\n\nFavilla's record of what your reads showed", '\n\nWhat the work before this point did', '\n\nFiles touched recently', '\n\nRecorded observations']
    .map((m) => text.indexOf(m))
    .filter((i) => i >= 0);
  return ends.length ? text.slice(0, Math.min(...ends)) : text;
}

/** The folder's facts a note or a summary opens with (prompt/env.ts projectFacts); undefined when it opens with none. */
export function factsIn(text: string): string | undefined {
  const body = text.startsWith('<harness-note>') ? text.slice('<harness-note>'.length) : text;
  if (!body.startsWith(FACTS_START)) return undefined;
  // A note holds them alone; in a summary the rest follows a blank line, and the facts have none.
  const end = body.indexOf('\n\n');
  return (end < 0 ? body : body.slice(0, end)).replace(/<\/harness-note>$/, '');
}

/** A reply that holds a summary: its tags round a real body, and no tool call written out as text. */
export function isSummary(text: string): boolean {
  const body = /<summary>([\s\S]*?)(<\/summary>|$)/.exec(text)?.[1] ?? '';
  return /<summary>/.test(text) && body.trim().length >= 20 && !/<\|open\|>\s*tools|<tool_call>|<function_calls>/.test(body);
}

/** The summary inside <summary> tags (or the whole reply when the tags are missing). */
export function summaryBody(text: string): string {
  const m = /<summary>([\s\S]*?)(<\/summary>|$)/.exec(text);
  return (m ? m[1] : text).trim();
}
