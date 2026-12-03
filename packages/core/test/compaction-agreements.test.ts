import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cutUserEntry, excerptLines, planPrune, userWords } from '../src/context/prune';
import { workRecord } from '../src/context/record';
import { recallTool } from '../src/tools/recall';
import { BlobStore } from '../src/store/blobs';
import type { Message } from '../src/types';
import type { ToolContext } from '../src/tools/types';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-compaction-agreements-'));
process.env.FAVILLA_HOME = path.join(home, 'favilla');
const project = path.join(home, 'project');
fs.mkdirSync(project, { recursive: true });

let nextReply = '<summary>\n1. **User constraints, decisions & vetoes**: Use named exports; linear backoff capped at 1600ms; DO NOT touch legacy.ts.\n2. **State & plan**: Ready to implement.\n</summary>';
const requests: string[] = [];
const fake = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    if (req.url?.endsWith('/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return void res.end(JSON.stringify({ data: [{ id: 'm1' }] }));
    }
    requests.push(body);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: nextReply } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1000, completion_tokens: 50 } })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
});

const { createRuntime } = await import('../src/runtime');
let rt: ReturnType<typeof createRuntime>;

beforeAll(async () => {
  await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r));
  const port = (fake.address() as AddressInfo).port;
  fs.mkdirSync(process.env.FAVILLA_HOME!, { recursive: true });
  fs.writeFileSync(
    path.join(process.env.FAVILLA_HOME!, 'config.json'),
    JSON.stringify({
      model: 'fake/m1',
      tools: 'favilla',
      languageServers: false,
      providers: { fake: { api: 'openai-chat', baseUrl: `http://127.0.0.1:${port}/v1`, auth: 'none', local: true, models: { m1: { contextWindow: 100_000, family: 'gpt' } } } },
    }),
  );
  rt = createRuntime(project, { interactive: false });
});

afterAll(async () => {
  rt.dispose();
  fake.close();
  await fs.promises.rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('compaction agreement retention, paste collapsing, and code-safe excerpts', () => {
  it('preserves rare diagnostic lines inside pruned read and shell stubs while keeping brace-heavy source code head-sliced', () => {
    const log = Array.from({ length: 165 }, (_, i) =>
      i === 77 ? 'POLICY_LINE: send header x-lane=alpha-7' : `[line ${String(i).padStart(3, '0')}] a1b2c3d4e5f60718 status nominal`,
    ).join('\n');
    const [pruned] = planPrune(
      [
        { id: 'u1', role: 'user', origin: 'user', parts: [{ type: 'text', text: 'check' }], time: 1 },
        { id: 'a1', role: 'assistant', parts: [{ type: 'tool_call', id: 'r1', name: 'read', input: { paths: ['probe.log'] } }], time: 2 },
        { id: 't1', role: 'user', origin: 'tool', parts: [{ type: 'tool_result', callId: 'r1', name: 'read', content: log }], time: 3 },
        { id: 'a2', role: 'assistant', parts: [{ type: 'tool_call', id: 'r2', name: 'read', input: { paths: ['probe.log'] } }], time: 4 },
        { id: 't2', role: 'user', origin: 'tool', parts: [{ type: 'tool_result', callId: 'r2', name: 'read', content: 'ok' }], time: 5 },
      ],
      0,
      1,
    );
    expect(pruned.stub).toContain('POLICY_LINE: send header x-lane=alpha-7');
    expect(pruned.stub.length).toBeLessThan(650);

    // Go/TS source code with many closing braces and short control-flow lines stays cleanly head-sliced.
    const goCode = Array.from({ length: 45 }, (_, i) => `${i * 3 + 1}\tfunc step${i}(x int) int {\n${i * 3 + 2}\t\treturn x + ${i}\n${i * 3 + 3}\t}`).join('\n');
    const codeExcerpt = excerptLines(goCode, 240);
    expect(codeExcerpt.startsWith('1\tfunc step0')).toBe(true);
    expect(codeExcerpt).toContain('4\tfunc step1');
    expect(codeExcerpt).not.toContain('func step44');
  });

  it('collapses both fenced and unfenced repetitive log dumps in userWords with exact recall offsets while preserving mid-paste rules and rare errors', async () => {
    const unfencedA = Array.from({ length: 45 }, (_, i) =>
      i === 20 ? '2026-11-18T10:00:20Z FATAL tls_handshake: rejected TLSv1.1' : `2026-11-18T10:00:${String(i % 60).padStart(2, '0')}Z [worker-1] job=${1000 + i} status=healthy`,
    ).join('\n');
    const middleRule = 'Revision: switch prefix from NET_ERR_ to RPC_ERR_ and NEVER retry 4xx except 429.';
    const fencedB = '```log\n' + Array.from({ length: 80 }, (_, i) => `dump row ${i}: status=200 latency=4ms`).join('\n') + '\n```';
    const smallSnippet = '```json\n{"strict":true}\n```';
    const raw = `Staging logs:\n${unfencedA}\n${middleRule}\n${fencedB}\n${smallSnippet}`;

    const msg: Message = {
      id: 'u1',
      role: 'user',
      origin: 'user',
      parts: [{ type: 'text', text: raw }],
      time: 1,
    };
    const [entry] = userWords([msg], 64_000);
    expect(entry).toContain(middleRule);
    expect(entry).toContain('FATAL tls_handshake: rejected TLSv1.1');
    expect(entry).toContain(smallSnippet);
    expect(entry.length).toBeLessThan(2600);
    expect(cutUserEntry(smallSnippet, 500, 0)).toBe(smallSnippet);

    // Every recall offset and cut length points to the exact omitted range of `raw`.
    const blobsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-agreements-blobs-'));
    const blobs = new BlobStore(blobsDir);
    const ctx = { history: () => [msg], blobs, outputChars: 30_000 } as unknown as ToolContext;
    const cuts = [...entry.matchAll(/(\d+) chars cut; recall with message=0, from=(\d+)/g)];
    expect(cuts.length).toBeGreaterThanOrEqual(3);
    for (const [, lenStr, fromStr] of cuts) {
      const from = Number(fromStr);
      const len = Number(lenStr);
      expect(raw.slice(from, from + len)).not.toContain(middleRule);
      const recalled = await recallTool.execute({ message: 0, from }, ctx);
      expect(recalled.content).toContain(raw.slice(from, Math.min(from + 80, from + len)).trim().slice(0, 40));
    }
    fs.rmSync(blobsDir, { recursive: true, force: true });
  });

  it('keeps early user conventions whole when later turns contain large pasted logs under a tight window budget', () => {
    const t1: Message = { id: 'u1', role: 'user', origin: 'user', parts: [{ type: 'text', text: 'Standing convention: export createClient only, NEVER use default export, and DO NOT touch src/legacy.ts.' }], time: 1 };
    const paste = Array.from({ length: 140 }, (_, i) => `[2026-11-18 12:00:${String(i % 60).padStart(2, '0')}] worker_pool trace=${10000 + i} queue_state=idle`).join('\n');
    const t2: Message = { id: 'u2', role: 'user', origin: 'user', parts: [{ type: 'text', text: `Check trace A:\n${paste}\nRule: cap delay at 1600ms.` }], time: 2 };
    const t3: Message = { id: 'u3', role: 'user', origin: 'user', parts: [{ type: 'text', text: `Check trace B:\n\`\`\`log\n${paste}\n\`\`\`\nVeto: never use console.log.` }], time: 3 };
    const words = userWords([t1, t2, t3], 32_768);
    expect(words[0]).toBe('Standing convention: export createClient only, NEVER use default export, and DO NOT touch src/legacy.ts.');
    expect(words[1]).toContain('Rule: cap delay at 1600ms.');
    expect(words[2]).toContain('Veto: never use console.log.');
    expect(words.join('\n').length).toBeLessThan(4000);
  });

  it('keeps the full summary intact inside <summary> tags across compactions and overflow transcripts', async () => {
    const s = (await rt.start({ cwd: project, model: 'fake/m1' })) as unknown as {
      push(m: unknown): void;
      compact(r: string): Promise<boolean>;
      compactNow(r: string): Promise<boolean>;
      active(): Message[];
    };
    s.push({ id: 'u1', role: 'user', origin: 'user', parts: [{ type: 'text', text: 'Use named exports. Never touch legacy.ts.' }], time: 1 });
    for (let i = 0; i < 6; i++) {
      const id = `c${i}`;
      s.push({ id: `a${i}`, role: 'assistant', parts: [{ type: 'tool_call', id, name: 'shell', input: { command: `echo ${i}` } }], time: i + 2 });
      s.push({ id: `r${i}`, role: 'user', origin: 'tool', parts: [{ type: 'tool_result', callId: id, name: 'shell', content: 'ok' }], time: i + 2 });
    }
    expect(await s.compact('manual')).toBe(true);
    const summaryText = (s.active()[0].parts[0] as { text: string }).text;
    const summaryOnly = /<summary>\n([\s\S]*?)\n<\/summary>/.exec(summaryText)?.[1] ?? '';
    expect(summaryOnly).toContain('DO NOT touch legacy.ts');
    expect(summaryText).toContain('newer messages and <summary> supersede earlier ones where revised');

    requests.length = 0;
    for (let i = 6; i < 12; i++) {
      const id = `c${i}`;
      s.push({ id: `a${i}`, role: 'assistant', parts: [{ type: 'tool_call', id, name: 'shell', input: { command: `echo ${i}` } }], time: i + 2 });
      s.push({ id: `r${i}`, role: 'user', origin: 'tool', parts: [{ type: 'tool_result', callId: id, name: 'shell', content: 'ok' }], time: i + 2 });
    }
    expect(await s.compactNow('overflow')).toBe(true);
    const overflowPrompt = requests.at(-1)!;
    expect(overflowPrompt).toContain('EARLIER SUMMARY:');
    expect(overflowPrompt).toContain('<summary>');
    expect(overflowPrompt).toContain('DO NOT touch legacy.ts');
  });

  it('retains up to 10 pre-change recall call_ids in workRecord for ranged reads of replaced or deleted files', () => {
    const msgs: Message[] = [];
    for (let i = 1; i <= 6; i++) {
      const id = `read_${i}`;
      msgs.push({ id: `a${i}`, role: 'assistant', parts: [{ type: 'tool_call', id, name: 'read', input: { paths: ['ephemeral.log'] } }], time: i });
      msgs.push({ id: `r${i}`, role: 'user', origin: 'tool', parts: [{ type: 'tool_result', callId: id, name: 'read', content: `capture ${i}` }], time: i });
    }
    const rec = workRecord(msgs, { exists: () => false });
    expect(rec).toContain('read_1');
    expect(rec).toContain('read_6');
  });
});
