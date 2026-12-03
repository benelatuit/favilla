import { KEEP_ROUNDS } from './turn-policy';
import { filterPruneByPrefixCut, hasRepetitiveTemplate, planPrune, prunePays, type PruneItem } from '../context/prune';
import { cliffRescuePays, selectCliffRescueCut, type PrefixCacheContext } from '../context/cache-cut';
import type { ModelInfo } from '../catalog/catalog';
import type { Message, ToolResultPart } from '../types';
import type { BlobStore } from '../store/blobs';

export function inferCachedShare(model: Pick<ModelInfo, 'id' | 'family' | 'pricing'>, usage: { cacheRead: number }): number {
  if (usage.cacheRead <= 0) return 1;
  const p = model.pricing;
  if (p?.cacheRead != null && p.input > 0) return p.cacheRead / p.input;
  return model.family === 'deepseek' || /deepseek/i.test(model.id) ? 0.02 : 0.1;
}

const read = /^(?:read|Read|read_file)$/;
const search = /^(?:search|grep|Grep|glob|Glob)$/;
const mutates = /^(?:write(?:_file)?|edit(?:_file)?|patch|apply_patch|shell|bash|shell_command)$/i;
const passing = /^\s*(?:✓|✔|(?:PASS|ok)\s+\S+|\S+.*\bPASSED\b|\.\.\.\s*ok\b|test\s+\S+\s+\.\.\.\s+ok)/;
const progressNoise =
  /^\s*(?:Downloading\b|Installing\b|Compiling\b|Building\b|Resolving\b|Fetching\b|Unpacking\b|Progress:\s|Packages:\s+[+-]?\d+|\[\d+\/\d+\]\s|(?:#|=|-){8,}\s*\d+%)/i;

/** Shape only the new part. Its blob is the raw output for recall; no cached message changes. */
export function shapeIncomingResult(part: ToolResultPart, history: Message[], from: number, blobs?: Pick<BlobStore, 'put'>): void {
  if (part.isError || part.pruned || part.images?.length || part.content.length < 900) return;
  const raw = part.content;
  const isCheck = /^check$/i.test(part.name);
  const family = read.test(part.name) ? read : search.test(part.name) ? search : isCheck ? /^check$/i : null;
  if (family) {
    const curRead = family === read && part.evidence?.reads?.length === 1 && part.evidence.reads[0].ranges.length >= 1
      ? part.evidence.reads[0]
      : null;
    const normPath = (p: string) => p.toLowerCase().replace(/\\/g, '/');
    const curNorm = curRead ? normPath(curRead.path) : '';
    for (let i = history.length - 1; i >= from; i--) {
      let stoppedOnMutate = false;
      for (let j = history[i].parts.length - 1; j >= 0; j--) {
        const prev = history[i].parts[j];
        if (prev.type !== 'tool_result') continue;
        if ((family === search || isCheck) && (mutates.test(prev.name) || !!prev.evidence?.writes?.length)) {
          stoppedOnMutate = true;
          break;
        }
        if (curRead && prev.evidence?.writes?.some((w) => normPath(w) === curNorm)) {
          stoppedOnMutate = true;
          break;
        }
        if (prev.isError || prev.pruned || prev.images?.length || !family.test(prev.name)) continue;
        if (prev.content === raw) {
          if (blobs) part.contentBlob = blobs.put(raw);
          const source = `(${raw.split('\n').length} lines, call_id=${prev.callId})`;
          part.content = isCheck
            ? `[Unchanged check output ${source}; exact results above are still current.]`
            : family === search
              ? `[Unchanged search output ${source}; exact results above are still current.]`
              : `[Unchanged since earlier read in active context ${source}; exact numbered text above is current.]`;
          part.pruned = true;
          return;
        }
        if (curRead && curRead.digest && prev.evidence?.reads?.length) {
          const sup = prev.evidence.reads.find(
            (pr) =>
              normPath(pr.path) === curNorm &&
              pr.digest === curRead.digest &&
              curRead.ranges.every(([cs, ce]) => pr.ranges.some(([ps, pe]) => ps <= cs && pe >= ce)),
          );
          if (sup) {
            if (blobs) part.contentBlob = blobs.put(raw);
            if (curRead.ranges.length === 1) {
              const [curStart, curEnd] = curRead.ranges[0];
              const cov = sup.ranges.find(([ps, pe]) => ps <= curStart && pe >= curEnd)!;
              part.content = `[Lines ${curStart}-${curEnd} already shown unchanged in recent read (${cov[0]}-${cov[1]}, call_id=${prev.callId}); exact numbered text above is current.]`;
            } else {
              const spanLabel = curRead.ranges.map(([cs, ce]) => `${cs}-${ce}`).join(', ');
              part.content = `[Lines ${spanLabel} already shown unchanged in recent read (call_id=${prev.callId}); exact numbered text above is current.]`;
            }
            part.pruned = true;
            return;
          }
        }
      }
      if (stoppedOnMutate) break;
    }
    if (family === search && blobs && raw.length >= 4_400) {
      const lines = raw.split('\n');
      if (lines.length >= 95) {
        const omitted = lines.length - 75;
        part.contentBlob = blobs.put(raw);
        part.content = [
          ...lines.slice(0, 55),
          `[… ${omitted} middle search lines folded (${raw.length} chars total); narrow path/glob or recall with call_id=${part.callId} for all matches …]`,
          ...lines.slice(-20),
        ].join('\n');
        part.pruned = true;
      }
    }
    if (!isCheck) return;
  }
  if (!blobs || !/^(?:shell|Bash|shell_command|check)$/.test(part.name) || raw.length < 1_600 || /\b(?:FAIL|FAILED|ERROR|AssertionError|Traceback)\b|\b(?:panic:|ERR_)/.test(raw)) return;
  const d = part.display;
  const passed = d?.kind === 'terminal'
    ? d.exitCode === 0 && !d.timedOut && !d.stopped && !d.stoppedFor && !d.background
    : d?.kind === 'checks'
      ? !d.incomplete && d.results.length > 0 && d.results.every(r => r.ok && !r.timedOut)
      : /\[exit 0\b/i.test(raw);
  if (!passed || part.evidence?.failure) return;
  const lines = raw.split('\n');
  if (raw.length >= 2_800 && lines.length >= 50) {
    const middle = lines.slice(20, -25);
    const count = middle.filter(line => passing.test(line)).length;
    if (count >= middle.length * 0.6) {
      const folded = `[… ${count} passing test lines folded (exit 0); full output in recall call_id=${part.callId} …]`;
      const first = middle.findIndex(line => passing.test(line));
      part.contentBlob = blobs.put(raw);
      part.content = [...lines.slice(0, 20), ...middle.flatMap((line, i) => i === first ? [folded] : passing.test(line) ? [] : [line]), ...lines.slice(-25)].join('\n');
      part.pruned = true;
      return;
    }
  } else if (lines.length >= 28) {
    const middle = lines.slice(10, -10);
    const count = middle.filter(line => passing.test(line)).length;
    if (count >= Math.max(8, Math.ceil(middle.length * 0.65))) {
      const folded = `[… ${count} passing test lines folded (exit 0); full output in recall call_id=${part.callId} …]`;
      const first = middle.findIndex(line => passing.test(line));
      part.contentBlob = blobs.put(raw);
      part.content = [...lines.slice(0, 10), ...middle.flatMap((line, i) => i === first ? [folded] : passing.test(line) ? [] : [line]), ...lines.slice(-10)].join('\n');
      part.pruned = true;
      return;
    }
  }
  if (raw.length >= 3_200 && lines.length >= 45) {
    const middle = lines.slice(18, -18);
    const progCount = middle.filter(line => progressNoise.test(line)).length;
    if (progCount >= middle.length * 0.5 || hasRepetitiveTemplate(raw)) {
      part.contentBlob = blobs.put(raw);
      part.content = [
        ...lines.slice(0, 18),
        `[… ${middle.length} repetitive build/log lines folded (exit 0, ${raw.length} chars); full output in recall call_id=${part.callId} …]`,
        ...lines.slice(-18),
      ].join('\n');
      part.pruned = true;
    }
  }
}

/** Choose what to stub without mutating the active transcript. */
export function sessionPruneItems(messages: Message[], activeStart: number, cache: PrefixCacheContext, window: number, epochSteps: number): PruneItem[] {
  const { contextTokens: context, compactAt } = cache;
  if (context === undefined || compactAt === undefined) return [];
  const stepGrowth = cache.avgStepGrowth ?? 2500;
  const scale = Math.max(0.8, Math.min(1.5, cache.tokenScale || 1));
  const tightWindow = window > 0 && window <= 48_000;
  const minSaving = Math.min(6_000, window * 0.04);
  const keepRounds = tightWindow
    ? context >= compactAt * 0.9
      ? 2
      : context >= compactAt * 0.8
        ? 3
        : 4
    : KEEP_ROUNDS;
  const allItems = planPrune(messages, activeStart, keepRounds);
  if (!allItems.length) return [];
  const fullSaving = (allItems.reduce((n, it) => n + it.chars - it.stub.length, 0) / 3.5) * scale;
  if (fullSaving < minSaving || context - fullSaving >= compactAt) return [];
  const runwaySteps = Math.max(1, Math.floor(Math.max(0, compactAt - (context - fullSaving)) / stepGrowth));
  const requests = Math.min(18, runwaySteps, Math.max(1, epochSteps));
  const cachedShare = cache.cachedShare;
  if (!prunePays({ context: context, saving: fullSaving, compactAt: compactAt, requests, cachedShare, stepGrowth })) return [];
  const cut = filterPruneByPrefixCut(messages, activeStart, allItems, { ...cache, remainingSteps: requests });
  if (cut) {
    const cutSaving = (cut.items.reduce((n, it) => n + it.chars - it.stub.length, 0) / 3.5) * scale;
    if (cutSaving >= minSaving && prunePays({ context: context, saving: cutSaving, compactAt: compactAt, requests, cachedShare, invalidated: cut.invalidatedTokens, stepGrowth })) {
      return cut.items;
    }
  }
  const putsCompactionOff = cliffRescuePays({ context: context, saving: fullSaving, compactAt: compactAt, stepGrowth, tightWindow });
  if (cachedShare < 1 && !putsCompactionOff) return [];
  const rescue = putsCompactionOff && selectCliffRescueCut(messages, activeStart, allItems, { context: context, compactAt: compactAt, stepGrowth, tokenScale: scale, tightWindow });
  return rescue ? rescue.items : allItems;
}
