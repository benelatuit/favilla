import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openCodeIndex, prioritizeFiles } from '../src/tools/codeindex';
import { forgetCodeIndexes, searchCode } from '../src/tools/codesearch';
import { symbolsTool } from '../src/tools/symbols';
import { searchTool } from '../src/tools/favilla-tools';
import { readTool } from '../src/tools/fs-tools';
import { FileTracker } from '../src/tools/filestate';
import { BlobStore } from '../src/store/blobs';
import { shapeIncomingResult, sessionPruneItems } from '../src/agent/session-prune';
import { summaryImageNotes, withCarriedImageNotes } from '../src/agent/session-compaction';
import { extractCarriedSummaryAnchors } from '../src/agent/sidecar-facts';
import { extractHardInvariants } from '../src/context/invariants';
import { workRecord } from '../src/context/record';
import { userWords } from '../src/context/prune';
import type { Message, ToolResultPart } from '../src/types';

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

afterEach(() => {
  forgetCodeIndexes();
  for (const d of tmpDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('v41 ultra-large repo indexing & architecture map', () => {
  it('prioritizes query-hinted deep modules ahead of unrelated directories and tests', () => {
    const files: string[] = [];
    for (let i = 0; i < 200; i++) {
      files.push(`services/noise_${i}/src/worker_${i}.ts`);
      files.push(`services/noise_${i}/test/worker_${i}.test.ts`);
    }
    files.push('packages/ledger/deep/nested/proration_Window_Calc.py');
    const ordered = prioritizeFiles(files, 'fix bug in proration_Window_Calc');
    expect(ordered[0]).toBe('packages/ledger/deep/nested/proration_Window_Calc.py');
    expect(ordered.indexOf('services/noise_0/src/worker_0.ts')).toBeLessThan(
      ordered.indexOf('services/noise_0/test/worker_0.test.ts'),
    );
  });

  it('builds compact repo map, resolves Python/Rust barrel imports, and supports LSP-free workspace symbols', async () => {
    const root = makeTmp('fav-v41-repo-');
    fs.mkdirSync(path.join(root, 'pkg/billing'), { recursive: true });
    fs.mkdirSync(path.join(root, 'pkg/api'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'pkg/billing/proration.py'),
      'def compute_proration_delta(days: int, rate: int) -> int:\n    return days * rate\n',
    );
    fs.writeFileSync(path.join(root, 'pkg/billing/__init__.py'), 'from pkg.billing import proration\n');
    for (let i = 0; i < 62; i++) {
      fs.writeFileSync(
        path.join(root, `pkg/api/route_${i}.py`),
        `from pkg.billing import proration\ndef handle_route_${i}():\n    return proration.compute_proration_delta(${i}, 10)\n`,
      );
    }

    const ac = new AbortController();
    const res = await searchCode(root, 'compute_proration_delta', {
      signal: ac.signal,
      includeRepoMap: true,
      syncBudgetMs: 4000,
    });
    expect(res.hits[0]?.file).toBe('pkg/billing/proration.py');
    expect(res.repoMap).toContain('Modules (64 indexed files)');
    expect(res.repoMap).toContain('pkg/billing/proration.py');

    const ctx: any = { cwd: root, signal: ac.signal, files: new FileTracker(), outputChars: 30_000, model: { vision: false } };
    const symMap = await symbolsTool.execute({ find: 'map' }, ctx);
    expect(symMap.content).toContain('pkg/billing/proration.py (63 importers: compute_proration_delta)');

    const symWs = await symbolsTool.execute({ find: 'workspace', symbol: 'compute_proration' }, ctx);
    expect(symWs.isError).toBeFalsy();
    expect(symWs.content).toContain('pkg/billing/proration.py:1');

    const favMap = await searchTool.execute({ query: 'repo map' }, ctx);
    expect(favMap.content).toContain('Repository architecture (64 files)');
  });
});

describe('v41 lossless incoming folding, near-cliff pruning, and post-compaction slimming', () => {
  it('folds zero-error repetitive build logs and broad searches on arrival while keeping full blob recall', () => {
    const dir = makeTmp('fav-v41-blobs-');
    const blobs = new BlobStore(dir);
    const logLines = ['Building workspace packages...'];
    for (let i = 1; i <= 70; i++) logLines.push(`Downloading registry/pkg-${i}-1.0.0.tgz .................... 100%`);
    logLines.push('Done in 2.4s.');
    const shellPart: ToolResultPart = {
      type: 'tool_result',
      callId: 'c_build',
      name: 'shell',
      content: `${logLines.join('\n')}\n[exit 0 · 2.4s]`,
    };
    shapeIncomingResult(shellPart, [], 0, blobs);
    expect(shellPart.pruned).toBe(true);
    expect(shellPart.content).toContain('repetitive build/log lines folded (exit 0');
    expect(blobs.text(shellPart.contentBlob!)).toContain(logLines.join('\n'));

    const failPart: ToolResultPart = {
      type: 'tool_result',
      callId: 'c_fail',
      name: 'shell',
      content: [...logLines.slice(0, 50), 'ERROR: build failed on target x', ...logLines.slice(50), '[exit 0 · 0.9s]'].join('\n'),
    };
    shapeIncomingResult(failPart, [], 0, blobs);
    expect(failPart.pruned).toBeUndefined();

    const grepLines = Array.from({ length: 120 }, (_, i) => `packages/billing/src/mod_${i % 12}.ts:${i + 1}: export const tokenAllowanceValue = ${i * 100};`);
    const grepPart: ToolResultPart = { type: 'tool_result', callId: 'c_grep', name: 'search', content: grepLines.join('\n') };
    shapeIncomingResult(grepPart, [], 0, blobs);
    expect(grepPart.pruned).toBe(true);
    expect(grepPart.content).toContain('middle search lines folded');
    expect(blobs.text(grepPart.contentBlob!)).toBe(grepLines.join('\n'));
  });

  it('rescues DeepSeek (cachedShare=0.02) near compactAt with adaptive keepRounds instead of pruned=0', () => {
    const msgs: Message[] = [{ id: 'u0', role: 'user', origin: 'user', parts: [{ type: 'text', text: 'fix bug' }], time: 1 }];
    for (let r = 0; r < 5; r++) {
      const cid = `c_${r}`;
      msgs.push({
        id: `a_${r}`,
        role: 'assistant',
        parts: [{ type: 'tool_call', id: cid, name: 'shell', input: { command: `probe_${r}` } }],
        time: r + 2,
      });
      msgs.push({
        id: `t_${r}`,
        role: 'user',
        origin: 'tool',
        parts: [{ type: 'tool_result', callId: cid, name: 'shell', content: `output_${r} ` + 'x'.repeat(9_000) }],
        time: r + 3,
      });
    }
    const items = sessionPruneItems(
      msgs,
      0,
      { contextTokens: 16_000, compactAt: 16_976, cachedShare: 0.02, avgStepGrowth: 2_200, tokenScale: 1, remainingSteps: 10 },
      24_000,
      5,
    );
    // selectCliffRescueCut walks backwards from the tail so c_0..c_1 stay cached in the prefix while c_2 rescues the cliff!
    expect(items.length).toBeGreaterThan(0);
    expect(items.some((it) => it.callId === 'c_2')).toBe(true);
    expect(items.some((it) => it.callId === 'c_4')).toBe(false);
  });

  it('deduplicates overview re-reads when whole >400-line file is already in context, and expands ranged image notes', async () => {
    const root = makeTmp('fav-v41-read-');
    const bigFile = path.join(root, 'big.ts');
    const content = Array.from({ length: 450 }, (_, i) => `export const v${i + 1} = ${i + 1};`).join('\n');
    fs.writeFileSync(bigFile, content);
    const files = new FileTracker();
    files.recordShown(bigFile, 'call_full_1', 1, 450, 450);
    const ac = new AbortController();
    const ctx: any = {
      cwd: root,
      signal: ac.signal,
      callId: 'call_2',
      files,
      outputChars: 30_000,
      inContext: (id: string) => id === 'call_full_1',
      model: { vision: false },
    };
    const overviewAgain = await readTool.execute({ path: 'big.ts', overview: true }, ctx);
    expect(overviewAgain.content).toContain('have not changed since call call_full_1');

    const fullExplicit = await readTool.execute({ path: 'big.ts', overview: true, full: true }, ctx);
    expect(fullExplicit.content).toContain('export const v450 = 450;');

    const prevMsg: Message = {
      id: 'm_prev',
      role: 'user',
      origin: 'compaction',
      parts: [{ type: 'text', text: '<summary>\n- [img-02]: mobile screenshot v1\n- [img-15]: extra screenshot\n</summary>' }],
      time: 1,
    };
    const merged = withCarriedImageNotes('## Images\n- [img-01]–[img-10]: polished screenshots', prevMsg);
    expect(merged).not.toContain('[img-02]: mobile screenshot v1');
    expect(merged).toContain('[img-15]: extra screenshot');

    // Tight-window scaling on workRecord and userWords
    const uMsgs: Message[] = Array.from({ length: 10 }, (_, i) => ({
      id: `u_${i}`,
      role: 'user',
      origin: 'user',
      parts: [{ type: 'text', text: `Msg ${i}: ` + 'a'.repeat(1500), said: `Msg ${i}: ` + 'a'.repeat(1500) }],
      time: i,
    }));
    const tightWords = userWords(uMsgs, 24_000);
    const defaultWords = userWords(uMsgs, 0);
    expect(tightWords.join('\n').length).toBeLessThan(defaultWords.join('\n').length);

    const cmdMsgs: Message[] = [];
    for (let i = 0; i < 30; i++) {
      const id = `cmd_${i}`;
      cmdMsgs.push({ id: `a${i}`, role: 'assistant', parts: [{ type: 'tool_call', id, name: 'shell', input: { command: `node step_${i}.js` } }], time: i });
      cmdMsgs.push({ id: `r${i}`, role: 'user', origin: 'tool', parts: [{ type: 'tool_result', callId: id, name: 'shell', content: `step ${i} ok\nline 2` }], time: i });
    }
    expect(workRecord(cmdMsgs, { window: 24_000 }).length).toBeLessThan(workRecord(cmdMsgs, { window: 200_000 }).length);
  });

  it('prevents multi-compaction snowballing across 256k sessions (O(1) carried notes, <pasted> folding, workRecord hygiene, and 256k pruning)', () => {
    // 1. Prose mentioning [img-NN] must never pollute summaryImageNotes or snowball Carried sections recursively.
    const rawSummary = [
      '## Completed',
      '- [x] 2. Fixed layout defect caught in [img-172]–[img-174] and verified in [img-175].',
      '## Images',
      '- [img-01]: user spec wireframe 1280x800 #1b1a18',
      '- [img-10]–[img-12]: polished mobile settings views',
      '',
      'Carried image notes:',
      '- [img-99]: stale carried note that must not recursively re-scan',
      '',
      'Carried anchors from earlier summary:',
      '- Package versions bumped to `1.2.53`: `packages/desktop/pack…',
    ].join('\n');

    const exact = summaryImageNotes(rawSummary, { exactOnly: true });
    expect(exact.get('img-01')).toBe('user spec wireframe 1280x800 #1b1a18');
    expect(exact.has('img-172')).toBe(false);
    expect(exact.has('img-10')).toBe(false);
    expect(exact.has('img-99')).toBe(false);

    const withRanges = summaryImageNotes(rawSummary);
    expect(withRanges.get('img-11')).toBe('polished mobile settings views');
    expect(withRanges.has('img-173')).toBe(false);

    const prevCompaction: Message = { id: 'mc1', role: 'user', origin: 'compaction', parts: [{ type: 'text', text: `<summary>\n${rawSummary}\n</summary>` }], time: 1 };
    const nextMerged = withCarriedImageNotes('## Active\nWorking on 256k compaction.\n## Images\n- [img-10]–[img-12]: polished mobile settings views', prevCompaction);
    expect(nextMerged).toContain('[img-01]: user spec wireframe 1280x800 #1b1a18');
    expect(nextMerged).not.toContain('img-172');
    expect(nextMerged).not.toContain('img-99');
    expect(extractCarriedSummaryAnchors(rawSummary, ' Working on 1.2.53 compaction.')).toEqual([]);

    // 2. Web UI <pasted> attachments collapse cleanly in userWords while keeping surrounding user directives verbatim.
    const pasteBody = Array.from({ length: 120 }, (_, i) => `step ${i}: unique UI event alpha_${i * 17}`).join('\n');
    const uPaste: Message[] = [
      {
        id: 'u_paste',
        role: 'user',
        origin: 'user',
        parts: [{ type: 'text', text: `请检查这个日志里的 harness bug：\n<pasted name="Pasted text 1" lines="120">\n${pasteBody}\n</pasted>\n重点看 256k 窗口和长跑压缩。` }],
        time: 1,
      },
    ];
    const collapsedWords = userWords(uPaste, 256_000).join('\n');
    expect(collapsedWords).toContain('请检查这个日志里的 harness bug：');
    expect(collapsedWords).toContain('重点看 256k 窗口和长跑压缩。');
    expect(collapsedWords).toContain('chars cut; recall with message=0, from=');
    expect(collapsedWords.length).toBeLessThan(pasteBody.length * 0.5);

    // 3. Multi-compaction workRecord deduplicates call_ids, drops virtual images & deleted scratch wt-* from gone, and cancels +/- exports.
    const virtImg = `${'.favilla'}/images/img-01.png`;
    const hist: Message[] = [
      { id: 'c1', role: 'user', origin: 'compaction', parts: [{ type: 'text', text: '<summary>s1</summary>', synthetic: true }], time: 1 },
      { id: 'c2', role: 'user', origin: 'compaction', parts: [{ type: 'text', text: '<summary>s2</summary>', synthetic: true }], time: 2 },
      {
        id: 'a_read',
        role: 'assistant',
        parts: [
          { type: 'tool_call', id: 'call_ranged', name: 'read', input: { paths: ['src/core.ts:1-40', 'src/core.ts:41-80', virtImg, 'scratch/wt-v38-opus/App.tsx', 'src/deleted-module.ts'] } },
        ],
        time: 3,
      },
      {
        id: 't_read',
        role: 'user',
        origin: 'tool',
        parts: [{ type: 'tool_result', callId: 'call_ranged', name: 'read', content: 'lines' }],
        time: 4,
      },
      {
        id: 'a_edit1',
        role: 'assistant',
        parts: [{ type: 'tool_call', id: 'call_e1', name: 'edit', input: { path: 'src/core.ts', old_string: 'const x = 1;\nconst y = 2;', new_string: 'export function tempHelper() {}' } }],
        time: 5,
      },
      { id: 't_edit1', role: 'user', origin: 'tool', parts: [{ type: 'tool_result', callId: 'call_e1', name: 'edit', content: 'updated' }], time: 6 },
      {
        id: 'a_edit2',
        role: 'assistant',
        parts: [{ type: 'tool_call', id: 'call_e2', name: 'edit', input: { path: 'src/core.ts', old_string: 'export function tempHelper() {}', new_string: 'export function realApi() {}' } }],
        time: 7,
      },
      { id: 't_edit2', role: 'user', origin: 'tool', parts: [{ type: 'tool_result', callId: 'call_e2', name: 'edit', content: 'updated' }], time: 8 },
    ];
    const rec = workRecord(hist, {
      window: 256_000,
      exists: (p) => p === 'src/core.ts',
    });
    expect(rec).toContain('src/core.ts (2 edits, its text before the first: recall call_id call_ranged)');
    expect(rec).not.toContain('call_ranged, call_ranged');
    expect(rec).toContain('Files it read that are gone now: src/deleted-module.ts');
    expect(rec).not.toContain(virtImg);
    expect(rec).not.toContain('wt-v38-opus');
    const inv = extractHardInvariants(hist, (r) => r.content).join('\n');
    expect(inv).toContain('+export function realApi');
    expect(inv).not.toContain('tempHelper');

    // 4. 256k sessionPruneItems preserves warm 0.02 cache mid-epoch (205k) and rescues near-cliff (216k / 222k) with ~7.7k saving (< old 10,240 floor).
    const msgs256: Message[] = [{ id: 'u0', role: 'user', origin: 'user', parts: [{ type: 'text', text: 'refactor planner' }], time: 1 }];
    for (let r = 0; r < 8; r++) {
      const cid = `c256_${r}`;
      msgs256.push({ id: `a_${r}`, role: 'assistant', parts: [{ type: 'tool_call', id: cid, name: 'shell', input: { command: `step_${r}` } }], time: r + 2 });
      msgs256.push({ id: `t_${r}`, role: 'user', origin: 'tool', parts: [{ type: 'tool_result', callId: cid, name: 'shell', content: `log_${r} ` + 'y'.repeat(13_500) }], time: r + 3 });
    }
    expect(
      sessionPruneItems(
        msgs256,
        0,
        { contextTokens: 205_000, compactAt: 222_000, cachedShare: 0.02, avgStepGrowth: 4_500, tokenScale: 1, remainingSteps: 12 },
        256_000,
        10,
      ),
    ).toEqual([]);
    const pruned256 = sessionPruneItems(
      msgs256,
      0,
      { contextTokens: 216_000, compactAt: 222_000, cachedShare: 0.02, avgStepGrowth: 4_500, tokenScale: 1, remainingSteps: 12 },
      256_000,
      10,
    );
    expect(pruned256.length).toBeGreaterThan(0);
  });

  it('converges post-compaction payload to O(1) across 4 compactions on 256k with >30 images and >35 reads while preserving reopen', async () => {
    const http = await import('node:http');
    const { listenForBrowser } = await import('../src/net/browser-port');
    const { createRuntime } = await import('../src/runtime');
    const png1x1 = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    );

    const root = makeTmp('fav-v41-256k-snowball-');
    const home = path.join(root, 'home');
    const work = path.join(root, 'work');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(work, { recursive: true });

    for (let i = 1; i <= 32; i++) fs.writeFileSync(path.join(work, `shot-${i}.png`), png1x1);
    for (let i = 1; i <= 38; i++) {
      fs.writeFileSync(path.join(work, `mod-${i}.ts`), Array.from({ length: 20 }, (_, k) => `export const c_${i}_${k} = ${k};`).join('\n'));
    }

    const plan: Array<{ call?: { name: string; args: Record<string, unknown> }; text?: string }> = [];
    const srv = http.createServer(async (req, res) => {
      for await (const _ of req) { /* drain */ }
      const step = plan.shift() ?? { text: 'ok' };
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const emit = (d: unknown) => res.write(`data: ${JSON.stringify(d)}\n\n`);
      if (step.call) {
        emit({
          choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: `tc_${Date.now()}_${Math.random()}`, type: 'function', function: { name: step.call.name, arguments: JSON.stringify(step.call.args) } }] }, finish_reason: 'tool_calls' }],
          usage: { prompt_tokens: 4000, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 3000 } },
        });
      } else {
        emit({
          choices: [{ index: 0, delta: { role: 'assistant', content: step.text ?? 'done' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 4000, completion_tokens: 40, prompt_tokens_details: { cached_tokens: 3000 } },
        });
      }
      res.end('data: [DONE]\n\n');
    });
    const port = await listenForBrowser(srv, '127.0.0.1');
    fs.writeFileSync(
      path.join(home, 'config.json'),
      JSON.stringify({
        model: 'hap/deepseek-v4.1-flash',
        modelRegistry: false,
        storage: { encrypt: false },
        providers: {
          hap: {
            api: 'openai-chat',
            baseUrl: `http://127.0.0.1:${port}/v1`,
            auth: 'none',
            local: true,
            models: { 'deepseek-v4.1-flash': { contextWindow: 256_000, maxOutput: 16_000, vision: true } },
          },
        },
      }),
    );
    const prevHome = process.env.FAVILLA_HOME;
    process.env.FAVILLA_HOME = home;
    const rt = createRuntime(work, { interactive: false });
    try {
      const s = await rt.start({ cwd: work, title: '256k anti-snowball' });
      const summarySizes: number[] = [];

      // Epoch 1..4: read 8 images + 9 files (including 1 early partial read in epoch 1 that must stay pinned across epochs 2..4!)
      for (let ep = 0; ep < 4; ep++) {
        const imgPaths = Array.from({ length: 8 }, (_, k) => `shot-${ep * 8 + k + 1}.png`);
        const filePaths = Array.from({ length: 9 }, (_, k) => {
          const idx = ep * 9 + k + 1;
          return idx === 2 ? 'mod-2.ts:1-8' : `mod-${idx}.ts`;
        });
        plan.push(
          { call: { name: 'read', args: { paths: imgPaths } } },
          { call: { name: 'read', args: { paths: filePaths } } },
          { text: `Epoch ${ep + 1} done.` },
          { text: `<summary>\n1. Constraints: 256k window active.\n2. Active epoch: ${ep + 1}.\n3. Images:\n- [img-${String(ep * 8 + 1).padStart(2, '0')}]: batch ${ep + 1} lead shot\n</summary>` },
        );
        await s.send(`Run epoch ${ep + 1}`);
        await s.compact('manual');
        const cMsg = s.messages.filter((m) => m.origin === 'compaction').at(-1)!;
        const cText = (cMsg.parts[0] as { type: 'text'; text: string }).text;
        summarySizes.push(cText.length);
      }

      const finalCompaction = (s.messages.filter((m) => m.origin === 'compaction').at(-1)!.parts[0] as { type: 'text'; text: string }).text;
      // Bounded Session images directory (24 detailed + 1 summary line instead of 32 full lines)
      expect(finalCompaction).toContain('Earlier session images (8 snapshots, [img-01]–[img-08]) remain in the session store');
      // Bounded coverage record (36 files -> 32 detailed + 1 summary line, pinning early partial read mod-2.ts:1-8 while evicting mod-1,3,4,5!)
      expect(finalCompaction).toContain('earlier unchanged files read in full omitted for brevity');
      expect(finalCompaction).toContain('mod-2.ts: lines 1-8 of 20 (not read: 9-20)');
      expect(finalCompaction).not.toContain('==> shot-');
      // Sub-linear / O(1) convergence between compaction #3 and compaction #4!
      expect(summarySizes[3]).toBeLessThan(summarySizes[2] * 1.12);

      // Reopening an evicted early image ([img-02]) still works 100% losslessly from BlobStore!
      const virt2 = `${'.favilla'}/images/img-02.png`;
      plan.push({ call: { name: 'read', args: { paths: [virt2] } } }, { text: 'Reopened img-02.' });
      await s.send('Reopen early snapshot');
      const reopened = s.messages
        .flatMap((m) => m.parts)
        .filter((p): p is ToolResultPart => p.type === 'tool_result')
        .at(-1)!;
      expect(reopened.isError).toBeFalsy();
      expect(reopened.images?.[0]?.width).toBe(1);
    } finally {
      if (prevHome === undefined) delete process.env.FAVILLA_HOME;
      else process.env.FAVILLA_HOME = prevHome;
      await rt.shutdown();
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });
});
