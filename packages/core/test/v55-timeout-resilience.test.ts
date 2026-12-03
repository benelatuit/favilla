import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Catalog } from '../src/catalog/catalog';
import { DEFAULTS, type FavillaConfig } from '../src/config/config';
import { Session } from '../src/agent/session';
import {
  getProviderPacingAdvice,
  recordProviderStreamCut,
  relayPacingNote,
  resetProviderPacing,
} from '../src/agent/relay-pacing';
import {
  activeTimeoutSignal,
  maxWallOutageGraceMs,
  recordProviderOutageMs,
  totalRateLimitSleepMs,
} from '../src/net/http';
import { ProviderError } from '../src/providers/errors';
import * as providers from '../src/providers';
import type { ProviderResult } from '../src/providers/types';
import { SessionStore } from '../src/store/sessions';

const usage = { input: 100, output: 40, reasoning: 0, cacheRead: 0, cacheWrite: 0 };

async function makeHarness(model = 'acme/deepseek-v4.1-flash', extraConfig: Partial<FavillaConfig> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fav-v55-'));
  const home = path.join(root, 'home');
  const cwd = path.join(root, 'work');
  fs.mkdirSync(cwd, { recursive: true });
  vi.stubEnv('FAVILLA_HOME', home);
  vi.stubEnv('FAVILLA_CONTEXT_LIMIT', '262144');
  const config: FavillaConfig = {
    ...DEFAULTS,
    guard: { mode: 'off' },
    providers: {
      acme: { api: 'openai-chat', apiKey: 'k', baseUrl: 'http://127.0.0.1:9/v1' },
    },
    ...extraConfig,
  };
  const catalog = new Catalog(config);
  const store = new SessionStore(path.join(home, 'sessions'));
  const session = await Session.start({ config, catalog, store }, { cwd, model, effort: 'high' });
  return {
    root,
    cwd,
    session,
    close: async () => {
      session.dispose();
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}

describe('v55 timeout, gateway 524 slimming, TTFB floor & bounded wall-outage grace', () => {
  afterEach(() => {
    resetProviderPacing();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it('bounds maxWallOutageGraceMs safely across zero, negative, infinite, short, and long budgets', () => {
    expect(maxWallOutageGraceMs(Infinity)).toBe(Infinity);
    expect(maxWallOutageGraceMs(0)).toBe(0);
    expect(maxWallOutageGraceMs(-500)).toBe(0);
    expect(maxWallOutageGraceMs(90)).toBe(2_000);
    expect(maxWallOutageGraceMs(360_000)).toBe(540_000);
    expect(maxWallOutageGraceMs(540_000)).toBe(540_000);

    vi.useFakeTimers();
    const timers = new Set<NodeJS.Timeout>();
    const sig = activeTimeoutSignal(1_000, timers, undefined, 500);
    vi.advanceTimersByTime(600);
    recordProviderOutageMs(5_000);
    vi.advanceTimersByTime(899);
    expect(sig.aborted).toBe(false);
    vi.advanceTimersByTime(5);
    expect(sig.aborted).toBe(true);
    for (const t of timers) clearTimeout(t);
  });

  it('learns relay stream-cut pacing from 28s-55s cuts (>=1200 chars) and suggests 120-line chunks', () => {
    expect(recordProviderStreamCut('acme', 20_000, 3_000)).toBeNull();
    expect(recordProviderStreamCut('acme', 35_000, 500)).toBeNull();
    const learned = recordProviderStreamCut('acme', 38_000, 2_800);
    expect(learned).toEqual({ ceilingSec: 45, chunkLines: 120 });
    expect(getProviderPacingAdvice('acme')).toEqual({ ceilingSec: 45, chunkLines: 120 });
    expect(relayPacingNote('acme')).toContain('<= 120-line chunks');
  });

  it('preserves high effort while slimming 256k-window older echoed reasoning on 524 gateway timeouts without touching signed thinking', async () => {
    const h = await makeHarness();
    try {
      fs.writeFileSync(path.join(h.cwd, 'big.txt'), 'line-data-payload\n'.repeat(2_400));
      let callCount = 0;
      const headBlock = Array.from({ length: 60 }, (_, i) => `head-anchor-${i}-${(i * 4099) % 99991}`).join(' ');
      const body = Array.from({ length: 3_200 }, (_, i) => `step-${i}-derivation-${(i * 7919) % 104729}-state-invariant`).join('\n');
      const tailBlock = Array.from({ length: 300 }, (_, i) => `final-blueprint-${i}-${(i * 6151) % 88883}`).join(' ');
      const hugeReasoning = `${headBlock}\n${body}\n${tailBlock}`;
      const signedText = Array.from({ length: 900 }, (_, i) => `sig-block-${i}-${(i * 3571) % 65521}`).join('|');
      const seenReasoningLengths: number[] = [];

      vi.spyOn(providers, 'adapterFor').mockReturnValue({
        stream: async (call, emit): Promise<ProviderResult> => {
          callCount++;
          expect(call.effort).toBe('high');
          const rLens = call.messages
            .flatMap((m) => m.parts)
            .filter((p) => p.type === 'reasoning')
            .map((p) => p.text.length);
          seenReasoningLengths.push(rLens.reduce((a, b) => a + b, 0));

          if (callCount === 1) {
            emit({ type: 'reasoning', index: 0, delta: hugeReasoning });
            emit({ type: 'tool', index: 1, id: 'r1', name: 'read', delta: '{"paths":["big.txt"]}' });
            return {
              stop: 'tool_use',
              usage: { input: 32_000, output: 45_000, reasoning: 44_000, cacheRead: 4_000, cacheWrite: 0 },
              parts: [
                { type: 'reasoning', text: hugeReasoning, provider: 'acme', model: 'deepseek-v4.1-flash' },
                { type: 'reasoning', text: signedText, signature: 'sig-123', provider: 'acme', model: 'deepseek-v4.1-flash' },
                { type: 'tool_call', id: 'r1', name: 'read', input: { paths: ['big.txt'] }, raw: '{"paths":["big.txt"]}' },
              ],
            };
          }
          if (callCount === 2 || callCount === 3) {
            throw new ProviderError('server', 'acme: 524 Origin Time-out', { status: 524, retryable: true });
          }
          return { stop: 'end', usage, parts: [{ type: 'text', text: 'Converged cleanly.' }] };
        },
      });

      await h.session.send('Inspect big.txt and solve.');
      expect(h.session.meta.effort).toBe('high');
      expect(callCount).toBe(4);
      expect(seenReasoningLengths[1]).toBeGreaterThan(120_000);
      expect(seenReasoningLengths[3]).toBeLessThan(40_000);
      const signedPart = h.session.messages
        .flatMap((m) => m.parts)
        .find((p) => p.type === 'reasoning' && p.signature === 'sig-123');
      expect(signedPart && signedPart.type === 'reasoning' ? signedPart.text.length : 0).toBe(signedText.length);
    } finally {
      await h.close();
    }
  });

  it('does not murder a 24s TTFB stream at 15s when ~39s wall budget remains, nor refund budget-clamped stalls', async () => {
    const h = await makeHarness();
    vi.useFakeTimers();
    try {
      h.session.observedFirstByteMs = 24_000;
      h.session.setWallBudget(Date.now() + 39_000);
      const sleepBefore = totalRateLimitSleepMs();
      let attempts = 0;

      vi.spyOn(providers, 'adapterFor').mockReturnValue({
        stream: async (call, emit): Promise<ProviderResult> => {
          attempts++;
          await new Promise<void>((resolve, reject) => {
            const t = setTimeout(resolve, 25_000);
            call.signal?.addEventListener('abort', () => {
              clearTimeout(t);
              reject(new ProviderError('stream_stalled', 'aborted', { retryable: true }));
            }, { once: true });
          });
          emit({ type: 'text', index: 0, delta: 'Finished inside TTFB floor.' });
          return { stop: 'end', usage, parts: [{ type: 'text', text: 'Finished inside TTFB floor.' }] };
        },
      });

      const sendPromise = h.session.send('Solve within remaining wall budget.');
      await vi.advanceTimersByTimeAsync(26_000);
      await sendPromise;

      expect(attempts).toBe(1);
      expect(h.session.answer).toBe('Finished inside TTFB floor.');
      expect(totalRateLimitSleepMs() - sleepBefore).toBe(0);
    } finally {
      vi.useRealTimers();
      await h.close();
    }
  });
});
