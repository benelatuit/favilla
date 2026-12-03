import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseToolArgs } from '../src/util/json';
import { toChatMessages } from '../src/providers/openai-chat';
import { LanguageServers, runningServers } from '../src/tools/lsp';

// Replies that stop short, against a scripted server: a closed connection is not an answer, and half a write is not a write.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-cut-'));
process.env.FAVILLA_HOME = path.join(home, 'favilla');
const project = path.join(home, 'project');
fs.mkdirSync(project, { recursive: true });
fs.writeFileSync(path.join(project, 'a.txt'), 'hello\n');

type Script = (chunk: (o: unknown) => void, res: http.ServerResponse) => void;
let script: Script[] = [];
let requests = 0;
let requestBodySizes: number[] = [];
const toolChunk = (name: string, args: string, index = 0) => ({ choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index, id: `c${requests}-${index}`, type: 'function', function: { name, arguments: args } }] } }] });
const text = (t: string, finish = 'stop') => [{ choices: [{ index: 0, delta: { role: 'assistant', content: t } }] }, { choices: [{ index: 0, delta: {}, finish_reason: finish }] }];
const say = (t: string): Script => (chunk, res) => {
  for (const c of text(t)) chunk(c);
  res.end('data: [DONE]\n\n');
};
const fake = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (buf: Buffer) => {
    chunks.push(buf);
  });
  req.on('end', () => {
    if (req.url?.endsWith('/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return void res.end(JSON.stringify({ data: [{ id: 'm1' }] }));
    }
    const rawBody = Buffer.concat(chunks);
    // Strict server check (matching llama.cpp / vLLM): every historical assistant tool_calls[].function.arguments must parse as a JSON object.
    try {
      const parsedBody = JSON.parse(rawBody.toString('utf8')) as { messages?: { role?: string; tool_calls?: { function?: { arguments?: string } }[] }[] };
      for (const m of parsedBody.messages ?? []) {
        for (const tc of m.tool_calls ?? []) {
          const args = tc.function?.arguments ?? '';
          const obj = JSON.parse(args);
          if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('arguments must be JSON object');
        }
      }
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return void res.end(JSON.stringify({ error: { message: `Failed to parse tool call arguments as JSON: ${(e as Error).message}` } }));
    }
    requests++;
    requestBodySizes.push(rawBody.length);
    const step = script.shift() ?? say('Done.');
    step((o) => {
      if (!res.headersSent) res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify(o)}\n\n`);
    }, res);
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
    JSON.stringify({ model: 'fake/m1', tools: 'favilla', modelRegistry: false, providers: { fake: { name: 'Fake', api: 'openai-chat', baseUrl: `http://127.0.0.1:${port}/v1`, auth: 'none', local: true, models: { m1: { contextWindow: 64000, family: 'gpt' } } } } }),
  );
  rt = createRuntime(project, { interactive: false });
});

afterAll(async () => {
  rt.dispose();
  fake.close();
  await fs.promises.rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const results = (s: { messages: { parts: { type: string }[] }[] }) => s.messages.flatMap((m) => m.parts).filter((p) => p.type === 'tool_result') as unknown as { content: string; isError?: boolean; name: string }[];

describe('a reply that stops short', () => {
  it('a connection closed in the middle of a tool call runs nothing, and the request goes again', async () => {
    requests = 0;
    script = [
      (chunk, res) => {
        chunk(toolChunk('write', '{"path":"half.txt","content":"the first ha'));
        res.end();
      },
      say('Done.'),
    ];
    const s = await rt.start({ cwd: project, model: 'fake/m1' });
    await s.send('Write it.');
    expect(fs.existsSync(path.join(project, 'half.txt'))).toBe(false);
    expect(requests).toBe(2);
    expect(results(s)).toHaveLength(0);
  }, 30_000);

  it.each(['trailing write', 'repeated cut'])('keeps just the closed read from a short reply: %s', async mode => {
    requests = 0;
    const cut: Script = (chunk, res) => {
      chunk(toolChunk('read', '{"paths":["a.txt"]}'));
      if (mode === 'trailing write') chunk(toolChunk('write', '{"path":"unwritten.txt","content":"partial', 1));
      res.end();
    };
    script = mode === 'trailing write' ? [cut, say('Done.')] : [cut, cut, say('Done.')];
    const s = await rt.start({ cwd: project, model: 'fake/m1' });
    await s.send('Inspect the file.');
    const attempt = mode === 'trailing write' ? 1 : 2;
    expect(requests).toBe(attempt + 1);
    expect(s.messages.flatMap(m => m.parts).filter(p => p.type === 'tool_call')).toMatchObject([{ id: `c${attempt}-0`, name: 'read' }]);
    expect(results(s)).toHaveLength(1);
    expect(results(s)[0].content).toContain('hello');
    expect(fs.existsSync(path.join(project, 'unwritten.txt'))).toBe(false);
  }, 30_000);

  it('a closed connection after a full reply with no [DONE] is an ordinary end', async () => {
    requests = 0;
    script = [
      (chunk, res) => {
        for (const c of text('All here.')) chunk(c);
        res.end();
      },
    ];
    const s = await rt.start({ cwd: project, model: 'fake/m1' });
    await s.send('Say it.');
    expect(requests).toBe(1);
  }, 30_000);

  it('a write cut by the output limit does not run; a read that repair could close does', async () => {
    requests = 0;
    script = [
      (chunk, res) => {
        chunk(toolChunk('write', '{"path":"cut.txt","content":"the first ha'));
        chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'length' }] });
        res.end('data: [DONE]\n\n');
      },
      (chunk, res) => {
        chunk(toolChunk('read', '{"paths":["a.txt"]'));
        chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'length' }] });
        res.end('data: [DONE]\n\n');
      },
      say('Done.'),
    ];
    const s = await rt.start({ cwd: project, model: 'fake/m1' });
    await s.send('Write it.');
    expect(fs.existsSync(path.join(project, 'cut.txt'))).toBe(false);
    const [write, read] = results(s);
    expect(write.isError).toBe(true);
    expect(write.content).toMatch(/cut off by the output limit, so it did not run/);
    expect(read.isError).toBeFalsy();
    expect(read.content).toContain('hello');
  }, 30_000);

  it('a call that ends inside a string does not run, even with an ordinary finish', async () => {
    requests = 0;
    script = [
      (chunk, res) => {
        chunk(toolChunk('write', '{"path":"cut2.txt","content":"the first ha'));
        chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
        res.end('data: [DONE]\n\n');
      },
      say('Done.'),
    ];
    const s = await rt.start({ cwd: project, model: 'fake/m1' });
    await s.send('Write it.');
    expect(fs.existsSync(path.join(project, 'cut2.txt'))).toBe(false);
    expect(results(s)[0].content).toMatch(/ended in the middle of a value/);
  }, 30_000);

  it('a call missing only its last brace still runs when the reply ended normally', async () => {
    requests = 0;
    script = [
      (chunk, res) => {
        chunk(toolChunk('write', '{"path":"whole.txt","content":"all of it\\n"'));
        chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
        res.end('data: [DONE]\n\n');
      },
      say('Done.'),
    ];
    const s = await rt.start({ cwd: project, model: 'fake/m1' });
    await s.send('Write it.');
    expect(fs.readFileSync(path.join(project, 'whole.txt'), 'utf8')).toBe('all of it\n');
  }, 30_000);

  it('keeps reasoning that came only as opaque details', async () => {
    requests = 0;
    script = [
      (chunk, res) => {
        chunk({ choices: [{ index: 0, delta: { role: 'assistant', content: 'Answer.', reasoning_details: [{ type: 'reasoning.encrypted', data: 'opaque', index: 0 }] } }] });
        chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
        res.end('data: [DONE]\n\n');
      },
    ];
    const s = await rt.start({ cwd: project, model: 'fake/m1' });
    await s.send('Think.');
    const part = s.messages.flatMap((m) => m.parts).find((p) => p.type === 'reasoning') as { details?: unknown[] } | undefined;
    expect(part?.details).toEqual([{ type: 'reasoning.encrypted', data: 'opaque', index: 0 }]);
  }, 30_000);

  it('aborts a streaming edit early when old_string misses all strategies, returning closest lines without waiting for a huge new_string', async () => {
    requests = 0;
    fs.writeFileSync(
      path.join(project, 'target.ts'),
      ['export function computeTotal(items: number[]) {', '  let sum = 0;', '  for (const x of items) sum += x;', '  return sum;', '}', ''].join('\n'),
    );
    let abortedMidStream = false;
    script = [
      (chunk, res) => {
        chunk(toolChunk('edit', '{"path":"target.ts","old_string":"export function computeTotal(items: number[]) {\\n  let sum = 999;\\n  return sum;\\n}","new_string":"'));
        // Stream chunks gradually; once `new_string` passes 120 chars, session should abort the socket without waiting for the rest.
        let i = 0;
        const timer = setInterval(() => {
          if (res.destroyed || res.writableEnded) {
            abortedMidStream = true;
            clearInterval(timer);
            return;
          }
          i++;
          chunk({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '  // long replacement line ' + i + '\\n' } }] } }] });
          if (i >= 40) {
            clearInterval(timer);
            chunk({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"}' } }] }, finish_reason: 'tool_calls' }] });
            res.end('data: [DONE]\n\n');
          }
        }, 15);
        res.on('close', () => {
          if (i < 40) abortedMidStream = true;
          clearInterval(timer);
        });
      },
      (chunk, res) => {
        chunk(
          toolChunk(
            'edit',
            JSON.stringify({
              path: 'target.ts',
              old_string: '  let sum = 0;\n  for (const x of items) sum += x;\n  return sum;',
              new_string: '  return items.reduce((a, b) => a + b, 0);',
            }),
          ),
        );
        res.end('data: [DONE]\n\n');
      },
      say('Fixed next.'),
    ];
    const s = await rt.start({ cwd: project, model: 'fake/m1' });
    await s.send('Update computeTotal.');
    expect(abortedMidStream).toBe(true);
    expect(requests).toBe(3);
    const [missRes, fixRes] = results(s);
    expect(missRes.isError).toBe(true);
    expect(missRes.content).toContain('old_string was not found in the file.');
    expect(missRes.content).toContain('The closest text is at lines 1-5');
    expect(missRes.content).toContain('Stopped streaming new_string early once old_string missed.');
    expect(fixRes.isError).toBeFalsy();
    expect(fs.readFileSync(path.join(project, 'target.ts'), 'utf8')).toContain('items.reduce');
  }, 30_000);

  it('never false-aborts fuzzy indentation matches or edits preceded by a same-turn write to the same file', async () => {
    requests = 0;
    fs.writeFileSync(path.join(project, 'indented.ts'), 'function outer() {\n    const alpha = 1;\n    return alpha;\n}\n');
    const longBody = '    const alpha = 2;\n' + '    // comment padding line for streaming threshold\n'.repeat(5) + '    return alpha;';
    script = [
      (chunk, res) => {
        // 2-space indentation in `old_string` vs 4-space in file: `applyReplace` indentation strategy matches, so stream MUST finish!
        const payload = JSON.stringify({
          path: 'indented.ts',
          old_string: '  const alpha = 1;\n  return alpha;',
          new_string: longBody,
        });
        chunk(toolChunk('edit', payload.slice(0, 90)));
        chunk({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: payload.slice(90, 260) } }] } }] });
        chunk({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: payload.slice(260) } }] }, finish_reason: 'tool_calls' }] });
        res.end('data: [DONE]\n\n');
      },
      (chunk, res) => {
        // Same-turn `write` creates `fresh.ts` at index 0, followed by streaming `edit` on `fresh.ts` at index 1.
        chunk(toolChunk('write', JSON.stringify({ path: 'fresh.ts', content: 'export const v = 10;\n' }), 0));
        const editPayload = JSON.stringify({
          path: 'fresh.ts',
          old_string: 'export const v = 10;',
          new_string: 'export const v = 20;\n' + '// extra lines '.repeat(12),
        });
        chunk(toolChunk('edit', editPayload.slice(0, 80), 1));
        chunk({ choices: [{ index: 0, delta: { tool_calls: [{ index: 1, function: { arguments: editPayload.slice(80) } }] }, finish_reason: 'tool_calls' }] });
        res.end('data: [DONE]\n\n');
      },
      say('All good.'),
    ];
    const s = await rt.start({ cwd: project, model: 'fake/m1' });
    await s.send('Apply fuzzy and chained edits.');
    const outs = results(s);
    expect(outs.every((r) => !r.isError)).toBe(true);
    expect(fs.readFileSync(path.join(project, 'indented.ts'), 'utf8')).toContain('const alpha = 2;');
    expect(fs.readFileSync(path.join(project, 'fresh.ts'), 'utf8')).toContain('export const v = 20;');
  }, 30_000);

  it('trims older bulky tool outputs locally after two consecutive 0-byte 524 gateway timeouts while staying on the same model', async () => {
    requests = 0;
    requestBodySizes = [];
    // Create two ~48 KB files (~96 KB combined -> ~27k tokens) so context crosses 40% of fake/m1's 64k window.
    const bigLines = Array.from({ length: 750 }, (_, i) => `export const entry_${i} = "payload_value_${String(i).padStart(4, '0')}_${'x'.repeat(38)}";`).join('\n');
    fs.writeFileSync(path.join(project, 'huge-a.ts'), `${bigLines}\n`);
    fs.writeFileSync(path.join(project, 'huge-b.ts'), `${bigLines}\n`);
    script = [
      // Round 1: read both big files (`~96 KB` combined).
      (chunk, res) => {
        // Each range fits the per-result budget so the heavy-context precondition survives output capping.
        for (const [i, file] of ['huge-a.ts', 'huge-b.ts'].entries()) {
          for (let j = 0; j < 3; j++) {
            chunk(toolChunk('read', JSON.stringify({ paths: [`${file}:${j * 230 + 1}-${(j + 1) * 230}`] }), 3 * i + j));
          }
        }
        res.end('data: [DONE]\n\n');
      },
      // Round 2 & 3: two small reads so Round 1 leaves the newest 2 rounds (`keepRecent = 2`).
      (chunk, res) => {
        chunk(toolChunk('read', JSON.stringify({ paths: ['a.txt'] })));
        res.end('data: [DONE]\n\n');
      },
      (chunk, res) => {
        chunk(toolChunk('read', JSON.stringify({ paths: ['indented.ts'] })));
        res.end('data: [DONE]\n\n');
      },
      // Round 4 attempt 1: Cloudflare 524 Origin Time-out (0 SSE bytes).
      (_chunk, res) => {
        res.writeHead(524, { 'Content-Type': 'text/plain', 'Retry-After': '0' });
        res.end('524 Origin Time-out');
      },
      // Round 4 attempt 2: second consecutive 524 Origin Time-out -> triggers local blob-backed prune before attempt 3!
      (_chunk, res) => {
        res.writeHead(524, { 'Content-Type': 'text/plain', 'Retry-After': '0' });
        res.end('524 Origin Time-out');
      },
      // Round 4 attempt 3: succeeds on the smaller trimmed prompt on the SAME model (`fake/m1`).
      say('Recovered on same model after trimming.'),
    ];

    const s = await rt.start({ cwd: project, model: 'fake/m1' });
    await s.send('Inspect huge-log and finish.');
    expect(s.meta.model).toBe('m1');
    expect(s.meta.provider).toBe('fake');
    expect(requests).toBe(6);
    const attempt1Bytes = requestBodySizes[3];
    const attempt3Bytes = requestBodySizes[5];
    expect(attempt1Bytes).toBeGreaterThan(75_000);
    expect(attempt3Bytes).toBeLessThan(attempt1Bytes - 45_000);
    const outs = results(s);
    expect(outs[0].content).toContain('recall with call_id');
  }, 30_000);

  it('checks LanguageServers.isWarm and peekErrors synchronously without cold-spawning servers', () => {
    const before = runningServers();
    const lsp = new LanguageServers(project);
    expect(lsp.isWarm(path.join(project, 'target.ts'))).toBe(false);
    expect(lsp.peekErrors(path.join(project, 'target.ts'))).toBeNull();
    expect(runningServers()).toBe(before);
    lsp.close();
  });
});

describe('what repair says it did', () => {
  it('names what it had to close', () => {
    expect(parseToolArgs('{"a":1}').cut).toBeUndefined();
    expect(parseToolArgs('{"a":1,}').cut).toBeUndefined();
    expect(parseToolArgs('{"a":"bc').cut).toBe('string');
    expect(parseToolArgs('{"a":["b"').cut).toBe('structure');
    expect(parseToolArgs('{"a":"bc').value).toEqual({ a: 'bc' });
  });
});

describe('reasoning across turns', () => {
  const messages = [
    { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'One.' }], time: 0 },
    { id: 'a1', role: 'assistant', parts: [{ type: 'reasoning', text: 'first thought' }, { type: 'text', text: 'Yes.' }], time: 0 },
    { id: 'u2', role: 'user', parts: [{ type: 'text', text: 'Two.' }], time: 0 },
  ];
  const wire = (id: string) => {
    const quirks = id.includes('v4.1') ? { reasoningEcho: 'all', reasoningField: 'reasoning_content' } : { reasoningEcho: 'turn', reasoningField: 'reasoning_content' };
    return toChatMessages({ system: 's', messages, turnStart: 2, model: { id, quirks, vision: false } } as never) as { role: string; reasoning_content?: string }[];
  };

  it('DeepSeek V4.1 keeps every turn of it, as its encoding does when tools are declared', () => {
    expect(wire('deepseek-v4.1-flash').find((m) => m.role === 'assistant')?.reasoning_content).toBe('first thought');
    expect(wire('deepseek-chat').find((m) => m.role === 'assistant')?.reasoning_content).toBeUndefined();
  });
});
