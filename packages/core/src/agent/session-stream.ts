import type {
  AgentEventBody,
  Effort,
  Message,
  Part,
  RequestWait,
  SessionMeta,
  SessionUsage,
  StreamDraft,
  TextPart,
  ToolCallPart,
  Usage,
} from '../types';
import { EFFORT_ORDER } from '../types';
import type { Catalog, ModelInfo } from '../catalog/catalog';
import type { FavillaConfig } from '../config/config';
import { adapterFor } from '../providers';
import { ProviderError, effortRefusal, type EffortRefusal } from '../providers/errors';
import type { ProviderCall, ProviderResult } from '../providers/types';
import {
  beginRateLimitSleep,
  recordProviderOutageMs,
  rotateDispatcher,
  STALL_DEEP_MS,
} from '../net/http';
import { computeBudget } from '../context/budget';
import { learnPictureBudget, PICTURE_FLOOR, pictureBytes } from '../context/images';
import type { LanguageServers } from '../tools/lsp';
import { probeStreamingEditMiss } from '../tools/fs-tools';
import type { ToolBinding } from '../tools/types';
import type { TokenEntry } from '../store/token-log';
import { Deferred, sleep } from '../util/async';
import { newId } from '../util/id';
import { parseToolArgs } from '../util/json';
import { debug } from '../util/log';
import { normalizeForCompare } from '../util/paths';
import { estimateMessageTokens } from '../util/tokens';
import { recordProviderStreamCut, relayPacingNote } from './relay-pacing';
import { RepeatWatch } from './repeat';
import { SpeculativeBatch, isCompleteJsonObject } from './speculative-tools';
import {
  KEEP_CUT_AT,
  PRESENT_RETRIES,
  QUIET_DEEP_MS,
  QUIET_MS,
  RETRY_NOTICES,
  budgetSilenceLimits,
  isStreamWord,
  keptParts,
  triesFor,
  watchStreamSilence,
} from './turn-policy';

export interface SessionStreamHost {
  readonly deps: {
    readonly catalog: Catalog;
    readonly store: { saveMeta(meta: SessionMeta): void };
  };
  readonly config: FavillaConfig;
  readonly status: string;
  readonly statusDetail?: string;
  readonly contextTokens: number;
  readonly present: boolean;
  readonly search: 'hosted' | 'client' | 'off';
  readonly speculativeStats: { started: number; hits: number; savedMs: number };
  readonly earlyToolErrors: WeakMap<ToolCallPart, string>;
  meta: SessionMeta;
  model: ModelInfo;
  budget: ReturnType<typeof computeBudget>;
  usage: SessionUsage;
  streamDraft: { messageId: string; parts: Map<number, StreamDraft['parts'][number]> } | null;
  coldRequest?: Deferred<boolean>;
  speculation?: SpeculativeBatch;
  prefillRefused: boolean;
  searchFilterRefused: boolean;
  systemRefused: boolean;
  observedFirstByteMs?: number;
  clearSpeculation(): void;
  remainingWallBudgetMs(): number;
  maybeNoteSoftDeadline?(): boolean;
  setStatus(status: 'running', detail?: string): void;
  emit(event: AgentEventBody): void;
  active(): Message[];
  fitOutboundPictures(messages: Message[]): Message[] | Promise<Message[]>;
  harnessMessage(text: string): Message;
  push(msg: Message): void;
  estimatePrefix(): number;
  placed(messages: Message[]): { messages: Message[]; turnStart: number; continued?: string };
  providerCall(messages: Message[], signal: AbortSignal, overrides?: Partial<ProviderCall>): ProviderCall;
  languageServers(): LanguageServers | null;
  prefetchTool(spec: SpeculativeBatch, id: string, name: string, raw: string): void;
  binding(name: string): ToolBinding | undefined;
  filesOf(input: unknown): string[];
  recordUsage(
    u: Usage,
    estimatedInput: number,
    model?: ModelInfo,
    kind?: 'main' | 'side',
    timing?: Pick<TokenEntry, 'ms' | 'waitMs' | 'hidden'>,
  ): void;
  isClosedToolPart(p: Part): p is ToolCallPart;
  isClosedReadOnlyToolPart(p: Part): p is ToolCallPart;
  refreshUsage(): void;
  compactNow(trigger: 'overflow'): Promise<unknown>;
  takeEffortRefusal(refusal: EffortRefusal, sent: Effort): void;
  trimForGatewayTimeout(aggressive?: boolean): Promise<boolean>;
}

export type StreamCallResult = ProviderResult & {
  messageId: string;
  repeating?: string;
  cutAt?: number;
  wait?: RequestWait;
};

export async function streamModelCall(
  host: SessionStreamHost,
  signal: AbortSignal,
  synthesis: boolean,
): Promise<StreamCallResult> {
  host.clearSpeculation();
  let overflowHandled = false;
  let effortHandled = false;
  let cutNoted = false;
  let timeoutTrimPasses = 0;
  let shrinks = 0;
  let firstBegan = 0;
  const failed: NonNullable<RequestWait['failed']> = [];
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    // How much of this reply came before a failure, and when it began: a long reply cut off is not a blip.
    let got = 0;
    const began = Date.now();
    if (attempt === 0) firstBegan = began;
    let firstByteMs: number | undefined;
    let firstWordMs: number | undefined;
    let lastWordMs: number | undefined;
    let longestGapMs = 0;
    // Whether the reasoning came as words: when it did not, its tokens took their time before the first word.
    let thought = false;
    const requestWait = (): RequestWait => ({
      tries: attempt + 1,
      lostMs: began - firstBegan,
      ms: Date.now() - began,
      ...(firstByteMs !== undefined ? { firstByteMs } : {}),
      ...(firstWordMs !== undefined ? { firstWordMs } : {}),
      ...(longestGapMs >= 1000 ? { longestGapMs } : {}),
      ...(failed.length ? { failed: failed.slice(-8) } : {}),
    });
    const messageId = newId('m');
    const local = new AbortController();
    const linked = AbortSignal.any([signal, local.signal]);
    const spec = new SpeculativeBatch(signal, host.speculativeStats);
    const watch = new RepeatWatch();
    let repeating: string | null = null;
    const looped = (key: string, delta: string) => {
      if (repeating === null && (repeating = watch.add(key, delta)) !== null) local.abort();
    };
    const dropped = (): StreamCallResult => {
      spec.dispose();
      host.emit({ type: 'stream.discard', messageId });
      return {
        parts: [],
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
        stop: 'max_tokens' as const,
        messageId,
        repeating: repeating!,
      };
    };
    const api = host.deps.catalog.provider(host.model.provider).api;
    const canEarlyCutEdit =
      !synthesis &&
      ((api === 'openai-chat' && (host.model.quirks.reasoningField ?? 'reasoning_content') !== 'reasoning_details') ||
        !host.model.efforts.length ||
        host.meta.effort === 'off');
    const probedEditKeys = new Set<string>();
    let earlyEditMiss: { key: string; error: string } | null = null;
    let placed: ReturnType<SessionStreamHost['placed']> | undefined;
    const sofar = new Map<string, { type: 'text' | 'reasoning' | 'tool'; text: string; id?: string; name?: string }>();
    const earlyStopped = (): StreamCallResult | null => {
      const parts = earlyEditMiss
        ? keptParts(host.model, host.deps.catalog.provider(host.model.provider).api, host.meta.effort, sofar, placed?.continued)
        : null;
      if (!parts) return null;
      const targetId = sofar.get(earlyEditMiss!.key)?.id;
      for (const p of parts) {
        if (p.type === 'tool_call' && p.cut && (!targetId || p.id === targetId)) {
          host.earlyToolErrors.set(p, earlyEditMiss!.error);
          break;
        }
      }
      if (parts.some((p) => p.type === 'tool_call')) host.speculation = spec;
      else spec.dispose();
      host.emit({ type: 'stream.end', messageId });
      return {
        parts,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
        stop: 'tool_use' as const,
        messageId,
        wait: requestWait(),
      };
    };
    let stalled = false;
    const closedToolKeys = new Set<string>();
    let partAfterClosedTool = false;
    // Alongside the silence watch, the working line says when the model thinks out of sight. No pop-up.
    let hush: NodeJS.Timeout | undefined;
    let hushed = false;
    const deep = EFFORT_ORDER.indexOf(host.meta.effort) >= EFFORT_ORDER.indexOf('high');
    const quiet = deep ? QUIET_DEEP_MS : QUIET_MS;
    const remainingAtStart = host.remainingWallBudgetMs();
    const rawBudgetLimits = budgetSilenceLimits(deep, remainingAtStart);
    const observedTtfb = host.observedFirstByteMs ?? 0;
    const minTtfbStallMs =
      rawBudgetLimits && remainingAtStart >= 22_000
        ? Math.min(
            Math.max(18_000, remainingAtStart - 2_500),
            Math.max(deep ? 38_000 : 26_000, Math.ceil(observedTtfb * 1.6)),
          )
        : 0;
    const budgetLimits = rawBudgetLimits
      ? {
          stallMs: Math.max(rawBudgetLimits.stallMs, minTtfbStallMs),
          wordlessMs: Math.max(rawBudgetLimits.wordlessMs, minTtfbStallMs),
        }
      : undefined;
    const afterZeroByteFail = attempt > 0 && failed.at(-1)?.got === 0 && !process.env.FAVILLA_STALL_MS;
    const silenceLimits = afterZeroByteFail
      ? {
          ...budgetLimits,
          stallMs: Math.min(budgetLimits?.stallMs ?? Infinity, 75_000),
          wordlessMs: Math.min(budgetLimits?.wordlessMs ?? Infinity, 120_000),
        }
      : budgetLimits;
    const unbudgetedStallMs = afterZeroByteFail
      ? 75_000
      : deep
        ? STALL_DEEP_MS
        : Number(process.env.FAVILLA_STALL_MS) || 4 * 60_000;
    const silence = watchStreamSilence(
      deep,
      () => {
        stalled = true;
        local.abort();
      },
      silenceLimits,
    );
    const resetHush = () => {
      if (hushed) {
        hushed = false;
        if (host.status === 'running' && host.statusDetail === 'thinking') host.setStatus('running');
      }
      hush =
        hush?.refresh() ??
        setTimeout(() => {
          hushed = true;
          if (host.status === 'running' && !host.statusDetail) host.setStatus('running', 'thinking');
        }, quiet);
    };
    const quietDone = () => {
      silence.close();
      clearTimeout(hush);
      hush = undefined;
      if (hushed && host.status === 'running' && host.statusDetail === 'thinking') host.setStatus('running');
    };
    silence.arm();
    resetHush();
    const draft = { messageId, parts: new Map<number, StreamDraft['parts'][number]>() };
    host.streamDraft = draft;
    let messages: Message[] | undefined;
    let streamBeganAt = 0;
    try {
      host.emit({ type: 'stream.start', messageId, model: host.model.id });
      // Pictures past what this provider takes leave the request, the oldest first (a session full of screenshots).
      const outPics = host.fitOutboundPictures(host.active());
      messages = Array.isArray(outPics) ? outPics : await outPics;
      if (host.meta.savedFiles) {
        const files = Object.entries(host.meta.savedFiles).map(
          ([file, at]) => `${JSON.stringify(file)} at ${new Date(at).toISOString()}`,
        );
        const note = host.harnessMessage(`The user saved these files. Read each again before editing it:\n${files.join('\n')}`);
        host.push(note);
        messages = [...messages, note];
        host.meta = { ...host.meta, savedFiles: undefined };
        host.deps.store.saveMeta(host.meta);
      }
      const estimated = host.estimatePrefix() + messages.reduce((n, m) => n + estimateMessageTokens(m), 0);
      placed = host.placed(messages);
      // The reply goes on from a prefill, so what was said starts with it.
      let lead = placed.continued ?? '';
      const call = host.providerCall(placed.messages, linked, {
        channel: 'main',
        turnStart: placed.turnStart,
        ...(synthesis ? { tools: [], hostedSearch: false, toolChoice: 'none' as const } : {}),
      });
      const pending = host.coldRequest;
      if (pending) {
        call.onRequestSent = () => {
          if (host.coldRequest === pending) host.coldRequest = undefined;
          pending.resolve(true);
        };
      }
      streamBeganAt = Date.now();
      const res = await adapterFor(call.provider.api).stream(call, (e) => {
        const elapsed = Date.now() - began;
        firstByteMs ??= elapsed;
        const word = isStreamWord(e);
        if (word) {
          firstWordMs ??= elapsed;
          if (lastWordMs !== undefined) longestGapMs = Math.max(longestGapMs, elapsed - lastWordMs);
          lastWordMs = elapsed;
        }
        silence.touch(word);
        if (word) resetHush();
        // "Retrying" ends when the reply to the new try starts to arrive: it used to stay on the working line through the
        // whole reply and the rest of the turn, over a model that was plainly writing (2026-11-17).
        if (word && host.status === 'running' && host.statusDetail === 'retrying') host.setStatus('running');
        if (e.type === 'alive') return;
        if ('delta' in e && typeof e.delta === 'string') got += e.delta.length;
        if (e.type === 'text' || e.type === 'reasoning' || e.type === 'tool') {
          const key = `${e.type}:${e.index}`;
          if (closedToolKeys.size && !closedToolKeys.has(key)) partAfterClosedTool = true;
          const kept = sofar.get(key) ?? { type: e.type, text: '' };
          kept.text += e.delta;
          if (e.type === 'reasoning') {
            spec.warmFromReasoning(e.delta, host.meta.cwd, (abs) => host.languageServers()?.warm(abs));
          }
          if (e.type === 'tool') {
            if (e.id) kept.id = e.id;
            if (e.name) kept.name = e.name;
          }
          sofar.set(key, kept);
          if (kept.type === 'tool' && kept.id && kept.name && isCompleteJsonObject(kept.text)) {
            closedToolKeys.add(key);
            if (!synthesis && spec.available(kept.id)) host.prefetchTool(spec, kept.id, kept.name, kept.text);
          } else if (
            canEarlyCutEdit &&
            earlyEditMiss === null &&
            kept.type === 'tool' &&
            kept.id &&
            kept.name &&
            !probedEditKeys.has(key) &&
            kept.text.length >= 150 &&
            host.binding(kept.name)?.def.kind === 'edit'
          ) {
            const priorChangedAbs = new Set<string>();
            let earlierHasShell = false;
            for (const [otherKey, other] of sofar) {
              if (otherKey === key || other.type !== 'tool' || !other.name) continue;
              const ob = host.binding(other.name);
              if (!ob) continue;
              if (ob.def.kind === 'shell') {
                earlierHasShell = true;
                break;
              }
              if (['write', 'edit', 'patch'].includes(ob.def.kind)) {
                try {
                  const parsed = parseToolArgs(other.text);
                  const norm = ob.normalize(parsed.value);
                  for (const f of host.filesOf(norm)) priorChangedAbs.add(normalizeForCompare(f));
                } catch {}
              }
            }
            if (earlierHasShell) {
              probedEditKeys.add(key);
            } else {
              const probe = probeStreamingEditMiss(kept.text, host.meta.cwd, {
                priorChangedAbs,
                confine: !!host.config.confine,
              });
              if (probe.ready) {
                probedEditKeys.add(key);
                if (probe.error) {
                  earlyEditMiss = { key, error: probe.error };
                  local.abort();
                }
              }
            }
          }
          const shown = draft.parts.get(e.index);
          const before = shown?.text ?? '';
          const delta = e.type === 'text' ? lead + e.delta : e.delta;
          const part = { index: e.index, text: before + delta };
          const callPart = shown?.kind === 'tool' ? shown : undefined;
          draft.parts.set(
            e.index,
            e.type === 'tool'
              ? { ...part, kind: e.type, id: e.id || (callPart?.id ?? ''), name: e.name || (callPart?.name ?? '') }
              : { ...part, kind: e.type },
          );
          const piece = { messageId, index: e.index, at: before.length, delta };
          if (e.type === 'text') {
            host.emit({ type: 'stream.text', ...piece });
            lead = '';
          } else if (e.type === 'reasoning') {
            thought ||= e.delta.length > 0;
            host.emit({ type: 'stream.reasoning', ...piece });
          } else host.emit({ type: 'stream.tool', ...piece, id: e.id, name: e.name });
          looped(key, e.delta);
        } else if (e.type === 'meta' && e.key === 'plan') {
          host.usage = { ...host.usage, plan: e.value as SessionUsage['plan'] };
        }
      });
      host.streamDraft = null;
      quietDone();
      if (repeating !== null && !signal.aborted) return dropped();
      if (earlyEditMiss !== null && !signal.aborted) {
        const stopped = earlyStopped();
        if (stopped) return stopped;
      }
      if (stalled && !signal.aborted) throw new ProviderError('stream_stalled', 'The response stalled; retrying.');
      if (firstByteMs !== undefined && firstByteMs > 0) {
        host.observedFirstByteMs = Math.min(60_000, Math.max((host.observedFirstByteMs ?? 0) * 0.7, firstByteMs));
      }
      host.emit({ type: 'stream.end', messageId });
      const timing = {
        ms: Date.now() - began,
        ...(firstWordMs !== undefined ? { waitMs: firstWordMs } : {}),
        ...(res.usage.reasoning > 0 && !thought ? { hidden: true as const } : {}),
      };
      host.recordUsage(res.usage, estimated, host.model, 'main', timing);
      if (placed.continued) {
        const first = res.parts.find((p): p is TextPart => p.type === 'text');
        if (first) first.text = placed.continued + first.text;
        else res.parts.unshift({ type: 'text', text: placed.continued });
      }
      if (res.stop !== 'aborted' && res.parts.some((p) => p.type === 'tool_call')) host.speculation = spec;
      if (res.stop === 'cut') recordProviderStreamCut(host.meta.provider, Date.now() - streamBeganAt, got);
      return { ...res, messageId, ...(res.stop === 'aborted' ? {} : { wait: requestWait() }) };
    } catch (e) {
      host.streamDraft = null;
      quietDone();
      if (!messages || !placed) {
        spec.dispose();
        throw e;
      }
      if (repeating !== null && !signal.aborted) return dropped();
      if (earlyEditMiss !== null && !signal.aborted) {
        const stopped = earlyStopped();
        if (stopped) return stopped;
      }
      if (signal.aborted) {
        spec.dispose();
        host.emit({ type: 'stream.discard', messageId });
        return {
          parts: [],
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
          stop: 'aborted',
          messageId,
        };
      }
      const err = stalled
        ? new ProviderError('stream_stalled', 'The response stalled; retrying.', { retryable: true })
        : e instanceof ProviderError
          ? e
          : new ProviderError('unknown', (e as Error).message, { retryable: false });
      debug('provider', `${host.model.provider}/${host.model.id} attempt ${attempt + 1} failed`, {
        kind: err.kind,
        status: err.status,
        message: err.message,
      });
      if (streamBeganAt && got > 0) recordProviderStreamCut(host.meta.provider, Date.now() - streamBeganAt, got);
      if (
        err.kind === 'network' ||
        err.kind === 'unknown' ||
        err.kind === 'stream_stalled' ||
        (err.kind === 'server' && got > 0)
      ) {
        let parts: Part[] | null = null;
        const tools = [...sofar].filter(([, v]) => v.type === 'tool');
        const allToolsClosed = tools.length > 0 && tools.every(([key]) => closedToolKeys.has(key));
        if (got >= KEEP_CUT_AT) {
          parts = keptParts(host.model, host.deps.catalog.provider(host.model.provider).api, host.meta.effort, sofar, placed.continued);
        } else if (partAfterClosedTool || attempt >= 1 || (err.kind === 'stream_stalled' && allToolsClosed)) {
          const raw = keptParts(host.model, host.deps.catalog.provider(host.model.provider).api, host.meta.effort, sofar, placed.continued);
          if (raw && attempt >= 1 && allToolsClosed && raw.every((p) => p.type !== 'tool_call' || host.isClosedToolPart(p))) {
            parts = raw;
          } else if (raw?.some((p) => host.isClosedReadOnlyToolPart(p))) {
            const safe = raw.filter((p) => p.type !== 'tool_call' || host.isClosedReadOnlyToolPart(p));
            if (attempt >= 1 || !allToolsClosed || safe.length === raw.length) parts = safe;
          }
        }
        if (parts) {
          if (parts.some((p) => p.type === 'tool_call')) host.speculation = spec;
          else spec.dispose();
          host.emit({ type: 'stream.end', messageId });
          return {
            parts,
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
            stop: 'cut',
            messageId,
            cutAt: got,
            wait: requestWait(),
          };
        }
      }
      spec.dispose();
      failed.push({ kind: err.kind, ...(err.status !== undefined ? { status: err.status } : {}), ms: Date.now() - began, got });
      host.emit({ type: 'stream.discard', messageId });
      if (err.kind === 'context_overflow' && !overflowHandled) {
        overflowHandled = true;
        const refused = host.contextTokens;
        const learned = Math.floor(refused * 0.9);
        if (learned > 8192 && learned < host.budget.window) {
          if (host.model.windowAssumed && host.model.contextWindow === host.model.nativeWindow) {
            host.deps.catalog.learnWindow(host.model.ref, learned);
          }
          host.model = { ...host.model, contextWindow: learned };
          host.budget = computeBudget(host.model, host.config);
          host.refreshUsage();
        }
        host.emit({
          type: 'notice',
          level: 'warn',
          text: 'The conversation no longer fits the context window; compacting.',
          key: 'The conversation no longer fits the context window; compacting.',
        });
        await host.compactNow('overflow');
        continue;
      }
      if (err.kind === 'too_large' && shrinks < 4) {
        shrinks++;
        const carried = pictureBytes(messages);
        if (carried > PICTURE_FLOOR) {
          const budget = learnPictureBudget(host.model.provider, carried);
          host.emit({
            type: 'notice',
            level: 'warn',
            text: `The request was too large for ${host.model.provider}; older pictures stay out of its requests from now on (at most ${(budget / 1e6).toFixed(1)} MB of them).`,
            key: 'The request was too large for this provider; older pictures stay out of its requests from now on.',
          });
          continue;
        }
        if (!overflowHandled) {
          overflowHandled = true;
          host.emit({
            type: 'notice',
            level: 'warn',
            text: 'The request was too large for this provider; compacting.',
            key: 'The request was too large for this provider; compacting.',
          });
          await host.compactNow('overflow');
          continue;
        }
      }
      if (
        err.kind === 'invalid_request' &&
        placed.continued &&
        !host.prefillRefused &&
        /prefill|must end with a user|final .?assistant|trailing assistant|ends? with an? assistant/i.test(`${err.message}\n${err.body ?? ''}`)
      ) {
        host.prefillRefused = true;
        host.emit({
          type: 'notice',
          level: 'info',
          text: 'This model does not continue from a prefill; it is asked to begin with that text instead.',
          key: 'This model does not continue from a prefill; it is asked to begin with that text instead.',
        });
        continue;
      }
      if (err.kind === 'invalid_request' && host.search === 'hosted' && !host.searchFilterRefused && /filters|blocked_domains/i.test(`${err.message}\n${err.body ?? ''}`)) {
        host.searchFilterRefused = true;
        debug('provider', 'the hosted search does not take blocked_domains: sent without it from now on', { message: err.message });
        continue;
      }
      if (err.kind === 'invalid_request' && !host.systemRefused && placed.messages.some((m) => m.asSystem) && /system|developer/i.test(`${err.message}\n${err.body ?? ''}`)) {
        host.systemRefused = true;
        host.emit({
          type: 'notice',
          level: 'info',
          text: "This provider takes no system messages inside a conversation; the preset's go as user messages.",
          key: "This provider takes no system messages inside a conversation; the preset's go as user messages.",
        });
        continue;
      }
      if (err.kind === 'invalid_request' && !effortHandled && host.model.efforts.length) {
        const sent = host.meta.effort;
        const refusal = effortRefusal(`${err.message}\n${err.body ?? ''}`, sent === 'off' ? ['none', 'off'] : [sent === 'ultra' ? 'max' : sent]);
        if (refusal) {
          effortHandled = true;
          host.takeEffortRefusal(refusal, sent);
          continue;
        }
      }
      // With the user here, a provider that is down is reported after a few quick tries: a relay that went down on
      // 2026-11-02 took 184 s of retries for each request to fail. Nobody waits on an autonomous run, a
      // headless run or a sub-agent, so those keep trying; so does a server that says how long to wait.
      const present = host.present;
      const outage = err.kind === 'overloaded' || err.kind === 'server' || err.kind === 'network' || err.kind === 'stream_stalled';
      if (present && err.kind === 'model_not_found') throw new ProviderError(err.kind, err.message, { status: err.status, retryable: false });
      if (err.retryable && present && outage && !err.retryAfterMs && attempt >= PRESENT_RETRIES) {
        throw new ProviderError(
          err.kind,
          `${err.message} (no answer after ${attempt + 1} tries: the service may be down; try again in a while or pick another model)`,
          { status: err.status, retryable: false },
        );
      }
      // A rate limit passes with time (a relay's tokens per minute), so it is waited out longer than other failures:
      // seven tries (about three minutes) ended 2 of 10 tasks on a relay that turned away half its requests (2026-11-04).
      // An outage is too, with nobody waiting (triesFor).
      const most = triesFor(err.kind, present);
      if (!err.retryable || attempt >= most) throw err;
      // Gateway 0-byte TTFB timeouts / stalls (e.g. Cloudflare 524 / 504 TTFB wall) on a heavy context:
      // trim older tool outputs and condense already-completed older steps' massive echoed reasoning locally
      // with 0 extra network requests so the retry prefills faster on the same model, provider, and effort.
      const isZeroByteTimeout = (f: { kind: string; status?: number; got: number }) =>
        f.got === 0 &&
        (f.status === 524 ||
          f.status === 504 ||
          f.kind === 'stream_stalled' ||
          (f.kind === 'server' && /time[- ]?out|gateway/i.test(err.message)));
      const lastFail = failed[failed.length - 1];
      const prevFail = failed[failed.length - 2];
      const heavyFirstGatewayTimeout =
        timeoutTrimPasses === 0 &&
        lastFail !== undefined &&
        lastFail.got === 0 &&
        (lastFail.status === 524 || lastFail.status === 504) &&
        lastFail.ms >= 25_000 &&
        host.usage.contextTokens >= 15_000;
      const twoZeroByteTimeouts =
        lastFail !== undefined && prevFail !== undefined && isZeroByteTimeout(lastFail) && isZeroByteTimeout(prevFail);
      if (
        (timeoutTrimPasses === 0 && (heavyFirstGatewayTimeout || twoZeroByteTimeouts)) ||
        (timeoutTrimPasses === 1 && failed.length >= 4 && twoZeroByteTimeouts)
      ) {
        const aggressive = timeoutTrimPasses >= 1;
        timeoutTrimPasses++;
        if (await host.trimForGatewayTimeout(aggressive)) {
          host.emit({
            type: 'notice',
            level: 'info',
            text: 'The gateway timed out before the first byte; older context was slimmed locally so the retry prefills faster.',
            key: 'The gateway timed out twice before the first byte; older tool outputs were trimmed so the retry prefills faster.',
          });
        }
      }
      // A connection cut after a long reply (a relay that drops long streams: a request on 2026-11-02 wrote one big
      // script seven times over, 36k tokens, and every try was cut) is not tried the same way again: the model is
      // told once to write in parts.
      const attemptMs = Date.now() - began;
      if (
        !cutNoted &&
        (((err.kind === 'network' || err.kind === 'unknown' || err.kind === 'stream_stalled' || err.kind === 'server') &&
          (got >= 2500 || (got > 0 && attemptMs >= 45_000))) ||
          ((err.status === 524 || err.status === 504) && attemptMs >= 55_000))
      ) {
        cutNoted = true;
        host.push(
          host.harnessMessage(
            `The connection dropped while your last reply was running (${got} characters streamed, ${Math.round(attemptMs / 1000)} s).` +
              (relayPacingNote(host.meta.provider) ||
                ' Emit your next tool call promptly: for existing files, apply focused edit/patch hunks (~80–150 lines per call) instead of rewriting the whole file; for new files, create the first ~120–150 lines and add the rest with edits.'),
          ),
        );
      }
      // A dropped connection is tried again at once and without a notice: a blip is not news. Only a second
      // failure in a row, or a server that says to wait, is shown.
      const quiet = attempt === 0 && (err.kind === 'network' || err.kind === 'stream_stalled') && !err.retryAfterMs;
      const fastGatewayRetry =
        err.retryAfterMs === undefined &&
        (err.kind === 'network' ||
          err.kind === 'stream_stalled' ||
          (err.kind === 'server' &&
            (err.status === 502 || err.status === 503 || err.status === 504 || err.status === 524 || /time[- ]?out|gateway/i.test(err.message))));
      if (fastGatewayRetry || err.kind === 'overloaded') {
        rotateDispatcher(host.deps.catalog.provider(host.model.provider).proxy ?? host.config.proxy ?? false);
      }
      const retryCap = err.kind === 'rate_limit' && err.retryAfterMs !== undefined ? 15 * 60_000 : fastGatewayRetry ? 6_000 : 90_000;
      const budgetClampedStall =
        stalled &&
        got === 0 &&
        rawBudgetLimits !== undefined &&
        (silenceLimits?.stallMs ?? Infinity) < unbudgetedStallMs;
      if (outage && got === 0 && !budgetClampedStall) recordProviderOutageMs(Math.min(120_000, Date.now() - began));
      const remBeforeSleep = host.remainingWallBudgetMs();
      if (Number.isFinite(remBeforeSleep) && remBeforeSleep <= 3_500) {
        if (!signal.aborted && remBeforeSleep > 0) await sleep(Math.min(4_000, remBeforeSleep + 150), signal);
        throw err;
      }
      host.maybeNoteSoftDeadline?.();
      let delay = quiet ? 300 : Math.min(err.retryAfterMs ?? 1500 * 2 ** attempt, retryCap) + Math.random() * 500;
      if (Number.isFinite(remBeforeSleep)) {
        delay = Math.min(delay, Math.max(300, Math.floor(remBeforeSleep * 0.2)));
      }
      // Counted against the tries this request gets: a user waiting on a provider that is down had read "(2/7)" and
      // then a failure after three.
      const tries = present && outage && !err.retryAfterMs ? PRESENT_RETRIES + 1 : most + 1;
      const shown = `${attempt + 1}/${tries}`;
      if (!quiet) {
        host.emit({
          type: 'notice',
          level: 'warn',
          text: `${err.message} — retrying in ${Math.round(delay / 1000)}s (${shown}).`,
          key: RETRY_NOTICES[err.kind] ?? RETRY_NOTICES.server,
          arg: shown,
        });
      }
      host.setStatus('running', 'retrying');
      const endRateSleep = (err.kind === 'rate_limit' || (outage && !budgetClampedStall)) && delay >= 2000 ? beginRateLimitSleep() : undefined;
      try {
        await sleep(delay, signal);
      } finally {
        endRateSleep?.();
      }
    } finally {
      if (host.speculation !== spec) spec.dispose();
    }
  }
}
