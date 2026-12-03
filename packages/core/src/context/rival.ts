import fs from 'node:fs';
import type { Message, Part } from '../types';
import { readSelector } from '../util/paths';
import { estimateMessageTokens } from '../util/tokens';
import { sendable } from './prune';

/**
 * For evals only: another agent's compaction, rebuilt, so a live run on the same task and model differs from Favilla's
 * by the compaction alone. FAVILLA_COMPACTION names it, FAVILLA_COMPACTION_PROMPTS is a JSON file
 * with its prompts: their text is the other agent's and stays with the eval, not in Favilla.
 *
 * - transcript: the part before the kept tail as plain text, outputs cut to 2,000 characters, summarized
 *   under its own system prompt; a later compaction merges the new part into the previous summary; when the cut falls
 *   inside the user's turn, that turn's start is summarized apart; the files read and changed are listed after it.
 * - handoff: the whole context, then a request for a handoff document, wrapped as the prior
 *   instance's working memory, with the files read and written.
 *
 * Both keep the newest 20,000 tokens word for word, cut at a user's message or an assistant's.
 */
export interface RivalPrompts {
  kind: 'transcript' | 'handoff';
  /** transcript: the summarizer's system prompt, the first and the update request, the request for a turn's start. */
  system?: string;
  first?: string;
  update?: string;
  turnPrefix?: string;
  /** handoff: the request after the whole context. */
  ask?: string;
  /** The message the summary goes in, with {{summary}} where it goes. */
  wrap: string;
}

export function rivalCompaction(): { name: string; prompts: RivalPrompts } | null {
  const name = process.env.FAVILLA_COMPACTION;
  const file = process.env.FAVILLA_COMPACTION_PROMPTS;
  if (!name || name === 'favilla' || !file) return null;
  const all = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, RivalPrompts>;
  const prompts = all[name];
  if (!prompts) throw new Error(`No compaction "${name}" in ${file}`);
  return { name, prompts };
}

const KEEP = 20_000;
const turnStart = (m: Message) => m.role === 'user' && m.origin === 'user';

/** Where the kept tail starts: the newest 20,000 tokens (less on a small window), at a user's message or an assistant's. */
export function rivalCut(active: Message[], compactAt: number): number {
  const keep = Math.min(KEEP, Math.floor(compactAt * 0.45));
  let cut = -1;
  for (let i = active.length - 1, run = 0; i > 0; i--) {
    if (active[i].origin === 'compaction') break;
    run += estimateMessageTokens(sendable(active[i]));
    if (run >= keep) {
      cut = i;
      break;
    }
  }
  // Everything fits in what would be kept (a compaction asked for by hand): keep from the last assistant message, so
  // there is something to summarize.
  if (cut < 0) for (cut = active.length - 1; cut > 1 && active[cut].role !== 'assistant'; cut--);
  while (cut < active.length && !(active[cut].role === 'assistant' || turnStart(active[cut]))) cut++;
  return cut;
}

const textOf = (m: Message) => m.parts.filter((p): p is Extract<Part, { type: 'text' }> => p.type === 'text').map((p) => p.text).join('\n');

/** pi's serializeConversation: who said what, the calls with their arguments, results cut to 2,000 characters. */
export function serializeTranscript(messages: Message[]): string {
  const out: string[] = [];
  for (const m of messages) {
    if (m.role === 'assistant') {
      const said = textOf(m);
      if (said) out.push(`[Assistant]: ${said}`);
      const calls = m.parts.filter((p): p is Extract<Part, { type: 'tool_call' }> => p.type === 'tool_call').map((p) => `${p.name}(${Object.entries((p.input ?? {}) as Record<string, unknown>).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(', ')})`);
      if (calls.length) out.push(`[Assistant tool calls]: ${calls.join('; ')}`);
      continue;
    }
    const results = m.parts.filter((p): p is Extract<Part, { type: 'tool_result' }> => p.type === 'tool_result');
    if (results.length) {
      for (const r of results) out.push(`[Tool result]: ${r.content.length > 2000 ? `${r.content.slice(0, 2000)}\n\n[... ${r.content.length - 2000} more characters truncated]` : r.content}`);
      continue;
    }
    const said = textOf(m);
    if (said) out.push(`[User]: ${said}`);
  }
  return out.join('\n\n');
}

const READ = /^(read|Read|read_file|view)$/;
const WRITE = /^(write|Write|edit|Edit|MultiEdit|apply_patch|create_file|write_file|str_replace)$/;

/** The files the calls read and changed, as both agents list them after the summary. */
export function rivalFiles(messages: Message[], clean: (p: string) => string): { read: string[]; modified: string[]; everRead: Set<string> } {
  const read = new Set<string>();
  const modified = new Set<string>();
  for (const m of messages) {
    if (m.role !== 'assistant' || m.replay) continue;
    for (const p of m.parts) {
      if (p.type !== 'tool_call') continue;
      const i = (p.input ?? {}) as Record<string, unknown>;
      const many = Array.isArray(i.paths) ? i.paths.filter((p): p is string => typeof p === 'string').map(p => readSelector(p).path) : [];
      const named = [...[i.path, i.file_path].filter((x): x is string => typeof x === 'string').map(x => x.replace(/:\d+(?:-\d+)?$/, '')), ...many].map(clean);
      const patched = typeof i.patch === 'string' || typeof i.input === 'string' ? [...String(i.patch ?? i.input).matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map((x) => clean(x[1].trim())) : [];
      if (READ.test(p.name)) for (const f of named) read.add(f);
      else if (WRITE.test(p.name)) for (const f of [...named, ...patched]) modified.add(f);
    }
  }
  return { read: [...read].filter((f) => !modified.has(f)), modified: [...modified], everRead: read };
}

/** The lists after the summary, in each agent's own form. */
export function rivalFileBlock(kind: RivalPrompts['kind'], f: { read: string[]; modified: string[]; everRead: Set<string> }): string {
  if (kind === 'transcript') return [f.read.length ? `<read-files>\n${f.read.join('\n')}\n</read-files>` : '', f.modified.length ? `<modified-files>\n${f.modified.join('\n')}\n</modified-files>` : ''].filter(Boolean).map((b) => `\n\n${b}`).join('');
  const rows = [...f.read.map((p) => `${p} (Read)`), ...f.modified.map((p) => `${p} (${f.everRead.has(p) ? 'RW' : 'Write'})`)].sort();
  return rows.length ? `\n\n<files>\n${rows.join('\n')}\n</files>` : '';
}

/** Where the turn the cut falls in starts, when it starts after `from` and the cut is not itself a user's message. */
export function splitTurn(active: Message[], from: number, cut: number): number {
  if (cut >= active.length || turnStart(active[cut])) return -1;
  for (let i = cut - 1; i >= from; i--) if (turnStart(active[i])) return i;
  return -1;
}
