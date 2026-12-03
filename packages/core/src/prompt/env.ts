import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as nextTick } from 'node:timers/promises';
import { capture } from '../util/proc';
import { appPath, ensureDir, toForward } from '../util/paths';
import { fileListLabels } from '../util/file-list';
import type { ShellInfo } from '../tools/shell';
import { ripgrepPath } from '../tools/ripgrep';
import { extractPublicSymbols } from '../tools/diagnostics';
import { isCode } from '../agent/turn-checks';

const HEAVY = new Set(['node_modules', '.git', '.venv', 'venv', '__pycache__', 'dist', 'build', 'target', '.next', '.turbo', '.cache', 'coverage', '.idea', '.vs']);

/** Files that mark a folder as a code project. */
const CODE_MARKERS = new Set(['package.json', 'pyproject.toml', 'requirements.txt', 'setup.py', 'go.mod', 'Cargo.toml', 'pom.xml', 'build.gradle', 'build.gradle.kts', 'Makefile', 'CMakeLists.txt', 'deno.json', 'composer.json', 'Gemfile']);

function marksCode(dir: string): boolean {
  try {
    const files = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile());
    // A program's own source counts from one file (a main.go); styles and shell scripts sit beside documents too.
    return files.some((e) => CODE_MARKERS.has(e.name) || /\.(?:sln|csproj)$/.test(e.name) || (isCode(e.name) && !/\.(?:css|scss|sass|less|sql|sh|bash|zsh|ps1|psm1|bat|cmd)$/i.test(e.name)));
  } catch {
    return false;
  }
}

/**
 * A folder of code: a project marker or a source file at its top, or in a folder just under it (a workspace of several
 * projects). A .git folder alone does not make one: folders of documents are repositories too.
 */
export function isCodeProject(cwd: string): boolean {
  if (marksCode(cwd)) return true;
  try {
    return fs
      .readdirSync(cwd, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !HEAVY.has(e.name))
      .slice(0, 40)
      .some((e) => marksCode(path.join(cwd, e.name)));
  } catch {
    return false;
  }
}

/** The folder is inside a git repository (a .git folder or file here or above). */
export function inGitRepo(cwd: string): boolean {
  return hasGitMarker(cwd, false);
}

function hasGitMarker(cwd: string, includeHead: boolean): boolean {
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, '.git')) || (includeHead && fs.existsSync(path.join(dir, 'HEAD')))) return true;
    if (path.dirname(dir) === dir) return false;
  }
}

/** A negative result saves a Git process. Let Git decide for explicit worktrees, gitfiles and bare repositories. */
export function mayHaveGitWorktree(cwd: string): boolean {
  if (process.env.GIT_DIR || process.env.GIT_WORK_TREE) return true;
  try {
    return hasGitMarker(fs.realpathSync.native(cwd), true);
  } catch {
    return true;
  }
}

interface ToolchainCache {
  at: number;
  versions: Record<string, string>;
}

const PROBES: [string, string, string[]][] = [
  ['node', 'node', ['--version']],
  ['npm', 'npm', ['--version']],
  ['pnpm', 'pnpm', ['--version']],
  ['bun', 'bun', ['--version']],
  ['python', 'python', ['--version']],
  ['uv', 'uv', ['--version']],
  ['go', 'go', ['version']],
  ['rustc', 'rustc', ['--version']],
  // A plain `java -version` commits the default first heap, a 64th of the memory: 866 MB on a 64 GB machine for a
  // version string. A small first heap and the serial collector bring it to 33 MB (2026-11-13).
  ['java', 'java', ['-Xms8m', '-XX:+UseSerialGC', '-version']],
  ['dotnet', 'dotnet', ['--version']],
  ['git', 'git', ['--version']],
  ['docker', 'docker', ['--version']],
  // Document and media tools: on the general suite half the sessions spent calls finding out which were there
  // (2026-11-06).
  ['ffmpeg', 'ffmpeg', ['-version']],
  ['ImageMagick', 'magick', ['-version']],
  ['exiftool', 'exiftool', ['-ver']],
  ['pandoc', 'pandoc', ['--version']],
];

/** Python packages for documents, data and pictures, by import name, with the name people install them by. */
const PY_PACKAGES: [string, string][] = [
  ['openpyxl', 'openpyxl'],
  ['docx', 'python-docx'],
  ['pptx', 'python-pptx'],
  ['PIL', 'Pillow'],
  ['matplotlib', 'matplotlib'],
  ['pandas', 'pandas'],
  ['numpy', 'numpy'],
  ['pypdf', 'pypdf'],
  ['fitz', 'PyMuPDF'],
  ['pdfplumber', 'pdfplumber'],
  ['reportlab', 'reportlab'],
];

/** Probes running now, by cache file: a session start asks twice at once (the environment and the folder's facts). */
const probing = new Map<string, Promise<Record<string, string>>>();

/** Versions of common toolchains, and python's document packages, cached for a day so sessions start fast. */
function toolchains(): Promise<Record<string, string>> {
  const file = appPath('cache', 'toolchains2.json');
  try {
    const c = JSON.parse(fs.readFileSync(file, 'utf8')) as ToolchainCache;
    if (Date.now() - c.at < 24 * 3600_000) return Promise.resolve(c.versions);
  } catch {
    /* no cache */
  }
  // Both callers missed the cache and each ran every probe: two JVMs and 74 processes for one start (2026-11-13).
  let job = probing.get(file);
  if (!job) {
    job = probeToolchains(file).finally(() => probing.delete(file));
    probing.set(file, job);
  }
  return job;
}

async function probeToolchains(file: string): Promise<Record<string, string>> {
  const probed: Record<string, string> = {};
  let pythonPackages = '';
  const probes: Promise<void>[] = [];
  for (const [name, cmd, args] of PROBES) {
    probes.push(
      (async () => {
        // npm and pnpm are batch files on Windows, which Node starts only through cmd: started directly they failed
        // with EINVAL and were never listed.
        const r = process.platform === 'win32' && ['npm', 'pnpm'].includes(cmd)
          ? await capture('cmd.exe', ['/d', '/s', '/c', `${cmd}.cmd ${args.join(' ')}`], { timeoutMs: 4000 })
          : await capture(cmd, args, { timeoutMs: 4000 });
        const text = `${r.stdout}\n${r.stderr}`;
        const m = /(\d+\.\d+(?:\.\d+)?)/.exec(text);
        if (r.code === 0 && m) probed[name] = m[1];
        else if (name === 'java' && m) probed[name] = m[1];
        // Python is ready. Its package lookup need not wait for the other version processes.
        if (name === 'python' && probed.python) {
          const code = `import importlib.util as u\nprint(' '.join(n for n in ${JSON.stringify(PY_PACKAGES.map(([m]) => m))} if u.find_spec(n)))`;
          const result = await capture('python', ['-c', code], { timeoutMs: 8000 });
          const found = new Set(result.code === 0 ? result.stdout.trim().split(/\s+/) : []);
          pythonPackages = PY_PACKAGES.filter(([m]) => found.has(m)).map(([, n]) => n).join(', ');
        }
      })(),
    );
    // Starting a process holds the thread tens of milliseconds on Windows: twelve started in one go held the desktop
    // engine 431 ms. They still run side by side.
    await new Promise((r) => setImmediate(r));
  }
  await Promise.all(probes);
  const versions: Record<string, string> = {};
  for (const [name] of PROBES) {
    if (probed[name]) versions[name] = probed[name];
  }
  if (pythonPackages) versions['python packages'] = pythonPackages;
  try {
    ensureDir(path.dirname(file));
    fs.writeFileSync(file, JSON.stringify({ at: Date.now(), versions }));
  } catch {
    /* cache is optional */
  }
  return versions;
}

/** The branch from the `## ` line of `git status --branch`: '' when detached, undefined when the line is not understood. */
function branchOf(header: string): string | undefined {
  const name = /^## (?:(?:No commits yet|Initial commit) on )?([^\s]+?)(?:\.\.\..*)?$/.exec(header)?.[1];
  return header === '## HEAD (no branch)' ? '' : name?.startsWith('refs/') ? undefined : name;
}

/**
 * The folder's branch ('' when detached) and how many files differ from the last commit, untracked ones counted;
 * null outside a repository. One `git status`, for the welcome page to say where a new session starts.
 */
export async function folderGit(cwd: string): Promise<{ branch: string; changed: number } | null> {
  const r = await capture('git', ['status', '--porcelain=v1', '-uall', '--branch', '--no-ahead-behind'], { cwd, timeoutMs: 6000 });
  if (r.code !== 0) return null;
  const [header = '', ...lines] = r.stdout.split('\n');
  return { branch: branchOf(header.trimEnd()) ?? '', changed: lines.filter(Boolean).length };
}

async function git(cwd: string): Promise<string[]> {
  if (!mayHaveGitWorktree(cwd)) return ['Git: not a repository'];
  const rootJob = capture('git', ['rev-parse', '--show-toplevel'], { cwd, timeoutMs: 4000 });
  // Porcelain adds the branch on its own line. Reuse the scan and skip the ahead/behind walk, which the note never shows.
  // Stagger process starts across ticks while overlapping rev-parse, status, and log instead of waiting serially on rev-parse.
  await nextTick();
  const withBranch = capture('git', ['status', '--porcelain=v1', '-uall', '--branch', '--no-ahead-behind'], { cwd, timeoutMs: 6000 });
  await nextTick();
  const logJob = capture('git', ['log', '--oneline', '-n', '5', '--no-decorate'], { cwd, timeoutMs: 4000 });
  const root = await rootJob;
  if (root.code !== 0) {
    await Promise.allSettled([withBranch, logJob]);
    return ['Git: not a repository'];
  }
  const status = await withBranch;
  const firstEnd = status.stdout.indexOf('\n');
  const header = firstEnd < 0 ? '' : status.stdout.slice(0, firstEnd).trimEnd();
  let branch = branchOf(header);
  let raw = status.stdout.slice(firstEnd + 1);
  if (status.code !== 0 || branch === undefined) {
    // Older Git versions and unusual HEADs still use the original commands.
    const [head, changes] = await Promise.all([
      capture('git', ['branch', '--show-current'], { cwd, timeoutMs: 4000 }),
      capture('git', ['status', '--porcelain=v1', '-uall'], { cwd, timeoutMs: 6000 }),
    ]);
    branch = head.stdout.trim();
    raw = changes.stdout;
  }
  const log = await logJob;
  const lines = raw.split('\n').filter(Boolean);
  const changed = lines.filter((l) => !l.startsWith('??'));
  const untracked = lines.filter((l) => l.startsWith('??'));
  const out = [`Git: repository at ${toForward(root.stdout.trim())}, branch ${branch || '(detached)'}; ${changed.length} changed and ${untracked.length} untracked files`];
  if (lines.length) out.push(`  ${lines.slice(0, 12).map((l) => l.trim()).join('\n  ')}${lines.length > 12 ? `\n  … ${lines.length - 12} more` : ''}`);
  if (log.stdout.trim()) out.push(`Recent commits:\n  ${log.stdout.trim().split('\n').join('\n  ')}`);
  return out;
}

function projectFiles(cwd: string): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(cwd, { withFileTypes: true });
  } catch {
    return [];
  }
  const dirs = entries.filter((e) => e.isDirectory()).map((e) => `${e.name}/`).sort();
  const files = entries.filter((e) => e.isFile()).map((e) => e.name).sort();
  const all = [...dirs, ...files];
  const shown = all.slice(0, 50);
  const out = [`Top-level entries: ${fileListLabels(cwd, shown).join(', ')}${all.length > shown.length ? `, … (${all.length} total)` : ''}`];
  // Second-level module topology for multi-package / large codebases so Turn 1 never starts blind.
  const containers = ['packages', 'apps', 'cmd', 'internal', 'pkg', 'services', 'crates', 'modules', 'libs', 'src'];
  const submodules: string[] = [];
  for (const name of containers) {
    if (!dirs.includes(`${name}/`)) continue;
    try {
      const children = fs
        .readdirSync(path.join(cwd, name), { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !HEAVY.has(e.name))
        .map((e) => `${name}/${e.name}/`)
        .sort();
      submodules.push(...children);
    } catch {
      /* unreadable container dir */
    }
  }
  // Compact repositories keep their real source and test files one or two levels under src/, lib/, or tests/:
  // listing them (plus top-level exported symbols) spares Turn 1 blind directory/grep round-trips without bloating big repos.
  const nested: string[] = [];
  let overflow = false;
  const walk = (relDir: string, depth: number) => {
    if (overflow) return;
    let kids: fs.Dirent[];
    try {
      kids = fs.readdirSync(path.join(cwd, relDir), { withFileTypes: true });
    } catch {
      return;
    }
    for (const k of kids.sort((a, b) => a.name.localeCompare(b.name))) {
      if (k.name.startsWith('.') || HEAVY.has(k.name)) continue;
      const rel = `${relDir}/${k.name}`;
      if (k.isFile()) {
        nested.push(rel);
        if (nested.length > 48) {
          overflow = true;
          return;
        }
      } else if (k.isDirectory() && depth < 3) {
        walk(rel, depth + 1);
        if (overflow) return;
      }
    }
  };
  for (const e of entries.filter((d) => d.isDirectory() && !d.name.startsWith('.') && !HEAVY.has(d.name)).sort((a, b) => a.name.localeCompare(b.name))) {
    walk(e.name, 1);
    if (overflow) break;
  }
  if (!overflow && nested.length > 0) {
    let acc = '';
    let count = 0;
    for (const rel of nested) {
      const next = acc ? `${acc}, ${rel}` : rel;
      if (next.length > 860) break;
      acc = next;
      count++;
    }
    if (acc) out.push(`Nested files: ${acc}${count < nested.length ? `, … (+${nested.length - count} more)` : ''}`);
  } else if (submodules.length >= 4) {
    const picked = submodules.slice(0, 24).join(', ');
    const line = `Submodules: ${picked}${submodules.length > 24 ? `, … (${submodules.length} total)` : ''}`;
    out.push(line.length > 420 ? `${line.slice(0, 417)}…` : line);
  }
  if (!overflow) {
    const candidates = [...files, ...nested].filter(
      (rel) =>
        /\.(?:[cm]?[jt]sx?|py|go|rs)$/i.test(rel) &&
        !/(?:^|\/)(?:test|tests|__tests__)\/|(?:[._-](?:test|spec)|_test)\.[^.]+$/i.test(rel),
    );
    if (candidates.length > 0 && candidates.length <= 32) {
      const exported: string[] = [];
      let chars = 0;
      for (const rel of candidates) {
        const abs = path.join(cwd, rel);
        try {
          const st = fs.statSync(abs);
          if (!st.isFile() || st.size > 65_536) continue;
          const src = fs.readFileSync(abs, 'utf8');
          const ext = path.extname(abs).toLowerCase();
          const rawSyms = extractPublicSymbols(src, ext);
          if (ext === '.go') {
            for (const m of src.matchAll(/^func\s+\(\s*(?:\w+\s+)?\*?([A-Za-z_]\w*)(?:\[[^\]]*\])?\s*\)\s*([A-Z]\w*)\s*[(\[]/gm)) {
              rawSyms.add(`${m[1]}.${m[2]}`);
            }
          }
          const syms = [...rawSyms].slice(0, 6);
          if (!syms.length) continue;
          const entry = `${rel} (${syms.join(', ')})`;
          if (chars + entry.length > 820) break;
          exported.push(entry);
          chars += entry.length + 2;
        } catch {
          /* unreadable file */
        }
      }
      if (exported.length > 0) out.push(`Key exports: ${exported.join('; ')}`);
    }
  }
  const pkgPath = path.join(cwd, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      const scripts = Object.keys(pkg.scripts ?? {});
      const pm = pkg.packageManager ? `, packageManager ${pkg.packageManager}` : '';
      out.push(`package.json: ${pkg.name ?? '(unnamed)'}${pm}${scripts.length ? `; scripts: ${scripts.slice(0, 20).join(', ')}` : ''}${pkg.workspaces ? '; workspaces' : ''}`);
    } catch {
      /* unreadable package.json */
    }
  }
  const smallManifest = (name: string) => {
    if (!files.includes(name)) return '';
    const file = path.join(cwd, name);
    try {
      const st = fs.statSync(file);
      return st.isFile() && st.size <= 65_536 ? fs.readFileSync(file, 'utf8') : '';
    }
    catch { return ''; } // Optional first-turn hints; the manifest may have disappeared.
  };
  const make = smallManifest('Makefile');
  const targets = new Set([...make.matchAll(/^([a-zA-Z0-9][a-zA-Z0-9._-]*)[^\S\r\n]*:(?!=)/gm)].map(m => m[1]));
  if (targets.size) out.push(`Makefile targets: ${[...targets].slice(0, 10).join(', ')}`);
  const python = smallManifest('pyproject.toml');
  const tools = new Set<string>(), scripts = new Set<string>();
  let scriptTable = false;
  for (const line of python.split(/\r?\n/)) {
    const header = /^\s*\[([^\]]+)\]\s*(?:#.*)?$/.exec(line);
    if (line.trimStart().startsWith('[')) {
      const name = header?.[1] ?? '';
      scriptTable = name === 'project.scripts' || name === 'tool.poetry.scripts';
      const tool = /^tool\.(pytest|ruff|mypy)(?:\.|$)/.exec(name);
      if (tool) tools.add(tool[1]);
    } else if (scriptTable) {
      const entry = /^\s*(?:["']([\w.-]+)["']|([\w.-]+))\s*=/.exec(line);
      if (entry) scripts.add(entry[1] ?? entry[2]);
    }
  }
  const hints = [...tools, ...(scripts.size ? [`scripts: ${[...scripts].join(', ')}`] : [])];
  if (hints.length) {
    const line = `pyproject.toml: ${hints.join('; ')}`;
    out.push(line.length < 140 ? line : `${line.slice(0, 138)}…`);
  }
  const markers: [string, string][] = [
    ['pyproject.toml', 'Python project (pyproject.toml)'],
    ['requirements.txt', 'requirements.txt'],
    ['go.mod', 'Go module'],
    ['Cargo.toml', 'Rust crate'],
    ['pom.xml', 'Maven project'],
    ['build.gradle', 'Gradle project'],
    ['build.gradle.kts', 'Gradle project'],
    ['Makefile', 'Makefile'],
    ['CMakeLists.txt', 'CMake project'],
    ['docker-compose.yml', 'docker compose'],
    ['pnpm-workspace.yaml', 'pnpm workspace'],
  ];
  const found = markers.filter(([f]) => fs.existsSync(path.join(cwd, f))).map(([, d]) => d);
  if (entries.some((e) => /\.(sln|csproj)$/.test(e.name))) found.push('.NET solution');
  if (found.length) out.push(`Project markers: ${[...new Set(found)].join(', ')}`);
  // Not .git: every repository was told node_modules existed (2026-11-06).
  if (dirs.some((d) => d !== '.git/' && HEAVY.has(d.slice(0, -1)))) out.push('(Generated or dependency folders such as node_modules exist; searches skip them.)');
  return out;
}

function osName(): string {
  if (process.platform === 'win32') {
    const build = Number(os.release().split('.')[2] ?? 0);
    return `Windows ${build >= 22000 ? '11' : '10'} (build ${os.release()}, ${os.arch()})`;
  }
  if (process.platform === 'darwin') return `macOS (Darwin ${os.release()}, ${os.arch()})`;
  return `${os.type()} ${os.release()} (${os.arch()})`;
}

export interface EnvOptions {
  shell: ShellInfo;
  modelName: string;
  contextWindow: number;
  /** Folder of code: leave document and media toolchains out of every request's # Environment. */
  code?: boolean;
}

const DOC_MEDIA_PROBES = new Set(['ffmpeg', 'ImageMagick', 'exiftool', 'pandoc']);
const PROBE_ORDER = new Map(PROBES.map(([name], i) => [name, i]));

function orderedToolchains(chains: Record<string, string>, code?: boolean): [string, string][] {
  return Object.entries(chains)
    .filter(([k]) => k !== 'python packages' && (!code || !DOC_MEDIA_PROBES.has(k)))
    .sort(([a], [b]) => (PROBE_ORDER.get(a) ?? 999) - (PROBE_ORDER.get(b) ?? 999) || a.localeCompare(b));
}

/** Cached document/media CLIs and Python document packages, for on-demand document notes in code folders. */
export function cachedDocumentToolchains(): string {
  try {
    const c = JSON.parse(fs.readFileSync(appPath('cache', 'toolchains2.json'), 'utf8')) as ToolchainCache;
    const tools = PROBES.map(([k]) => k)
      .filter((k) => DOC_MEDIA_PROBES.has(k) && c.versions?.[k])
      .map((k) => `${k} ${c.versions[k]}`)
      .join(', ');
    const pkgs = c.versions?.['python packages'];
    return [tools ? `Installed document and media tools: ${tools}` : '', pkgs ? `Python packages: ${pkgs}` : ''].filter(Boolean).join('\n');
  } catch {
    return '';
  }
}

/**
 * Facts gathered once at session start so the model does not spend turns discovering them: here what is the same for
 * every session on this machine that day, at the end of the system prompt; the folder's own in projectFacts.
 */
export async function environmentSection(o: EnvOptions): Promise<string> {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const chains = await toolchains();
  const chainText = [...orderedToolchains(chains, o.code).map(([k, v]) => `${k} ${v}`), ...(ripgrepPath() ? ['rg (ripgrep)'] : [])].join(', ');
  const lines = [
    '# Environment',
    `Platform: ${osName()}; shell: ${o.shell.label}`,
    `Date: ${today} (${tz})`,
    `Model: ${o.modelName}, context window ${o.contextWindow.toLocaleString('en-US')} tokens`,
    ...(chainText ? [`Installed: ${chainText}`] : []),
    ...(!o.code && chains['python packages'] ? [`Python packages: ${chains['python packages']}`] : []),
    ...(process.platform === 'win32' ? ['On Windows, prefer Python over find -exec sh -c loops.'] : []),
  ];
  return lines.join('\n');
}

/** How the folder's facts begin, which is how a history shows they were given. */
export const FACTS_START = 'Working directory: ';

/**
 * The folder a session works in, as the session finds it: what differs from one project and session to the next.
 * It goes with the first message, not in the system prompt, so the rules and the tools after them read the same in
 * every project and a provider's cache of them carries over to the next session. DeepSeek puts the tools after the
 * system prompt: with the folder at its end, a new session found only the rules cached, 6.6k of 12.8k tokens
 * (2026-11-08).
 */
export async function projectFacts(o: { cwd: string; scratch?: string }): Promise<string> {
  const [chains, gitLines] = await Promise.all([toolchains(), git(o.cwd)]);
  const lines = [
    `${FACTS_START}${toForward(o.cwd)}`,
    ...(o.scratch ? [`Scratch folder: ${toForward(o.scratch)}`] : []),
    ...gitLines,
    ...projectFiles(o.cwd),
    ...goToolchain(o.cwd, chains.go),
  ];
  return lines.join('\n');
}

/**
 * A Go module that asks for a newer Go than the one installed. go fetches or picks that toolchain by itself; told
 * only "go 1.24.5", agents set GOTOOLCHAIN=local and every go command failed (14 of 347 eval sessions).
 */
export function goToolchain(cwd: string, installed?: string): string[] {
  let mod: string;
  try {
    mod = fs.readFileSync(path.join(cwd, 'go.mod'), 'utf8');
  } catch {
    return [];
  }
  const want = /^toolchain\s+go(\d+\.\d+(?:\.\d+)?)/m.exec(mod)?.[1] ?? /^go\s+(\d+\.\d+(?:\.\d+)?)/m.exec(mod)?.[1];
  if (!want || !installed) return [];
  const newer = (a: string, b: string) => {
    const [x, y] = [a.split('.').map(Number), b.split('.').map(Number)];
    for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
    return false;
  };
  if (!newer(want, installed)) return [];
  return [`go.mod asks for Go ${want}, newer than the installed go ${installed}: go runs the toolchain the module asks for by itself, so leave GOTOOLCHAIN unset (GOTOOLCHAIN=local makes every go command here fail).`];
}
