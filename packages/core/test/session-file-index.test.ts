import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, expect, it } from 'vitest';
import type { Message, Part } from '../src/types';
import { sessionFile, updateSessionFiles } from '../src/server/session-file';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-visited-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
const message = (...parts: Part[]): Message => ({ role: 'user', time: 0, id: 'm', parts });
const visit = (file: string) => message({ type: 'tool_result', name: 'read', callId: 'r', content: '', display: { kind: 'file', path: file, startLine: 1, lineCount: 1, totalLines: 1, preview: '' } });
const write = (file: string) => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), file);
  return path.join(dir, file);
};

it('indexes new successful results without reading the old transcript again', async () => {
  const old = write('first/seen.md'), recent = write('second/seen.md');
  const history = [visit(old)];
  expect((await sessionFile(history, dir, 'seen.md'))?.file).toBe(old);
  Object.defineProperty(history[0], 'parts', { get() { throw new Error('rescanned history'); } });
  expect(await sessionFile(history, dir, 'missing.md')).toBeUndefined();
  history.push(message({ type: 'tool_call', name: 'edit', id: 'edit', input: { path: recent } }));
  history.push(message({ type: 'tool_result', name: 'edit', callId: 'edit', content: '' }));
  updateSessionFiles(history);
  history.push(message({ type: 'tool_result', name: 'read', callId: 'missing', isError: true, content: old }));
  expect((await sessionFile(history, dir, 'seen.md'))?.file).toBe(recent);
  expect((await sessionFile(history, dir, 'first/seen.md'))?.file).toBe(old);
  fs.unlinkSync(recent);
  expect((await sessionFile(history, dir, 'seen.md'))?.file).toBe(old);
  expect(await sessionFile([], dir, 'seen.md')).toBeUndefined();
});

it('recovers evicted names, suffixes and older surviving duplicates and caches cold misses', async () => {
  const old = write('saved/unique.md'), one = write('saved/duplicate.md');
  const history = [visit(old), ...Array.from({length: 4200}, (_, i) => visit(`file${i}.csv`)), visit(one), ...Array.from({length: 25}, (_, i) => visit(`gone${i}/duplicate.md`))];
  expect((await sessionFile(history, dir, 'saved/unique.md'))?.file).toBe(old);
  expect((await sessionFile(history, dir, 'duplicate.md'))?.file).toBe(one);
  expect(await sessionFile(history, dir, 'unvisited.md')).toBeUndefined();
  Object.defineProperty(history[0], 'parts', { get() { throw new Error('rescanned evicted names'); } });
  expect(await sessionFile(history, dir, 'unvisited.md')).toBeUndefined();
  expect((await sessionFile(history, dir, 'unique.md'))?.file).toBe(old);
});
