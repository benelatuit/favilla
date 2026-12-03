import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { snapshotMissingDirs, workspaceLayoutNote } from '../src/tools/workspace-layout';
import { patchTool, writeTool } from '../src/tools/fs-tools';
import { FileTracker } from '../src/tools/filestate';
import type { ToolContext } from '../src/tools/types';

const temps: string[] = [];
function mkRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-layout-'));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length) fs.rmSync(temps.pop()!, { recursive: true, force: true });
});

function toolCtx(cwd: string): ToolContext {
  return {
    cwd,
    sessionId: 's_test',
    turn: 't_1',
    signal: new AbortController().signal,
    files: new FileTracker(),
    checkpoints: { capture() {} } as unknown as ToolContext['checkpoints'],
    shell: { kind: 'bash', name: 'bash', exe: 'bash' } as unknown as ToolContext['shell'],
    model: { vision: false } as unknown as ToolContext['model'],
  } as unknown as ToolContext;
}

describe('workspaceLayoutNote hygiene rules', () => {
  it('flags temporary, probe and backup files created inside the workspace, but stays silent for scratch files outside cwd', () => {
    const repo = mkRepo();
    const scratch = mkRepo();
    expect(workspaceLayoutNote(repo, path.join(repo, 'tmp_probe.py'), true)).toContain('temporary or backup file');
    expect(workspaceLayoutNote(repo, path.join(repo, 'src', 'auth_old.ts'), true)).toContain('temporary or backup file');
    expect(workspaceLayoutNote(repo, path.join(repo, 'config.json.bak'), true)).toContain('temporary or backup file');
    expect(workspaceLayoutNote(repo, path.join(scratch, 'tmp_probe.py'), true)).toBe('');
    expect(workspaceLayoutNote(repo, path.join(repo, 'tmp_probe.py'), false)).toBe('');
  });

  it('nudges when loose code, tests or docs are dropped at root of a structured repository, while allowing standard root files', () => {
    const repo = mkRepo();
    fs.mkdirSync(path.join(repo, 'src'));
    fs.mkdirSync(path.join(repo, 'test'));
    fs.mkdirSync(path.join(repo, 'docs'));

    expect(workspaceLayoutNote(repo, path.join(repo, 'helper.ts'), true)).toContain('structured folders (src)');
    expect(workspaceLayoutNote(repo, path.join(repo, 'foo.test.ts'), true)).toContain('structured folders (test)');
    expect(workspaceLayoutNote(repo, path.join(repo, 'design-notes.md'), true)).toContain('structured folders (docs)');

    // Standard root manifests, configs, docs and entrypoints get zero noise.
    for (const ok of ['README.md', 'package.json', 'tsconfig.json', 'vitest.config.ts', 'Dockerfile', 'main.go', '.gitignore', 'AGENTS.md']) {
      expect(workspaceLayoutNote(repo, path.join(repo, ok), true)).toBe('');
    }
  });

  it('stays quiet on flat folders with no established subfolders yet', () => {
    const flat = mkRepo();
    expect(workspaceLayoutNote(flat, path.join(flat, 'helper.ts'), true)).toBe('');
    expect(workspaceLayoutNote(flat, path.join(flat, 'notes.md'), true)).toBe('');
  });

  it('warns when creating a brand-new folder that parallels an existing convention, without nagging existing folders', () => {
    const repo = mkRepo();
    fs.mkdirSync(path.join(repo, 'test'));
    fs.mkdirSync(path.join(repo, 'src', 'lib'), { recursive: true });

    const target1 = path.join(repo, 'tests', 'new.test.ts');
    const created1 = snapshotMissingDirs(repo, target1);
    expect(workspaceLayoutNote(repo, target1, true, created1)).toContain('parallels existing "test/"');

    const target2 = path.join(repo, 'src', 'utils', 'fmt.ts');
    const created2 = snapshotMissingDirs(repo, target2);
    expect(workspaceLayoutNote(repo, target2, true, created2)).toContain('parallels existing "src/lib/"');

    // If src/utils already existed before the write, createdDirs is empty so no repeated nag fires.
    fs.mkdirSync(path.join(repo, 'src', 'utils'), { recursive: true });
    expect(workspaceLayoutNote(repo, target2, true, snapshotMissingDirs(repo, target2))).toBe('');
  });

  it('surfaces layout notes cleanly through both writeTool and applyPatchTool', async () => {
    const repo = mkRepo();
    fs.mkdirSync(path.join(repo, 'src'));
    fs.mkdirSync(path.join(repo, 'test'));
    const ctx = toolCtx(repo);

    const w = await writeTool.execute({ path: 'loose_helper.ts', content: 'export const x = 1;\n' }, ctx);
    expect(w.content).toContain('structured folders (src)');

    const p = await patchTool.execute(
      {
        patch: [
          '*** Begin Patch',
          '*** Add File: tests/a.test.ts',
          '+export const a = 1;',
          '*** Add File: tests/b.test.ts',
          '+export const b = 2;',
          '*** End Patch',
        ].join('\n'),
      },
      ctx,
    );
    expect(p.content).toContain('parallels existing "test/"');
    // Deduplicated across multiple files added in the same new parallel folder.
    expect(p.content.match(/parallels existing "test\/"/g)).toHaveLength(1);
  });

  it('catches forked duplicate files, temporary workspace folders, and flat-root sprawl while keeping Go module roots quiet', () => {
    const repo = mkRepo();
    fs.writeFileSync(path.join(repo, 'parser.ts'), 'export const p = 1;\n');
    expect(workspaceLayoutNote(repo, path.join(repo, 'parser_v2.ts'), true)).toContain('versioned duplicate alongside "parser.ts"');
    // Standalone v2 file with no parser.ts sibling is allowed.
    expect(workspaceLayoutNote(repo, path.join(repo, 'api_v2.ts'), true)).toBe('');

    const tmpTarget = path.join(repo, 'tmp', 'dump.json');
    expect(workspaceLayoutNote(repo, tmpTarget, true, snapshotMissingDirs(repo, tmpTarget))).toContain('temporary folder inside the workspace');

    // Flat root sprawl >= 5 loose source files triggers structure guidance on JS/TS repos:
    for (const f of ['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts']) {
      fs.writeFileSync(path.join(repo, f), 'export {};\n');
    }
    expect(workspaceLayoutNote(repo, path.join(repo, 'e.ts'), true)).toContain('loose source/test files with no subfolders');

    // Go module roots with go.mod legitimately keep package .go files at root:
    const goRepo = mkRepo();
    fs.writeFileSync(path.join(goRepo, 'go.mod'), 'module example.com/ring\n');
    for (const f of ['a.go', 'b.go', 'c.go', 'd.go', 'e.go', 'f.go']) {
      fs.writeFileSync(path.join(goRepo, f), 'package ring\n');
    }
    expect(workspaceLayoutNote(goRepo, path.join(goRepo, 'f.go'), true)).toBe('');
  });
});
