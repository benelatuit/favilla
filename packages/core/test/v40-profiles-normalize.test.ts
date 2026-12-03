import path from 'node:path';
import os from 'node:os';
import { describe, expect, it } from 'vitest';
import { buildTools } from '../src/tools/profiles';
import { ToolInputError } from '../src/tools/types';
import { sensitivePathReason } from '../src/guard/local-paths';

const baseCtx = {
  shell: { kind: 'bash' as const, path: 'bash', label: 'Git Bash', name: 'Git Bash' },
  cwd: process.cwd(),
  timeoutMs: 120_000,
  vision: true,
  role: 'main' as const,
  search: 'client' as const,
  screenshot: true,
  skills: true,
  git: true,
  code: true,
  notebooks: true,
  computer: true,
  mail: ['dev@example.com'],
  autonomous: false,
  plan: true,
  subagents: true,
};

function toolMap(profile: 'favilla' | 'claude' | 'codex') {
  const list = buildTools(profile, baseCtx);
  return new Map(list.map((b) => [b.spec.name, b]));
}

describe('v40 tool profile normalization & scratch workspace confinement guard', () => {
  it('prevents silent data-loss on claude Edit when new_string is omitted while supporting explicit deletion and edits batch', () => {
    const claude = toolMap('claude');
    const edit = claude.get('Edit')!;
    expect(() => edit.normalize({ file_path: 'a.ts', old_string: 'keepMe()' })).toThrow(ToolInputError);
    expect(() => edit.normalize({ file_path: 'a.ts', old_string: 'keepMe()' })).toThrow(/new_string/);

    expect(edit.normalize({ file_path: 'a.ts', old_string: 'dropMe()', new_string: '' })).toMatchObject({
      path: 'a.ts',
      old: 'dropMe()',
      new: '',
      requireRead: true,
    });

    expect(
      edit.normalize({
        file_path: 'a.ts',
        edits: [
          ['alpha', 'beta'],
          JSON.stringify({ old_string: 'gamma', new_string: 'delta', replace_all: true }),
        ],
      }),
    ).toMatchObject({
      path: 'a.ts',
      requireRead: true,
      edits: [
        { old: 'alpha', new: 'beta', all: false },
        { old: 'gamma', new: 'delta', all: true },
      ],
    });
  });

  it('gives an actionable error on malformed ["old_string", "..."] key-value arrays in edits[]', () => {
    const fav = toolMap('favilla');
    const edit = fav.get('edit')!;
    expect(() =>
      edit.normalize({
        path: 'src/style.css',
        edits: [['old_string', '.control.primary:hover { filter: brightness(1.09); }']],
      }),
    ).toThrow(/must be an object/);
  });

  it('parses JSON-encoded string arrays in strs() while preserving Next.js dynamic route paths like [id].tsx', () => {
    const fav = toolMap('favilla');
    const read = fav.get('read')!;
    expect(read.normalize({ paths: '["src/a.ts", "src/b.ts"]' })).toMatchObject({
      paths: ['src/a.ts', 'src/b.ts'],
    });
    expect(read.normalize({ paths: 'pages/[id].tsx' })).toMatchObject({
      paths: ['pages/[id].tsx'],
    });
    expect(read.normalize({ paths: '["pages/[id].tsx"]' })).toMatchObject({
      paths: ['pages/[id].tsx'],
    });
  });

  it('validates region [x, y, w, h] strictly instead of silently returning uncropped images', () => {
    const fav = toolMap('favilla');
    const read = fav.get('read')!;
    expect(read.normalize({ paths: ['a.png'], region: '[10, 20, 300, 200]' })).toMatchObject({
      region: [10, 20, 300, 200],
    });
    expect(() => read.normalize({ paths: ['a.png'], region: [10, 20, 300] })).toThrow(ToolInputError);
    expect(() => read.normalize({ paths: ['a.png'], region: [10, 20, 0, 100] })).toThrow(ToolInputError);
  });

  it('wires type, multiline, and multi-file glob arrays on favilla search', () => {
    const fav = toolMap('favilla');
    const search = fav.get('search')!;
    expect(
      search.normalize({
        pattern: 'fn\\s+\\w+\\n',
        type: 'rust',
        multiline: true,
        glob: ['src/a.rs', 'src/b.rs'],
        ignore_case: true,
      }),
    ).toMatchObject({
      pattern: 'fn\\s+\\w+\\n',
      type: 'rust',
      multiline: true,
      glob: '{src/a.rs,src/b.rs}',
      ignoreCase: true,
    });
  });

  it('normalizes job stop/terminate aliases, check typecheck/unit aliases, agent cross-surface type aliases, and symbols workspace inference', () => {
    const fav = toolMap('favilla');
    const job = fav.get('job')!;
    expect(job.normalize({ shell_id: 'job_2', action: 'stop' })).toMatchObject({ id: 'job_2', action: 'kill' });
    expect(() => job.normalize({ id: 'job_2', action: 'restart' })).toThrow(ToolInputError);

    const check = fav.get('check')!;
    expect(check.normalize({ only: ['typecheck', 'unit'] })).toMatchObject({ only: ['types', 'test'] });
    expect(() => check.normalize({ only: ['deploy'] })).toThrow(ToolInputError);

    const agent = fav.get('agent')!;
    expect(agent.normalize({ description: 'edit backend', prompt: 'do work', subagent_type: 'general', effort: 'high' })).toMatchObject({
      agent: 'general',
      effort: 'high',
    });
    expect(() => agent.normalize({ description: 'x', prompt: 'y', type: 'admin' })).toThrow(ToolInputError);
    expect(() => agent.normalize({ description: 'x', prompt: 'y', effort: 'turbo' })).toThrow(ToolInputError);

    const symbols = fav.get('symbols')!;
    expect(symbols.normalize({ symbol: 'Session' })).toMatchObject({ symbol: 'Session', find: 'workspace' });
    expect(() => symbols.normalize({ find: 'callers', symbol: 'Session' })).toThrow(ToolInputError);
  });

  it('allows sessions rooted inside ~/.favilla/projects/<slug>/scratch/<wt> to access their own worktree while still blocking ~/.favilla secrets and ~/.ssh', () => {
    const home = os.homedir();
    const wt = path.join(home, '.favilla', 'projects', 'code-da1b9074', 'scratch', 'wt-v40-astra');
    expect(sensitivePathReason('packages/core/src/tools/ripgrep.ts', wt)).toBeNull();
    expect(sensitivePathReason('.', wt)).toBeNull();
    expect(sensitivePathReason(path.join(home, '.favilla', 'auth.json'), wt)).toMatch(/private credentials/);
    expect(sensitivePathReason(path.join(home, '.favilla', 'sessions', 's1.jsonl'), wt)).toMatch(/private credentials/);
    expect(sensitivePathReason(path.join(home, '.ssh', 'id_rsa'), wt)).toMatch(/private credentials/);
  });
});
