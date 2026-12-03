import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { readManyTool } from '../src/tools/favilla-tools';
import { editTool } from '../src/tools/fs-tools';
import { FileTracker } from '../src/tools/filestate';
import type { ToolContext } from '../src/tools/types';

it('folds exact shifted spans, retains edit coverage, and expands full, forgotten or invisible reads', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-read-'));
  const file = path.join(cwd, 'lines.txt'), files = new FileTracker();
  let visible = true;
  const ctx = { cwd, callId: 'call_1', files, inContext: () => visible, outputChars: 32000, checkpoints: { capture() {} } } as unknown as ToolContext;
  const read = (full = false) => readManyTool.execute({ paths: ['lines.txt'], full },ctx);
  const lines = Array.from({ length: 160 }, (_, i) => `entry ${i+1}.`);
  try {
    fs.writeFileSync(file, lines.join('\n'));
    expect((await read()).content).toContain('entry 160.');
    const edit = await editTool.execute({ path: file, old: lines.slice(77,82).join('\n'), new: 'updated one\nupdated two' }, ctx);
    expect(edit.isError).not.toBe(true);
    ctx.callId = 'call_2';
    const out = await read();
    expect(out.content).toContain('lines 4-72 unchanged since read call_1 (lines 4-72)');
    expect(out.content).toContain('lines 85-154 unchanged since read call_1 (lines 88-157)');
    for (const n of [73,74,75,76,77,83,84,85,86,87]) expect(out.content).toContain(`entry ${n}.`);
    expect(out.content).toMatch(/78\tupdated one/);
    expect(files.shownWhole(file)).toBe(true);
    const retained = new FileTracker();
    for (const evidence of files.shownBy('call_2')) retained.keepShown(evidence, 'call_2');
    expect(retained.earlierRead(file, 1, 157, () => true)).toBeUndefined();
    expect(retained.earlierRead(file, 78, 79, () => true)).toBe('call_2');
    expect(out.display?.kind === 'file' && out.display.preview).toContain('entry 40.');
    expect((await read(true)).content.split('\n')).toHaveLength(157);
    expect((await editTool.execute({ path:file, old:'updated two', new:'edited again' },ctx)).isError).not.toBe(true);
    visible = false; expect((await read()).content).toContain('entry 40.');
    visible = true; files.forgetAll(); expect((await read()).content).toContain('entry 40.');
    files.recordWrite(file);
    const short = await readManyTool.execute({paths:['lines.txt:1-59']},ctx);
    expect(short.content).not.toContain('unchanged since read');
  } finally { fs.rmSync(cwd,{recursive:true,force:true}); }
});
