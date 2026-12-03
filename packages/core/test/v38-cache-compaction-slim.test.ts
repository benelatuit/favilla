import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import { inferCachedShare, shapeIncomingResult } from '../src/agent/session-prune';
import { latestVerification, transcriptMessage } from '../src/agent/session-compaction';
import { selectCliffRescueCut } from '../src/context/cache-cut';
import { planPrune } from '../src/context/prune';
import { BlobStore } from '../src/store/blobs';
import { SessionStore } from '../src/store/sessions';
import { recallTool } from '../src/tools/recall';
import type { ToolContext } from '../src/tools/types';
import type { Message, Part, ToolResultPart } from '../src/types';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-v38-'));
vi.stubEnv('FAVILLA_HOME', home);
fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ model: 'fixture/local', modelRegistry: false, storage: { encrypt: false }, providers: { fixture: { api: 'openai-chat', baseUrl: 'http://127.0.0.1:9', auth: 'none', local: true, models: { local: { contextWindow: 32000 }, tight24k: { contextWindow: 24000, maxOutput: 6000 } } } } }));
const { createRuntime } = await import('../src/runtime');
const { startServer } = await import('../src/server/server');
const rt = createRuntime(home);
const server = await startServer({ runtime: rt, token: 'cache' });
const blobs = new BlobStore(path.join(home, 'output'));
afterAll(async () => { await server.close(); await rt.shutdown(); vi.unstubAllEnvs(); await fs.promises.rm(home, { recursive: true, force: true, maxRetries: 5 }); });
const result = (callId: string, name: string, content: string): ToolResultPart => ({ type: 'tool_result', callId, name, content });
const msg = (...parts: Part[]): Message => ({ id: 'm', time: 1, role: 'user', origin: 'tool', parts });
const round = (id: string, name: string, input: Record<string, unknown>, output: string, isError = false): Message[] => [
  { id, time: 1, role: 'assistant', parts: [{ type: 'tool_call', name, id, input }] }, msg({ ...result(id, name, output), isError }),
];
const raw = '1\tconst numbered = true;\n'.repeat(80);

it('only infers a discount after a hit; the observed provider price wins', () => {
  const m = { id: 'acme/DeepSeek-flash', family: 'custom' };
  expect(inferCachedShare(m, { cacheRead: 0 })).toBe(1);
  expect(inferCachedShare(m, { cacheRead: 1 })).toBe(.02);
  expect(inferCachedShare({ id: 'relay', family: 'deepseek' }, { cacheRead: 1 })).toBe(.02);
  expect(inferCachedShare({ ...m, pricing: { input: 4, output: 8, cacheRead: 1 } }, { cacheRead: 1 })).toBe(.25);
  expect(inferCachedShare({ id: 'claude', family: 'anthropic' }, { cacheRead: 1 })).toBe(.1);
});

it('rescues at the latest viable result message, never counting inactive history', () => {
  const messages = [0, 1, 2, 3, 4].map(i => msg(result(String(i), 'read', '')));
  const items = [100000, 1000, 1000, 9000, 1000].map((chars, msgIndex) => ({ callId: String(msgIndex), msgIndex, chars, stub: 'stub' }));
  const opts = { context: 10100, compactAt: 10000, stepGrowth: 1000 };
  expect(selectCliffRescueCut(messages, 1, items, opts)).toEqual({ cutIndex: 3, items: items.slice(3) });
  expect(selectCliffRescueCut(messages, 4, items, opts)).toBeNull();
});

it('elides only a byte-identical visible read in this epoch, even across a mutation', () => {
  const old = result('prior', 'Read', raw);
  const history = [msg(old), ...round('w', 'edit', { path: 'a.ts' }, 'edited')];
  const fresh = result('now', 'read_file', raw);
  shapeIncomingResult(fresh, history, 0, blobs);
  expect(fresh.content).toBe('[Unchanged since earlier read in active context (81 lines, call_id=prior); exact numbered text above is current.]');
  expect(blobs.text(fresh.contentBlob!)).toBe(raw);
  expect(old).toEqual(result('prior', 'Read', raw));
  for (const [prior, next, from] of [[old, raw, 1], [{ ...old, pruned: true }, raw, 0], [old, raw + ' ', 0], [result('a', 'read', 'x'.repeat(899)), 'x'.repeat(899), 0]] as const) {
    const part = result('next', 'read', next);
    shapeIncomingResult(part, [msg(prior)], from, blobs);
    expect(part.content).toBe(next);
  }
});

it('folds only passing lines and preserves the original bytes through recall', async () => {
  const lines = Array.from({ length: 100 }, (_, i) => i === 40 ? 'warning: retained diagnostic' : `✓ ${i} ${'case fixture '.repeat(7)}`);
  const output = lines.join('\r\n');
  const part: ToolResultPart = { ...result('tests', 'Bash', output), display: { kind: 'terminal', command: 'pnpm test', cwd: home, output, exitCode: 0, durationMs: 10 } };
  for (const bad of ['FAIL', 'FAILED', 'ERROR', 'Traceback', 'AssertionError', 'panic: bad', 'ERR_TEST_FAILURE']) {
    const failed = { ...part, content: output + bad.padStart(bad.length + 1) };
    shapeIncomingResult(failed, [], 0, blobs);
    expect(failed.contentBlob).toBeUndefined();
  }
  const nonzero = { ...part, display: { ...part.display, exitCode: 1 } } as ToolResultPart;
  shapeIncomingResult(nonzero, [], 0, blobs);
  expect(nonzero.content).toBe(output);
  shapeIncomingResult(part, [], 0, blobs);
  expect(part.content.startsWith(lines.slice(0, 20).join('\r\n'))).toBe(true);
  expect(part.content.endsWith(lines.slice(-25).join('\r\n'))).toBe(true);
  expect(part.content).toContain('54 passing test lines folded');
  expect(part.content).toContain(lines[40]);
  const recalled = await recallTool.execute({ callId: 'tests' }, { blobs, history: () => [msg(part)], outputChars: output.length + 500 } as ToolContext);
  expect(recalled.content).toBe(output);
});

it.each([
  ['Edit', { file_path: 'a.ts' }], ['edit', { path: 'a.ts' }],
  ...['Update File', 'Delete File', 'Move to'].map(op => ['apply_patch', { patch: `*** Begin Patch\n*** ${op}: a.ts\n*** End Patch` }] as const),
] as const)('distinguishes obsolete reads from partial or failed replacements: %s %j', (name, input) => {
  const read = round('r', 'Read', { paths: ['a.ts:1-40'] }, raw);
  const history = [...read, ...round('write', name, input, 'ok')];
  expect(planPrune(history, 0, 1)[0]).toMatchObject({ superseded: true, stub: '[Earlier read of a.ts (81 lines) superseded by later edit; read again for current lines or recall call_id=r]' });
  const render = (messages: Message[]) => JSON.stringify(transcriptMessage({ history: messages, blobs, window: 32000 }, messages, 'summarize'));
  expect(render(history)).toContain('[Earlier read of a.ts superseded later in session]');
  expect(render(history)).not.toContain('const numbered');
  expect(render([...read, ...round('w', name, input, 'failed', true)])).toContain('const numbered');
  expect(render([...read, ...round('r2', 'read', { paths: ['a.ts:65-80'] }, 'other lines')])).toContain('const numbered');
  expect(render([...read, ...round('r2', 'read', { paths: ['a.ts:full'] }, 'full new text')])).not.toContain('const numbered');
});

it('records the latest verification and whether newer edits invalidate it', () => {
  const history = [...round('v', 'shell', { command: 'pnpm test' }, 'ok'), ...round('e', 'Edit', { path: 'a.ts' }, 'edited')];
  expect(latestVerification(history)).toMatch(/Latest verification: pnpm test: passed; unverified code edits/);
  expect(latestVerification([...history, ...round('c', 'check', { only: ['test'] }, 'failed', true)])).toMatch(/Latest verification: check .*failed; no later code edits/);
});

async function api(route: string, method = 'GET', body?: unknown, status = 200) {
  const response = await fetch(`${server.url}api/${route}`, { method, headers: { Authorization: 'Bearer cache', 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  expect(response.status).toBe(status);
  return response.json();
}

it('scans 320 plain disk sessions without parsing unrelated logs', async () => {
  const store = new SessionStore(path.join(home, 'bench'));
  for (let i = 0; i < 320; i++) {
    const meta = { id: `s${i}`, title: 'conversation', model: 'local', provider: 'fixture', mode: 'build' as const, effort: 'medium' as const, profile: 'favilla', cwd: home, created: 1, updated: i };
    store.create(meta, 'system');
    store.saveMessage(meta, { ...msg({ type: 'text', text: 'Notes: ' + (i === 0 ? 'needle' : 'other').repeat(100) }), origin: 'user' });
  }
  store.flushIndex();
  const times: number[] = [];
  for (let i = 0; i < 7; i++) {
    const start = performance.now(), result = await store.search('needle');
    const ms = performance.now() - start;
    expect(result.ids).toEqual(['s0']);
    times.push(ms);
  }
  times.sort((a, b) => a - b);
  console.info(`320-session search: ${times[3].toFixed(2)} ms median`);
  expect(times[3]).toBeLessThan(30);
});

it('serves merged favorites, checked folders, disk search and group-safe batch deletion', async () => {
  const live = await rt.start({ cwd: home, title: 'active window' });
  const disk = { ...live.meta, id: 'disk', title: 'Archived window' };
  rt.store.create(disk, 'neversearchme');
  rt.store.saveMessage(disk, { ...msg({ type: 'text', text: '<harness-note>neversearchme</harness-note>User chose the Polar option.' }), origin: 'user' });
  rt.store.saveMessage(disk, { ...msg({ type: 'text', synthetic: true, text: '<summary>Gold ledger</summary>neversearchme' }), origin: 'compaction' });
  const group = (id: string, sessionIds: string[]) => ({ id, folder: home, sessionIds, folded: false, created: 1 });
  await api('ui-state', 'PUT', { pinned: [live.id, disk.id, 'leave'], folder: home, sessionGroups: [group('drop', [live.id, 'leave']), group('keep', [disk.id, 'a', 'b'])] });
  const favorites = Array.from({ length: 105 }, (_, i) => `model/${i}`);
  expect(await api('ui-state', 'PATCH', { favoriteModels: ['', ' model/0 ', ...favorites] })).toMatchObject({ folder: home, favoriteModels: favorites.slice(0, 100) });
  expect(await api('sessions/search?q=POLAR')).toEqual({ ids: ['disk'], snippets: { disk: 'User chose the Polar option.' } });
  expect(await api('sessions/search?q=gold')).toEqual({ ids: ['disk'], snippets: { disk: 'Gold ledger' } });
  for (const q of ['', 'neversearchme']) expect(await api('sessions/search?q=' + q)).toEqual({ ids: [], snippets: {} });
  expect(await api('sessions/search?q=window&limit=1')).toHaveProperty('ids.length', 1);
  const missing = path.join(home, 'missing');
  expect(await api('folders/check', 'POST', { paths: [home, missing] })).toEqual({ existing: [home], missing: [missing] });
  await api('folders/check', 'POST', { paths: Array(201).fill(home) }, 400);
  for (const ids of [[live.id, null], Array(501).fill('x')]) await api('sessions/batch-delete', 'POST', { ids }, 400);
  expect(await api('sessions/batch-delete', 'POST', { ids: ['home', live.id, 'missing', disk.id, live.id] })).toEqual({ ok: true, deleted: [live.id, disk.id] });
  expect(rt.live.has(live.id)).toBe(false);
  expect(rt.store.load(disk.id)).toBeNull();
  expect(await api('ui-state')).toMatchObject({ folder: home, pinned: ['leave'], favoriteModels: favorites.slice(0, 100), sessionGroups: [group('keep', ['a', 'b'])] });
});

it('calibrates post-compaction anchorTokens and bounds small-window tail/bench so a 1.45x tokenizer does not thrash', async () => {
  const { listenForBrowser } = await import('../src/net/browser-port');
  const http = await import('node:http');
  let compactions = 0;
  let step = 0;
  const srv = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const rawChars = JSON.stringify(body).length;
    const realPromptTokens = Math.round((rawChars / 4) * 1.45);
    const isSummary = JSON.stringify(body.messages).includes('The context window is nearly full');
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const emit = (d: unknown) => res.write(`data: ${JSON.stringify(d)}\n\n`);
    if (isSummary) {
      compactions++;
      emit({ choices: [{ index: 0, delta: { role: 'assistant', content: '<summary>1. Constraints kept.\n2. Next: finish report.</summary>' }, finish_reason: 'stop' }], usage: { prompt_tokens: realPromptTokens, completion_tokens: 40, prompt_tokens_details: { cached_tokens: 1024 } } });
    } else if (step < 6) {
      step++;
      emit({ choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: `c_${step}`, type: 'function', function: { name: 'read', arguments: JSON.stringify({ paths: [`f${step}.txt`] }) } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: realPromptTokens, completion_tokens: 30, prompt_tokens_details: { cached_tokens: Math.floor(realPromptTokens * 0.8) } } });
    } else {
      emit({ choices: [{ index: 0, delta: { role: 'assistant', content: 'All done.' }, finish_reason: 'stop' }], usage: { prompt_tokens: realPromptTokens, completion_tokens: 12, prompt_tokens_details: { cached_tokens: Math.floor(realPromptTokens * 0.85) } } });
    }
    res.end('data: [DONE]\n\n');
  });
  const port = await listenForBrowser(srv, '127.0.0.1');
  const home24 = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-v38-24k-'));
  const cwd24 = path.join(home24, 'work');
  fs.mkdirSync(cwd24, { recursive: true });
  for (let i = 1; i <= 6; i++) {
    fs.writeFileSync(path.join(cwd24, `f${i}.txt`), Array.from({ length: 140 }, (_, k) => `record_${i}_${k}: payload=${'x'.repeat(42)}`).join('\n'));
  }
  fs.writeFileSync(path.join(home24, 'config.json'), JSON.stringify({
    model: 'hap/deepseek-v4.1-flash',
    modelRegistry: false,
    storage: { encrypt: false },
    providers: { hap: { api: 'openai-chat', baseUrl: `http://127.0.0.1:${port}/v1`, auth: 'none', local: true, models: { 'deepseek-v4.1-flash': { contextWindow: 24_000, maxOutput: 6_000 } } } },
  }));
  vi.stubEnv('FAVILLA_HOME', home24);
  const rt24 = createRuntime(cwd24, { interactive: false });
  try {
    const sess = await rt24.start({ cwd: cwd24, title: '24k calibration check' });
    await sess.send('Inspect f1..f6 and finish.');
    expect(compactions).toBeGreaterThanOrEqual(1);
    expect(compactions).toBeLessThanOrEqual(2);
    expect(sess.usage.contextTokens).toBeLessThan(24_000 * 0.72);
  } finally {
    vi.stubEnv('FAVILLA_HOME', home);
    await rt24.shutdown();
    await new Promise<void>((r) => srv.close(() => r()));
    await fs.promises.rm(home24, { recursive: true, force: true, maxRetries: 5 });
  }
});
