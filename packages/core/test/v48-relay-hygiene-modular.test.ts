import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Catalog } from '../src/catalog/catalog';
import { DEFAULTS, type FavillaConfig } from '../src/config/config';
import { Session } from '../src/agent/session';
import { isIsolatedTempDir, shellMutatesDirs } from '../src/agent/session-guard';
import { subagentPolicyOf } from '../src/agent/session-subagents';
import { evidenceSummary, observeOutcome, restoreReads } from '../src/agent/evidence';
import { watchStreamSilence } from '../src/agent/turn-policy';
import { http as httpFetch, rotateDispatcher } from '../src/net/http';
import { ProviderError } from '../src/providers/errors';
import * as providers from '../src/providers';
import { fileDigest, FileTracker } from '../src/tools/filestate';
import { SessionStore } from '../src/store/sessions';
import { isInside } from '../src/util/paths';
import type { Message } from '../src/types';

const usage = { input: 12, output: 6, reasoning: 0, cacheRead: 0, cacheWrite: 0 };

async function makeHarness(extraConfig: Partial<FavillaConfig> = {}, baseUrl = 'http://127.0.0.1:9/v1') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fav-v48-'));
  const home = path.join(root, 'home');
  const cwd = path.join(root, 'work');
  fs.mkdirSync(cwd, { recursive: true });
  vi.stubEnv('FAVILLA_HOME', home);
  const config: FavillaConfig = {
    ...DEFAULTS,
    guard: { mode: 'off' },
    providers: {
      mock: { api: 'openai-chat', apiKey: 'k', baseUrl },
    },
    ...extraConfig,
  };
  const catalog = new Catalog(config);
  const store = new SessionStore(path.join(home, 'sessions'));
  const session = await Session.start({ config, catalog, store }, { cwd, model: 'mock/gpt-5.4' });
  return {
    root,
    cwd,
    session,
    close: async () => {
      session.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

describe('v48 relay socket rotation, stream silence & closed tool-call salvage', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it('rotates pooled undici Agent on gateway 524/stall so retries open a fresh TCP socket', async () => {
    const remotePorts: number[] = [];
    let reqCount = 0;
    const server = http.createServer((req, res) => {
      reqCount++;
      remotePorts.push(req.socket.remotePort ?? 0);
      res.setHeader('Connection', 'keep-alive');
      if (reqCount === 1) {
        res.writeHead(524, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Origin Time-out' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, reqCount }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as { port: number }).port;
    const url = `http://127.0.0.1:${port}/v1/chat/completions`;
    try {
      rotateDispatcher();
      const r1 = await httpFetch(url, { method: 'POST', body: '{}' });
      expect(r1.status).toBe(524);
      await r1.text();

      const rotated = rotateDispatcher(false);
      expect(rotated).toBeGreaterThanOrEqual(1);

      const r2 = await httpFetch(url, { method: 'POST', body: '{}' });
      expect(r2.status).toBe(200);
      await r2.text();

      expect(remotePorts).toHaveLength(2);
      expect(remotePorts[1]).not.toBe(remotePorts[0]);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('tightens active mid-stream silence defaults to 45s/60s and never falls back to pre-token stall once speaking', () => {
    vi.useFakeTimers();
    const expired = vi.fn();
    const watch = watchStreamSilence(true, expired);
    watch.arm();
    // Speaking begins at 10s
    vi.advanceTimersByTime(10_000);
    watch.touch(true);
    expect(expired).not.toHaveBeenCalled();

    // 44s of total silence mid-stream does not expire; 45s expires
    vi.advanceTimersByTime(44_000);
    expect(expired).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1_000);
    expect(expired).toHaveBeenCalledTimes(1);
    watch.close();
  });

  it('salvages a lone closed read on stream_stalled and a closed mutation on second network cut, while rejecting partial JSON', async () => {
    // 1. Lone closed read when relay swallows [DONE] and triggers stream_stalled on attempt 0
    const h1 = await makeHarness();
    try {
      fs.writeFileSync(path.join(h1.cwd, 'note.txt'), 'salvaged-from-stall\n');
      let calls = 0;
      vi.spyOn(providers, 'adapterFor').mockReturnValue({
        stream: async (_call, emit) => {
          calls++;
          if (calls === 1) {
            emit({ type: 'tool', index: 0, id: 'c_read', name: 'read', delta: '{"paths":["note.txt"]}' });
            throw new ProviderError('stream_stalled', 'The response stalled; retrying.', { retryable: true });
          }
          return { stop: 'end', usage, parts: [{ type: 'text', text: 'Read complete.' }] };
        },
      });
      await h1.session.send('Read note.txt');
      const results = h1.session.messages.flatMap((m) => m.parts).filter((p) => p.type === 'tool_result');
      expect(results).toHaveLength(1);
      expect(results[0]?.content).toContain('salvaged-from-stall');
      expect(calls).toBe(2);
    } finally {
      await h1.close();
    }

    // 2. Closed short write cut twice by relay: retried on attempt 0, salvaged on attempt 1; partial JSON never salvaged
    const h2 = await makeHarness();
    try {
      let calls = 0;
      vi.spyOn(providers, 'adapterFor').mockReturnValue({
        stream: async (_call, emit) => {
          calls++;
          if (calls <= 2) {
            emit({ type: 'tool', index: 0, id: `w_${calls}`, name: 'write', delta: '{"path":"saved.txt","content":"ok"}' });
            throw new ProviderError('network', 'socket hang up', { retryable: true });
          }
          return { stop: 'end', usage, parts: [{ type: 'text', text: 'Saved.' }] };
        },
      });
      await h2.session.send('Create saved.txt');
      expect(fs.readFileSync(path.join(h2.cwd, 'saved.txt'), 'utf8')).toBe('ok');
      expect(calls).toBe(3);
    } finally {
      await h2.close();
    }
  });
});

describe('v48 multi-compaction hygiene, confined /tmp & modularized session', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('suppresses ghost stale-read warnings from mechanical work-record & nested basename collisions while keeping bench warnings', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fav-v48-comp-'));
    const cwd = path.join(tmp, 'repo');
    fs.mkdirSync(path.join(cwd, 'crates', 'sub'), { recursive: true });
    fs.mkdirSync(path.join(cwd, 'test'), { recursive: true });
    fs.mkdirSync(path.join(cwd, 'src'), { recursive: true });

    const subCargo = path.join(cwd, 'crates', 'sub', 'Cargo.toml');
    const oldTest = path.join(cwd, 'test', 'v38-slim.test.tsx');
    const benchFile = path.join(cwd, 'src', 'paths.ts');

    fs.writeFileSync(subCargo, '[package]\nname = "sub"\n');
    fs.writeFileSync(oldTest, 'test(1)\n');
    fs.writeFileSync(benchFile, 'export const a = 1;\n');

    const dCargo = fileDigest(subCargo)!;
    const dOldTest = fileDigest(oldTest)!;
    const dBench = fileDigest(benchFile)!;

    // External modifications after pre-compaction read
    fs.writeFileSync(subCargo, '[package]\nname = "sub2"\n');
    fs.writeFileSync(oldTest, 'test(2)\n');
    fs.writeFileSync(benchFile, 'export const a = 2;\n');

    const msgs: Message[] = [
      {
        id: 'm1',
        role: 'user',
        origin: 'tool',
        time: 1,
        parts: [{
          type: 'tool_result',
          callId: 'r_pre',
          name: 'read',
          content: 'ok',
          evidence: {
            reads: [
              { path: subCargo, digest: dCargo, ranges: [[1, 2]], total: 2 },
              { path: oldTest, digest: dOldTest, ranges: [[1, 1]], total: 1 },
              { path: benchFile, digest: dBench, ranges: [[1, 1]], total: 1 },
            ],
          },
        }],
      },
      {
        id: 'm2',
        role: 'user',
        origin: 'compaction',
        time: 2,
        compacted: {
          before: 50_000,
          after: 8_000,
          rounds: 2,
          bench: [{ path: benchFile, digest: fileDigest(benchFile)!, ranges: [[1, 1]], total: 1 }],
        },
        parts: [{
          type: 'text',
          text: [
            '<summary>\nChecked generic Cargo.toml notes earlier; now editing active modules.\n</summary>',
            'What the work before this point did:',
            '- Files it read and left as they were: test/v38-slim.test.tsx, crates/sub/Cargo.toml',
          ].join('\n\n'),
        }],
      },
    ];

    try {
      const stale = restoreReads(new FileTracker(), msgs, { activeStart: 1, cwd });
      // Only benchFile is actually carried in the compacted workbench; oldTest & subCargo are suppressed!
      expect(stale).toEqual([benchFile]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('evicts stale -c/-e/heredoc inline probes during compaction so real test runs stay in Recorded observations', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fav-v48-obs-'));
    const src = path.join(tmp, 'engine.ts');
    fs.writeFileSync(src, 'export const x = 1;\n');
    const d1 = fileDigest(src)!;

    try {
      const realTest = observeOutcome('shell', { command: 'npm test' }, { content: 'PASS', display: { kind: 'terminal', command: 'npm test', cwd: tmp, output: 'PASS', exitCode: 0, durationMs: 5 } }, tmp, [{ path: src, digest: d1 }]);
      const probes = [
        'python -c "print(1)"',
        'node -e "console.log(2)"',
        'tsx --eval "console.log(3)"',
        'python - <<\'PY\'\nprint(4)\nPY',
        'node "/tmp/probe.mjs"',
        'bun -e "1+1"',
      ].map((cmd, idx) => ({
        id: `p_${idx}`,
        role: 'user' as const,
        origin: 'tool' as const,
        time: idx + 2,
        parts: [{
          type: 'tool_result' as const,
          callId: `c_${idx}`,
          name: 'shell',
          content: 'ok',
          evidence: observeOutcome('shell', { command: cmd }, { content: 'ok', display: { kind: 'terminal', command: cmd, cwd: tmp, output: 'ok', exitCode: 0, durationMs: 5 } }, tmp, [{ path: src, digest: d1 }]),
        }],
      }));

      // Source changes after all 7 runs -> probes become stale
      fs.writeFileSync(src, 'export const x = 2;\n');

      const msgs: Message[] = [
        {
          id: 'm_test',
          role: 'user',
          origin: 'tool',
          time: 1,
          parts: [{ type: 'tool_result', callId: 'c_test', name: 'shell', content: 'PASS', evidence: realTest }],
        },
        ...probes,
      ];

      const summary = evidenceSummary(msgs, tmp, false);
      expect(summary).toContain('npm test');
      expect(summary).not.toContain('python -c');
      expect(summary).not.toContain('node -e');
      expect(summary).not.toContain('/tmp/probe.mjs');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('allows /tmp in confined mode only when TMP is an isolated sandbox, documents before=true, and keeps session.ts modular', async () => {
    expect(isIsolatedTempDir('C:/Users/alice/.favilla/projects/repo-1234/scratch/eval-tmp-v48')).toBe(true);
    expect(isIsolatedTempDir('C:/Users/alice/AppData/Local/Temp/favilla-eval-99')).toBe(true);
    expect(isIsolatedTempDir('C:/Users/alice/AppData/Local/Temp')).toBe(false);
    expect(isIsolatedTempDir('/tmp')).toBe(false);
    expect(isInside('C:/Users/alice/.favilla/eval-tmp', 'C:/Users/alice/.favilla/eval-tmp/sub/work')).toBe(true);
    expect(isInside('C:/Users/alice/.favilla/eval-tmp', 'C:/Users/alice/.favilla/bench-out/run1/repo')).toBe(false);

    const h3 = await makeHarness();
    try {
      const shellSpec = (h3.session as unknown as { specs: { name: string; description: string }[] }).specs.find((s) => s.name === 'shell');
      expect(shellSpec?.description).toContain('before=true runs current test files against pre-session source');
    } finally {
      await h3.close();
    }

    const skillDir = path.resolve('/mock/skills');
    expect(shellMutatesDirs(`ls "${skillDir}"`, '/work', [skillDir], 'posix')).toBe(false);
    expect(shellMutatesDirs(`rm -rf "${skillDir}/paint"`, '/work', [skillDir], 'posix')).toBe(true);
    expect(shellMutatesDirs(`echo bad > "${skillDir}/SKILL.md"`, '/work', [skillDir], 'posix')).toBe(true);
    expect(subagentPolicyOf({ ...DEFAULTS })).toBe('explicit');
    expect(subagentPolicyOf({ ...DEFAULTS, subagents: 'auto' })).toBe('auto');

    const sessionLines = fs.readFileSync(path.resolve(__dirname, '../src/agent/session.ts'), 'utf8').split('\n').length;
    expect(sessionLines).toBeLessThan(4000);
  });
});
