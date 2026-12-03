import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { relatedCommand } from '../src/tools/check';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'favilla-related-'));

describe('check, related tests only', () => {
  it('pytest: the test files named after a changed module or importing it', () => {
    const root = tmp();
    fs.mkdirSync(path.join(root, 'pkg'));
    fs.mkdirSync(path.join(root, 'tests'));
    fs.writeFileSync(path.join(root, 'pkg', 'calc.py'), 'def add(a, b):\n    return a + b\n');
    fs.writeFileSync(path.join(root, 'tests', 'test_math.py'), 'from pkg.calc import add\n\ndef test_add():\n    assert add(1, 2) == 3\n');
    fs.writeFileSync(path.join(root, 'tests', 'test_calc.py'), 'def test_nothing():\n    pass\n');
    fs.writeFileSync(path.join(root, 'tests', 'test_other.py'), 'import json\n\ndef test_json():\n    assert json.dumps(1) == "1"\n');
    const r = relatedCommand({ name: 'test', command: 'python -m pytest -q', runner: 'pytest' }, root, [path.join(root, 'pkg', 'calc.py')]);
    expect(r?.command).toMatch(/^python -m pytest -q /);
    expect(r?.command).toContain('"tests/test_math.py"');
    expect(r?.command).toContain('"tests/test_calc.py"');
    expect(r?.command).not.toContain('test_other');
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('go: the changed packages; vitest and jest: their own related modes; others: none', () => {
    const root = path.resolve('/work/app');
    expect(relatedCommand({ name: 'test', command: 'go test ./...', runner: 'go' }, root, [path.join(root, 'store', 'db.go'), path.join(root, 'store', 'cache.go')])?.command).toBe('go test ./store');
    expect(relatedCommand({ name: 'test', command: 'npm run --silent test', runner: 'vitest' }, root, [path.join(root, 'src', 'a.ts')])?.command).toBe('npx --no-install vitest related --run "src/a.ts"');
    expect(relatedCommand({ name: 'test', command: 'npm run --silent test', runner: 'jest' }, root, [path.join(root, 'src', 'a.ts')])?.command).toBe('npx --no-install jest --findRelatedTests "src/a.ts" --passWithNoTests');
    expect(relatedCommand({ name: 'test', command: 'cargo test --quiet', runner: 'cargo' }, root, [path.join(root, 'src', 'lib.rs')])).toBeNull();
    expect(relatedCommand({ name: 'types', command: 'npx tsc --noEmit' }, root, [path.join(root, 'src', 'a.ts')])).toBeNull();
  });

  it('go: includes 1-hop importing packages from the same go.mod module', () => {
    const root = tmp();
    try {
      fs.writeFileSync(path.join(root, 'go.mod'), 'module example.com/app\n\ngo 1.24\n');
      fs.mkdirSync(path.join(root, 'store'));
      fs.mkdirSync(path.join(root, 'api'));
      fs.mkdirSync(path.join(root, 'util'));
      fs.writeFileSync(path.join(root, 'store', 'db.go'), 'package store\n');
      fs.writeFileSync(path.join(root, 'api', 'server.go'), 'package api\nimport "example.com/app/store"\n');
      fs.writeFileSync(path.join(root, 'util', 'str.go'), 'package util\n');
      const r = relatedCommand({ name: 'test', command: 'go test ./...', runner: 'go' }, root, [path.join(root, 'store', 'db.go')]);
      expect(r?.command).toBe('go test ./api ./store');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('node-test and cargo workspaces narrow to affected tests/crates without breaking single-crate repos', () => {
    const nodeRoot = tmp();
    const cargoRoot = tmp();
    try {
      fs.mkdirSync(path.join(nodeRoot, 'src'));
      fs.mkdirSync(path.join(nodeRoot, 'test'));
      fs.writeFileSync(path.join(nodeRoot, 'src', 'router.mjs'), 'export function match() {}\n');
      fs.writeFileSync(path.join(nodeRoot, 'test', 'router.test.mjs'), 'import { match } from "../src/router.mjs";\n');
      fs.writeFileSync(path.join(nodeRoot, 'test', 'other.test.mjs'), 'import assert from "node:assert";\n');
      const nr = relatedCommand({ name: 'test', command: 'npm run --silent test', runner: 'node-test' }, nodeRoot, [path.join(nodeRoot, 'src', 'router.mjs')]);
      expect(nr?.command).toBe('node --test "test/router.test.mjs"');

      fs.writeFileSync(path.join(cargoRoot, 'Cargo.toml'), '[workspace]\nmembers = ["crates/core", "crates/cli"]\n');
      fs.mkdirSync(path.join(cargoRoot, 'crates', 'core', 'src'), { recursive: true });
      fs.writeFileSync(path.join(cargoRoot, 'crates', 'core', 'Cargo.toml'), '[package]\nname = "demo-core"\nversion = "0.1.0"\n');
      fs.writeFileSync(path.join(cargoRoot, 'crates', 'core', 'src', 'lib.rs'), 'pub fn x() {}\n');
      const cr = relatedCommand({ name: 'test', command: 'cargo test --quiet', runner: 'cargo' }, cargoRoot, [path.join(cargoRoot, 'crates', 'core', 'src', 'lib.rs')]);
      expect(cr?.command).toBe('cargo test --quiet -p "demo-core"');
    } finally {
      fs.rmSync(nodeRoot, { recursive: true, force: true });
      fs.rmSync(cargoRoot, { recursive: true, force: true });
    }
  });
});
