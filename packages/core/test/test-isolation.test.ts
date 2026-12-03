import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { expect, it } from 'vitest';

it('keeps provider state and identity overrides out of the test process and its children', () => {
  expect(process.env.FAVILLA_SUBAGENT_MODEL).toBeUndefined();
  const profile = os.homedir();
  for (const key of ['HOME','USERPROFILE','CODEX_HOME','XDG_CONFIG_HOME','APPDATA','LOCALAPPDATA']) {
    const value = process.env[key]!;
    expect(path.relative(profile, value)).not.toMatch(/^\.\./);
    expect(fs.statSync(value).isDirectory()).toBe(true);
  }
  // No data is sent. The guard rejects this reserved documentation address synchronously.
  expect(() => new net.Socket().connect(443, '192.0.2.1')).toThrow('External socket blocked');
  const probe = spawnSync(process.execPath, ['-e', `require('node:assert/strict').throws(() => require('node:net').connect(443,'192.0.2.1'), /External socket blocked/);`], { windowsHide: true });
  expect(probe.status).toBe(0);
});
