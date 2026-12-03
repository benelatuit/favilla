import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Message } from '../src/types';

// What the lookup of a file the session's tools used asks the disk, path by path.
const looked: string[] = [];
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  return { ...real, stat: (p: fs.PathLike, ...rest: never[]) => (looked.push(String(p)), real.stat(p, ...rest)) };
});
const { sessionFile } = await import('../src/server/session-file');

const project = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'favilla-session-file-'));
fs.mkdirSync(path.join(project, 'docs'));
fs.writeFileSync(path.join(project, 'docs', 'notes.md'), '# Notes\n');

/** A session whose read tool read these files, the last one newest. */
const readThese = (...files: string[]): Message[] =>
  files.map((file, i) => ({
    id: `m${i}`,
    role: 'user',
    origin: 'tool',
    time: i,
    parts: [{ type: 'tool_result', callId: `c${i}`, name: 'read', content: '# Notes', display: { kind: 'file', path: file } }],
  }) as never);

beforeEach(() => {
  looked.length = 0;
});

afterAll(() => fs.rmSync(project, { recursive: true, force: true }));

describe('a file the session used', () => {
  it('is the newest one used whose path ends as asked', async () => {
    const messages = readThese(path.join(project, 'docs', 'notes.md'), path.join(project, 'gone', 'notes.md'));
    expect((await sessionFile(messages, project, 'notes.md'))?.file).toBe(path.join(project, 'docs', 'notes.md'));
    expect(looked).toEqual([path.join(project, 'gone', 'notes.md'), path.join(project, 'docs', 'notes.md')]);
  });

  it.runIf(process.platform === 'win32')('is never one on another computer or a device, which is not even looked up', async () => {
    // Merely looking one up would have Windows sign in to that computer with the user's account, or open the device.
    const messages = readThese(
      path.join(project, 'docs', 'notes.md'),
      String.raw`\\127.0.0.1\favilla-fixture-share\notes.md`,
      '//127.0.0.1/favilla-fixture-share/docs/notes.md',
      String.raw`\\?\UNC\127.0.0.1\favilla-fixture-share\notes.md`,
      path.join(project, 'con', 'notes.md'),
    );
    expect((await sessionFile(messages, project, 'notes.md'))?.file).toBe(path.join(project, 'docs', 'notes.md'));
    expect(looked).toEqual([path.join(project, 'docs', 'notes.md')]);
  });
});
