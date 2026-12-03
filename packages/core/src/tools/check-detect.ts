import fs from 'node:fs';
import path from 'node:path';
import { isWindows, toForward } from '../util/paths';
import { cleanTerminal, oneLine } from '../util/text';
import { peekWarmImporters } from './codeindex';
import type { ShellInfo } from './shell';

export type CheckName = 'types' | 'lint' | 'test' | 'build';

export interface Check {
  name: CheckName;
  command: string;
  /** Test runners whose name filter is known. */
  runner?: 'pytest' | 'go' | 'cargo' | 'vitest' | 'jest' | 'node-test';
  /** Direct invocation prefix for hoisted monorepo JS runners (e.g. `node ../../node_modules/vitest/vitest.mjs`). */
  bin?: string;
  /** Absolute path to hoisted runner JS entry when resolved on disk (survives `beforeTree` even when hoisted above `cwd`). */
  binAbs?: string;
}

const ORDER: CheckName[] = ['types', 'lint', 'test', 'build'];
const MAX_PROBLEMS = 30;

function readJson(file: string): any {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

export function readTextSafe(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

export function quoteFor(kind: ShellInfo['kind']): (s: string) => string {
  if (kind === 'pwsh' || kind === 'powershell') return (s) => `'${s.replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&')}'`;
  if (kind === 'cmd') return (s) => s.split('%').map((part) => `"${part.replace(/\\+$/, '$&$&')}"`).join('^%');
  return (s) => `"${s.replace(/(["\\$`])/g, '\\$1')}"`;
}

export const posixQuote = quoteFor('bash');

function detectPm(root: string): 'pnpm' | 'yarn' | 'bun' | 'npm' {
  let dir = root;
  for (let depth = 0; depth < 5; depth++) {
    if (fs.existsSync(path.join(dir, 'pnpm-lock.yaml')) || fs.existsSync(path.join(dir, 'pnpm-workspace.yaml'))) return 'pnpm';
    if (fs.existsSync(path.join(dir, 'yarn.lock'))) return 'yarn';
    if (fs.existsSync(path.join(dir, 'bun.lockb')) || fs.existsSync(path.join(dir, 'bun.lock'))) return 'bun';
    if (fs.existsSync(path.join(dir, 'package-lock.json'))) return 'npm';
    const up = path.dirname(dir);
    if (up === dir || fs.existsSync(path.join(dir, '.git'))) break;
    dir = up;
  }
  return 'npm';
}

export function findHoistedNodeBin(root: string, pkgBinRel: string): string | null {
  let dir = root;
  for (let depth = 0; depth < 6; depth++) {
    const jsEntry = path.join(dir, 'node_modules', pkgBinRel);
    if (fs.existsSync(jsEntry)) return jsEntry;
    const up = path.dirname(dir);
    if (up === dir || fs.existsSync(path.join(dir, '.git'))) break;
    dir = up;
  }
  return null;
}

export function nodeBinCmd(root: string, absEntry: string): string {
  const rel = toForward(path.relative(root, absEntry));
  return `node ${/\s/.test(rel) ? `"${rel}"` : rel}`;
}

/** The checks a project declares: npm scripts, Python tool config, go.mod, Cargo.toml, Makefile targets. */
export function detectChecks(root: string): Check[] {
  const has = (f: string) => fs.existsSync(path.join(root, f));
  const found: Check[] = [];
  const add = (c: Check) => {
    if (!found.some((x) => x.name === c.name)) found.push(c);
  };

  const pkg = readJson(path.join(root, 'package.json'));
  if (pkg) {
    const pm = detectPm(root);
    const run = (script: string) => (pm === 'npm' ? `npm run --silent ${script}` : `${pm} run ${script}`);
    const scripts: Record<string, unknown> = pkg.scripts ?? {};
    const script = (name: string) => (typeof scripts[name] === 'string' && !/no test specified/.test(scripts[name] as string) ? (scripts[name] as string) : null);
    const typesScript = ['typecheck', 'type-check', 'check-types', 'types', 'tsc'].find(script);
    if (typesScript) add({ name: 'types', command: run(typesScript) });
    else if (has('tsconfig.json')) {
      if (has('node_modules/.bin/tsc') || has('node_modules/typescript')) add({ name: 'types', command: 'npx --no-install tsc --noEmit' });
      else {
        const hoisted = findHoistedNodeBin(path.dirname(root), 'typescript/bin/tsc');
        if (hoisted) add({ name: 'types', command: `${nodeBinCmd(root, hoisted)} --noEmit` });
      }
    }
    if (script('lint')) add({ name: 'lint', command: run('lint') });
    const test = script('test');
    if (test) {
      const bare = /^\s*(vitest|jest)(\s+run)?\s*$/.exec(test);
      const named = /\b(vitest|jest)\b/.exec(test);
      const nodeTest = !named && /\bnode\s+(?:[^\n]*\s)?--test\b/.test(test);
      const runner = bare ? (bare[1] as 'vitest' | 'jest') : named ? (named[1] as 'vitest' | 'jest') : nodeTest ? 'node-test' : undefined;
      const binAbs =
        runner === 'vitest'
          ? findHoistedNodeBin(root, 'vitest/vitest.mjs')
          : runner === 'jest'
            ? findHoistedNodeBin(root, 'jest/bin/jest.js')
            : null;
      add({
        name: 'test',
        command: run('test'),
        runner,
        ...(binAbs ? { bin: nodeBinCmd(root, binAbs), binAbs } : {}),
      });
    } else if (['vitest.config.ts', 'vitest.config.mts', 'vitest.config.cts', 'vitest.config.js', 'vitest.config.mjs', 'vitest.config.cjs'].some(has)) {
      const vitestBin = findHoistedNodeBin(root, 'vitest/vitest.mjs');
      if (vitestBin) {
        const bin = nodeBinCmd(root, vitestBin);
        add({ name: 'test', command: `${bin} run`, runner: 'vitest', bin, binAbs: vitestBin });
      }
    } else if (['jest.config.ts', 'jest.config.mts', 'jest.config.cts', 'jest.config.js', 'jest.config.mjs', 'jest.config.cjs'].some(has)) {
      const jestBin = findHoistedNodeBin(root, 'jest/bin/jest.js');
      if (jestBin) {
        const bin = nodeBinCmd(root, jestBin);
        add({ name: 'test', command: bin, runner: 'jest', bin, binAbs: jestBin });
      }
    }
    if (script('build')) add({ name: 'build', command: run('build') });
  }
  const pyproject = readTextSafe(path.join(root, 'pyproject.toml'));
  const python = isWindows ? 'python' : 'python3';
  const pyTests = has('pytest.ini') || /\[tool\.pytest/.test(pyproject) || has('conftest.py') || has('tests') || has('test') || (safeList(root).some((f) => /^test_.*\.py$|_test\.py$/.test(f)));
  if (pyTests && (pyproject || has('setup.py') || has('setup.cfg') || has('requirements.txt') || has('pytest.ini') || safeList(root).some((f) => f.endsWith('.py')))) {
    add({ name: 'test', command: `${python} -m pytest -q`, runner: 'pytest' });
  }
  if (has('mypy.ini') || /\[tool\.mypy\]/.test(pyproject)) add({ name: 'types', command: `${python} -m mypy .` });
  else if (has('pyrightconfig.json') || /\[tool\.pyright\]/.test(pyproject)) add({ name: 'types', command: 'pyright' });
  if (has('ruff.toml') || has('.ruff.toml') || /\[tool\.ruff/.test(pyproject)) add({ name: 'lint', command: `${python} -m ruff check .` });
  else if (has('.flake8')) add({ name: 'lint', command: `${python} -m flake8` });

  if (has('go.mod')) {
    add({ name: 'types', command: 'go vet ./...' });
    add({ name: 'test', command: 'go test ./...', runner: 'go' });
  }
  if (has('Cargo.toml')) {
    add({ name: 'types', command: 'cargo check --quiet --message-format=short' });
    add({ name: 'test', command: 'cargo test --quiet', runner: 'cargo' });
  }
  const make = readTextSafe(path.join(root, 'Makefile'));
  for (const target of ['test', 'lint'] as const) if (new RegExp(`^${target}:`, 'm').test(make)) add({ name: target, command: `make ${target}` });

  return found.sort((a, b) => ORDER.indexOf(a.name) - ORDER.indexOf(b.name));
}

function safeList(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

export function hasProjectManifest(dir: string): boolean {
  return safeList(dir).some(f => /^(?:package\.json|pyproject\.toml|setup\.(?:py|cfg)|pytest\.ini|tox\.ini|requirements\.txt|Cargo\.toml|go\.mod|pom\.xml|build\.gradle(?:\.kts)?|CMakeLists\.txt|Makefile)$|\.(?:sln|csproj)$/i.test(f));
}

/** The test command narrowed to a folder inside the project, or null when the runner cannot be narrowed. */
export function folderCommand(c: Check, within: string, filter: string | undefined, quote: (s: string) => string): { command: string; scope: string } | null {
  const pkg = `./${within}/...`;
  const goTarget = /^[\w./-]+$/.test(pkg) ? pkg : quote(pkg);
  if (c.name !== 'test') {
    if (c.name === 'types' || c.name === 'lint') {
      const scope = `${c.name} in ${within}`;
      if (c.command === 'go vet ./...') return { command: `go vet ${goTarget}`, scope };
      if (/^(?:(?:python3? -m )?(?:ruff check|mypy)|npx --no-install eslint) \.$/.test(c.command))
        return { command: `${c.command.slice(0, -1)}${quote(within.startsWith('-') ? `./${within}` : within)}`, scope };
    }
    return null;
  }
  const scope = `tests in ${within}`;
  const named = filter ? ` -t ${quote(filter)}` : '';
  switch (c.runner) {
    case 'go':
      return { command: withFilter(c, filter, quote).replace('./...', () => goTarget), scope };
    case 'pytest':
      return { command: `${withFilter(c, filter, quote)} ${quote(within)}`, scope };
    case 'vitest':
      return { command: `${c.bin ?? 'npx --no-install vitest'} run ${quote(within)}${named}`, scope };
    case 'jest':
      return { command: `${c.bin ?? 'npx --no-install jest'} ${quote(within)}${named}`, scope };
    default:
      return null;
  }
}

export function relatedCommand(c: Check, root: string, changed: string[], quote = posixQuote): { command: string; scope: string } | null {
  if (c.name !== 'test' || !changed.length) return null;
  const rel = changed.map((f) => path.relative(root, f).replace(/\\/g, '/')).filter((f) => f && !f.startsWith('..'));
  if (!rel.length) return null;
  switch (c.runner) {
    case 'vitest':
      return { command: `${c.bin ?? 'npx --no-install vitest'} related --run ${rel.map(quote).join(' ')}`, scope: `tests importing ${rel.length} changed file${rel.length === 1 ? '' : 's'}` };
    case 'jest':
      return { command: `${c.bin ?? 'npx --no-install jest'} --findRelatedTests ${rel.map(quote).join(' ')} --passWithNoTests`, scope: `tests importing ${rel.length} changed file${rel.length === 1 ? '' : 's'}` };
    case 'go': {
      const pkgs = new Set(rel.filter((f) => f.endsWith('.go')).map((f) => pkgDir(f)));
      if (!pkgs.size) return null;
      const modMatch = /^\s*module\s+(\S+)/m.exec(readTextSafe(path.join(root, 'go.mod')));
      if (modMatch) {
        const modPath = modMatch[1].replace(/\/+$/, '');
        const importTargets = [...pkgs].map((p) => (p === '.' ? modPath : `${modPath}/${p.replace(/^\.\//, '')}`));
        for (const goFile of findMatchingFiles(root, (n) => n.endsWith('.go'))) {
          const dir = pkgDir(goFile);
          if (pkgs.has(dir)) continue;
          const text = readTextSafe(path.join(root, goFile));
          if (importTargets.some((imp) => text.includes(`"${imp}"`))) pkgs.add(dir);
        }
      }
      const list = [...pkgs].sort();
      return { command: `go test ${list.join(' ')}`, scope: `${list.length} changed/importing Go package${list.length === 1 ? '' : 's'}` };
    }
    case 'pytest': {
      const tests = new Set<string>();
      const stems = new Set<string>();
      const changedPy = rel.filter((f) => f.endsWith('.py'));
      for (const f of changedPy) {
        const base = path.posix.basename(f, '.py');
        if (/^test_|_test$/.test(base)) tests.add(f);
        else stems.add(base);
      }
      if (stems.size) {
        for (const f of changedPy) {
          for (const imp of peekWarmImporters(root, f, [...stems]) ?? []) {
            if (imp.endsWith('.py')) {
              const b = path.posix.basename(imp, '.py');
              if (/^test_|_test$/.test(b)) tests.add(imp);
              else stems.add(b);
            }
          }
        }
        for (const t of findTests(root)) {
          const name = path.posix.basename(t, '.py').replace(/^test_|_test$/g, '');
          if (stems.has(name)) tests.add(t);
          else {
            const text = readTextSafe(path.join(root, t));
            if ([...stems].some((s) => new RegExp(`^\\s*(?:from\\s+[\\w.]*\\b${escapeRe(s)}\\b|import\\s+[\\w.]*\\b${escapeRe(s)}\\b)`, 'm').test(text))) tests.add(t);
          }
        }
      }
      return tests.size ? { command: `${c.command} ${[...tests].map(quote).join(' ')}`, scope: `${tests.size} test file${tests.size === 1 ? '' : 's'} for the changed modules` } : null;
    }
    case 'node-test': {
      const tests = new Set<string>();
      const stems = new Set<string>();
      const isNodeTest = (n: string) => /(?:^|\.)(?:test|spec)\.[cm]?[jt]s$/i.test(n);
      const changedJs = rel.filter((x) => /\.[cm]?[jt]s$/i.test(x));
      const addSourceStem = (f: string) => {
        const base = path.posix.basename(f);
        if (isNodeTest(base)) {
          tests.add(f);
          return;
        }
        const stem = base.replace(/\.[cm]?[jt]s$/i, '');
        stems.add(stem);
        if (stem === 'index') {
          const parent = path.posix.basename(path.posix.dirname(f));
          if (parent && parent !== '.') stems.add(parent);
        }
      };
      for (const f of changedJs) addSourceStem(f);
      if (stems.size) {
        for (const f of changedJs) {
          for (const imp of peekWarmImporters(root, f, [...stems]) ?? []) {
            if (/\.[cm]?[jt]s$/i.test(imp)) addSourceStem(imp);
          }
        }
        const allJs = findMatchingFiles(root, (n) => /\.[cm]?[jt]s$/i.test(n));
        const seedStems = [...stems];
        for (const f of allJs) {
          if (isNodeTest(path.posix.basename(f))) continue;
          const text = readTextSafe(path.join(root, f));
          if (seedStems.some((s) => new RegExp(`['"][^'"]*\\b${escapeRe(s)}(?:\\.[cm]?[jt]s)?['"]`).test(text))) {
            addSourceStem(f);
          }
        }
        for (const t of allJs) {
          if (!isNodeTest(path.posix.basename(t))) continue;
          const stem = path.posix.basename(t).replace(/(?:\.(?:test|spec))?\.[cm]?[jt]s$/i, '');
          if (stems.has(stem)) tests.add(t);
          else {
            const text = readTextSafe(path.join(root, t));
            if ([...stems].some((s) => new RegExp(`['"][^'"]*(?:^|/)${escapeRe(s)}(?:\\.[cm]?[jt]s)?['"]`).test(text))) tests.add(t);
          }
        }
      }
      return tests.size ? { command: `node --test ${[...tests].sort().map(quote).join(' ')}`, scope: `${tests.size} node test file${tests.size === 1 ? '' : 's'} for the changed modules` } : null;
    }
    case 'cargo': {
      const rootCargo = readTextSafe(path.join(root, 'Cargo.toml'));
      if (!/^\s*\[workspace\]/m.test(rootCargo)) return null;
      if (rel.some((f) => f === 'Cargo.toml' || f === 'Cargo.lock')) return null;
      const crates = new Set<string>();
      for (const f of rel.filter((x) => x.endsWith('.rs') || x.endsWith('/Cargo.toml'))) {
        let dir = path.dirname(path.join(root, f));
        while (dir.length > root.length && dir.startsWith(root)) {
          const manifest = path.join(dir, 'Cargo.toml');
          if (fs.existsSync(manifest)) {
            const nameMatch = /^\s*\[package\][\s\S]*?^\s*name\s*=\s*"([^"]+)"/m.exec(readTextSafe(manifest));
            if (nameMatch) crates.add(nameMatch[1]);
            break;
          }
          const up = path.dirname(dir);
          if (up === dir) break;
          dir = up;
        }
      }
      if (!crates.size) return null;
      const seedCrates = [...crates];
      for (const manifestRel of findMatchingFiles(root, (n) => n === 'Cargo.toml')) {
        if (manifestRel === 'Cargo.toml') continue;
        const body = readTextSafe(path.join(root, manifestRel));
        const pkgName = /^\s*\[package\][\s\S]*?^\s*name\s*=\s*"([^"]+)"/m.exec(body)?.[1];
        if (!pkgName || crates.has(pkgName)) continue;
        if (seedCrates.some((dep) => new RegExp(`^\\s*${escapeRe(dep)}\\s*=`, 'm').test(body) || new RegExp(`package\\s*=\\s*"${escapeRe(dep)}"`).test(body))) {
          crates.add(pkgName);
        }
      }
      const flags = [...crates].sort().map((n) => `-p ${quote(n)}`).join(' ');
      return { command: `${c.command} ${flags}`, scope: `${crates.size} changed/dependent Cargo workspace crate${crates.size === 1 ? '' : 's'}` };
    }
    default:
      return null;
  }
}

function pkgDir(relFile: string): string {
  const dir = path.posix.dirname(relFile);
  return dir === '.' ? '.' : `./${dir}`;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function findMatchingFiles(root: string, pred: (name: string) => boolean): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (out.length >= 2000 || depth > 8) return;
    for (const e of safeEntries(dir)) {
      if (e.name.startsWith('.') || e.name === 'node_modules' || e.name === 'vendor' || e.name === '__pycache__' || e.name === 'venv' || e.name === 'env' || e.name === 'build' || e.name === 'dist' || e.name === 'target') continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full, depth + 1);
      else if (pred(e.name)) out.push(path.relative(root, full).replace(/\\/g, '/'));
    }
  };
  walk(root, 0);
  return out;
}

function findTests(root: string): string[] {
  return findMatchingFiles(root, (n) => /^test_.*\.py$|_test\.py$/.test(n));
}

function safeEntries(dir: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

export function withFilter(c: Check, filter: string | undefined, quote: (s: string) => string): string {
  if (!filter || c.name !== 'test') return c.command;
  switch (c.runner) {
    case 'pytest':
      return `${c.command} -k ${quote(filter)}`;
    case 'go':
      return `${c.command} -run ${quote(filter)}`;
    case 'cargo':
      return `${c.command} ${quote(filter)}`;
    case 'vitest':
      return `${c.bin ?? 'npx --no-install vitest'} run -t ${quote(filter)}`;
    case 'jest':
      return `${c.bin ?? 'npx --no-install jest'} -t ${quote(filter)}`;
    case 'node-test':
      return `node --test --test-name-pattern ${quote(filter)}`;
    default:
      return c.command;
  }
}

const PROBLEM = [
  /^\s*(?:FAIL(?:ED)?|ERROR)\b/,
  /[\w./\\-]+\.\w+\(\d+,\d+\): error/,
  /[\w./\\-]+\.\w+:\d+(?::\d+)?(?: -)?:?\s.*\b(?:error|Error|fail|FAIL)\b/,
  /^\s*(?:--- FAIL|panicked at|thread '.*' panicked|AssertionError|Error: |TypeError: |ReferenceError: |SyntaxError: |E\s{3})/,
  /^\s*[×✗✖]\s/,
  /^\s*not ok \d+\b/,
];

const SUMMARY =
  /\b\d+ (?:passed|failed|errors?|tests?|warnings?|problems?)\b|^Tests?:|Test Files|Found \d+ errors?|^ok\s|^FAIL\s|test result:|^# (?:tests|pass|fail) \d+\b|ℹ (?:tests|pass|fail) \d+\b/;

const BLOCK_START =
  /^\s*(?:--- FAIL:|panic:|●\s|_{3,} .+ _{3,}$|thread '.*' panicked|FAIL\s+\S+\.(?:test|spec)\.[cm]?[jt]sx?\b|[✖✗×]\s+(?!failing tests\b)\S|not ok \d+\b)/;
const BLOCK_END =
  /^\s*(?:--- (?:PASS|FAIL|SKIP)|=== (?:RUN|PAUSE|CONT)|ok\s|FAIL\s*$|FAIL\t|PASS\s*$|_{3,} |={3,}|Test Files|Tests:|ℹ\s+(?:tests|suites|pass|fail)\b|[✔✓]\s|\d+\.\.\d+\s*$|# (?:tests|pass|fail|Subtest)\b)/;

export function failureBlocks(output: string, max = 3000): string {
  const lines = cleanTerminal(output).split(/\r?\n/);
  const blocks: string[] = [];
  let used = 0;
  for (let i = 0; i < lines.length; i++) {
    if (!BLOCK_START.test(lines[i])) continue;
    const block = [lines[i]];
    for (let j = i + 1; j < lines.length && block.length < 14 && !BLOCK_END.test(lines[j]) && !BLOCK_START.test(lines[j]); j++) if (lines[j].trim()) block.push(lines[j]);
    const text = block.map((l) => oneLine(l.trimEnd(), 240)).join('\n');
    if (used + text.length > max) break;
    blocks.push(text);
    used += text.length;
  }
  return blocks.join('\n\n');
}

export function readOutput(output: string): { problems: string[]; summary?: string } {
  const lines = cleanTerminal(output).split(/\r?\n/).map((l) => l.trimEnd());
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const l of lines) {
    if (problems.length >= MAX_PROBLEMS) break;
    const t = l.trim();
    if (!t || seen.has(t) || !PROBLEM.some((re) => re.test(l))) continue;
    seen.add(t);
    problems.push(oneLine(t, 300));
  }
  let summary: string | undefined;
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 60) && !summary; i--) {
    const t = lines[i].trim();
    if (t && SUMMARY.test(t)) summary = oneLine(t, 200);
  }
  return { problems, summary };
}
