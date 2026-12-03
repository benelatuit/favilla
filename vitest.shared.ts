import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * One data folder for the run, made fresh and removed at the end, so no test reaches the user's own ~/.favilla. The
 * tests ran with the user's folder whenever a file did not set FAVILLA_HOME itself, and from a package's own folder
 * they ran without these settings at all: such a run made the ~/.favilla that took over from the user's data
 * (2026-11-13). Each package's vitest.config.ts takes the same settings, so a run from any folder gets them.
 */
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-tests-'));
const browsers = process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'ms-playwright');
const headless = browsers && fs.existsSync(browsers) && fs.readdirSync(browsers).filter(n => /^chromium_headless_shell-\d+$/.test(n))
  .sort((a,b) => b.localeCompare(a, undefined, {numeric:true})).map(n => path.join(browsers,n,'chrome-headless-shell-win64','chrome-headless-shell.exe')).find(p => fs.existsSync(p));
process.once('exit', () => {
  try { fs.rmSync(home, { recursive: true, force: true }); } catch {}
});
// Start with OS and test-runner settings only. In particular, a worker must never
// select a logged-in provider through an environment variable inherited from its launcher.
for (const key of Object.keys(process.env)) {
  if (!/^(?:PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|TEMP|TMP|TMPDIR|PROGRAMFILES(?:\(X86\))?|PROGRAMW6432|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE|LANG|LC_\w+|TZ|TERM|CI|NO_COLOR|FORCE_COLOR|VITEST(?:_\w+)?|VITE_CONFIG_NATIVE_IGNORE_WARNING)$/i.test(key)) delete process.env[key];
}
const profile = path.join(home, 'profile');
const locations = {
  HOME: profile, USERPROFILE: profile, APPDATA: path.join(profile, 'roaming'), LOCALAPPDATA: path.join(profile, 'local'),
  CODEX_HOME: path.join(profile, '.codex'), XDG_CONFIG_HOME: path.join(profile, '.config'),
  XDG_DATA_HOME: path.join(profile, '.local', 'share'), XDG_CACHE_HOME: path.join(profile, '.cache'),
  TEMP: path.join(home, 'tmp'), TMP: path.join(home, 'tmp'), TMPDIR: path.join(home, 'tmp'),
};
for (const dir of Object.values(locations)) fs.mkdirSync(dir, { recursive: true });
const guard = fileURLToPath(new URL('./scripts/test-loopback.cjs', import.meta.url));
Object.assign(process.env, locations, { NODE_OPTIONS: `--require "${guard.replaceAll('\\', '/')}"` });

export const testSettings = {
  // The browser and timing fixtures share the machine with native subprocesses.
  testTimeout: 20_000,
  maxWorkers: 3,
  setupFiles: [guard, path.join(import.meta.dirname, 'packages/core/test/browser.setup.ts')],
  env: {
    ...(headless ? { TEST_CHROMIUM: headless } : {}),
    FAVILLA_HOME: home,
    // Sessions sealed at rest take a fixed test key, so no test asks Windows (DPAPI) for one or leaves key files behind.
    FAVILLA_TEST_DATA_KEY: Buffer.alloc(32, 1).toString('base64'),
    // Folder snapshots (a git process after every turn, still running as a test removes its folder) are tested on
    // their own in shadow.test.ts and stay off elsewhere.
    FAVILLA_FOLDER_SNAPSHOTS: '0',
  },
};
