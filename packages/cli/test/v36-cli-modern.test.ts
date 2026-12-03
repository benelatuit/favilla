import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import type { Message } from '@favilla/core';
import { COMMANDS } from '../src/tui/commands';
import { cleanCliPath } from '../src/tui/path-display';
import { formatStatusBar, type StatusBarInput } from '../src/tui/hud';
import { shellWakeBanner } from '../src/tui/jobs-view';
import { language, setLanguage } from '../src/tui/i18n';
import { strip } from '../src/tui/text';

it('shortens only whole directories and normalizes Windows paths', () => {
  const cwd = 'C:\\Work\\Repo';
  expect(cleanCliPath('c:\\work\\repo\\src/a.ts', cwd)).toBe('src/a.ts');
  expect(cleanCliPath(cwd, cwd)).toBe('.');
  expect(cleanCliPath('C:\\Work\\Repository\\a', cwd)).toBe('C:/Work/Repository/a');
  expect(cleanCliPath('C:\\Me\\.favilla\\projects\\abc\\scratch\\one/a', cwd)).toBe('scratch/one/a');
  expect(cleanCliPath(`${os.homedir()}/Documents/file`, cwd)).toBe('~/Documents/file');
  expect(cleanCliPath('src\\file', cwd)).toBe('src/file');
});

it('adds a quiet badge only for active jobs and a translated banner only for a real wake', () => {
  const hud: StatusBarInput = { model: 'm', mode: 'build', effort: '', activeChildren: 1, branch: false, planWindows: [], width: 120, ctxPct: 5, cwd: '.' };
  expect(strip(formatStatusBar(hud))).not.toContain(' bg');
  expect(strip(formatStatusBar({ ...hud, activeJobs: 2 }))).toContain('⚙ 2 bg');
  const m: Message = { id: 'n', role: 'user', origin: 'harness', time: 1, parts: [{ type: 'text', text: '<harness-note>The background command job_7 ended with exit code 0</harness-note>', synthetic: true }] };
  const old = language();
  try {
    setLanguage('en'); expect(shellWakeBanner(m)).toBe('── Background shell (job_7) returned · continuing ──');
    setLanguage('zh-CN'); expect(shellWakeBanner(m)).toBe('── 后台 Shell (job_7) 已返回 · 自动继续 ──');
    expect(shellWakeBanner({ ...m, origin: 'user' })).toBeUndefined();
    expect(shellWakeBanner({ ...m, parts: [] })).toBeUndefined();
  } finally { setLanguage(old); }
});

it('registers jobs, rename and voice once', () => {
  for (const name of ['/jobs', '/rename', '/voice']) expect(COMMANDS.filter(c => c.name === name)).toHaveLength(1);
});

it('builds and runs the current CLI entry point', () => {
  const cwd = fileURLToPath(new URL('..', import.meta.url));
  const pkgVersion = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8')).version;
  execFileSync(process.execPath, ['build.mjs'], { cwd });
  expect(execFileSync(process.execPath, ['bin/favilla.mjs', '--version'], { cwd, encoding: 'utf8' }).trim()).toBe(pkgVersion);
}, 60000);
