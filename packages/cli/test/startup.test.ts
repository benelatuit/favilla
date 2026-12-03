import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { build } from 'esbuild';
import { expect, it } from 'vitest';
import { cliBuildOptions, cliOutput } from '../build.mjs';

it('keeps the runtime and HTTP server off the version path while preserving command errors', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-entry-'));
  try {
    const result = await build({ ...cliBuildOptions(), ...cliOutput(dir), metafile: true,
      entryPoints: [path.resolve(import.meta.dirname, '../src/main.ts')] });
    const outputs = result.metafile!.outputs;
    const seen = new Set<string>();
    const visit = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      for (const dep of outputs[file].imports) if (!dep.external && dep.kind !== 'dynamic-import') visit(dep.path);
    };
    visit(Object.keys(outputs).find(k => k.endsWith('/favilla.mjs'))!);
    expect([...seen].flatMap(k => Object.keys(outputs[k].inputs)).join('\n')).not.toMatch(/core\/src\/(?:runtime|server\/server)\.ts/);
    const run = (...args: string[]) => spawnSync(process.execPath, [path.join(dir, 'favilla.mjs'), ...args], { cwd: dir, encoding: 'utf8' });
    const version = run('--version');
    expect(version.status).toBe(0);
    expect(version.stdout.trim()).toBe(JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '../../core/package.json'), 'utf8')).version);
    const bad = run('models', 'no-such-provider');
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain('No provider "no-such-provider"');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
