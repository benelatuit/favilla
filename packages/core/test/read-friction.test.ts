import fs from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { readManyTool } from '../src/tools/favilla-tools';
import { OpenAIChatAdapter } from '../src/providers/openai-chat';
import { warmLookAhead } from '../src/agent/draft-warmup';
import { draftSessionFixture, usage } from './draft-session-fixture';

it('lists directories with shared file selectors and reads colored snapshots as text', async () => {
  const f = draftSessionFixture();
  try {
    const s = await f.rt.start({ cwd: f.cwd });
    const ctx = s['toolContext']({ type: 'tool_call', id: 'r', name: 'read', input: {} }, new AbortController().signal);
    fs.mkdirSync(path.join(f.cwd, 'src'));
    fs.writeFileSync(path.join(f.cwd, 'a.txt'), 'sibling text');
    for (const paths of [['src'], ['src', 'a.txt']]) for (const selector of [{ full: true }, { tail: 1 }]) {
      const r = await readManyTool.execute({ paths, ...selector }, ctx);
      expect(r.isError).toBeUndefined();
      expect(r.content).toContain('src is a directory');
      if (paths.length > 1) expect(r.content).toContain('sibling text');
    }
    const ansi = '\x1b[?25l\x1b[32mok\x1b[0m\n'.repeat(4).padEnd(83, '.');
    for (const [data, binary] of [[Buffer.from(ansi), false], [Buffer.from([97, 0, 98]), true], [Buffer.from([1, 21, 3, 30, 4]), true]] as const) {
      fs.writeFileSync(path.join(f.cwd, 'screen.golden'), data);
      const r = await readManyTool.execute({ paths: ['screen.golden'] }, ctx);
      if (binary) expect(r.content).toMatch(/binary file/i);
      else expect(r.content).toContain('ok');
    }
  } finally { await f.close(); }
});

it.each([true, false])('does not inject document instructions for code plus tabular input (batched=%s)', async batched => {
  const f = draftSessionFixture();
  const groups = batched ? [['inventory_cli.py', 'inventory.csv']] : [['inventory_cli.py'], ['inventory.csv']];
  let index = 0;
  const stream = vi.spyOn(OpenAIChatAdapter.prototype, 'stream').mockImplementation(async () => {
    const paths = groups[index++];
    return paths ? { stop: 'tool_use', usage, parts: [{ type: 'tool_call', name: 'read', id: `r${index}`, input: { paths } }] }
      : { stop: 'end', usage, parts: [{ type: 'text', text: 'Done.' }] };
  });
  try {
    fs.writeFileSync(path.join(f.cwd, 'inventory_cli.py'), 'print(42)\n');
    fs.writeFileSync(path.join(f.cwd, 'inventory.csv'), 'sku,count\ntoy,42\n');
    const s = await f.rt.start({ cwd: f.cwd });
    await s.send('Trace how the parser works.');
    expect(s.answer).toBe('Done.');
    const parts = s.messages.flatMap(m => m.parts);
    expect(parts.filter(p => p.type === 'tool_result' && !p.isError)).toHaveLength(groups.length);
    expect(JSON.stringify(parts)).not.toContain('# Documents, data and pictures');
  } finally { stream.mockRestore(); await f.close(); }
});

it('suppresses dictionary-only conversational leads without suppressing translation requests', async () => {
  const f = draftSessionFixture();
  try {
    fs.writeFileSync(path.join(f.cwd, 'i18n.ts'), 'export const prompt = "协调安排下一步计划";\n');
    const lookup = async (text: string) => (await warmLookAhead(f.cwd, text, new AbortController().signal))?.value;
    expect(await lookup('考虑协调安排下一步计划')).toBeNull();
    expect(await lookup('翻译协调安排')).toContain('i18n.ts');
  } finally { await f.close(); }
});
