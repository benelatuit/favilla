import type { ToolDisplay, ToolResultPart } from './types';
import { guardReason } from '@favilla/core/guard/i18n';
import { namesText, rangeOf, splitRange } from './paths';

export type ToolKind =
  | 'read'
  | 'write'
  | 'edit'
  | 'patch'
  | 'shell'
  | 'job'
  | 'grep'
  | 'glob'
  | 'todo'
  | 'task'
  | 'web'
  | 'websearch'
  | 'shot'
  | 'ask'
  | 'plan'
  | 'mcp'
  | 'goal'
  | 'check'
  | 'note'
  | 'mail'
  | 'draw'
  | 'checkpoint'
  | 'other';

/** Tool names of every profile, mapped to what they do. */
const TOOL_KINDS: Record<string, ToolKind> = {
  Read: 'read',
  read_file: 'read',
  view_image: 'read',
  Write: 'write',
  Edit: 'edit',
  apply_patch: 'patch',
  Bash: 'shell',
  bash: 'shell',
  shell_command: 'shell',
  BashOutput: 'job',
  KillShell: 'job',
  background_job: 'job',
  Grep: 'grep',
  grep: 'grep',
  Glob: 'glob',
  glob: 'glob',
  TodoWrite: 'todo',
  update_plan: 'todo',
  Task: 'task',
  run_subagent: 'task',
  WebFetch: 'web',
  web_fetch: 'web',
  WebSearch: 'websearch',
  web_search: 'websearch',
  Screenshot: 'shot',
  screenshot: 'shot',
  AskUserQuestion: 'ask',
  request_user_input: 'ask',
  ExitPlanMode: 'plan',
  exit_plan_mode: 'plan',
  read: 'read',
  write: 'write',
  edit: 'edit',
  notebook_edit: 'edit',
  NotebookEdit: 'edit',
  shell: 'shell',
  job: 'job',
  search: 'grep',
  plan: 'todo',
  agent: 'task',
  ask: 'ask',
  present_plan: 'plan',
  criteria: 'goal',
  goal: 'goal',
  check: 'check',
  review: 'task',
  brief: 'task',
  remember: 'note',
  browser: 'shot',
  mail: 'mail',
  paint: 'draw',
  checkpoint: 'checkpoint',
};

export function toolKind(name: string): ToolKind {
  if (name.startsWith('mcp__')) return 'mcp';
  return TOOL_KINDS[name] ?? 'other';
}

/**
 * What a step's raw input says, made readable: a shell command without its leading `cd`, with a script fed
 * through a heredoc picked out; search output as files and numbered lines.
 */

interface CommandScript {
  /** The program reading it (python, node, psql) or, for `cat > file <<EOF`, the file it writes. */
  tool: string;
  writes?: string;
  /** For highlighting: a file name with the script's extension. */
  as: string;
  body: string;
  lines: number;
  /** The command text before the script and after it. */
  before: string;
  after: string;
}

interface CommandView {
  /** Where a leading `cd` moves to, whole: for the command as it opens, not for a line that names it. */
  dir?: string;
  /** The command without that `cd`. */
  rest: string;
  /** The first line of `rest`. */
  head: string;
  lines: number;
  script?: CommandScript;
}

const TOOL_EXT: Record<string, string> = {
  python: 'py', python3: 'py', py: 'py', node: 'js', bun: 'ts', deno: 'ts', tsx: 'ts', 'ts-node': 'ts', bash: 'sh', sh: 'sh', zsh: 'sh',
  ruby: 'rb', perl: 'pl', php: 'php', psql: 'sql', sqlite3: 'sql', mysql: 'sql', lua: 'lua', R: 'r', Rscript: 'r', pwsh: 'ps1', powershell: 'ps1',
};

const norm = (p: string) =>
  p
    .replace(/^["']|["']$/g, '')
    .replace(/\\/g, '/')
    .replace(/^\/([a-z])\//i, '$1:/')
    .replace(/\/+$/, '')
    .toLowerCase();

/** Two folders as a command names them are one: separators, Git Bash's drives and case aside. */
export const sameFolder = (a: string, b: string) => norm(a) === norm(b);

/** A move to the folder a command runs in, in front of it: cd (cmd's with /d), pushd, PowerShell's Set-Location. */
const MOVE = /^(?:cd(?:\s+\/d)?|pushd|Set-Location(?:\s+-(?:Literal)?Path)?)\s+("[^"]+"|'[^']+'|[^\s;&|]+)\s*(?:&&|;|\n)\s*/i;

/** A command as the step shows it; a leading cd to `cwd` itself is dropped without a word. */
export function viewCommand(command: string, cwd?: string): CommandView {
  let rest = command.replace(/\r\n/g, '\n').trim();
  let dir: string | undefined;
  const cd = MOVE.exec(rest);
  if (cd) {
    if (!cwd || norm(cd[1]) !== norm(cwd)) dir = cd[1].replace(/^["']|["']$/g, '').replace(/([^:\\/])[\\/]+$/, '$1');
    rest = rest.slice(cd[0].length);
  }
  const all = rest.split('\n');
  let script: CommandScript | undefined;
  const lineIdx = all.findIndex((l) => /<<-?\s*(['"]?)([A-Za-z_][\w-]*)\1/.test(l));
  if (lineIdx >= 0) {
    const m = /<<-?\s*(['"]?)([A-Za-z_][\w-]*)\1/.exec(all[lineIdx])!;
    const end = all.findIndex((l, i) => i > lineIdx && l.trim() === m[2]);
    if (end > lineIdx) {
      const lead = all[lineIdx].slice(0, m.index).trim();
      const words = lead.split(/[|&;]+/).pop()!.trim().split(/\s+/).filter(Boolean);
      const writes = /(?:^|\s)(?:cat|tee)\b[^>]*>{1,2}\s*("[^"]+"|'[^']+'|\S+)/.exec(lead)?.[1]?.replace(/^["']|["']$/g, '') ?? (words[0] === 'tee' ? words.find((w, i) => i > 0 && !w.startsWith('-')) : undefined);
      const program = (words.find((w) => !/=/.test(w) && !/^(sudo|env|time|exec)$/.test(w)) ?? '').split(/[\\/]/).pop() ?? '';
      const ext = writes ? (/\.(\w+)$/.exec(writes)?.[1] ?? 'txt') : (TOOL_EXT[program] ?? TOOL_EXT[program.replace(/\d+(\.\d+)?$/, '')] ?? 'txt');
      const body = all.slice(lineIdx + 1, end).join('\n');
      script = { tool: writes ?? program, writes, as: `script.${ext}`, body, lines: end - lineIdx - 1, before: all.slice(0, lineIdx + 1).join('\n'), after: all.slice(end).join('\n') };
    }
  }
  const head = all.find((l) => l.trim() && !SETUP.test(l.trim())) ?? all[0] ?? '';
  return { dir, rest, head: head.trim(), lines: all.length, script };
}

/**
 * Lines a script opens with that say how or where it runs, not what it does: `set -e` led a six-line command's step
 * as its whole title (2026-11-13). The head is the first line after them.
 */
const SETUP = /^(?:#.*|cd(?:\s+\/d)?\s+(?:"[^"]+"|'[^']+'|\S+)|pushd\s.*|Set-Location\s.*|set\s+[-+]\S*(?:\s+\S+)*|shopt\s.*|trap\s.*|umask\s.*|export\s+[A-Za-z_]\w*=\S*|source\s.*|\.\s+\S.*|\$(?:ErrorActionPreference|ProgressPreference)\s*=.*|Set-StrictMode\b.*|@echo\s+off|setlocal\b.*|chcp\s.*)$/i;

/**
 * A command as every line that names one shows it: a step's, a background job's and its row on the sheet, a
 * sub-agent's step, a run of steps. The line says what the command is, not where its files are: its first line that
 * does something, each long path in it by its last part, the name of the file or folder. A job's line had read
 * "node ~/.favilla/…/scratch/run-r8.mjs" (2026-11-19). Where it runs and every path in full are in the command as it
 * opens, in its tip and in Copy command. Nothing is cut from the middle: a line too short for the rest ends it early.
 */
export interface NamedCommand {
  head: string;
  /** How many lines follow the first. */
  more: number;
  /** A script it feeds in: the program that reads it, or the file it writes by its name, and how long it is. */
  script?: { tool: string; writes?: string; lines: number };
}

const namedCommands = new Map<string, NamedCommand>();

export function nameCommand(command: string, cwd?: string): NamedCommand {
  const key = `${cwd ?? ''}\n${command}`;
  let got = namedCommands.get(key);
  if (got) return got;
  const v = viewCommand(command, cwd);
  const writes = v.script?.writes && namePaths(v.script.writes, cwd);
  got = { head: namePaths(v.head, cwd), more: v.lines - 1, script: v.script && { tool: writes || v.script.tool, writes, lines: v.script.lines } };
  if (namedCommands.size >= 500) namedCommands.clear();
  namedCommands.set(key, got);
  return got;
}

// A path in a command. One in quotes may hold spaces when it starts from a drive, a share, the root, the home folder
// or a variable; any other ends at a space, a quote, a bracket, an operator, = or a comma.
const PATH_WORD = /(["'])((?:[A-Za-z]:[\\/]|\\\\|\/|~[\\/]|\$\{?\w+\}?[\\/]|%\w+%[\\/])[^"'\n]*)\1|[^\s"'`();|&<>=,]+/g;
/** A start that makes a word a path whatever follows: a drive, a share, the home folder, a variable. */
const ROOTED = /^(?:[A-Za-z]:[\\/]|\\\\|\/\/|~[\\/]|\$\{?\w+\}?[\\/]|%\w+%[\\/])/;
/** A file's name: an extension of a few letters or digits, at least one a letter. */
const FILE_NAME = /\.(?=[\w-]*[A-Za-z])[\w-]{1,8}$/;
/** A home folder from its shape, on Linux and macOS, with Git Bash's drive in front or not. */
const HOMES = /^(?:\/[A-Za-z])?\/(?:(?:home|Users)\/[^/]+|root)\//;
/** What runs a command before the program it names: sudo and its kin, and variables set for it. */
const BEFORE_PROGRAM = /^\s*(?:(?:sudo|env|time|exec|nohup|nice)\s+|[A-Za-z_]\w*=\S*\s+)*/;

/** A line of a command with each long path in it by its name, and the session's folder as ".". */
export function namePaths(line: string, cwd?: string): string {
  const program = BEFORE_PROGRAM.exec(line)![0].length;
  return line.replace(PATH_WORD, (all: string, quote: string | undefined, quoted: string | undefined, at: number) => {
    // A word right after ) goes on what came before it: $(pwd)/out/run.js.
    if (line[at - 1] === ')') return all;
    const name = shortPath(quoted ?? all, cwd, at === program);
    if (name === null || !quote) return name ?? all;
    // Quotes around a whole word go once its name needs none; quotes inside more (open('C:/…')) stay.
    const end = at + all.length;
    const whole = (at === 0 || /[\s=]/.test(line[at - 1])) && (end === line.length || /[\s;&|]/.test(line[end]));
    return whole && !/\s/.test(name) ? name : quote + name + quote;
  });
}

/** A path by its last part, or null for a word to leave as written. `program`: it is the program the line runs. */
function shortPath(word: string, cwd: string | undefined, program: boolean): string | null {
  // Globs, patterns, addresses and lists say more as they are.
  if (/:\/\/|[*?^[\]{}+,;|<>]/.test(word)) return null;
  const root = ROOTED.exec(word)?.[0] ?? '';
  const rest = word.slice(root.length);
  // A named stream, a host's path, more variables.
  if (/[:$%]/.test(rest)) return null;
  if (cwd && norm(word) === norm(cwd)) return '.';
  const parts = rest.split(/[\\/]+/).filter((p) => p && p !== '.');
  // One or two parts are short already.
  if (parts.length < 3) return null;
  const name = parts[parts.length - 1];
  if (root) return name;
  // From the root a word may be an address on a server (/api/v1/users), and with no root a branch (origin/main) or a
  // sed script: such a word is a path when it names a file, is the program the line runs, or is in a home folder or
  // the session's folder.
  const file = FILE_NAME.test(name) && !/[\\/]$/.test(word);
  const own = word.startsWith('/') && (HOMES.test(word) || (!!cwd && norm(word).startsWith(`${norm(cwd)}/`)));
  return file || program || own ? name : null;
}

/**
 * Exit 1 from a command that answers a question by it: grep and its kin found nothing, diff and cmp found a
 * difference. It is a finding, not a failure: a turn's searches that came back empty had marked its steps failed.
 */
const ANSWERS = /^(?:grep|egrep|fgrep|rg|ag|findstr|select-string|diff|cmp|git\s+(?:grep|diff\s.*(?:--quiet|--exit-code)))\b/i;

export function commandFailed(command: string | undefined, exitCode: number | null | undefined): boolean {
  if (!exitCode) return false;
  if (exitCode !== 1 || !command) return true;
  const last = viewCommand(command).rest.split(/\n/).filter((l) => l.trim()).pop() ?? '';
  const program = last.split(/\|\||&&|;/).pop()!.split('|').pop()!.trim();
  return !ANSWERS.test(program);
}

/**
 * Whether a step failed as the timeline marks it. The engine tells the model every non-zero exit, grep's "nothing
 * found" too, and keeps saying so; on screen, a search that found nothing is not a failure.
 */
export function stepFailed(r?: { isError?: boolean; display?: ToolDisplay }): boolean {
  const d = r?.display;
  if (d?.kind !== 'terminal') return !!r?.isError;
  if (d.exitCode === 1 && !d.stoppedFor && !d.timedOut && !commandFailed(d.command, 1)) return false;
  return !!r?.isError || !!d.exitCode;
}

interface MatchLine {
  n?: number;
  text: string;
  context?: boolean;
}

interface MatchFile {
  path: string;
  lines: MatchLine[];
}

/** Search output in either layout (a path heading over `12:text` lines, or `path:12:text`) as files and lines. */
export function parseMatches(preview: string): MatchFile[] {
  const out: MatchFile[] = [];
  let current: MatchFile | null = null;
  const into = (path: string) => {
    if (current?.path !== path) {
      current = { path, lines: [] };
      out.push(current);
    }
    return current;
  };
  for (const raw of preview.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (!line.trim() || line === '--') continue;
    let m = /^(\d+)([:-])(.*)$/.exec(line);
    if (m && current) {
      (current as MatchFile).lines.push({ n: Number(m[1]), text: m[3], context: m[2] === '-' });
      continue;
    }
    m = /^(.+?):(\d+):(.*)$/.exec(line);
    if (m && !/^\d+$/.test(m[1])) {
      into(m[1]).lines.push({ n: Number(m[2]), text: m[3] });
      continue;
    }
    // A heading of the grouped layout, a file of a names-only search, or `path:count`.
    const count = /^(.+?):(\d+)$/.exec(line);
    if (count) into(count[1]).lines.push({ text: `${count[2]}` });
    else into(line);
  }
  return out;
}

/** Ranges of `text` that `pattern` matches (a regex where it is one, else the plain words), for marking. */
export function markRanges(text: string, pattern: string): [number, number][] {
  let re: RegExp;
  try {
    re = new RegExp(pattern, 'gi');
  } catch {
    re = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
  }
  const out: [number, number][] = [];
  for (const m of text.matchAll(re)) {
    if (!m[0]) break;
    out.push([m.index!, m.index! + m[0].length]);
    if (out.length > 20) break;
  }
  return out;
}

/** A readable title for a finished call (the server sends exact titles only while it runs). */
export function toolTitle(name: string, input: Record<string, unknown>): string {
  const s = (k: string) => (typeof input[k] === 'string' ? (input[k] as string) : '');
  if (name === 'check') return [Array.isArray(input.only) && input.only.length ? (input.only as string[]).join(' · ') : 'types · lint · test', s('path'), s('filter')].filter(Boolean).join('  ');
  if (name.startsWith('mcp__')) {
    const [, server = '', ...rest] = name.split('__');
    const tool = rest.join('__');
    const args = Object.keys(input).length ? ` ${JSON.stringify(input).slice(0, 120)}` : '';
    return `${server} · ${tool}${args}`;
  }
  const path = s('file_path') || s('path') || s('notebook_path');
  if (path && !s('pattern') && !s('glob')) return `${name} ${path}`;
  if (Array.isArray(input.paths)) return `${name} ${(input.paths as string[]).join(', ')}`;
  if (s('command')) return s('command');
  if (Array.isArray(input.command)) return (input.command as string[]).join(' ');
  if (s('pattern')) return `"${s('pattern')}"${s('path') ? ` in ${s('path')}` : ''}`;
  if (s('glob')) return `${s('glob')}${s('path') ? ` in ${s('path')}` : ''}`;
  if (s('url')) return `${name} ${s('url')}`;
  // Screenshots: the page's URL, or just the file name of a local page.
  if (s('target')) return /^[a-z][a-z0-9+.-]*:\/\//i.test(s('target')) ? s('target') : (s('target').split(/[\\/]/).pop() ?? s('target'));
  if (s('query')) return s('query');
  if (s('description')) return `Agent: ${s('description')}`;
  if (s('input')) {
    const files = [...s('input').matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map((x) => x[1]);
    return files.join(', ') || name;
  }
  if (Array.isArray(input.todos) || Array.isArray(input.plan)) return name;
  if (Array.isArray(input.questions)) return String((input.questions as { question?: string }[])[0]?.question ?? name);
  // Criteria name their objective; a call that only marks some met has its count beside it, not the tool's name.
  if (name === 'criteria' || name === 'goal') return s('objective');
  if (s('plan')) return 'Plan ready for review';
  if (s('bash_id') || s('shell_id') || s('id')) return s('bash_id') || s('shell_id') || s('id');
  return name;
}

/**
 * The files a call names, each once: every path of a read of several (a range read is its file), the file of a write
 * or an edit, every file a patch touches. Empty when its input names none, so the caller falls back to its title: one
 * read of two files counted as one file while the title stood for the call.
 */
export function stepPaths(input: Record<string, unknown>): string[] {
  const s = (k: string) => (typeof input[k] === 'string' ? (input[k] as string) : '');
  const patch = s('input') || s('patch');
  const named = Array.isArray(input.paths)
    ? input.paths.filter((p): p is string => typeof p === 'string')
    : patch
      ? patchFiles(patch)
      : [s('file_path') || s('path') || s('notebook_path')];
  return [...new Set(named.map((p) => p.trim().replace(/:(?:\d+(?:-\d+)?|-\d+|full)$/, '').replace(/\\/g, '/').replace(/^\.\//, '')).filter(Boolean))];
}

const patchFiles = (text: string) => [...text.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map((x) => x[1].trim());

const FILE_STEPS = new Set<ToolKind>(['read', 'write', 'edit', 'patch']);

/** A file a step's line names: the path as the call gave it, and the lines it asked for (":120-200"), if any. */
export interface StepFile {
  path: string;
  range: string;
}

/**
 * The files a read, a write, an edit or a patch names, in order and each once, with the lines a read asked for. Empty
 * when the input names none, and the line falls back to the call's title.
 */
export function stepFiles(kind: ToolKind, input: Record<string, unknown> | undefined): StepFile[] {
  if (!input || !FILE_STEPS.has(kind)) return [];
  const s = (k: string) => (typeof input[k] === 'string' ? (input[k] as string).trim() : '');
  // tail stands for every path without a selector of its own, as the read tool takes it.
  const tail = typeof input.tail === 'number' && input.tail > 0 && !input.full ? `:-${input.tail}` : '';
  let files: StepFile[];
  if (kind === 'patch') files = patchFiles(s('input') || s('patch')).map((path) => ({ path, range: '' }));
  else if (kind === 'read' && (Array.isArray(input.paths) || /:(?:\d|-\d|full$)/.test(s('path')))) {
    // The read tool's own words: "file:120-200", "file:-40" for the end, "file:full".
    const specs = Array.isArray(input.paths) ? input.paths.filter((p): p is string => typeof p === 'string') : [s('path')];
    files = specs.map((spec) => {
      const r = splitRange(spec);
      return { path: r.path, range: r.range || (/:full$/.test(spec.trim()) ? '' : tail) };
    });
  } else {
    const path = s('file_path') || s('path') || s('notebook_path');
    files = path ? [{ path, range: kind === 'read' ? rangeOf(input.offset, input.limit) || tail : '' }] : [];
  }
  const seen = new Set<string>();
  return files.filter((f) => f.path && !seen.has(f.path + f.range) && !!seen.add(f.path + f.range));
}

/** The files a server's title names, when the call's input does not: "Read a.ts, b.ts (+3 more)", "Patch a, b, c +2". */
export function titleFiles(kind: ToolKind, title: string): { files: StepFile[]; more: number } {
  const target = toolTarget(kind, title);
  const more = /\s(?:\(\+(\d+) more\)|\+(\d+))$/.exec(target);
  const list = (more ? target.slice(0, more.index) : target).split(', ').filter((x) => x.trim());
  return { files: list.map((x) => (kind === 'read' ? splitRange(x) : { path: x.trim(), range: '' })), more: more ? Number(more[1] ?? more[2]) : 0 };
}

/** A command that checks the work (tests, type checks, linters, builds); the same test the engine's turn checks use. */
const CHECK_COMMAND = /\b(?:test|tests|pytest|unittest|jest|vitest|mocha|tsc|eslint|biome|ruff|mypy|pyright|flake8|clippy|phpunit|rspec|ctest|go\s+(?:test|vet|build)|cargo\s+(?:test|check|build)|(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|build|lint|check|typecheck)|make\s+\w*(?:test|check|lint|build)\w*|dotnet\s+(?:test|build)|gradle\w*\s+\w*(?:test|check|build)|mvn\s+\w*(?:test|verify|package))\b/i;

export function isCheckCommand(command: string): boolean {
  return CHECK_COMMAND.test(command);
}

/** "mcp__server__tool" as its server and tool. */
export function mcpParts(name: string): { server: string; tool: string } {
  const [, server = '', ...rest] = name.split('__');
  return { server, tool: rest.join('__') };
}

/** What the call acts on: a path, a command, a pattern, a URL. */
export function toolTarget(kind: ToolKind, title: string): string {
  const words = title.split(' ');
  if (['read', 'write', 'edit', 'web', 'patch', 'draw'].includes(kind) && words.length > 1 && /^[A-Z_a-z]+$/.test(words[0])) return words.slice(1).join(' ');
  if (kind === 'task' && title.startsWith('Agent: ')) return title.slice(7);
  if (kind === 'websearch') return title.replace(/^Search the web for /, '');
  if (kind === 'shot') return title.replace(/^Screenshot /, '');
  if (kind === 'ask') return title.replace(/^Ask:\s*/, '');
  if (kind === 'goal') return title.replace(/^Criteria:\s*/, '');
  // A restore point's step title is the server's ("Checkpoint: restore") or the tool's name and paths; its row says the rest.
  if (kind === 'checkpoint') return title.replace(/^checkpoint(?::\s*\w+)?\s*/i, '');
  if (kind === 'mcp') return title.replace(/^[^·]*·\s*/, '');
  // While it runs a check carries the server's title ("Check types, test"), and its row already says Check: the row
  // read "Check Check types, test" until the call ended (2026-11-17). What is left reads as toolTitle writes it.
  if (kind === 'check') return title.replace(/^Check\b\s*/, '').replace(/, /g, ' · ') || 'types · lint · test';
  return title;
}

/** The command of a shell call, from its arguments, its result or its title. */
export function commandText(input: Record<string, unknown> | undefined, title: string, d?: ToolDisplay): string {
  const c = input?.command;
  if (typeof c === 'string' && c) return c;
  if (Array.isArray(c)) return c.length >= 3 && /^(bash|sh|zsh)$/.test(String(c[0])) && c[1] === '-lc' ? String(c[2]) : c.map(String).join(' ');
  return d?.kind === 'terminal' ? d.command : title;
}

/** What a step acts on, in a few words: a command by what it was said to do (or by name), else a path, a pattern, a URL. */
export function stepWhat(name: string, title: string, input?: Record<string, unknown>): string {
  if (!input) return whatOf(name, title, input);
  // A fold's head says what each of its steps did every time it draws, and a call's input is never changed in place,
  // so each input's words are worked out once.
  const had = whats.get(input);
  if (had?.name === name && had.title === title) return had.what;
  const what = whatOf(name, title, input);
  whats.set(input, { name, title, what });
  return what;
}

const whats = new WeakMap<object, { name: string; title: string; what: string }>();

function whatOf(name: string, title: string, input?: Record<string, unknown>): string {
  const kind = toolKind(name);
  if (kind === 'shell') {
    const said = typeof input?.description === 'string' ? input.description.trim() : '';
    return said || nameCommand(commandText(input, title)).head;
  }
  // Files by their names and a search by what it looked for: the folders are on the step's own line.
  const files = stepFiles(kind, input);
  if (files.length) return namesText(files);
  const look = searchTerms(kind, input);
  if (look) return look.pattern ? `"${look.pattern}"` : look.query || look.glob;
  return toolTarget(kind, title);
}

/** What a search looked for and where: a pattern in the contents, a plain-words query, a file-name glob, a folder. */
export function searchTerms(kind: ToolKind, input: Record<string, unknown> | undefined): { pattern: string; query: string; glob: string; path: string } | null {
  if (!input || (kind !== 'grep' && kind !== 'glob')) return null;
  const s = (k: string) => (typeof input[k] === 'string' ? (input[k] as string).trim() : '');
  // A glob tool's pattern is the glob.
  const terms = { pattern: kind === 'glob' ? '' : s('pattern'), query: s('query'), glob: kind === 'glob' ? s('pattern') || s('glob') : s('glob'), path: s('path') };
  return terms.pattern || terms.query || terms.glob ? terms : null;
}

export type StepOutcome = 'forming' | 'running' | 'pending' | 'ok' | 'failed' | 'denied' | 'cancelled';

/**
 * Exact English phrases @favilla/core writes into ToolResultPart.content for user interruptions and guard/policy
 * refusals. Guarded by a contract test against packages/core/src/{agent/session,tools/shell-tools,guard/i18n}.ts.
 */
export const CORE_STEP_PHRASES = {
  cancelledExact: ['Interrupted.', 'Interrupted by the user before it ran.'] as const,
  cancelledContains: ['Interrupted by the user.'] as const,
  deniedPrefixes: [
    'The user did not allow this command (',
    'Not run: ',
    'Plan mode is on, so ',
    'This run stays inside its folder (',
  ] as const,
  /** A put-back the user, or a guard set to block, did not allow; the tool throws it, and the loop writes it so. */
  deniedExact: ['Tool error: Restore was not approved.'] as const,
};

export interface StepOutcomeInput {
  id?: string;
  name?: string;
  forming?: string;
  live?: unknown;
  running?: unknown;
  result?: { content?: string; isError?: boolean; display?: ToolDisplay };
  opaque?: boolean;
}

export function stepOutcome(step: StepOutcomeInput): StepOutcome {
  if (step.forming !== undefined) return 'forming';
  if (step.live || step.running) return 'running';
  const r = step.result;
  if (!r) {
    // Provider-side opaque web_search blocks carry no separate tool_result message.
    if (step.opaque || (step.name === 'web_search' && !!step.id?.includes(':'))) return 'ok';
    return 'pending';
  }
  // A command's result reaches the page as its view alone (core store/pack.ts lightResult), without the words saying
  // the user stopped it, and a stopped command's exit code reads as a failure (1 on Windows, none elsewhere). So the
  // stop is marked on the view, as a sub-agent's view has it; a command that ran out of time is `timedOut` instead.
  if (r.display?.kind === 'terminal' && r.display.stopped === true) return 'cancelled';
  const text = (r.content ?? '').trim();
  if ((CORE_STEP_PHRASES.cancelledExact as readonly string[]).includes(text)) return 'cancelled';
  if (CORE_STEP_PHRASES.cancelledContains.some((s) => text.includes(s))) return 'cancelled';
  if (CORE_STEP_PHRASES.deniedPrefixes.some((p) => text.startsWith(p))) return 'denied';
  if ((CORE_STEP_PHRASES.deniedExact as readonly string[]).includes(text)) return 'denied';
  if (stepFailed(r)) return 'failed';
  return 'ok';
}

/**
 * The failed steps no later step put right. A test run that failed and passed when run again, or an edit that missed
 * and then landed on the same file, is the work going as it does: only a failure left standing is one to point at.
 * Steps match on the tool and its command (a shell) or its title (a path, a query). A run of the project's checks
 * matches by check: one that failed only its tests is put right by any later run whose tests passed, the full run of
 * every check included, though its title ("types · lint · test") is not the failed one's ("test").
 */
export function failuresLeft<T extends StepOutcomeInput & { title?: string; input?: unknown }>(steps: readonly T[]): T[] {
  const what = (s: T) => {
    const command = (s.input as { command?: unknown } | undefined)?.command;
    return `${s.name ?? ''} ${typeof command === 'string' ? command.trim() : (s.title ?? '')}`;
  };
  const checks = (s: T, ok: boolean) => {
    const d = s.result?.display;
    return d?.kind === 'checks' && !d.before ? d.results.filter((r) => r.ok === ok).map((r) => r.name) : [];
  };
  const passed = new Set<string>();
  const checksPassed = new Set<string>();
  const left: T[] = [];
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i];
    const outcome = stepOutcome(step);
    // A run of the checks on the code as it was before the session's changes says nothing of the code now.
    const before = step.result?.display?.kind === 'checks' && !!step.result.display.before;
    if (outcome === 'ok') {
      if (!before) passed.add(what(step));
    } else if (outcome === 'failed' && !passed.has(what(step))) {
      const failed = checks(step, false);
      if (!failed.length || !failed.every((name) => checksPassed.has(name))) left.push(step);
    }
    if (outcome === 'ok' || outcome === 'failed') for (const name of checks(step, true)) checksPassed.add(name);
  }
  return left.reverse();
}

/**
 * User-facing explanation for a cancelled or policy-denied tool result, with model-steering instructions stripped
 * and guard/catastrophe reasons translated when known.
 */
export function stepOutcomeDetail(result: { content?: string } | undefined, t: (key: string) => string): string {
  const text = (result?.content ?? '').trim();
  if (!text) return '';
  if (text === 'Interrupted.' || text === 'Interrupted by the user.' || text === 'Interrupted by the user before it ran.') {
    return t('stopped by you');
  }
  if (text === 'Tool error: Restore was not approved.') return t('the put-back was not allowed');
  const denied = /^The user did not allow this command \(([\s\S]+?)\)\.\s*Don't run it; find another way or ask the user\.$/.exec(text);
  if (denied) return guardReason(t, denied[1]);
  const catastrophe = /^Not run: ([\s\S]+?)\.\s*Ask the user about this exact target; do not try another command to do the same thing\.$/.exec(text);
  if (catastrophe) {
    return catastrophe[1]
      .split('; ')
      .map((part) => guardReason(t, part.endsWith('.') ? part : `${part}.`))
      .join(' ');
  }
  if (text.startsWith('Plan mode is on, so ')) {
    return text
      .replace(/\s*Finish the plan and present it for approval first\.$/, '')
      .replace(/\s*Tests, builds and commands that only look are fine; the rest waits for an approved plan\.$/, '');
  }
  if (text.startsWith('This run stays inside its folder (')) {
    return text.replace(/\s*Work with what is in the folder; a skill's SKILL\.md is read with the read tool\.$/, '');
  }
  return text.split('\n').slice(0, 2).join(' ');
}

const LOOK_KINDS: readonly ToolKind[] = ['read', 'grep', 'glob', 'web', 'websearch'];

const LOOK_COMMAND =
  /^(?:ls|dir|cat|type|head|tail|wc|rg|grep|egrep|fgrep|findstr|Select-String|find|fd|tree|stat|file|pwd|which|where|du|df|Get-ChildItem|Get-Content|git\s+(?:status|log|diff|show|branch|grep|blame|ls-files|rev-parse))(?:\s|$)/i;

const SHELL_WRITE_OR_EXEC =
  /(?:^|[^2&])>{1,2}|\$\(|`|<\(|>\(|<<|\b(?:xargs|tee)\b|-(?:delete|exec|execdir|ok|okdir|fprint|fprintf|fls)\b|--output(?:=|\s)|\b(?:Set-Content|Add-Content|Out-File|Remove-Item|Move-Item|Copy-Item|New-Item|Rename-Item|Clear-Content|Start-Process|Stop-Process)\b/i;

const GIT_BRANCH_MUTATE =
  /^git\s+branch\b.*\s(?:-[dDmMcCu]\b|--(?:delete|move|copy|set-upstream-to|unset-upstream|edit-description)\b)/i;

/**
 * Whether a step strictly only reads/searches and settled cleanly (or is currently running as a pure look step).
 * Failed, denied, cancelled, pending, or mutating multi-line/piped shell commands never hide inside an "Explored" fold.
 */
export function isReadOnlyLookStep(step: {
  kind: string;
  id?: string;
  name: string;
  input?: Record<string, unknown>;
  live?: unknown;
  forming?: string;
  result?: { content?: string; isError?: boolean; display?: ToolDisplay };
  opaque?: boolean;
}): boolean {
  if (step.kind !== 'tool') return false;
  const outcome = stepOutcome(step);
  if (outcome !== 'ok' && outcome !== 'running' && outcome !== 'forming') return false;
  const kind = toolKind(step.name);
  if (LOOK_KINDS.includes(kind)) return true;
  if (kind !== 'shell' || step.forming !== undefined) return false;
  const raw = typeof step.input?.command === 'string' ? step.input.command.trim() : '';
  if (!raw || SHELL_WRITE_OR_EXEC.test(raw)) return false;
  const segments = raw
    .split(/&&|\|\||;|\||\r?\n/)
    .map((part) => part.replace(/\s+2>(?:&1|\/dev\/null)\s*$/g, '').trim())
    .filter((part) => part.length > 0 && !part.startsWith('#'));
  if (!segments.length) return false;
  let sawLook = false;
  for (const seg of segments) {
    if (/^(?:cd|pushd|popd)(?:\s|$)/i.test(seg)) continue;
    if (GIT_BRANCH_MUTATE.test(seg)) return false;
    if (!LOOK_COMMAND.test(seg)) return false;
    sawLook = true;
  }
  return sawLook;
}
