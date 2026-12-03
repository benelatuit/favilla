import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRuntime } from '../src/runtime';

/** A real, isolated session whose only configured provider is the test's local adapter. */
export function draftSessionFixture(baseUrl = 'http://127.0.0.1:9/v1') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'draft-session-'));
  const cwd = path.join(root, 'work'), home = path.join(root, 'home');
  fs.mkdirSync(cwd); fs.mkdirSync(home);
  const previous = process.env.FAVILLA_HOME;
  process.env.FAVILLA_HOME = home;
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ model: 'fake/m1', tools: 'favilla', confine: true, languageServers: false, proxy: false,
    providers: { fake: { api: 'openai-chat', auth: 'none', local: true, baseUrl, models: { m1: { contextWindow: 64000, family: 'gpt' } } } } }));
  const rt = createRuntime(cwd, { interactive: false });
  return { cwd, rt, async close() {
    await rt.shutdown();
    if (previous === undefined) delete process.env.FAVILLA_HOME; else process.env.FAVILLA_HOME = previous;
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } };
}

export const usage = { input: 500, output: 10, cacheRead: 0, cacheWrite: 0, reasoning: 0 };
