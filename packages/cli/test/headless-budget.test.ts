import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import type { AgentEvent, Runtime, SessionUsage } from '@favilla/core';
import { recordProviderOutageMs } from '@favilla/core';
import { runHeadless } from '../src/headless';

it('counts cumulative input and output on resume, without counting cache hits twice', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-usage-'));
  const summaryFile = path.join(folder, 'summary.json');
  let listener: (e: AgentEvent) => void;
  const abort = vi.fn();
  const initial = { totalInput: 80, cacheRead: 60, totalOutput: 10, requests: 1 } as SessionUsage;
  const session = {
    id: 'resume', meta: { cwd: folder, provider: 'chatgpt', model: 'test', effort: 'high' }, modelInfo: { vision: true }, messages: [], usage: initial,
    abort, on(fn: typeof listener) { listener = fn; return () => {}; }, async settled() {}, async send() {
      this.usage = { ...initial, totalOutput: 20 };
      listener({ type: 'usage', sessionId: this.id, usage: this.usage });
      expect(abort).not.toHaveBeenCalled();
      this.usage = { ...this.usage, totalInput: 81, requests: 2 };
      listener({ type: 'usage', sessionId: this.id, usage: this.usage });
      expect(abort).toHaveBeenCalledOnce();
    },
  };
  try {
    await runHeadless({ config: {}, get: async () => session } as unknown as Runtime, { cwd: folder, resume: session.id, prompt: 'go', output: 'stream-json', tokenLimit: 100, summaryFile });
    expect(JSON.parse(fs.readFileSync(summaryFile, 'utf8'))).toMatchObject({ usageAtStart: initial, usage: { requests: 2, totalInput: 81, totalOutput: 20 } });
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});

it('aborts and records time_limit in summary.json when maxTimeSeconds expires', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-time-'));
  const summaryFile = path.join(folder, 'summary.json');
  let resolveHang!: () => void;
  const abort = vi.fn(() => resolveHang());
  const setWallBudget = vi.fn();
  const usage = { totalInput: 1200, cacheRead: 900, totalOutput: 140, requests: 3 } as SessionUsage;
  const session = {
    id: 'wall', meta: { cwd: folder, provider: 'local', model: 'mini', effort: 'low' }, modelInfo: { vision: false }, messages: [], usage, steps: 3, answer: 'partial',
    abort, setWallBudget, on() { return () => {}; }, async settled() {},
    send: () => new Promise<void>((r) => { resolveHang = r; }),
  };
  try {
    const code = await runHeadless({ config: {}, start: async () => session, catalog: { providers: () => [] } } as unknown as Runtime, {
      cwd: folder, prompt: 'build', output: 'json', quiet: true, maxTimeSeconds: 0.08, summaryFile,
    });
    expect(code).toBe(1);
    expect(setWallBudget).toHaveBeenCalledOnce();
    expect(abort).toHaveBeenCalledOnce();
    expect(JSON.parse(fs.readFileSync(summaryFile, 'utf8'))).toMatchObject({
      reason: 'time_limit',
      usage: { requests: 3, totalInput: 1200 },
    });
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});

it('credits provider 524/rate-limit outage time instead of prematurely triggering maxTimeSeconds', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-outage-'));
  const summaryFile = path.join(folder, 'summary.json');
  const abort = vi.fn();
  const usage = { totalInput: 500, cacheRead: 400, totalOutput: 80, requests: 2 } as SessionUsage;
  const session = {
    id: 'outage-ok', meta: { cwd: folder, provider: 'acme', model: 'ds', effort: 'high' }, modelInfo: { vision: false }, messages: [], usage, steps: 2, answer: 'done',
    abort, setWallBudget: vi.fn(), on() { return () => {}; }, async settled() {},
    async send() {
      // Simulate 140ms of wall clock where 110ms was credited as a 524 upstream outage against a 90ms active budget!
      await new Promise((r) => setTimeout(r, 40));
      recordProviderOutageMs(110);
      await new Promise((r) => setTimeout(r, 95));
    },
  };
  try {
    const code = await runHeadless({ config: {}, start: async () => session, catalog: { providers: () => [] } } as unknown as Runtime, {
      cwd: folder, prompt: 'build', output: 'json', quiet: true, maxTimeSeconds: 0.09, summaryFile,
    });
    expect(code).toBe(0);
    expect(abort).not.toHaveBeenCalled();
    expect(JSON.parse(fs.readFileSync(summaryFile, 'utf8')).reason).toBe('done');
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});
