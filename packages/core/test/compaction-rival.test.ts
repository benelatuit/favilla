import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

// Evals only: a live run compacts the way another agent does (context/rival.ts), so it differs from Favilla's by the
// compaction alone. The prompts come from the eval's own file; these stand-ins show where each one goes.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-rival-'));
process.env.FAVILLA_HOME = path.join(home, 'favilla');
const project = path.join(home, 'project');
fs.mkdirSync(project, { recursive: true });
const prompts = path.join(home, 'rivals.json');
fs.writeFileSync(
  prompts,
  JSON.stringify({
    pi: { kind: 'transcript', system: 'PI-SYSTEM', first: 'PI-FIRST', update: 'PI-UPDATE', turnPrefix: 'PI-PREFIX', wrap: 'PI-WRAP\n<summary>\n{{summary}}\n</summary>' },
    omp: { kind: 'handoff', ask: 'OMP-ASK', wrap: 'OMP-WRAP <handoff>\n{{summary}}\n</handoff>' },
  }),
);
const bodies: string[] = [];
const fake = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    if (req.url?.endsWith('/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return void res.end(JSON.stringify({ data: [{ id: 'm1' }] }));
    }
    bodies.push(body);
    const text = body.includes('PI-PREFIX') ? 'PREFIX-TEXT' : body.includes('PI-UPDATE') ? 'UPDATED-SUMMARY' : body.includes('PI-FIRST') ? 'FIRST-SUMMARY' : body.includes('OMP-ASK') ? '## Goal\nHANDOFF-DOC' : 'other';
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: text } }] })}\n\n`);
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
    JSON.stringify({ model: 'fake/m1', tools: 'favilla', languageServers: false, providers: { fake: { api: 'openai-chat', baseUrl: `http://127.0.0.1:${port}/v1`, auth: 'none', local: true, models: { m1: { contextWindow: 100_000, family: 'gpt' } } } } }),
  );
  rt = createRuntime(project, { interactive: false });
});
afterEach(() => {
  delete process.env.FAVILLA_COMPACTION;
  delete process.env.FAVILLA_COMPACTION_PROMPTS;
});
afterAll(async () => {
  rt.dispose();
  fake.close();
  await fs.promises.rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

type S = { push(m: unknown): void; compact(r: string): Promise<boolean>; active(): { origin?: string; replay?: boolean; role: string; parts: { type: string; text?: string }[] }[] };
/** The rival's summary as it wrote it, after the folder's facts that open it as pi's system prompt holds the folder. */
function ownPart(text: string): string {
  expect(text).toMatch(/^Working directory: .+\n[\s\S]*?\n\n/);
  return text.slice(text.indexOf('\n\n') + 2);
}
let n = 0;
/** A step of work: a call and its result. */
function step(s: S, name: string, input: Record<string, unknown>, result: string) {
  const id = `c${++n}`;
  s.push({ id: `a${id}`, role: 'assistant', parts: [{ type: 'tool_call', id, name, input }], time: n });
  s.push({ id: `r${id}`, role: 'user', origin: 'tool', parts: [{ type: 'tool_result', callId: id, name, content: result }], time: n });
}

async function session(kind: 'pi' | 'omp'): Promise<S> {
  process.env.FAVILLA_COMPACTION = kind;
  process.env.FAVILLA_COMPACTION_PROMPTS = prompts;
  const s = (await rt.start({ cwd: project, model: 'fake/m1' })) as unknown as S;
  s.push({ id: 'u1', role: 'user', origin: 'user', parts: [{ type: 'text', text: 'Fix the parser.' }], time: 1 });
  step(s, 'read', { paths: ['src/a.ts'] }, '1\tconst a = 1;');
  step(s, 'edit', { path: 'src/b.ts', old_string: 'x', new_string: 'y' }, 'Edited src/b.ts');
  step(s, 'shell', { command: 'npm test' }, '3 passed\n[exit 0 · 1.2 s]');
  return s;
}

describe("another agent's compaction, for evals", () => {
  it("as pi: the turn's start summarized apart as a transcript, then merged into the summary, with the files", async () => {
    const s = await session('pi');
    bodies.length = 0;
    expect(await s.compact('manual')).toBe(true);
    // One user turn cut inside: no history before it, its start summarized apart under pi's own system prompt.
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain('PI-SYSTEM');
    expect(bodies[0]).toContain('<conversation>');
    expect(bodies[0]).toContain('[User]: Fix the parser.');
    expect(bodies[0]).toContain('[Assistant tool calls]: read(paths=[\\"src/a.ts\\"])');
    let first = s.active()[0];
    expect(first.origin).toBe('compaction');
    const text = ownPart(first.parts[0].text ?? '');
    expect(text.startsWith('PI-WRAP\n<summary>\nNo prior history.\n\n---\n\n**Turn Context (split turn):**\n\nPREFIX-TEXT')).toBe(true);
    expect(text).toContain('<read-files>\nsrc/a.ts\n</read-files>');
    expect(text).toContain('<modified-files>\nsrc/b.ts\n</modified-files>');
    // Nothing of Favilla's own beside it: no user's words carried, no record.
    expect(text).not.toContain('Everything the user has said');
    expect(text).not.toContain('What the work before this point did');
    // The newest work follows word for word.
    expect(s.active()[1].role).toBe('assistant');
    expect(s.active()[1].replay).toBe(true);

    step(s, 'shell', { command: 'npm run lint' }, 'ok\n[exit 0 · 0.4 s]');
    step(s, 'edit', { path: 'src/c.ts', old_string: 'p', new_string: 'q' }, 'Edited src/c.ts');
    bodies.length = 0;
    // A compaction by hand holds the session until it is done; the next one waits for it to let go.
    for (let i = 0; i < 100 && (s as unknown as { running: unknown }).running; i++) await new Promise((r) => setTimeout(r, 20));
    expect(await s.compact('manual')).toBe(true);
    // The next compaction merges the new part into the previous summary.
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain('<previous-summary>');
    expect(bodies[0]).toContain('PI-UPDATE');
    first = s.active()[0];
    expect(first.parts[0].text).toContain('PI-WRAP\n<summary>\nUPDATED-SUMMARY');
    // The files of the part summarized, earlier ones included; the edit in the kept tail is not listed, as in pi.
    expect(first.parts[0].text).toContain('<modified-files>\nsrc/b.ts\n</modified-files>');
    expect(first.parts[0].text).not.toContain('src/c.ts');
  });

  it('as a handoff agent: a handoff asked after the whole context, wrapped, with the files read and written', async () => {
    const s = await session('omp');
    bodies.length = 0;
    expect(await s.compact('manual')).toBe(true);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain('OMP-ASK');
    // The agent's own context, not a transcript.
    expect(bodies[0]).not.toContain('<conversation>');
    const text = ownPart(s.active()[0].parts[0].text ?? '');
    expect(text.startsWith('OMP-WRAP <handoff>\n## Goal\nHANDOFF-DOC')).toBe(true);
    expect(text).toContain('<files>\nsrc/a.ts (Read)\nsrc/b.ts (Write)\n</files>');
  });

  it("is off unless asked for: Favilla's own compaction", async () => {
    const s = (await rt.start({ cwd: project, model: 'fake/m1' })) as unknown as S;
    s.push({ id: 'u9', role: 'user', origin: 'user', parts: [{ type: 'text', text: 'Fix the parser.' }], time: 1 });
    step(s, 'read', { paths: ['src/a.ts'] }, '1\tconst a = 1;');
    expect(await s.compact('manual')).toBe(true);
    expect(s.active()[0].parts[0].text).toContain('This session continues an earlier conversation');
  });

  // Favilla's own ways with the context stay out of another agent's compaction: with Favilla cutting long outputs short as
  // it went, pi's kept 20,000 tokens had held two or three times the rounds pi's own do (2026-11-06).
  it('cuts no outputs short as the work goes, and keeps no read state after it', async () => {
    const s = (await session('pi')) as S & { maybePrune(): boolean; anchorTokens: number; files: { recordRead(p: string): void; checkEditable(p: string): string | null } };
    for (let i = 0; i < 10; i++) step(s, 'shell', { command: `cat big${i}.log` }, `${'a long build log line\n'.repeat(1500)}[exit 0 · 1 s]`);
    for (let i = 0; i < 8; i++) step(s, 'shell', { command: `echo ${i}` }, `${i}\n[exit 0 · 0.1 s]`);
    s.anchorTokens = 90_000;
    expect(s.maybePrune()).toBe(false);
    expect(s.active().some((m) => m.parts.some((p) => p.type === 'tool_result' && (p as { pruned?: boolean }).pruned))).toBe(false);
    const file = path.join(project, 'kept.ts');
    fs.writeFileSync(file, 'export const kept = 1;');
    s.files.recordRead(file);
    expect(await s.compact('manual')).toBe(true);
    expect(s.files.checkEditable(file)).toMatch(/not been read/);
  });
});
