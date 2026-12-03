import { RATE_LIMIT_RETRIES, RETRY_NOTICES, SUMMARY_AGAIN, SUMMARY_BY_RULE, summaryStallMs, summaryWordlessMs, summaryDeadlineMs, isStreamWord, watchStreamSilence, PRUNE_AT, PRUNE_GROWTH, DRAFT_AT, DRAFT_WAIT_MS } from './turn-policy';
import { latestVerification, isSummary, replaySummaryTail, ruleBasedSummary, slicedReuseMessages, summaryBody, transcriptMessage, withCarriedImageNotes } from './session-compaction';
import fs from 'node:fs';
import path from 'node:path';
import type { Message, TextPart, ReadEvidence, TurnEndReason } from '../types';
import { EFFORT_ORDER } from '../types';
import { adapterFor } from '../providers';
import { manualThinkingBudget } from '../providers/anthropic';
import { ProviderError } from '../providers/errors';
import type { ProviderCall } from '../providers/types';
import { describeCoverage, fileDigest } from '../tools/filestate';
import { peekWarmFanIn } from '../tools/codeindex';
import { workbench } from '../context/bench';
import { extractTurnHardAnchors, formatCompactionFactLedger, mergeFactAnchors } from './sidecar-facts';
import { evidenceSummary } from './evidence';
import { promptAsset } from '../prompt/system';
import { blobRefs, fullDisplay, release } from '../store/pack';
import { tokens } from '../store/token-log';
import { newId } from '../util/id';
import { Deferred, sleep } from '../util/async';
import { estimateInboundTokens, estimateMessageTokens, estimateTokens } from '../util/tokens';
import { displayPath, normalizeForCompare, resolvePath } from '../util/paths';
import { formatGoal } from '../tools/goal';
import { planPrune, sendable, tailOf, userWords, type PruneItem } from '../context/prune';
import { sessionPruneItems } from './session-prune';
import type { PrefixCacheContext } from '../context/cache-cut';
import { workRecord } from '../context/record';
import { rivalCompaction, rivalCut, rivalFileBlock, rivalFiles, serializeTranscript, splitTurn, type RivalPrompts } from '../context/rival';
import { rotateDispatcher } from '../net/http';
import { debug } from '../util/log';
import { SessionContext } from './session-context';

interface SummaryOptions {
  system?: string;
  maxOutputTokens?: number;
  usable?: (text: string) => boolean;
  maxRetries?: number;
  outageRetriesOnly?: boolean;
  silent?: boolean;
  deadlineState?: { deadlineAt: number };
}

/** Summary requests and light/full compaction share the same budget and active epoch. */
export abstract class SessionSummary extends SessionContext {
  protected abstract setStatus(status: SessionContext['status'], detail?: string): void;
  protected abstract afterTurn(reason: TurnEndReason): Promise<void> | undefined;
  protected abstract providerCall(messages: Message[], signal: AbortSignal, overrides?: Partial<ProviderCall>): ProviderCall;
  protected controller: AbortController | null = null;
  protected compactionController: AbortController | null = null;
  protected turn = '';

  /** Tool rounds since the user last wrote, for the reminder of the goal on long runs. */
  protected roundsSinceUser = 0;

  /** Out-of-band hard facts and constraints collected between turns for compaction (0 live prompt tokens). */
  protected sidecarFacts: string[] = [];

  /** A compaction asked for by hand while a turn ran: done at the turn's next step, or right after it. */
  protected compactAsked: Deferred<boolean> | null = null;
  /**
   * The summary written in the background ahead of the compaction mark: what it covers (messages before `upTo`,
   * from the context that started at `activeStart`) and its text once written (null if it failed). See maybeDraft.
   */
  protected draft: {
    upTo: number;
    activeStart: number;
    startedAt: number;
    controller: AbortController;
    body: string | null | undefined;
    done: Promise<void>;
  } | null = null;

  protected compactedAt = 0;
  /** Evals only: the previous summary of another agent's compaction, which its next one merges into (context/rival.ts). */
  protected rivalSummary = '';
  /** Context size right after the last light compaction, and the main requests made by then. */
  protected prunedAt = 0;
  protected prunedRequests = 0;
  protected running: Promise<void> | null = null;

  /**
   * Light compaction (context/prune.ts): once the context is half full, tool output that a later call
   * superseded or that is large and from earlier steps is cut to stubs, everything else stays word for
   * word. Each round costs the provider's whole prompt cache (one long session lost 260k tokens to two rounds
   * in a row), so it waits for real growth and a real saving, and then has to pay for the cache (prunePays).
   */
  protected prefixCacheContext(defaultSteps: number): PrefixCacheContext {
    const epochSteps = Math.max(1, this.mainRequests - this.prunedRequests);
    const baseline = Math.max(this.estimatePrefix(), this.compactedAt, this.prunedAt);
    const epochGrowth = Math.max(0, this.contextTokens - baseline);
    return {
      cachedShare: this.cachedShare(),
      remainingSteps: defaultSteps,
      contextTokens: this.contextTokens,
      compactAt: this.budget.compactAt,
      avgStepGrowth: Math.max(1500, Math.floor(epochGrowth / epochSteps)),
      tokenScale: this.calibrator.factor,
    };
  }

  protected maybePrune(): boolean {
    // Not under another agent's compaction (evals): those agents cut no outputs short as they go, and with Favilla's
    // cuts their kept 20,000 tokens had held two or three times the rounds theirs do.
    if (this.config.autoCompact === false || this.role !== 'main' || rivalCompaction()) return false;
    const w = this.budget.window;
    if (this.contextTokens < w * PRUNE_AT || this.contextTokens - this.prunedAt < w * PRUNE_GROWTH) return false;
    const cache = this.prefixCacheContext(18);
    const items = sessionPruneItems(this.messages, this.activeStart, cache, w, this.mainRequests - this.prunedRequests);
    if (!items.length) return false;
    this.applyPrune(items);
    return true;
  }

  protected async trimForGatewayTimeout(aggressive = false): Promise<boolean> {
    if (this.config.autoCompact === false || rivalCompaction()) return false;
    const floor = Math.min(14_000, Math.max(10_000, Math.floor(this.budget.compactAt * 0.08)));
    const active = this.active();
    if (this.contextTokens < floor || active.length <= 2) return false;
    if (await this.useDraft()) return true;
    const items = planPrune(this.messages, this.activeStart, aggressive ? 1 : 2);
    const saving = items.reduce((n, it) => n + it.chars - it.stub.length, 0) / 3.5;
    let trimmed = false;
    if (items.length && saving >= 800) {
      this.applyPrune(items);
      trimmed = true;
    }
    let lastAssistantIdx = -1;
    for (let i = active.length - 1; i >= 0; i--) {
      if (active[i]!.role === 'assistant') {
        lastAssistantIdx = i;
        break;
      }
    }
    let reasoningTrimmed = false;
    for (let i = 0; i < active.length; i++) {
      const m = active[i]!;
      if (m.role !== 'assistant') continue;
      const isLatestAssistant = i === lastAssistantIdx;
      const maxLen = isLatestAssistant ? (aggressive ? 7_200 : 24_000) : aggressive ? 4_800 : 9_600;
      const tailLen = isLatestAssistant ? (aggressive ? 4_800 : 8_400) : aggressive ? 2_800 : 5_600;
      for (const p of m.parts) {
        if (p.type !== 'reasoning' || p.details?.length || p.signature || p.text.length <= maxLen + 3_200) continue;
        const head = p.text.slice(0, 1_400).trimEnd();
        const tail = p.text.slice(-tailLen).trimStart();
        p.text = `${head}\n\n…[earlier step reasoning condensed after gateway timeout so retry prefills cleanly]…\n\n${tail}`;
        reasoningTrimmed = true;
      }
    }
    if (reasoningTrimmed) {
      this.dropDraft();
      this.anchorTokens = this.calibrator.adjust(
        this.estimatePrefix() + this.active().reduce((n, m) => n + estimateMessageTokens(sendable(m)), 0),
      );
      this.sinceAnchor = 0;
      this.refreshUsage();
      trimmed = true;
    }
    return trimmed;
  }

  protected applyPrune(items: PruneItem[]): void {
    const stubs = new Map(items.map((i) => [i.callId, i.stub]));
    const count = this.saveToolStubs(stubs, 'replace');
    if (!count) return;
    this.dropDraft();
    this.prunedAt = this.contextTokens;
    this.prunedRequests = this.mainRequests;
    this.refreshUsage();
    this.emit({ type: 'compaction', phase: 'pruned', after: this.contextTokens, count });
  }

  /** Keep the original result and pictures available to recall before replacing what the model carries. */
  protected saveToolStubs(notes: Map<string, string>, how: 'replace' | 'append'): number {
    const saved: { callId: string; stub: string; blob: string }[] = [];
    for (const m of this.active()) {
      for (const p of m.parts) {
        if (p.type !== 'tool_result' || (how === 'replace' && p.pruned)) continue;
        const note = notes.get(p.callId);
        if (note === undefined) continue;
        const stub = how === 'append' ? `${p.content}\n${note}` : note;
        const blob = p.contentBlob ?? this.deps.store.blobs.put(p.content);
        p.contentBlob = blob;
        this.docSources = undefined;
        p.content = stub;
        p.pruned = true;
        for (const img of p.images ?? []) {
          if (img.data && !img.blob) img.blob = this.deps.store.blobs.put(Buffer.from(img.data, 'base64'), false);
          img.data = '';
          img.stripped = true;
        }
        saved.push({ callId: p.callId, stub, blob });
      }
    }
    if (!saved.length) return 0;
    this.deps.store.savePrune(this.meta, saved);
    this.anchorTokens = this.calibrator.adjust(
      this.estimatePrefix() + this.active().reduce((n, m) => n + estimateMessageTokens(sendable(m)), 0),
    );
    this.sinceAnchor = 0;
    return saved.length;
  }

  protected shouldCompact(incomingTokens = 0): boolean {
    const minActive = incomingTokens > 0 ? 2 : 3;
    if (this.active().length < minActive) return false;
    const hardLimit = this.budget.window - this.budget.outputReserve;
    const projected = this.contextTokens + incomingTokens;
    if (this.config.autoCompact === false) return projected > hardLimit;
    if (projected <= this.budget.compactAt) return false;
    // Right after a compaction the context can still sit near the mark on a small window;
    // wait for real growth instead of summarizing the summary every step.
    const grown = projected - this.compactedAt > Math.max(2000, this.budget.compactAt * 0.2);
    return grown || projected > hardLimit;
  }

  /**
   * Compact by hand (or for a model switch). While a turn runs it waits for that turn's next step, where every call
   * has its result: compacting beside a running tool left a call without its result and every later request failed,
   * and a summary written beside a turn left out what that turn added. Idle, it holds the session as a turn does,
   * so a message sent meanwhile waits for it and goes after the summary.
   */
  compact(reason: 'manual' | 'switch' = 'manual'): Promise<boolean> {
    if (this.running) {
      this.compactAsked ??= new Deferred<boolean>();
      return this.compactAsked.promise;
    }
    const run = this.compactNow(reason).finally(() => {
      this.running = null;
    });
    this.running = run
      .then(
        () => undefined,
        () => undefined,
      )
      // A model picked during the compaction waits for it as for a turn, then takes over.
      .then(() => this.afterTurn('done'));
    return run;
  }

  /**
   * Summarize the conversation and continue from the summary alone. The summary request reuses the
   * exact conversation prefix (same system prompt, tools and messages), so it is served from cache.
   */
  protected async compactNow(reason: 'auto' | 'manual' | 'overflow' | 'switch', incomingTokens = 0): Promise<boolean> {
    this.ensureHydrated();
    this.restoreAnchor?.();
    // A summary of this context written in the background is of no use once it is summarized here.
    this.dropDraft();
    const active = this.active();
    if (active.length < 2 || this.controller?.signal.aborted) return false;
    const controller = new AbortController();
    this.compactionController = controller;
    const signal = this.controller ? AbortSignal.any([this.controller.signal, controller.signal]) : controller.signal;
    const before = this.contextTokens;
    const prevStatus = this.status;
    try {
      this.setStatus('compacting');
      this.emit({ type: 'compaction', phase: 'start', before });
      // A session opened before its facts arrived can be compacted before its first turn. The summary needs the same note.
      if (this.facts === undefined && this.factsJob) await this.factsJob;
      signal.throwIfAborted();
      const rival = rivalCompaction();
      if (rival) return await this.compactAsRival(rival.prompts, reason, signal, active, before);
      // The recent work goes after the summary word for word (not after a model switch, whose tools have other names);
      // when pre-compacting ahead of a large incoming user turn, tighten the kept tail so the new turn fits unclipped.
      const calRatio = Math.max(1, this.calibrator.adjust(1_000) / 1_000);
      const uncalAvailable = Math.floor(Math.max(1_600, this.budget.compactAt - this.calibrator.adjust(this.estimatePrefix())) / calRatio);
      const defaultTailBudget = Math.min(
        this.budget.window * (reason === 'overflow' ? 0.08 : 0.15),
        Math.max(600, Math.floor(uncalAvailable * (reason === 'overflow' ? 0.14 : 0.24))),
      );
      const summaryReserve = Math.max(4000, Math.floor(this.budget.window * 0.12));
      const effectiveIncoming = incomingTokens > 0 ? this.boundedInboundTokens(incomingTokens) : 0;
      const tailBudget =
        effectiveIncoming > 0
          ? Math.max(0, Math.min(defaultTailBudget, this.safeInputCeiling() - effectiveIncoming - summaryReserve))
          : defaultTailBudget;
      const tail = reason === 'switch' || tailBudget <= 0 ? [] : tailOf(active, tailBudget);
      const { ask, record, evidence } = this.summaryAsk();
      const instruction: Message = { id: newId('m'), role: 'user', origin: 'harness', parts: [{ type: 'text', text: ask, synthetic: true }], time: Date.now() };
      const allowRuleFallback = reason === 'auto' || reason === 'overflow';
      const deadlineState = { deadlineAt: Date.now() + summaryDeadlineMs() };
      const compactFallbackCap = Math.min(96_000, Math.floor(this.budget.window * 0.42));
      let summary = '';
      try {
        const askTokens = Math.max(this.calibrator.adjust(estimateMessageTokens(instruction)), estimateInboundTokens(ask) + 8);
        const reuseCeiling = this.budget.window - Math.max(4_096, Math.floor(this.budget.window * 0.04));
        const fullReuseCap = Math.min(reuseCeiling, Math.max(180_000, Math.floor(this.budget.window * 0.72)));
        const canReuseFull = reason !== 'overflow' && before + askTokens < fullReuseCap;
        const slicedReuse = !canReuseFull && reason !== 'overflow' ? this.slicedReuseMessages(active, ask, askTokens) : null;
        const reuseMsgs = canReuseFull
          ? [...active, instruction]
          : (slicedReuse ?? (reason !== 'overflow' && before + askTokens < reuseCeiling ? [...active, instruction] : null));
        const usedReuse = !!reuseMsgs;
        let res = reuseMsgs
          ? await this.summaryRequest(reuseMsgs, signal, true, { maxRetries: allowRuleFallback ? 0 : 1, deadlineState })
          : await this.summaryRequest([this.transcriptMessage(active, ask)], signal, false, { maxRetries: allowRuleFallback ? 0 : 1, deadlineState });
        // A reply that is no summary (the model went on with the work, wrote a tool call as text, or said it had summarized
        // "above": about 4 in 100 compactions on one model, each leaving the next context with nothing) is asked
        // again the way that cannot be taken for the work: the conversation as one transcript, with no tools.
        if (usedReuse && !isSummary(res)) {
          this.emit({ type: 'notice', level: 'warn', text: 'Compaction reply omitted <summary>, retrying once with compact transcript.', key: SUMMARY_AGAIN });
          res = await this.summaryRequest([this.transcriptMessage(active, ask, compactFallbackCap)], signal, false, { maxRetries: 0, deadlineState });
        }
        summary = res;
      } catch (primaryErr) {
        signal.throwIfAborted();
        if (primaryErr instanceof ProviderError && (primaryErr.kind === 'auth' || primaryErr.kind === 'quota')) throw primaryErr;
        if (reason !== 'overflow' && Date.now() < deadlineState.deadlineAt) {
          const reasonTag = primaryErr instanceof ProviderError ? primaryErr.kind : 'error';
          this.emit({ type: 'notice', level: 'warn', text: `Compaction summary failed (${reasonTag}), retrying once with compact transcript.`, key: SUMMARY_AGAIN });
          try {
            summary = await this.summaryRequest([this.transcriptMessage(active, ask, compactFallbackCap)], signal, false, {
              maxRetries: allowRuleFallback && !this.present ? 1 : 0,
              outageRetriesOnly: true,
              deadlineState,
            });
          } catch (fallbackErr) {
            signal.throwIfAborted();
            if (fallbackErr instanceof ProviderError && (fallbackErr.kind === 'auth' || fallbackErr.kind === 'quota')) throw fallbackErr;
            if (!allowRuleFallback) throw fallbackErr;
            summary = '';
          }
        } else if (!allowRuleFallback) {
          throw primaryErr;
        }
      }
      signal.throwIfAborted();
      let body = summaryBody(summary);
      if (!body) {
        if (!allowRuleFallback) {
          this.emit({ type: 'compaction', phase: 'failed', error: 'empty summary' });
          return false;
        }
        this.emit({ type: 'notice', level: 'warn', text: 'Summarizer did not finish in time, compacting context by rule so work can continue.', key: SUMMARY_BY_RULE });
        body = ruleBasedSummary(this.messages, active, tail);
      }
      this.installSummary(body, {
        said: userWords(this.messages, this.budget.window, this.deps.store.blobs),
        tail,
        record,
        evidence,
        before,
        resume: prevStatus === 'running' && incomingTokens === 0,
        summarizedUpTo: this.messages.length,
      });
      return true;
    } catch (e) {
      // The user's own stop is no failure to tell them of: the phase ends without a message.
      this.emit({ type: 'compaction', phase: 'failed', ...(signal.aborted ? {} : { error: (e as Error).message }) });
      if (reason === 'overflow') throw e;
      return false;
    } finally {
      this.compactionController = null;
      this.setStatus(prevStatus === 'compacting' ? 'running' : prevStatus);
    }
  }

  /**
   * Evals only (context/rival.ts): compact as another agent does, at Favilla's own mark, so a live run differs from
   * Favilla's by the compaction alone: what is kept word for word, how the summary is asked for, and what goes in.
   */
  protected async compactAsRival(P: RivalPrompts, reason: 'auto' | 'manual' | 'overflow' | 'switch', signal: AbortSignal, active: Message[], before: number): Promise<boolean> {
    const cut = reason === 'switch' ? active.length : rivalCut(active, this.budget.compactAt);
    // What the previous compaction left: its summary message comes first, and the part after it is summarized now.
    const from = active[0]?.origin === 'compaction' ? 1 : 0;
    const files = rivalFiles(this.messages.slice(0, this.activeStart + cut), (p) => displayPath(this.meta.cwd, resolvePath(this.meta.cwd, p)));
    let summary: string;
    if (P.kind === 'transcript') {
      const ask = (msgs: Message[], prompt: string, previous?: string) => `<conversation>\n${serializeTranscript(msgs)}\n</conversation>\n\n${previous ? `<previous-summary>\n${previous}\n</previous-summary>\n\n` : ''}${prompt}`;
      const one = (text: string, maxOutputTokens: number) => this.summaryRequest([{ id: newId('m'), role: 'user', parts: [{ type: 'text', text }], time: Date.now() }], signal, false, { system: P.system, maxOutputTokens });
      const previous = this.rivalSummary || undefined;
      const prompt = previous ? P.update! : P.first!;
      const split = splitTurn(active, from, cut);
      // pi's budgets: 80% of its 16,384 reserved tokens for the summary, half for a turn's start.
      if (split >= 0) {
        const history = active.slice(from, split);
        const historyText = history.length ? await one(ask(history, prompt, previous), 13_107) : 'No prior history.';
        summary = `${historyText}\n\n---\n\n**Turn Context (split turn):**\n\n${await one(ask(active.slice(split, cut), P.turnPrefix!), 8_192)}`;
      } else summary = await one(ask(active.slice(from, cut), prompt, previous), 13_107);
      signal.throwIfAborted();
      this.rivalSummary = summary + rivalFileBlock('transcript', files);
      summary = this.rivalSummary;
    } else {
      const ask: Message = { id: newId('m'), role: 'user', origin: 'harness', parts: [{ type: 'text', text: P.ask!, synthetic: true }], time: Date.now() };
      summary = (await this.summaryRequest([...active, ask], signal, true, { usable: (t) => t.trim().length > 0 })).trim() + rivalFileBlock('handoff', files);
    }
    signal.throwIfAborted();
    if (!summary.trim()) {
      this.emit({ type: 'compaction', phase: 'failed', error: 'empty summary' });
      return false;
    }
    this.installSummary(summary, { said: [], tail: active.slice(cut), record: '', evidence: '', before, resume: false, text: P.wrap.replace('{{summary}}', () => summary) });
    return true;
  }

  protected formatCoverageRecord(omitPaths?: Set<string>, maxLines = 32, listed?: Set<string>): string {
    const all = this.files.coverage().filter((c) => !omitPaths?.has(normalizeForCompare(c.path)));
    if (!all.length) return '';
    const row = (c: typeof all[number]) => {
      const p = displayPath(this.meta.cwd, c.path);
      listed?.add(p);
      return `- ${p}: ${describeCoverage(c.ranges, c.total)}`;
    };
    const isWhole = (c: { total: number; ranges: [number, number][] }) =>
      c.total > 0 && c.ranges.length === 1 && c.ranges[0][0] === 1 && c.ranges[0][1] >= c.total;
    if (all.length <= maxLines) {
      const rows = all.map(row);
      return `Favilla's record of what your reads showed (exact for files unchanged since they were read; edited files are in the work record, and lines marked not read were never shown to you):\n${rows.join('\n')}`;
    }
    const keepSet = new Set<string>();
    const partials = all.filter((c) => !isWhole(c));
    for (const c of partials.slice(-Math.min(22, maxLines - 6))) keepSet.add(c.path);
    for (let i = all.length - 1; i >= 0 && keepSet.size < maxLines; i--) keepSet.add(all[i].path);
    const shown = all.filter((c) => keepSet.has(c.path));
    const omittedWhole = all.filter((c) => !keepSet.has(c.path) && isWhole(c)).length;
    const omittedPartial = all.length - shown.length - omittedWhole;
    const rows = shown.map(row);
    if (omittedWhole > 0 || omittedPartial > 0) {
      const parts = [
        omittedWhole > 0 ? `${omittedWhole} earlier unchanged files read in full` : '',
        omittedPartial > 0 ? `${omittedPartial} earlier partial reads` : '',
      ].filter(Boolean);
      rows.unshift(`- (${parts.join(' and ')} omitted for brevity; listed in work record or searchable via ${this.toolName('recall')})`);
    }
    return `Favilla's record of what your reads showed (exact for files unchanged since they were read; edited files are in the work record, and lines marked not read were never shown to you):\n${rows.join('\n')}`;
  }

  /**
   * What the summary request is told: the summary prompt, Favilla's record of the reads and the evidence so far. Not
   * which rounds stay word for word: a summary of only the part before them (pi's way) put the next step right 72.6%
   * of the time against 78.6% for one of everything (docs/research.md, 2026-11-05), and saying which rounds stay asks
   * for the same.
   */
  protected summaryAsk(): { ask: string; record: string; evidence: string } {
    // Favilla's own record of which lines each read showed for files unchanged since (recordWrite clears edited files):
    // the summary must not claim more, and the next context gets it as fact.
    const record = this.formatCoverageRecord();
    const evidence = evidenceSummary(this.messages, this.meta.cwd);
    const images = this.sessionImagesManifest();
    const hasPriorSummary = this.active()[0]?.origin === 'compaction';
    if (!this.sidecarFacts.length) {
      for (const m of this.messages) {
        if (m.role !== 'user' || (m.origin && m.origin !== 'user')) continue;
        const txt = m.parts.filter((p): p is TextPart => p.type === 'text' && !p.synthetic).map((p) => p.text).join('\n');
        const anchors = extractTurnHardAnchors(txt);
        if (anchors.length) this.sidecarFacts = mergeFactAnchors(this.sidecarFacts, anchors);
      }
    }
    const carryForward = hasPriorSummary
      ? '\n\nAn earlier <summary> appears at the start of this context. Carry forward into the new <summary> every still-active user constraint, resolved decision, veto (DO NOT), exact number, identifier, setting, revision chain (old -> new), active/user [img-NN] note, and finding from removed code or one-time command output; update superseded items and fold already-closed historical phases into 1-line outcomes so repeated compactions stay bounded.'
      : '';
    const factLedger = formatCompactionFactLedger(this.sidecarFacts);
    const ask = `${promptAsset('compact')}${carryForward}${factLedger ? `\n\n${factLedger}` : ''}${images ? `\n\n${images}` : ''}${record ? `\n\n${record}\nState in the summary which parts you have not read; do not describe them, or names in them, as known.` : ''}${evidence ? `\n\n${evidence}` : ''}`;
    return { ask, record, evidence };
  }

  /**
   * Continue from a summary: it goes in as one message, then `tail` word for word (copies, so the history stays
   * append-only), and what the model no longer sees leaves memory.
   */
  protected installSummary(body: string, o: { said: string[]; tail: Message[]; record: string; evidence: string; before: number; resume: boolean; summarizedUpTo?: number; text?: string }): void {
    // Reads in the kept rounds, whole there: the files they showed, unchanged since, stay read after the summary. Every
    // file's read state had been dropped and the model told to read the recent ones again, though their text could
    // sit in the rounds right below (2026-11-06).
    // Favilla's own compaction only: under another agent's (evals) the read state goes as it always did.
    const own = o.text === undefined;
    if (own) {
      this.interfacesNoted = false;
      this.visualArtNoted = false;
      this.documentsNoted = false;
      this.writingDocsNoted = false;
      this.engineeringNoted = false;
    }
    const shownInTail = own ? o.tail.flatMap((m) => m.parts.flatMap((p) => (p.type === 'tool_result' && !p.pruned && p.evidence?.reads ? p.evidence.reads.map((r) => ({ r, callId: p.callId })) : []))) : [];
    const stillShown = new Set(shownInTail.filter(({ r }) => fileDigest(r.path) === r.digest).map(({ r }) => normalizeForCompare(r.path)));
    // Files the kept rounds wrote, unchanged since: as editable after the summary as before it. A read followed by an
    // edit there had left the file listed for reading again, the read no longer matching it.
    const writtenInTail = own
      ? [
          ...new Set(
            o.tail.flatMap((m) =>
              m.parts.flatMap((p) => {
                if (p.type !== 'tool_result' || p.pruned) return [];
                const evWrites = p.evidence?.writes ?? [];
                const diffWrites = p.display?.kind === 'diff' && p.name !== 'checkpoint' ? p.display.files.map((f) => resolvePath(this.meta.cwd, f.path)) : [];
                return [...evWrites, ...diffWrites];
              }),
            ),
          ),
        ].filter((f) => this.files.checkEditable(f) === null)
      : [];
    for (const f of writtenInTail) stillShown.add(normalizeForCompare(f));
    const fresh = this.files.recent(10).filter((f) => !stillShown.has(normalizeForCompare(f)) && fs.existsSync(f));
    // Up to three compact files come back whole as they are now (context/bench.ts), ranking edited & high-fan-in contracts above leaf tests.
    const calRatio = Math.max(1, this.calibrator.adjust(1_000) / 1_000);
    const uncalAvailable = Math.floor(Math.max(1_600, this.budget.compactAt - this.calibrator.adjust(this.estimatePrefix())) / calRatio);
    const benchChars = Math.min(
      24_000,
      this.budget.window <= 48_000 ? Math.floor(this.budget.window * 0.16) : Math.floor(this.budget.window * 0.24),
      Math.max(1_600, Math.floor(uncalAvailable * (this.budget.window <= 48_000 ? 0.14 : 0.18)) * 4),
    );
    const bench = own
      ? workbench([...fresh].reverse(), benchChars, 3, {
          written: this.files.written(),
          importerCount: (abs) => {
            const rel = path.relative(this.meta.cwd, abs).split(path.sep).join('/');
            return rel.startsWith('..') ? 0 : peekWarmFanIn(this.meta.cwd, rel);
          },
        })
      : [];
    const onBench = new Set(bench.map((b) => normalizeForCompare(b.path)));
    const recent = fresh.filter((f) => !onBench.has(normalizeForCompare(f))).map((f) => displayPath(this.meta.cwd, f));
    // Omit files already included whole in `bench` below so partial pre-compaction coverage never contradicts `bench`.
    const omitRead = new Set(bench.map(b => displayPath(this.meta.cwd, b.path)));
    const effectiveRecord = own && o.record ? this.formatCoverageRecord(onBench, 32, omitRead) : o.record;
    // What the whole session did up to the kept rounds, from its calls: exact where the summary can forget (record.ts).
    const upTo = o.tail.length ? this.messages.indexOf(o.tail[0]) : this.messages.length;
    const work = workRecord(this.messages.slice(0, upTo < 0 ? this.messages.length : upTo), {
      display: r => fullDisplay(r, this.deps.store.blobs),
      omitRead,
      clean: (p) => displayPath(this.meta.cwd, resolvePath(this.meta.cwd, p)),
      exists: (p) => fs.existsSync(resolvePath(this.meta.cwd, p)),
      // Outputs an earlier compaction or pruning took from memory are read back from where they are kept.
      text: (r) => (r.contentBlob && (r.pruned || !r.content) ? (this.deps.store.blobs.text(r.contentBlob) ?? r.content) : r.content),
      window: this.budget.window,
    });
    const plan = this.todos.length ? `\n\nCurrent plan:\n${this.todos.map((t) => `- [${t.status === 'completed' ? 'x' : t.status === 'in_progress' ? '~' : ' '}] ${t.content}`).join('\n')}` : '';
    const prevActive = this.active()[0];
    if (own && prevActive?.origin === 'compaction') {
      const prevTxt = prevActive.parts.find((p): p is TextPart => p.type === 'text')?.text ?? '';
      const prevSum = /<summary>\n?([\s\S]*?)\n?<\/summary>/.exec(prevTxt)?.[1];
      if (prevSum) this.recordImageDigestsFromSummary(prevSum, o.summarizedUpTo ?? this.messages.length);
    }
    const effectiveBody = own ? withCarriedImageNotes(body, prevActive) : body;
    if (own) this.recordImageDigestsFromSummary(effectiveBody, o.summarizedUpTo ?? this.messages.length);
    const imagesDirectory = own ? this.sessionImagesDirectory() : '';
    // Another agent's compaction (evals only) goes in as that agent writes it, with nothing of Favilla's beside it.
    const text = o.text ?? [
      'This session continues an earlier conversation that filled the context window. The summary below is everything you have from it.',
      `<summary>\n${effectiveBody}\n</summary>`,
      // The user's own words survive every compaction verbatim, carried from one summary to the next.
      o.said.length ? `Everything the user has said so far, verbatim (oldest first; newer messages and <summary> supersede earlier ones where revised):\n${o.said.map((t) => `<message>\n${t}\n</message>`).join('\n')}` : '',
      imagesDirectory,
      // A summary written in the background covers the work up to where it was begun, and the rounds after it may have
      // taken its next step already.
      o.tail.length ? 'The messages after this one are your most recent work, kept word for word. They are newer than the summary: where they differ from it (a next step already taken, a failure since fixed), they are right.' : '',
      effectiveRecord ? `${effectiveRecord}\nWhat the summary says about those lines is what you learned from them; read again only when you need their exact text. Where the summary and this record disagree, the record is right: read the lines marked not read before relying on them.` : '',
      work,
      latestVerification(this.messages),
      // Named so the model knows its picture of them is the summary's, with no order to read them: Favilla's edit works
      // from the exact text it replaces, and reading each first was most of the reads after a compaction (2026-11-06).
      bench.length ? `The files the work was on, as they are now, whole and numbered as a read shows them:\n\n${bench.map((b) => `${displayPath(this.meta.cwd, b.path)}\n${b.text}`).join('\n\n')}` : '',
      recent.length ? `Files touched recently whose text is not in the kept messages: ${recent.join(', ')}` : '',
      // Said here, where it matters, rather than in every request's system prompt.
      `An edit works from the exact text it replaces and shows the nearest lines when that text does not match, so an edit can go first; read a file again when you need its exact text. For an exact detail from earlier (an error, a path, the user's words, a tool's full output), use ${this.toolName('recall')} instead of guessing.`,
      o.evidence,
      this.meta.goal ? formatGoal(this.meta.goal) : '',
      plan.trim(),
      o.resume ? 'Continue the work from where it stopped, without asking the user to repeat anything.' : '',
    ]
      .filter(Boolean)
      .join('\n\n');
    // Raw image pixels are never re-attached onto summaryMsg: every summarized image is documented in <summary> and
    // reopened on demand from BlobStore via its virtual `.favilla/images/img-NN.*` path.
    // The folder's facts open the summary as they opened the session, under another agent's compaction too: the system
    // prompt that carried them before does not.
    const folder = this.givenFacts() ?? this.facts;
    const summaryMsg: Message = {
      id: newId('m'),
      role: 'user',
      origin: 'compaction',
      parts: [{ type: 'text', text: `${folder ? `${folder}\n\n` : ''}${text}`, synthetic: true }],
      time: Date.now(),
      turn: this.turn || undefined,
      carried: o.said,
    };
    const summarizedCut = o.summarizedUpTo ?? this.messages.length;
    const copies = replaySummaryTail(this.messages, o.tail, summarizedCut, own, this.deps.store.blobs, id => {
      const snap = this.lookupSessionImage(id, false);
      return snap ? `${id} via ${this.readImageCallHint(snap.virtualPath)}` : id;
    });
    // What the compaction did, in numbers a front end shows on its line: the size it left is estimated like the anchor below.
    const keptTokens = copies.reduce((n, c) => n + estimateMessageTokens(sendable(c)), 0);
    const benchReads: ReadEvidence[] = bench.flatMap((b) => {
      const digest = fileDigest(b.path);
      return digest ? [{ path: b.path, digest, total: b.lines, ranges: [[1, b.lines]] as [number, number][] }] : [];
    });
    summaryMsg.compacted = {
      before: o.before,
      after: 0,
      rounds: o.tail.filter((m) => m.role === 'assistant').length,
      ...(o.tail[0] ? { from: o.tail[0].id } : {}),
      ...(benchReads.length ? { bench: benchReads } : {}),
    };
    if (this.deferredSystem !== undefined) {
      this.system = this.deferredSystem;
      this.deferredSystem = undefined;
      this.deps.store.saveSystem(this.meta, this.system);
    }
    summaryMsg.compacted.after = Math.round(this.estimatePrefix() + estimateMessageTokens(summaryMsg) + keptTokens);
    this.messages.push(summaryMsg);
    this.deps.store.saveMessage(this.meta, summaryMsg);
    this.activeStart = this.messages.length - 1;
    this.deps.store.saveCompaction(this.meta, this.activeStart);
    for (const c of copies) {
      this.messages.push(c);
      this.deps.store.saveMessage(this.meta, c);
    }
    // What the model no longer sees leaves memory: long outputs and images stay on disk, the UI shows previews.
    const old = this.messages.slice(0, this.activeStart);
    this.docSources = undefined;
    for (const m of old) release(m, this.deps.store.blobs);
    this.deps.store.saveReleased(this.meta, old.flatMap(blobRefs));
    this.emit({ type: 'message.added', message: summaryMsg });
    // Every file's text went with the summary (the 50 latest had been forgotten, older ones left as read), save what the
    // kept rounds show.
    this.files.forgetAll();
    for (const { r, callId } of shownInTail) this.files.keepShown(r, callId);
    for (const f of writtenInTail) this.files.recordWrite(f);
    for (const b of bench) {
      this.files.recordRead(b.path);
      this.files.recordShown(b.path, summaryMsg.id, 1, b.lines, b.lines);
    }
    this.callHistory = [];
    this.anchorTokens = this.calibrator.adjust(
      this.estimatePrefix() + estimateMessageTokens(summaryMsg) + copies.reduce((n, c) => n + estimateMessageTokens(sendable(c)), 0),
    );
    this.sinceAnchor = 0;
    this.compactedAt = this.contextTokens;
    this.prunedAt = 0;
    this.prunedRequests = this.mainRequests;
    this.refreshUsage();
    this.emit({ type: 'compaction', phase: 'end', before: o.before, after: this.contextTokens });
  }

  /**
   * Past three quarters of the way to the compaction mark, the summary is written in the background from the
   * conversation as it stands; the agent works on meanwhile. At the mark it is ready: it covers everything up to
   * where it was taken, and what came after goes in word for word, so nothing is lost and nobody waits for the
   * summary (mid-turn compactions took minutes while the agent stood still).
   */
  protected maybeDraft(): void {
    if (this.draft || this.role !== 'main' || this.config.autoCompact === false || rivalCompaction()) return;
    // A server that answers one request at a time (most local ones) would queue the summary, up to 16k tokens, ahead
    // of the agent's next step. A local proxy to a cloud service says it takes more (slots in its settings).
    if (this.deps.catalog.provider(this.model.provider).serial) return;
    // Before the mark only: at or past it there is no time to write one ahead, and compaction runs as usual.
    // On step 0 of a new user turn (`roundsSinceUser === 0`), let the main call prefill the new user message into
    // the provider's KV cache first instead of racing a cold background summary prefill alongside it.
    if (this.roundsSinceUser === 0 || this.contextTokens < this.budget.compactAt * DRAFT_AT || this.contextTokens >= this.budget.compactAt) return;
    // Right after a compaction the context may still sit near the mark on a small window: wait for real growth.
    if (this.compactedAt && this.contextTokens - this.compactedAt < Math.max(2000, this.budget.compactAt * 0.2)) return;
    const active = this.active();
    if (active.length < 4) return;
    const { ask } = this.summaryAsk();
    const instruction: Message = { id: newId('m'), role: 'user', origin: 'harness', parts: [{ type: 'text', text: ask, synthetic: true }], time: Date.now() };
    const askTokens = Math.max(this.calibrator.adjust(estimateMessageTokens(instruction)), estimateInboundTokens(ask) + 8);
    const reuseCeiling = this.budget.window - Math.max(4_096, Math.floor(this.budget.window * 0.04));
    const fullReuseCap = Math.min(reuseCeiling, Math.max(180_000, Math.floor(this.budget.window * 0.72)));
    const draftMsgs = this.contextTokens + askTokens < fullReuseCap ? [...active, instruction] : (this.slicedReuseMessages(active, ask, askTokens) ?? [...active, instruction]);
    const controller = new AbortController();
    const draft: NonNullable<SessionSummary['draft']> = { upTo: this.messages.length, activeStart: this.activeStart, startedAt: Date.now(), controller, body: undefined, done: Promise.resolve() };
    draft.done = this.summaryRequest(draftMsgs, controller.signal, true, { maxRetries: 0, silent: true }).then(
      (text) => {
        // No summary in the reply: no draft, and the compaction at the mark writes one the usual way.
        draft.body = isSummary(text) ? summaryBody(text) : null;
      },
      (e) => {
        draft.body = null;
        debug('compaction', 'background summary failed', String(e));
      },
    );
    this.draft = draft;
    debug('compaction', 'background summary started', { tokens: this.contextTokens, mark: this.budget.compactAt });
  }

  protected dropDraft(): void {
    this.draft?.controller.abort();
    this.draft = null;
  }

  /**
   * At the compaction mark: the background summary, used. True when the context was compacted with it, or when it
   * is still being written and there is room to go on working until it is; false when there is none to use (or
   * what came after it no longer fits), so the caller compacts the usual way.
   */
  protected async useDraft(incomingTokens = 0): Promise<boolean> {
    const d = this.draft;
    if (!d) return false;
    if (d.activeStart !== this.activeStart) {
      this.dropDraft();
      return false;
    }
    // Room to keep working while it is written: the window less what a step's reply needs (the mark itself sits
    // a whole maximum reply below the window, which steps never use).
    const effectiveIncoming = incomingTokens > 0 ? this.boundedInboundTokens(incomingTokens) : 0;
    const room = this.budget.window - Math.min(this.budget.outputReserve, 16_000) - this.budget.window * 0.03;
    if (d.body === undefined && this.contextTokens + effectiveIncoming < room) return true;
    const tail = this.messages.slice(d.upTo);
    const tailTokens = this.calibrator.adjust(tail.reduce((n, m) => n + estimateMessageTokens(sendable(m)), 0));
    const tailCap = this.budget.window * 0.22;
    const maxTailTokens =
      effectiveIncoming > 0
        ? Math.max(0, Math.min(tailCap, this.safeInputCeiling() - effectiveIncoming - Math.max(4000, Math.floor(this.budget.window * 0.12))))
        : tailCap;
    // The work since the snapshot must start with a reply and fit comfortably; never wait on a draft that cannot fit.
    if (!tail.length || tail[0].role !== 'assistant' || tailTokens > maxTailTokens) {
      this.dropDraft();
      return false;
    }
    const prevStatus = this.status;
    const before = this.contextTokens;
    try {
      if (d.body === undefined) {
        const budgetMs = DRAFT_WAIT_MS();
        const waitMs = Math.max(Math.min(5_000, budgetMs), budgetMs - (Date.now() - d.startedAt));
        this.setStatus('compacting');
        let timer: NodeJS.Timeout | undefined;
        const timedOut = await Promise.race([
          d.done.then(() => false),
          new Promise<boolean>((r) => (timer = setTimeout(() => r(true), waitMs))),
        ]);
        clearTimeout(timer);
        if (timedOut && d.body === undefined) {
          debug('compaction', 'background summary timed out; compacting fresh', { waitMs, before });
          this.dropDraft();
          return false;
        }
        if (d.controller.signal.aborted || this.controller?.signal.aborted) return false;
      }
      this.draft = null;
      if (!d.body || this.controller?.signal.aborted) return false;
      // The user's words as they stand now: what they said while the draft was written is not in the draft.
      // Favilla's record of the reads and the evidence as they stand now: the draft's were taken when it began, and a file
      // changed in the rounds since was still in its record as read and unchanged.
      const said = userWords(this.messages, this.budget.window, this.deps.store.blobs);
      const now = this.summaryAsk();
      const estPostInstall =
        this.calibrator.adjust(
          this.estimatePrefix() +
            estimateTokens(d.body) +
            estimateTokens(said.join('\n')) +
            estimateTokens(now.record) +
            estimateTokens(now.evidence),
        ) + tailTokens;
      if (estPostInstall > this.budget.compactAt * 0.72 && before - estPostInstall < this.budget.compactAt * 0.25) {
        debug('compaction', 'background summary leaves too little headroom; compacting fresh', { before, estPostInstall, mark: this.budget.compactAt });
        return false;
      }
      this.emit({ type: 'compaction', phase: 'start', before });
      this.installSummary(d.body, {
        said,
        tail,
        record: now.record,
        evidence: now.evidence,
        before,
        resume: prevStatus === 'running' && incomingTokens === 0,
        summarizedUpTo: d.upTo,
      });
      debug('compaction', 'background summary used', { before, after: this.contextTokens, kept: tail.length });
      return true;
    } finally {
      if (this.status === 'compacting' && prevStatus !== 'compacting') this.setStatus(prevStatus);
    }
  }

  protected async summaryRequest(
    messages: Message[],
    signal: AbortSignal,
    reuse: boolean,
    o: SummaryOptions = {},
  ): Promise<string> {
    // Where tool_choice: 'none' misses the provider's prompt cache, ask first with the main loop's own prefix; any
    // reply that carries tool calls or no summary is discarded without running anything and falls back once to 'none'.
    if (reuse && this.model.quirks.toolChoiceBreaksCache) {
      const first = await this.sendSummary(messages, signal, true, undefined, o);
      if ((o.usable ?? isSummary)(first)) return first;
      debug('compaction', 'summary fallback to tool_choice: none', { model: this.model.id, chars: first.length });
    }
    return this.sendSummary(messages, signal, reuse, 'none', o);
  }

  protected async sendSummary(
    messages: Message[],
    signal: AbortSignal,
    reuse: boolean,
    toolChoice: 'auto' | 'none' | undefined,
    o: SummaryOptions,
  ): Promise<string> {
    // The pictures the main requests carry, no more: the same prefix, and no body the provider refuses for its size.
    const outPics = this.fitOutboundPictures(messages);
    const fitted = Array.isArray(outPics) ? outPics : await outPics;
    let turnStart = 0;
    for (let i = fitted.length - 1; i >= 0; i--) {
      if (fitted[i].role === 'user' && (fitted[i].origin === 'user' || fitted[i].origin === 'compaction')) {
        turnStart = i;
        break;
      }
    }
    const activeRaw = this.estimatePrefix() + this.active().reduce((n, m) => n + estimateMessageTokens(sendable(m)), 0);
    const effectiveScale = activeRaw > 0 ? Math.max(this.calibrator.factor, this.contextTokens / activeRaw) : this.calibrator.factor;
    const rawFitted = (reuse ? this.estimatePrefix() : 512) + fitted.reduce((n, m) => n + estimateMessageTokens(sendable(m)), 0);
    const lastFittedMsg = fitted[fitted.length - 1];
    const lastDenseTokens = lastFittedMsg
      ? lastFittedMsg.parts.reduce((n, p) => n + (p.type === 'text' ? estimateInboundTokens(p.text) : 0), 8)
      : 0;
    const lastFittedTokens = lastFittedMsg
      ? Math.max(Math.ceil(estimateMessageTokens(lastFittedMsg) * effectiveScale), lastDenseTokens)
      : 0;
    const estSummaryInput = reuse
      ? fitted.length > this.active().length
        ? Math.max(this.contextTokens + lastFittedTokens, Math.ceil(rawFitted * effectiveScale))
        : Math.ceil((rawFitted - (lastFittedMsg ? estimateMessageTokens(sendable(lastFittedMsg)) : 0)) * effectiveScale) + lastFittedTokens
      : Math.max(this.calibrator.adjust(rawFitted), lastDenseTokens + 512);
    const summarySafety = Math.max(512, Math.floor(this.budget.window * 0.01));
    const availSummaryOut = Math.max(2_048, this.budget.window - estSummaryInput - summarySafety);
    const capMedium =
      !reuse &&
      this.model.efforts.includes('medium') &&
      EFFORT_ORDER.indexOf(this.meta.effort) > EFFORT_ORDER.indexOf('medium');
    // A cached manual-thinking prefix includes its thinking budget. Leave room for that budget
    // when choosing our own summary size, still subject to explicit limits and available context.
    const cachedThinking = reuse && this.model.quirks.anthropicThinking === 'budget' ? manualThinkingBudget(this.meta.effort) : 0;
    const summaryOut = o.maxOutputTokens ?? Math.max(Math.min(this.budget.outputReserve, 16_000), cachedThinking ? cachedThinking + 8192 : 0);
    const call = this.providerCall(fitted, signal, {
      maxOutputTokens: Math.min(summaryOut, availSummaryOut),
      turnStart,
      ...(toolChoice ? { toolChoice } : {}),
      ...(capMedium ? { effort: 'medium' } : {}),
      ...(reuse ? {} : { system: o.system ?? 'You write precise hand-off summaries of coding sessions.', tools: [], hostedSearch: false }),
    });
    const deep = EFFORT_ORDER.indexOf(call.effort) >= EFFORT_ORDER.indexOf('high');
    const maxNonRateRetries = o.maxRetries ?? 1;
    let nonRateRetries = 0;
    let rateRetries = 0;
    for (;;) {
      signal.throwIfAborted();
      const remaining = o.deadlineState ? o.deadlineState.deadlineAt - Date.now() : Infinity;
      if (remaining <= 0) throw new ProviderError('stream_stalled', 'Compaction summary deadline reached.');
      const baseStall = summaryStallMs();
      const baseWordless = summaryWordlessMs();
      const stallMs = Number.isFinite(remaining) ? Math.max(20, Math.min(baseStall, remaining)) : baseStall;
      const wordlessMs = Number.isFinite(remaining) ? Math.max(20, Math.min(baseWordless, remaining)) : baseWordless;
      const local = new AbortController();
      const linked = AbortSignal.any([signal, local.signal]);
      const silence = watchStreamSilence(deep, () => local.abort(), { stallMs, wordlessMs });
      let delay: number;
      try {
        silence.arm();
        const res = await adapterFor(call.provider.api).stream({ ...call, signal: linked }, (e) => silence.touch(isStreamWord(e)));
        linked.throwIfAborted();
        if (res.stop === 'aborted') throw new ProviderError('aborted', 'Aborted');
        this.recordUsage(res.usage, 0);
        if (res.stop === 'tool_use' || res.parts.some((p) => p.type === 'tool_call')) return '';
        const text = res.parts.filter((p) => p.type === 'text').map((p) => (p as TextPart).text).join('');
        // A summary the limit cut still beats none, but the next context has to know where it stops.
        return res.stop === 'max_tokens' ? `${text.replace(/<\/summary>\s*$/, '')}\n\n[The summary stops here: the output limit cut it. recall finds the details.]` : text;
      } catch (e) {
        signal.throwIfAborted();
        // A local cancellation from the watch is a failed attempt even if the adapter returned a partial reply.
        const err = local.signal.aborted ? new ProviderError('stream_stalled', 'The summary response stalled; retrying.') : e;
        if (o.silent || !(err instanceof ProviderError) || !err.retryable) throw err;
        if (err.kind === 'rate_limit') {
          rateRetries++;
          if (rateRetries > RATE_LIMIT_RETRIES) throw err;
          delay = Math.min(err.retryAfterMs ?? 2000 * 2 ** (rateRetries - 1), 15 * 60_000);
          if (o.deadlineState) o.deadlineState.deadlineAt += delay + summaryWordlessMs();
          this.emit({
            type: 'notice',
            level: 'warn',
            text: `Compaction rate-limited, waiting ${Math.max(1, Math.ceil(delay / 1000))}s before retry (${rateRetries}/${RATE_LIMIT_RETRIES}).`,
            key: RETRY_NOTICES.rate_limit,
            arg: `${rateRetries}/${RATE_LIMIT_RETRIES}`,
          });
        } else {
          nonRateRetries++;
          if (err.kind === 'network' || err.kind === 'stream_stalled' || err.kind === 'server' || err.kind === 'overloaded') {
            rotateDispatcher(call.provider.proxy);
          }
          const transientOutage = !this.present && (err.kind === 'server' || err.kind === 'overloaded' || err.kind === 'network');
          if (o.outageRetriesOnly && !transientOutage) throw err;
          // Only the final transcript has a hard one-retry outage budget before the rule-based fallback.
          const allowedRetries = transientOutage && !o.outageRetriesOnly && maxNonRateRetries > 0
            ? Math.max(maxNonRateRetries, 4) : maxNonRateRetries;
          if (nonRateRetries > allowedRetries) throw err;
          delay = Math.min(err.retryAfterMs ?? 2000 * 2 ** (nonRateRetries - 1), 30_000);
          if (transientOutage && o.deadlineState) o.deadlineState.deadlineAt += delay + summaryStallMs();
          if (o.deadlineState && Date.now() + delay >= o.deadlineState.deadlineAt) throw err;
          this.emit({
            type: 'notice',
            level: 'warn',
            text: `Compaction summary attempt failed (${err.kind}), retrying in ${Math.max(1, Math.ceil(delay / 1000))}s.`,
            key: RETRY_NOTICES[err.kind] ?? RETRY_NOTICES.server,
            arg: `${nonRateRetries}/${allowedRetries}`,
          });
        }
      } finally {
        silence.close();
      }
      await sleep(delay, signal);
    }
  }

  protected transcriptContext() {
    return { history: this.messages, blobs: this.deps.store.blobs, window: this.budget.window };
  }

  protected slicedReuseMessages(active: Message[], ask: string, askTokens: number) {
    return slicedReuseMessages(this.transcriptContext(), this.calibrator, () => this.estimatePrefix(), this.contextTokens, active, ask, askTokens);
  }

  protected transcriptMessage(messages: Message[], ask: string, maxTokensOverride?: number) {
    return transcriptMessage(this.transcriptContext(), messages, ask, maxTokensOverride);
  }
}
