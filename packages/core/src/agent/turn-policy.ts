import fs from 'node:fs';
import { deferredByExtension } from '../extensions/registry';
import { STALL_DEEP_MS } from '../net/http';
import type { StreamEvent, ToolSpec } from '../providers/types';
import type { Effort, Part, ToolCallPart } from '../types';
import type { ModelInfo } from '../catalog/catalog';
import { parseToolArgs } from '../util/json';
import { resolvePath } from '../util/paths';

/**
 * Tools the main session lists in short until it loads them: rarely needed, and their definitions are long. Not
 * recall: after a compaction it is how the details come back, its definition is short, and a stub that says to load
 * it first stood between the model and it (2026-11-06). Not review or symbols, whose stubs came to more than their
 * whole definitions, nor remember, a general assistant's memory, called directly in 32 of 32 eval sessions that used
 * it (2026-11-06). Mail is: its definition was the longest after agent's (1.7k characters) in every request of a user
 * with a mailbox, coding or not, and it named their addresses to every provider (2026-11-07).
 */
const DEFERRED_TOOLS = new Set(['paint', 'browser', 'watch', 'music', 'film', 'attempts', 'mail', 'brief', 'criteria']);
export const deferred = (name: string) => DEFERRED_TOOLS.has(name) || deferredByExtension(name);
/**
 * What each held-back tool is for, in one whole line. The first sentence of its definition, cut at 140 characters,
 * left fragments in every system prompt ("a textur e for each );", 2026-11-06).
 */
const BRIEFS: Record<string, string> = {
  browser: `Uses web pages in a headless/visible browser: open URLs, click, type, stroke, inspect DOM, and take screenshots.`,
  paint: `Paints layered art, 3D-proportioned figures, UI print plates, pixel art, or clean background cutouts.`,
  music: `Renders hybrid recorded, physical-modeling, and synth music from a .music.yaml score with programmable mix/FX and bar-by-bar report.`,
  film: `Renders an animation HTML page via window.seek(t) with MotionKit 3D camera, compositor, and sound sync to MP4 or preview sheet.`,
  watch: `Inspects a rendered video frame-by-frame for freezes, jumps, fast motion, audio-hit sync, and recycled shots.`,
  // When to reach for it lived in every tools prompt as a line of its own; it is said here once.
  attempts: `Runs 2–5 isolated git-worktree attempts in parallel, scores them with checks, and applies the winner (costs N× tokens).`,
  mail: `Searches, reads, drafts, organizes, and (with user approval) sends emails across configured accounts.`,
  brief: `Researches real examples, weighs 3 directions, and sets reviewable bar criteria before building an open-ended visual/creative request.`,
};
// A turn of work that ends by asking leave to go on, or by saying what it will do next: the user is left to send
// "继续". One model did so after 2 of its 18 finished working turns in real sessions.
export const ASKS_TO_GO_ON = /要我继续|要继续吗|是否继续|继续吗|需要我继续|要不要我|我可以接着|等你确认|你确认后|确认后我|\b(?:shall i|should i (?:continue|proceed|go ahead)|would you like me to|do you want me to|want me to (?:continue|go on|proceed))\b/i;

/**
 * True when the user's message is primarily an inspection, status, or roadmap/plan question rather than an imperative
 * build command. In that case, an answer that only read/inspected and ends by offering to execute the proposed plan is
 * a legitimate end of turn, not a mid-build stall.
 */
export function isInspectionOrPlanQuestion(prompt: string): boolean {
  const clean = prompt.trim();
  if (!clean) return false;
  // Explicit imperative build directives override trailing question marks ("修一下好吗", "implement X, ok?").
  if (/(?:直接|马上|现在|动手|开始)(?:改|修|做|写|实现|推进|落地)|\b(?:go ahead and|please (?:implement|fix|build|apply|refactor))\b/i.test(clean)) {
    return false;
  }
  const lastLine = clean.split(/\n+/).pop()?.trim() ?? clean;
  if (/[?？]\s*$/.test(lastLine)) return true;
  return /(?:有(?:什么|啥|哪些).*(?:计划|想法|脑洞|问题|进展|没做)|下(?:一步|一阶段|个版本).*(?:计划|想法|脑洞|怎么)|怎么看|目前还有(?:啥|什么)|先回答|先看看|\b(?:what(?:'s| is) (?:next|left|the plan)|any (?:plans|ideas|issues)|take a look|status report)\b)/i.test(clean);
}

const APPROVAL_GATED =
  /提交|推送|发布|部署|发邮件|发出去|发送|付款|支付|下单|预订|注册|同意条款|改写.*历史|强推|删除(?:远端|远程|线上|外部)|重装|重启|重载|\b(?:commit|push|force[- ]push|publish|deploy|release|send (?:it|them|this|that|(?:the |this )?(?:email|mail|message|reply))|pay|purchase|book|sign up|accept terms|rewrite git history|delete (?:remote|external|production)|reinstall|restart|reload)\b/i;
const CONDITIONAL_OR_OPTIONAL =
  /如果|要是|假如|若(?:你|还|需要|有)|只要|有需要|需要的话|等你|顺便|顺手|另外|随时|装好后|试完后|跑完后|看完后|其他(?:的|问题|地方)|别的(?:地方|问题|需求)|还有(?:什么|啥|其他|别的)|\b(?:if you|if needed|whenever|once you|when you(?:'re| are) ready|after you|let me know if|also|as well|anything else|something else)\b/i;
const UNFINISHED_WORK =
  /一半|第一部分|先改了|先完成.*(?:部分|步)|还差|尚未|还没(?:改|写|做|修|完|跑)|未完成|剩下|继续(?:改完|完成|做完|修完|写完|实现|推进)|\b(?:halfway|first part|part 1|remaining|still need to|left to do|finish (?:the rest|implementing|updating))\b/i;
const GLOBAL_COMPLETION =
  /(?:全部|全都|均已|都已经|已全部)(?:完成|修好|改好|搞定|通过|验证|打包|同步|更新|就绪)|(?:已经|已|修改|修复|排查|构建|打包|重构|优化|实现)(?:完成|完毕|打包好|验证通过|全部修好|全部改好|全部通过|同步刷新完毕)|\b(?:all (?:done|set|fixed|verified|complete|completed|passing|tests pass)|everything (?:is )?(?:done|fixed|verified|ready|passing)|fix(?:es)? (?:are |is )?(?:complete|verified)|fully (?:fixed|implemented|verified))\b/i;

function stripCodeFromTail(tail: string): string {
  return tail.replace(/```[\s\S]*?(?:```|$)/g, ' ').replace(/`[^`\n]+`/g, ' ');
}

function splitTailSentences(prose: string): string[] {
  return prose
    .split(/(?<=[。！？!?；;])|(?<=\.)(?=\s|$)|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function shouldNudgeToContinue(opts: {
  tail: string;
  userPrompt: string;
  mutatedInTurn: boolean;
  hasOpenCriteria: boolean;
  hasCompletedGoal?: boolean;
  hasPreset?: boolean;
}): boolean {
  const prose = stripCodeFromTail(opts.tail);
  const sentences = splitTailSentences(prose);
  if (!sentences.length) return false;
  if (opts.hasPreset && !opts.mutatedInTurn && !opts.hasOpenCriteria) return false;

  const unfinished = UNFINISHED_WORK.test(prose);
  const completed = !opts.hasOpenCriteria && !unfinished && (!!opts.hasCompletedGoal || GLOBAL_COMPLETION.test(prose));

  for (const s of sentences) {
    if (!SAYS_NEXT.test(s)) continue;
    if (APPROVAL_GATED.test(s) || CONDITIONAL_OR_OPTIONAL.test(s)) continue;
    return true;
  }

  for (const s of sentences) {
    if (!ASKS_TO_GO_ON.test(s)) continue;
    if (APPROVAL_GATED.test(s)) continue;
    if (!opts.hasOpenCriteria && !unfinished && (completed || CONDITIONAL_OR_OPTIONAL.test(s))) continue;
    if (opts.mutatedInTurn || opts.hasOpenCriteria) return true;
    if (!isInspectionOrPlanQuestion(opts.userPrompt)) return true;
  }
  return false;
}
export const SAYS_NEXT = /接下来我(?:会|就|来|再|先)|下一步我(?:会|就|来|再)|我(?:接着|马上|这就|随后)(?:去|来|会|就)|\b(?:next,? i(?:'ll| will)|i(?:'ll| will) (?:now|next|then) )/i;

/** Words of a brief's chosen look that make it hand-made: such a film is painted, not drawn in code. */
export const HAND_MADE = /手书|手绘|手描|手作|水彩|水墨|水粉|油画|彩铅|蜡笔|版画|孔版|纸|hand-?drawn|hand-?made|painted|paint|watercolou?r|gouache|pastel|charcoal|ink\b|risograph|paper|tegaki/i;

/** A held-back tool's line: its own brief, or an extension's first sentence, cut at a word when long. */
export function briefOf(spec: Pick<ToolSpec, 'name' | 'description'>): string {
  if (BRIEFS[spec.name]) return BRIEFS[spec.name];
  const first = (spec.description.split(/(?<=[.。])\s*/)[0] ?? '').trim();
  if (first.length <= 120) return first;
  const cut = first.slice(0, 120);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), 60)).trimEnd()}…`;
}

/** A JSON schema without its descriptions and examples: the names, types, enums and what is required. */
function bareSchema(s: unknown): unknown {
  if (Array.isArray(s)) return s.map(bareSchema);
  if (!s || typeof s !== 'object') return s;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(s)) {
    if (k === 'description' || k === 'examples') continue;
    out[k] = k === 'properties' && v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([name, prop]) => [name, bareSchema(prop)])) : bareSchema(v);
  }
  return out;
}

/**
 * A held-back tool as every request lists it: its first sentence and its bare parameters. The list never changes in
 * a session: a provider's prompt cache starts with it, and one tool added halfway made the next request's whole input
 * uncached (ChatGPT backend, 2026-11-02). load_tools gives the rest, at the end of the conversation.
 */
export function stubSpec(spec: ToolSpec): ToolSpec {
  return { ...spec, description: `${briefOf(spec)} Listed in short; call load_tools for full schema.`, parameters: bareSchema(spec.parameters) as ToolSpec['parameters'] };
}

const MAX_RETRIES = 7;
/** Tries for a rate limit: with the waits doubling to 90 s, about ten minutes; FAVILLA_RATE_LIMIT_RETRIES for runs that can wait longer. */
export const RATE_LIMIT_RETRIES = Math.max(1, Number(process.env.FAVILLA_RATE_LIMIT_RETRIES) || 12);
/**
 * How many times a failed request is tried. A rate limit passes with time, so it is waited out longest. So is an outage
 * when nobody is waiting (an autonomous run, a headless run, a sub-agent): a relay cut a third of its requests
 * at 30 s for hours on 2026-11-06, and seven tries (about three minutes) ended 10 of 16 eval runs before their work.
 */
export function triesFor(kind: string, present: boolean): number {
  const outage = kind === 'overloaded' || kind === 'server' || kind === 'network' || kind === 'stream_stalled';
  return kind === 'rate_limit' || (!present && outage) ? RATE_LIMIT_RETRIES : MAX_RETRIES;
}
/** Tries before an unreachable provider is reported to a user who is waiting (about ten seconds). */
export const PRESENT_RETRIES = 2;
/** What a retry notice says, by the kind of failure, as keys an interface translates; {n} is the try of how many. */
export const RETRY_NOTICES: Record<string, string> = {
  network: 'Lost the connection to the provider; trying again ({n}).',
  stream_stalled: 'The reply stopped coming; trying again ({n}).',
  rate_limit: 'The provider is limiting requests; trying again ({n}).',
  overloaded: 'The provider is busy or failing; trying again ({n}).',
  server: 'The provider is busy or failing; trying again ({n}).',
  model_not_found: 'The provider has no route to this model just now; trying again ({n}).',
};
/** What the interface says when a compaction summary is asked again, or given up for one made by rule. */
export const SUMMARY_AGAIN = 'The context summary did not come back; asking once more with a shorter transcript.';
export const SUMMARY_BY_RULE = 'The context summary did not finish in time; the context was shortened by rule so the work can go on.';
/**
 * A stream given up as dead: nothing at all from the server (no word, no keep-alive, no answered ping) this long.
 * Servers that show a model's thinking, and sockets that answer pings, keep it from firing while the model thinks;
 * a plain HTTP stream of a model that keeps its thoughts to itself can be silent for many minutes at high effort.
 */
const STALL_MS = Number(process.env.FAVILLA_STALL_MS) || 4 * 60_000;
/** Characters of a reply that make it worth keeping when the connection drops (a blip early on is simply asked again). */
export const KEEP_CUT_AT = 1500;
/** However alive the connection, a reply with not a word for this long is asked for again. */
const WORDLESS_MS = Number(process.env.FAVILLA_WORDLESS_MS) || 8 * 60_000;
const ACTIVE_STALL_MS = () => Number(process.env.FAVILLA_ACTIVE_STALL_MS) || 45_000;
const ACTIVE_WORDLESS_MS = () => Number(process.env.FAVILLA_ACTIVE_WORDLESS_MS) || 60_000;

export function budgetSilenceLimits(deep: boolean, remaining: number) {
  if (!Number.isFinite(remaining) || remaining <= 0) return;
  const cap = Math.max(15_000, Math.floor(remaining * 0.45));
  return { stallMs: Math.min(deep ? STALL_DEEP_MS : STALL_MS, cap), wordlessMs: Math.min(WORDLESS_MS, cap) };
}

export function summaryStallMs(): number {
  return Number(process.env.FAVILLA_SUMMARY_STALL_MS) || Math.min(STALL_MS, 90_000);
}

export function summaryWordlessMs(): number {
  return Number(process.env.FAVILLA_SUMMARY_WORDLESS_MS) || Math.min(WORDLESS_MS, 120_000);
}

export function summaryDeadlineMs(): number {
  return Number(process.env.FAVILLA_SUMMARY_DEADLINE_MS) || 5 * 60_000;
}

export function isStreamWord(e: StreamEvent): boolean {
  return e.type === 'text' || e.type === 'reasoning' || e.type === 'tool';
}

/** A keep-alive only winds back the shorter clock. */
export function watchStreamSilence(deep: boolean, giveUp: () => void, limits?: { stallMs?: number; wordlessMs?: number; activeStallMs?: number; activeWordlessMs?: number }) {
  const stallLimit = limits?.stallMs ?? (deep ? STALL_DEEP_MS : STALL_MS);
  const wordlessLimit = limits?.wordlessMs ?? WORDLESS_MS;
  let stall: NodeJS.Timeout | undefined;
  let wordless: NodeJS.Timeout | undefined;
  let speaking = false;
  let closed = false;
  const close = () => {
    closed = true;
    clearTimeout(stall);
    clearTimeout(wordless);
  };
  const expire = () => { close(); giveUp(); };
  return {
    arm() {
      if (closed || stall) return;
      stall = setTimeout(expire, stallLimit);
      wordless = setTimeout(expire, wordlessLimit);
    },
    touch(word: boolean) {
      if (closed) return;
      const curStall = Math.min(stallLimit, limits?.activeStallMs ?? ACTIVE_STALL_MS());
      const curWordless = Math.min(wordlessLimit, limits?.activeWordlessMs ?? ACTIVE_WORDLESS_MS());
      if (word && !speaking) {
        speaking = true;
        clearTimeout(stall);
        clearTimeout(wordless);
        stall = setTimeout(expire, curStall);
        wordless = setTimeout(expire, curWordless);
      } else {
        stall = stall?.refresh() ?? setTimeout(expire, speaking ? curStall : stallLimit);
        if (word) wordless = wordless?.refresh() ?? setTimeout(expire, speaking ? curWordless : wordlessLimit);
        else wordless ??= setTimeout(expire, speaking ? curWordless : wordlessLimit);
      }
    },
    close,
  };
}

/**
 * The part of a new file that arrived before the connection dropped, as a write of its complete lines: twenty or
 * more, the line the cut fell in left out. Only when the cut fell in the content, its path whole before it: arguments
 * come in any order, and a path cut off would make a file of the wrong name. Never for a file that exists, whose old
 * text a half would replace. Favilla's write names the file path, Claude's Write file_path.
 */
export function keptLines(kind: string, call: ToolCallPart, cwd: string): { input: Record<string, unknown>; lines: number } | null {
  const input = call.input ?? {};
  const key = typeof input.path === 'string' ? 'path' : typeof input.file_path === 'string' ? 'file_path' : null;
  if (kind !== 'write' || !key || typeof input.content !== 'string') return null;
  const raw = call.raw ?? '';
  const pathAt = raw.search(new RegExp(`"${key}"\\s*:\\s*"(?:[^"\\\\]|\\\\.)*"`));
  const contentAt = raw.search(/"content"\s*:\s*"/);
  if (pathAt < 0 || contentAt < 0 || pathAt > contentAt) return null;
  if (fs.existsSync(resolvePath(cwd, input[key] as string))) return null;
  const end = input.content.lastIndexOf('\n');
  const content = end < 0 ? '' : input.content.slice(0, end + 1);
  const lines = content.split('\n').length - 1;
  return lines >= 20 ? { input: { ...input, content }, lines } : null;
}
/**
 * Silence long enough for the working line to say the model is thinking out of sight. At high effort and above a
 * model thinks for minutes before its first word (GPT-6.1 Sol at max: 2 min 13 s, 2026-11-02).
 */
export const QUIET_MS = Number(process.env.FAVILLA_QUIET_MS) || 60_000;
export const QUIET_DEEP_MS = Number(process.env.FAVILLA_QUIET_MS) || 3 * 60_000;
/** Calls of its own that look at the work before the agent may start a sub-agent, and sub-agents a turn after that. */
export const LOOK_FIRST = 3;
export const AGENTS_PER_TURN = 2;
/** Tool kinds that hand work out or keep books, not look at the work. */
export const NOT_LOOKING = new Set(['task', 'todo', 'goal', 'ask', 'plan', 'note']);
/** On a long run without the user, the goal comes back into view this often (tool rounds). */
export const GOAL_EVERY = 25;
/** A task this long without a goal is asked to set one, once a turn. Sooner, short tasks spend requests on bookkeeping. */
export const GOAL_ASK_AFTER = 30;
/** Light compaction starts once the context is this full, and waits for this much growth between rounds. */
export const PRUNE_AT = 0.5;
export const PRUNE_GROWTH = 0.08;
/** The tool rounds light compaction never touches: what the model is working with now. */
export const KEEP_ROUNDS = 6;
/**
 * A headless browser the agent has not used for this long, with the session between turns, is closed: each held
 * about 170 to 190 MB until its session left memory. The next browser or paint call starts one again.
 */
export const BROWSER_IDLE_MS = Number(process.env.FAVILLA_BROWSER_IDLE_MS) || 3 * 60_000;
/** The background summary starts at this share of the compaction mark, so it is ready when the mark is reached. */
export const DRAFT_AT = 0.75;
/** Most a turn waits at the window limit on a background summary before dropping that connection and compacting fresh. */
export const DRAFT_WAIT_MS = () => Number(process.env.FAVILLA_DRAFT_WAIT_MS) || 30_000;

/**
 * What had arrived of a reply when its connection dropped, as the parts of a reply cut short: its text, its tool
 * calls (their arguments closed by repair and marked cut where they stopped) and, where the API takes reasoning
 * back as plain text, its reasoning. Null when the reasoning came with a signature or an encrypted body, which a
 * cut cannot give back, and when nothing worth keeping arrived: the request is then asked again as before.
 */
export function keptParts(model: ModelInfo, api: string, effort: Effort, sofar: Map<string, { type: 'text' | 'reasoning' | 'tool'; text: string; id?: string; name?: string }>, continued?: string): Part[] | null {
  const plainReasoning = api === 'openai-chat' && (model.quirks.reasoningField ?? 'reasoning_content') !== 'reasoning_details';
  // Elsewhere a model that reasons may have sent its reasoning as a signed or encrypted body with no words to see,
  // which the next request must carry back whole: nothing of its reply is kept.
  if (!plainReasoning && model.efforts.length && effort !== 'off') return null;
  const parts: Part[] = [];
  let lead = continued ?? '';
  for (const s of sofar.values()) {
    if (s.type === 'reasoning') {
      if (!s.text) continue;
      if (!plainReasoning) return null;
      parts.push({ type: 'reasoning', text: s.text, provider: model.provider, model: model.id });
    } else if (s.type === 'text') {
      const text = lead + s.text;
      lead = '';
      if (text.trim()) parts.push({ type: 'text', text });
    } else if (s.id && s.name) {
      const parsed = parseToolArgs(s.text);
      parts.push({ type: 'tool_call', id: s.id, name: s.name, input: parsed.value, raw: s.text, ...(parsed.error ? { parseError: parsed.error } : {}), ...(parsed.cut ? { cut: parsed.cut } : {}) });
    }
  }
  return parts.some((p) => p.type === 'text' || p.type === 'tool_call') ? parts : null;
}
