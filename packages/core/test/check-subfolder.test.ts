import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { checkTool } from '../src/tools/check';
import { detectShell } from '../src/tools/shell';
import type { ToolContext } from '../src/tools/types';

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'scoped-check-')); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

function put(file: string, content: string) {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), content);
}
function check(input: Parameters<typeof checkTool.execute>[0]) {
  return checkTool.execute(input, { cwd: root, shell: detectShell(), signal: new AbortController().signal,
    config: {}, outputDir: path.join(root, '.out'), callId: 'scoped', progress() {} } as unknown as ToolContext);
}

it('runs pytest from the enclosing package with its import path first', async () => {
  put('pyproject.toml', '[tool.pytest.ini_options]\n');
  put('library/__init__.py', '');
  put('library/store.py', 'value = 42\n');
  put('tests/test_store.py', `import os\nfrom pathlib import Path\nfrom library.store import value\ndef test_value():\n    assert value == 42\n    assert Path(os.environ['PYTHONPATH'].split(os.pathsep)[0]) == Path.cwd() == Path(__file__).resolve().parents[1]\n`);
  put('other/test_bad.py', 'assert False\n');
  const r = await check({ only: ['test'], path: 'tests' });
  expect(r.isError, r.content).toBe(false);
  expect(r.content).toMatch(/pytest -q ["']tests["']/);
});

it('vets the requested Go subtree without hiding failures in the full check', async () => {
  put('go.mod', 'module example.org/scoped\n\ngo 1.20\n');
  put('sub/ok.go', 'package sub\n');
  put('other/broken.go', 'package other\nvar bad = undefinedName\n');
  const r = await check({ only: ['types', 'lint'], path: 'sub' });
  expect(r.isError, r.content).toBe(false);
  expect(r.content).toContain('go vet ./sub/...');
  expect((await check({ only: ['types'] })).isError).toBe(true);
}, 60_000);
