import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { Deferred } from '../src/util/async';
import { evidenceSummary, observeOutcome, restoreReads } from '../src/agent/evidence';
import { checkCatastrophe, checkFileCatastrophe } from '../src/guard/catastrophe';
import { localPathVerdicts, outsideArgs, outsidePath, userNamedRoots } from '../src/guard/guard';
import { createRuntime } from '../src/runtime';
import { FileTracker, fileDigest } from '../src/tools/filestate';
import type { Message, ReturnedInput } from '../src/types';

describe('v47 guard false-positive elimination', () => {
  it('treats ripgrep root-anchored and negated globs as workspace-relative while catching traversal', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fav-v47-glob-'));
    const cwd = path.join(tmp, 'repo');
    fs.mkdirSync(path.join(cwd, 'src'), { recursive: true });
    try {
      for (const glob of ['/*.json', '/src/**/*.ts', '!/dist/**', '!**/node_modules/**', '/{src,test}/**/*.ts']) {
        expect(outsideArgs({ pattern: 'TODO', glob }, cwd, cwd, [], false, 'search'), glob).toBeNull();
        expect(localPathVerdicts('search', { pattern: 'TODO', glob }, { cwd, workspace: cwd, shell: 'posix' }), glob).toEqual([]);
        expect(localPathVerdicts('grep', { pattern: 'TODO', glob }, { cwd, workspace: cwd, shell: 'posix' }), glob).toEqual([]);
      }
      expect(outsideArgs({ pattern: 'TODO', glob: '../outside/*.ts' }, cwd, cwd, [], false, 'search')).toBeTruthy();
      expect(outsideArgs({ pattern: 'TODO', glob: '~/.ssh/*' }, cwd, cwd, [], false, 'search')).toBeTruthy();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('skips shell rg/grep regex pattern arguments while still flagging broad/private search paths', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fav-v47-rg-'));
    const cwd = path.join(tmp, 'repo');
    fs.mkdirSync(path.join(cwd, 'src'), { recursive: true });
    try {
      for (const cmd of [
        'rg "/" src',
        'rg "//" src',
        'rg "../foo" src',
        'rg -e "/" -g "/*.json" src',
        'grep -rn "/" src',
        'git log --grep="/api/v1"',
      ]) {
        expect(outsidePath(cmd, cwd, cwd, [], 'posix'), cmd).toBeNull();
        expect(localPathVerdicts('shell', { command: cmd }, { cwd, workspace: cwd, shell: 'posix' }), cmd).toEqual([]);
      }
      expect(localPathVerdicts('shell', { command: 'rg foo /' }, { cwd, workspace: cwd, shell: 'posix' }).map((v) => v.rule)).toContain('broad-scan');
      expect(localPathVerdicts('shell', { command: 'rg foo ~/.ssh/id_rsa' }, { cwd, workspace: cwd, shell: 'posix' }).map((v) => v.rule)).toContain('private-data');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('recognizes Windows slash switches under Git Bash and mid-turn user-named roots', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fav-v47-win-'));
    const cwd = path.join(tmp, 'repo');
    const sibling = path.join(tmp, 'sibling-pkg');
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(sibling, { recursive: true });
    try {
      if (process.platform === 'win32') {
        expect(outsidePath('taskkill /PID 4242 /F', cwd, cwd, [], 'posix')).toBeNull();
        expect(outsidePath('robocopy dist out /E /NFL /NDL', cwd, cwd, [], 'posix')).toBeNull();
      }
      const msgs: Message[] = [
        {
          id: 'm1',
          role: 'user',
          origin: 'tool',
          time: 1,
          parts: [
            {
              type: 'text',
              synthetic: true,
              queueId: 'q1',
              said: `顺便检查一下 ${sibling.replace(/\\/g, '/')} 里的配置`,
              text: `User message sent mid-turn:\n顺便检查一下 ${sibling.replace(/\\/g, '/')} 里的配置`,
            },
          ],
        },
      ];
      const named = userNamedRoots(msgs, cwd);
      expect(named.map((p) => p.replace(/\\/g, '/').toLowerCase())).toContain(sibling.replace(/\\/g, '/').toLowerCase());
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('exempts throwaway scratch and temp .git directories from catastrophe while guarding workspace .git', () => {
    const ctx = { cwd: 'C:/Projects/app', workspace: 'C:/Projects/app', home: 'C:/Users/alice', shell: 'posix' as const };
    expect(checkCatastrophe('rm -rf .git', ctx).risks).toHaveLength(1);
    expect(checkCatastrophe('rm -rf nested/.git', ctx).risks).toHaveLength(1);
    expect(checkCatastrophe('rm -rf "C:/Users/alice/.favilla/projects/app-1234/scratch/wt-opus/.git"', ctx).risks).toEqual([]);
    const tmpGit = path.join(os.tmpdir(), 'fav-throwaway-wt', '.git').replace(/\\/g, '/');
    expect(checkCatastrophe(`rm -rf "${tmpGit}"`, ctx).risks).toEqual([]);
    expect(checkFileCatastrophe('patch', { input: '*** Begin Patch\n*** Update File: .git/HEAD\n@@\n-ref: refs/heads/main\n+deadbeef\n*** End Patch' }, ctx)).toHaveLength(1);
  });
});

describe('v47 mid-turn steer engine upgrades', () => {
  it('defers remaining mutating tool calls on mid-turn steer, edits queue in place, and supports immediate interrupt steer', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fav-v47-steer-'));
    const prevHome = process.env.FAVILLA_HOME;
    const home = path.join(tmp, 'home');
    const ws = path.join(tmp, 'ws');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(path.join(ws, 'a.txt'), 'alpha\n');
    fs.writeFileSync(path.join(ws, 'b.txt'), 'beta\n');
    process.env.FAVILLA_HOME = home;

    let step = 0;
    const slowStreamGate = new Deferred<void>();
    const seenBodies: Record<string, unknown>[] = [];
    const server = http.createServer(async (req, res) => {
      let raw = '';
      for await (const c of req) raw += c;
      seenBodies.push(JSON.parse(raw || '{}'));
      step++;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const sse = (d: unknown) => res.write(`data: ${JSON.stringify(d)}\n\n`);

      if (step === 1) {
        // Emit a slow shell read-probe followed by a write; user will queue & edit a steer while tool #1 runs.
        sse({
          choices: [{
            delta: {
              tool_calls: [
                { index: 0, id: 'call_1', type: 'function', function: { name: 'shell', arguments: JSON.stringify({ command: 'node -e "setTimeout(() => console.log(123), 180)"' }) } },
                { index: 1, id: 'call_2', type: 'function', function: { name: 'write', arguments: JSON.stringify({ path: 'b.txt', content: 'SHOULD_BE_DEFERRED\n' }) } },
              ],
            },
          }],
        });
        sse({ choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 20, completion_tokens: 10 } });
        res.end();
        return;
      }
      if (step === 2) {
        sse({ choices: [{ delta: { content: 'Handled edited mid-turn steer cleanly.' } }] });
        sse({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 30, completion_tokens: 8 } });
        res.end();
        return;
      }
      if (step === 3) {
        // Hang mid-stream until the user triggers immediate interrupt-and-steer!
        sse({ choices: [{ delta: { content: 'Starting long stream...' } }] });
        req.on('close', () => slowStreamGate.resolve());
        await slowStreamGate.promise;
        res.end();
        return;
      }
      sse({ choices: [{ delta: { content: 'Immediate steer turn completed.' } }] });
      sse({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 25, completion_tokens: 8 } });
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;
    fs.writeFileSync(
      path.join(home, 'config.json'),
      JSON.stringify({
        model: 'mock/m',
        tools: 'favilla',
        modelRegistry: false,
        storage: { encrypt: false },
        guard: { mode: 'off' },
        providers: {
          mock: {
            api: 'openai-chat',
            baseUrl: `http://127.0.0.1:${port}/v1`,
            auth: 'none',
            local: true,
            models: { m: { contextWindow: 64000, family: 'gpt', vision: true } },
          },
        },
      }),
    );

    try {
      const rt = createRuntime(ws, { interactive: true });
      const s = await rt.start({ cwd: ws, model: 'mock/m' });
      const returnedLog: ReturnedInput[][] = [];
      let sawTool1 = false;
      let steered = false;
      s.on((e) => {
        if (e.type === 'queue' && e.returned?.length) returnedLog.push(e.returned);
        if (e.type === 'tool.start' && e.callId === 'call_1' && !sawTool1) {
          sawTool1 = true;
          void s.send('draft steer text');
          const qid = s.queued[0]?.id;
          expect(qid).toBeTruthy();
          expect(s.editQueued(qid!, 'updated steer: keep b.txt untouched')).toBe(true);
        }
        if (e.type === 'stream.text' && e.delta.includes('Starting long stream') && !steered) {
          steered = true;
          void s.send('interrupt right now and answer fast', [], { interrupt: true });
        }
      });

      await s.send('run step 1');
      // b.txt write MUST have been deferred before running!
      expect(fs.readFileSync(path.join(ws, 'b.txt'), 'utf8')).toBe('beta\n');
      expect(JSON.stringify(seenBodies[1])).toContain('updated steer: keep b.txt untouched');
      expect(JSON.stringify(seenBodies[1])).toContain('Deferred so you can read');

      // 2. Immediate interrupt-and-steer while model stream #3 is hanging
      await s.send('start slow turn');
      expect(returnedLog).toEqual([]);
      expect(step).toBe(4);
      expect(JSON.stringify(seenBodies[3])).toContain('interrupt right now and answer fast');
      rt.dispose();
    } finally {
      server.close();
      if (prevHome === undefined) delete process.env.FAVILLA_HOME;
      else process.env.FAVILLA_HOME = prevHome;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('v47 context hygiene (ghost stale reads & background/quoted heredoc observations)', () => {
  it('suppresses modified scratch reads and deleted pre-compaction reads from restoreReads warnings', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fav-v47-hygiene-'));
    const cwd = path.join(tmp, 'repo');
    const scratch = path.join(tmp, '.favilla', 'projects', 'repo-1234', 'scratch');
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(scratch, { recursive: true });
    const scratchFile = path.join(scratch, 'probe.mjs');
    const deletedSrc = path.join(cwd, 'old-removed.ts');
    const modifiedSrc = path.join(cwd, 'active.ts');
    fs.writeFileSync(scratchFile, 'v1\n');
    fs.writeFileSync(deletedSrc, 'gone\n');
    fs.writeFileSync(modifiedSrc, 'before\n');
    const dScratch = fileDigest(scratchFile)!;
    const dDeleted = fileDigest(deletedSrc)!;
    const dModified = fileDigest(modifiedSrc)!;

    // Modify scratchFile, delete deletedSrc, modify modifiedSrc
    fs.writeFileSync(scratchFile, 'v2\n');
    fs.unlinkSync(deletedSrc);
    fs.writeFileSync(modifiedSrc, 'after\n');

    const msgs: Message[] = [
      {
        id: 'm1',
        role: 'user',
        origin: 'tool',
        time: 1,
        parts: [{
          type: 'tool_result',
          callId: 'r1',
          name: 'read',
          content: 'ok',
          evidence: {
            reads: [
              { path: scratchFile, digest: dScratch, ranges: [[1, 1]], total: 1 },
              { path: deletedSrc, digest: dDeleted, ranges: [[1, 1]], total: 1 },
              { path: modifiedSrc, digest: dModified, ranges: [[1, 1]], total: 1 },
            ],
          },
        }],
      },
      {
        id: 'm2',
        role: 'user',
        origin: 'compaction',
        time: 2,
        parts: [{ type: 'text', text: '<summary>Files it read that are gone now: old-removed.ts. Working on active.ts and probe.mjs</summary>' }],
      },
    ];

    try {
      const stale = restoreReads(new FileTracker(), msgs, { activeStart: 1, cwd });
      expect(stale).toEqual([modifiedSrc]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('does not record background shell launches as unknown runs and retires quoted-path .cmd heredocs on staleOnly', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fav-v47-ev-'));
    const src = path.join(tmp, 'index.ts');
    fs.writeFileSync(src, 'export const v = 1;\n');
    const d1 = fileDigest(src)!;

    try {
      const bgEv = observeOutcome(
        'shell',
        { command: 'node server.js', background: true },
        { content: 'Started background job job_1', display: { kind: 'terminal', command: 'node server.js', cwd: tmp, output: '', exitCode: null, background: 'job_1', durationMs: 20 } },
        tmp,
        [{ path: src, digest: d1 }],
      );
      expect(bgEv?.run).toBeUndefined();

      const tsxHeredocEv = observeOutcome(
        'shell',
        { command: '"C:/Projects/app/node_modules/.bin/tsx.cmd" - <<\'TS\'\nconsole.log(1);\nTS' },
        { content: '1\n', display: { kind: 'terminal', command: '"C:/Projects/app/node_modules/.bin/tsx.cmd" - <<\'TS\'\nconsole.log(1);\nTS', cwd: tmp, output: '1\n', exitCode: 0, durationMs: 50 } },
        tmp,
        [{ path: src, digest: d1 }],
      );

      fs.writeFileSync(src, 'export const v = 2;\n');
      const msgs: Message[] = [{
        id: 'm1',
        role: 'user',
        origin: 'tool',
        time: 1,
        parts: [{ type: 'tool_result', callId: 'c1', name: 'shell', content: '1\n', evidence: tsxHeredocEv }],
      }];
      expect(evidenceSummary(msgs, tmp, true)).toBe('');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
