import fs from 'node:fs';
import path from 'node:path';
import { displayPath, isInside } from '../util/paths';

const TEMP_EXTS = new Set(['.bak', '.orig', '.tmp', '.swp']);
const TEMP_PREFIX = /^(?:tmp|temp|debug|probe|scratch|quick[_-]?test)[_-]/i;
const TEMP_SUFFIX = /[_-](?:bak|backup|old|orig|copy|tmp|temp)$/i;
const FORK_SUFFIX = /[_-](?:v\d+|new|fixed|final|draft|rev\d+)$/i;
const EPHEMERAL_DIR_NAMES = new Set(['tmp', 'temp', 'scratch', 'bak', 'backup', 'old']);

const ROOT_ALLOWED_NAMES = new Set([
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  'go.mod',
  'go.sum',
  'go.work',
  'cargo.toml',
  'cargo.lock',
  'pyproject.toml',
  'setup.py',
  'setup.cfg',
  'pipfile',
  'pipfile.lock',
  'poetry.lock',
  'uv.lock',
  'gemfile',
  'gemfile.lock',
  'composer.json',
  'composer.lock',
  'pom.xml',
  'makefile',
  'gnumakefile',
  'justfile',
  'cmakelists.txt',
  'procfile',
  'vercel.json',
  'netlify.toml',
  'wrangler.toml',
  'fly.toml',
  'biome.json',
  'biome.jsonc',
  'deno.json',
  'deno.jsonc',
  'index.html',
  'agents.md',
  'claude.md',
  'gemini.md',
]);

const ROOT_ALLOWED_PATTERNS = [
  /^\./,
  /^(?:readme|license|copying|changelog|contributing|security|notice)(?:\.[^.]+)?$/i,
  /^(?:tsconfig|jsconfig)(?:\.[^.]+)?\.json$/i,
  /^requirements(?:[_-][^.]*)?\.txt$/i,
  /^(?:dockerfile|containerfile)(?:\.[^.]+)?$/i,
  /^(?:docker-)?compose(?:\.[^.]+)?\.ya?ml$/i,
  /^(?:build|settings)\.gradle(?:\.kts)?$/i,
  /^(?:main|app|server|cli|mod|lib|index)\.[a-z0-9]+$/i,
  /\.config\.[^.]+$/i,
  /\.rc\.[^.]+$/i,
  /\.d\.ts$/i,
  /\.(?:sln|csproj|fsproj|vbproj)$/i,
];

const CODE_EXTS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs',
  '.py', '.go', '.rs', '.java', '.kt', '.cs',
  '.cpp', '.cc', '.c', '.h', '.hpp', '.rb',
  '.php', '.swift', '.vue', '.svelte', '.sh', '.ps1',
]);
const DOC_EXTS = new Set(['.md', '.mdx', '.txt', '.rst']);
const DATA_ASSET_EXTS = new Set([
  '.json', '.csv', '.tsv', '.yaml', '.yml',
  '.png', '.jpg', '.jpeg', '.webp', '.svg',
  '.pdf', '.xlsx', '.docx', '.pptx',
]);

const TEST_FILE = /(?:^test[_-]|[_.-](?:test|spec)\.[^.]+$)/i;

const CODE_DIRS = ['src', 'packages', 'lib', 'app', 'cmd', 'internal', 'pkg', 'scripts', 'server', 'client', 'web', 'api'];
const TEST_DIRS = ['test', 'tests', '__tests__', 'spec', 'specs'];
const DOC_DIRS = ['docs', 'doc', 'notes', 'design'];
const ASSET_DIRS = ['data', 'assets', 'public', 'static', 'fixtures', 'config', 'configs', 'docs'];

const SYNONYM_GROUPS: readonly (readonly string[])[] = [
  ['test', 'tests', '__tests__', 'spec', 'specs'],
  ['lib', 'utils', 'util', 'helpers', 'helper'],
  ['doc', 'docs'],
  ['script', 'scripts'],
  ['asset', 'assets'],
  ['config', 'configs'],
  ['component', 'components'],
  ['style', 'styles'],
];

function isRootAllowed(base: string): boolean {
  const lower = base.toLowerCase();
  if (ROOT_ALLOWED_NAMES.has(lower)) return true;
  return ROOT_ALLOWED_PATTERNS.some((re) => re.test(base));
}

function looksTemporary(base: string): boolean {
  if (base.startsWith('.')) return false;
  const ext = path.extname(base).toLowerCase();
  if (TEMP_EXTS.has(ext)) return true;
  const stem = ext ? base.slice(0, -ext.length) : base;
  return TEMP_PREFIX.test(base) || TEMP_SUFFIX.test(stem);
}

function childDirs(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .map((e) => e.name);
  } catch {
    return [];
  }
}

function findParallelSibling(cwd: string, newDir: string): { created: string; existing: string } | null {
  const parent = path.dirname(newDir);
  if (!isInside(cwd, parent)) return null;
  const name = path.basename(newDir);
  if (name.startsWith('.')) return null;
  const lower = name.toLowerCase();
  const group = SYNONYM_GROUPS.find((g) => g.includes(lower));
  if (!group) return null;
  const sibling = childDirs(parent).find((d) => d.toLowerCase() !== lower && group.includes(d.toLowerCase()));
  if (!sibling) return null;
  return {
    created: displayPath(cwd, newDir),
    existing: displayPath(cwd, path.join(parent, sibling)),
  };
}

/**
 * Capture whether a new file's directory chain had not existed yet before the write,
 * so parallel-folder checks fire only when introducing a brand-new folder beside a sibling convention.
 */
export function snapshotMissingDirs(cwd: string, abs: string): string[] {
  if (!isInside(cwd, abs)) return [];
  const root = path.resolve(cwd);
  const missing: string[] = [];
  let cur = path.dirname(path.resolve(abs));
  while (cur !== root && isInside(root, cur)) {
    if (!fs.existsSync(cur)) missing.push(cur);
    const up = path.dirname(cur);
    if (up === cur) break;
    cur = up;
  }
  return missing;
}

/**
 * Calm, non-blocking workspace hygiene note appended to file-creation tool results when a newly created file
 * inside the project looks ephemeral, lands loosely at a structured repo root, or introduces a parallel folder.
 */
export function workspaceLayoutNote(cwd: string, abs: string, isNew: boolean, createdDirs: readonly string[] = []): string {
  if (!isNew) return '';
  const root = path.resolve(cwd);
  const target = path.resolve(abs);
  if (!isInside(root, target)) return '';

  const shown = displayPath(root, target);
  const base = path.basename(target);

  // 1. Ephemeral/probe/backup file placed inside the project workspace.
  if (looksTemporary(base)) {
    return `\nNote: "${shown}" looks like a temporary or backup file inside the project workspace. Place one-off scripts, probes, and artifacts in the scratch folder, or remove it before finishing.`;
  }

  // 1b. Version-forked duplicate beside an existing canonical file (e.g. parser_v2.ts beside parser.ts).
  const extLower = path.extname(base);
  const stem = extLower ? base.slice(0, -extLower.length) : base;
  if (FORK_SUFFIX.test(stem)) {
    const canonicalBase = `${stem.replace(FORK_SUFFIX, '')}${extLower}`;
    if (canonicalBase !== base && fs.existsSync(path.join(path.dirname(target), canonicalBase))) {
      const canonicalShown = displayPath(root, path.join(path.dirname(target), canonicalBase));
      return `\nNote: "${shown}" looks like a versioned duplicate alongside "${canonicalShown}". Edit "${canonicalShown}" in place instead of leaving side-by-side forked files.`;
    }
  }

  // 2. Brand-new ephemeral/temp directory or folder that parallels an existing convention.
  for (const dir of createdDirs) {
    const dirName = path.basename(dir).toLowerCase();
    if (EPHEMERAL_DIR_NAMES.has(dirName)) {
      return `\nNote: new folder "${displayPath(root, dir)}/" looks like a temporary folder inside the workspace. Keep one-off artifacts in the scratch folder outside the repository.`;
    }
    const parallel = findParallelSibling(root, dir);
    if (parallel) {
      return `\nNote: new folder "${parallel.created}/" parallels existing "${parallel.existing}/". Reuse the project's existing folder convention to avoid split structure.`;
    }
  }

  // 3. Loose file dropped directly at project root when structured subfolders already exist (or when flat root sprawls).
  if (path.dirname(target) === root && !isRootAllowed(base)) {
    const ext = path.extname(base).toLowerCase();
    const dirs = childDirs(root);
    const lowerMap = new Map(dirs.map((d) => [d.toLowerCase(), d]));
    let candidates: string[] = [];
    if (CODE_EXTS.has(ext)) candidates = TEST_FILE.test(base) ? TEST_DIRS : CODE_DIRS;
    else if (DOC_EXTS.has(ext)) candidates = DOC_DIRS;
    else if (DATA_ASSET_EXTS.has(ext)) candidates = ASSET_DIRS;
    const matched = candidates.map((c) => lowerMap.get(c)).filter((v): v is string => !!v).slice(0, 4);
    if (matched.length) {
      return `\nNote: "${shown}" was created at the project root while structured folders (${matched.join(', ')}) exist. Place durable files in the owning folder or one-off outputs in the scratch folder.`;
    }
    if (CODE_EXTS.has(ext) && !(ext === '.go' && fs.existsSync(path.join(root, 'go.mod')))) {
      try {
        const looseCount = fs
          .readdirSync(root, { withFileTypes: true })
          .filter((e) => e.isFile() && !isRootAllowed(e.name) && CODE_EXTS.has(path.extname(e.name).toLowerCase())).length;
        if (looseCount >= 5) {
          return `\nNote: project root now holds ${looseCount} loose source/test files with no subfolders. Group source, tests, and scripts into cohesive folders (e.g. src/, test/) to keep the workspace maintainable.`;
        }
      } catch {
        /* ignore root scan error */
      }
    }
  }

  return '';
}
