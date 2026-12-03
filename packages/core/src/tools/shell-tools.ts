import fs from 'node:fs';
import { stripVTControlCharacters } from 'node:util';
import path from 'node:path';
import { displayPath, isInside, isWindows, resolvePath } from '../util/paths';
import { cleanTerminal, oneLine, truncateMiddle } from '../util/text';
import { sleep } from '../util/async';
import { beforeTree } from './before';
import { isLongLivedCommand, isPersistentDaemonCommand } from './jobs';
import { agentEnv, PIPE_CLOSED, runShell, type ShellInfo } from './shell';
import { loopSpans, shellMask } from './shell-syntax';
import { clearCommandFailure, recordCommandFailureDelta, unreadFailureSourceSlices } from './failure-context';
import { collectShellWriteEffects, snapshotWorkspaceForShell } from './shell-writes';
import { foregroundTimeout, type ToolDef } from './types';

export interface ShellInput {
  command: string;
  timeoutMs?: number;
  workdir?: string;
  background?: boolean;
  persist?: boolean;
  description?: string;
  /** Run on the code as it was before this session's changes, with the session's test files as they are now. */
  before?: boolean;
  /** Result layout the model family was trained on. */
  format?: 'claude' | 'codex' | 'favilla';
}

function expandSimpleGlob(cwd: string, pattern: string): string[] | null {
  if (!pattern || /[*?[\]]/.test(path.dirname(pattern))) {
    if (!/[*?[\]]/.test(pattern)) return [path.resolve(cwd, pattern)];
    return null;
  }
  const dir = path.resolve(cwd, path.dirname(pattern));
  const base = path.basename(pattern);
  if (base.includes('[') || base.includes('?')) return null;
  const escaped = base.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*/g, '[^/\\\\]*');
  const re = new RegExp(`^${escaped}$`);
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && re.test(e.name))
      .map((e) => path.join(dir, e.name))
      .sort();
  } catch {
    return null;
  }
}

function collectCatSegmentFiles(segment: string, cwd: string, into: string[]): boolean {
  const s = segment.trim();
  if (!s || /^echo\b/.test(s)) return true;
  if (!/^cat\s+/.test(s)) return false;
  const tokens = s.slice(3).trim().split(/\s+/).filter(Boolean);
  if (!tokens.length || tokens.length > 16) return false;
  for (const tok of tokens) {
    if (tok.startsWith('-')) {
      if (tok === '-n' || tok === '-b') continue;
      return false;
    }
    const unquoted = tok.replace(/^(['"])(.*)\1$/, '$2');
    if (!unquoted || unquoted.includes('$')) return false;
    const expanded = expandSimpleGlob(cwd, unquoted);
    if (!expanded || !expanded.length) return false;
    for (const abs of expanded) {
      try {
        const st = fs.statSync(abs);
        if (!st.isFile() || st.size > 128_000) return false;
        into.push(abs);
        if (into.length > 24) return false;
      } catch {
        return false;
      }
    }
  }
  return true;
}

/**
 * When a foreground `cat` (including simple `&&`/`;` chains, 1-level globs like `cat src/*.ts`, and
 * `for d in a b; do ... cat $d/src/*.ts; done` loops) succeeds with untruncated, unfolded output, the model
 * has seen the exact verbatim contents of each file, so record them in FileTracker.
 */
export function recordShellCatReads(command: string, cwd: string, record: (absPath: string) => void): void {
  const trimmed = command.trim();
  if (!/\bcat\s+/.test(trimmed) || /[|><`]|\$\(/.test(trimmed)) return;
  const files: string[] = [];

  // Form 1: `for <var> in <items...>; do <body with echo/cat>; done`
  const loopMatch = /^for\s+([A-Za-z_]\w*)\s+in\s+([^;\n]+?)\s*(?:;|\n)\s*do\s+([\s\S]+?)\s*(?:;|\n)\s*done$/.exec(trimmed);
  if (loopMatch) {
    const [, varName, rawItems, body] = loopMatch;
    if (rawItems.includes('$') || /[*?[\]]/.test(rawItems)) return;
    const items = rawItems.trim().split(/\s+/).map((x) => x.replace(/^(['"])(.*)\1$/, '$2')).filter(Boolean);
    if (!items.length || items.length > 16) return;
    const varRe = new RegExp(`\\$\\{?${varName}\\}?`, 'g');
    for (const item of items) {
      const concreteBody = body.replace(varRe, item);
      if (concreteBody.includes('$')) return;
      const parts = concreteBody.split(/\s*(?:&&|;|\n)\s*/).filter(Boolean);
      if (!parts.some((p) => /^cat\s+/.test(p.trim()))) return;
      for (const part of parts) {
        if (!collectCatSegmentFiles(part, cwd, files)) return;
      }
    }
    for (const f of new Set(files)) record(f);
    return;
  }

  // Form 2: Single or chained `cat` / `echo` commands (`cat a.ts b.ts`, `cat src/*.ts`, `cat a.ts && cat b.ts`)
  if (trimmed.includes('$')) return;
  const segments = trimmed.split(/\s*(?:&&|;|\n)\s*/).filter(Boolean);
  if (!segments.length || segments.length > 16 || !segments.some((p) => /^cat\s+/.test(p.trim()))) return;
  for (const seg of segments) {
    if (!collectCatSegmentFiles(seg, cwd, files)) return;
  }
  for (const f of new Set(files)) record(f);
}

const UI_LIMIT = 200_000;

/** Only identical adjacent terminal lines. A new clock, count or diagnostic starts another run. */
function foldRepeatedLines(text: string): string {
  if (text.length < 4096) return text;
  const lines = text.split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length;) {
    let end = i + 1;
    while (end < lines.length && lines[end] === lines[i]) end++;
    const note = `[${end - i} consecutive identical lines]`;
    if (end - i >= 3 && (end - i - 1) * (lines[i].length + 1) > note.length + 1) out.push(lines[i], note);
    else for (let j = i; j < end; j++) out.push(lines[j]);
    i = end;
  }
  const folded = out.join('\n');
  return folded.length + 256 < text.length ? folded : text;
}

const KEEP_LINE = /(?:\bfail(?:ed|ure|ing)?\b|\berrors?\b|\berr!|\bwarn(?:ing)?\b|\bpanic\b|\btraceback\b|\bexception\b|\bassert(?:ion)?\b|\bexpected\b|\breceived\b|\bnot ok\b|[✗✘✕×❌]|\b[\w./\\-]+:\d+:\d+:|\b(?:test files\b|tests\s+\d+\b|test result:|short test summary\b|ran \d+ tests\b))/i;
const PROGRESS_LINES = [
  /^\s*(?:✓|✔|PASS)\s+\S+/,
  /^\s*(?:\S+::\S+\s+PASSED(?:\s+\[\s*\d+%\])?|PASSED\s+\S+::\S+)\s*$/,
  /^(?:ok\s+\S+\s+(?:\(cached\)(?=\s|$)|[\d.]+s\b)|---\s+PASS:\s+\S+)/,
  /^(?:test\s+\S+\s+\.\.\.\s+ok\s*$|\s*(?:Compiling|Downloading|Downloaded|Fresh|Locking)\s+\S+\s+v\d)/,
  /^ok\s+\d+\b/,
];

export function foldTerminalOutput(text: string): string {
  const afterIdentical = foldRepeatedLines(text);
  if (text.length < 1500) return afterIdentical;
  const lines = afterIdentical.split('\n');
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i <= lines.length; i++) {
    if (i < lines.length) {
      const line = stripVTControlCharacters(lines[i]);
      if (PROGRESS_LINES.some(re => re.test(line)) && !KEEP_LINE.test(line)) continue;
    }
    const count = i - start;
    const note = `[${count - 5} passing/progress lines folded]`;
    if (count >= 12 && lines.slice(start + 3, i - 2).join('\n').length - note.length >= 200) {
      out.push(lines[start], lines[start + 1], lines[start + 2], note, lines[i - 2], lines[i - 1]);
    } else {
      for (let j = start; j < i; j++) out.push(lines[j]);
    }
    if (i < lines.length) out.push(lines[i]);
    start = i + 1;
  }
  const folded = out.join('\n');
  return folded.length + 200 <= afterIdentical.length ? folded : afterIdentical;
}

/** A pause shorter than this (a server's moment to start) is not a wait. */
export const WAIT_MOST_S = 10;

/**
 * Seconds a command spends sleeping (sleep, Start-Sleep, timeout /t, ping -n as a pause), and Infinity for a sleep of a
 * second or more inside a loop: a wait of unknown length.
 */
export function foregroundWait(command: string, kind?: ShellInfo['kind']): number {
  if (!/\b(?:sleep|timeout|ping)\b/i.test(command)) return 0;
  const style = kind ? (kind === 'cmd' ? 'cmd' : kind === 'pwsh' || kind === 'powershell' ? 'ps' : 'sh')
    : /\bfor\s+\/[lfdr]\b/i.test(command) ? 'cmd' : /\b(?:Start-Sleep|(?:for|while|foreach)\s*\([^)]*\)\s*\{)/i.test(command) ? 'ps' : 'sh';
  // Text passed back to a shell may be executable, including substitutions inside double quotes.
  const mask = shellMask(command, style, true);
  const nested = mask && /\b(?:eval|(?:ba|z|da)?sh\s+(?:-[\w]*c\b|[^;&|\n]*<<)|(?:powershell|pwsh)(?:\.exe)?\s+-(?:c|command)\b|cmd(?:\.exe)?\s+\/c\b)/i.test(mask);
  const loops = mask === undefined || nested ? undefined : loopSpans(mask, style);
  const source = mask !== undefined && loops !== undefined ? mask : command;
  let seconds = 0;
  let longest = 0;
  for (const m of source.matchAll(/\bsleep\s+(\d+(?:\.\d+)?)([smh]?)\b|\bStart-Sleep\s+(?:-(?:Seconds|s)\s+)?(\d+(?:\.\d+)?)\b|\bStart-Sleep\s+-(?:Milliseconds|m)\s+(\d+)|\btimeout(?:\.exe)?\s+\/t\s+(\d+)|\bping(?:\.exe)?\s+-n\s+(\d+)\s+(?:127\.0\.0\.1|localhost)/gi)) {
    const s = m[1] ? Number(m[1]) * (m[2] === 'm' ? 60 : m[2] === 'h' ? 3600 : 1) : m[3] ? Number(m[3]) : m[4] ? Number(m[4]) / 1000 : Number(m[5] ?? m[6] ?? 0);
    seconds += s;
    if (s >= 1 && loops?.some(l => l.from <= m.index! && m.index! < l.to)) return Infinity;
    longest = Math.max(longest, s);
  }
  // A loop as shells write one: bash's while/until/for … do, PowerShell's while ( / for ( / foreach ( / do {, cmd's for /l.
  return !loops && longest >= 1 && /\b(?:while|until|for)\b[\s\S]*?\bdo\b|\b(?:while|for|foreach)\s*\(|\bdo\s*\{|\bfor\s+\/[lfdr]\b/i.test(command) ? Infinity : seconds;
}

export function diagnoseShellEnvHint(command: string, cleanOutput: string, runCwd: string, workspaceCwd: string, exitCode?: number): string {
  const pnpmBin = /\bERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL\b/.test(cleanOutput) && /Command "([\w.-]+)" not found/i.exec(cleanOutput)?.[1];
  const bin = pnpmBin || /(?:^|:\s+)['"]?([\w.-]+)['"]?: command not found\s*$/im.exec(cleanOutput)?.[1] ||
    /^['"]?([\w.-]+)['"]? is not recognized as an internal or external command/im.exec(cleanOutput)?.[1] ||
    (exitCode === 127 && /^([\w.-]+)(?:\s|$)/.exec(command.trim())?.[1]);
  if (!bin || bin === '.' || bin === '..') return '';
  const candidates = [`node_modules/.bin/${bin}`, ...(isWindows ? [`node_modules/.bin/${bin}.cmd`] : [])];
  if (!pnpmBin) for (const env of ['.venv', 'venv']) candidates.push(`${env}/bin/${bin}`, `${env}/Scripts/${bin}.exe`);
  for (let dir = path.resolve(runCwd), depth = 0; isInside(workspaceCwd, dir) && (!pnpmBin || depth <= 5); dir = path.dirname(dir), depth++) {
    for (const rel of candidates) {
      const abs = path.join(dir, rel);
      if (!fs.statSync(abs, { throwIfNoEntry: false })?.isFile()) continue;
      const root = displayPath(workspaceCwd, dir);
      return pnpmBin ? `[Env hint: \`${bin}\` is installed at workspace root (${root}/${rel}), not in every filtered package; invoke \`npx --prefix ${root} ${bin}\` or that binary path directly.]` :
        `[Env hint: \`${bin}\` is not on PATH, but exists locally at \`${displayPath(workspaceCwd, abs)}\`.]`;
    }
    if (dir === path.dirname(dir)) break;
  }
  return '';
}

export const shellTool: ToolDef<ShellInput> = {
  kind: 'shell',
  readOnly: false,
  title: (i) => oneLine(i.command, 160),
  async execute(input, ctx) {
    let cwd = input.workdir ? resolvePath(ctx.cwd, input.workdir) : ctx.cwd;
    if (!fs.existsSync(cwd)) return { content: `Working directory ${input.workdir} does not exist.`, isError: true };
    // On the old code: the copy of the project as it was before this session changed it, its test files kept.
    let onOld = '';
    if (input.before) {
      const originals = ctx.checkpoints?.originals?.() ?? new Map<string, Buffer | null>();
      if (!originals.size) return { content: 'Nothing has changed in this session yet, so the code as it was is the code as it is: run it without before.' };
      const rel = path.relative(ctx.cwd, cwd);
      if (rel.startsWith('..') || path.isAbsolute(rel)) return { content: 'before works in folders inside the working directory.', isError: true };
      const tree = beforeTree(ctx.cwd, ctx.sessionId, originals);
      if ('error' in tree) return { content: `No copy of the old code to run on: ${tree.error}.`, isError: true };
      cwd = path.join(tree.root, rel);
      onOld = "On the code as it was before this session's changes, with your test files as they are now:\n";
    }
    let command = input.command;
    let background = !!input.background;
    if (!background && (ctx.shell.kind === 'bash' || ctx.shell.kind === 'zsh' || ctx.shell.kind === 'sh') &&/(^|[^&])&\s*$/.test(command)) {
      background = true;
      command = command.replace(/&\s*$/, '');
    }
    // Someone is there to talk to the agent: a wait in the foreground keeps them out until it ends, and a background
    // command's end wakes the session anyway: sleeping in the terminal blocks the chat and the work.
    const wait = ctx.interactive && !background ? foregroundWait(command, ctx.shell.kind) : 0;
    if (wait >= WAIT_MOST_S) {
      const option = input.format === 'favilla' ? 'background: true' : 'run_in_background: true';
      return {
        content: `Not run: command sleeps/loops >=${WAIT_MOST_S}s in foreground. Re-run with ${option} so completion wakes you without blocking chat.`,
        isError: true,
      };
    }
    if (background) {
      // Another session in this folder runs it already: one dev server for the folder, not two on one port.
      const twin = ctx.jobs.twin(command, cwd);
      if (twin) {
        const lines = cleanTerminal(twin.buffer).trimEnd().split('\n').slice(-15).join('\n');
        return {
          content: `Not started: another Favilla session in this folder runs this command already (for ${Math.round((Date.now() - twin.started) / 1000)} s), and a second one would fight it for its port. Use that one: its whole output is in ${twin.logPath}, its address among the lines there. It is that session's to stop.${lines ? `\nIts latest output:\n${lines}` : ''}`,
        };
      }
      const job = ctx.jobs.start(command, cwd, ctx.childEnv, { callId: ctx.callId, originalCommand: input.command, persist: !!input.persist || isPersistentDaemonCommand(command) });
      await sleep(1500, ctx.signal).catch(() => {});
      const first = ctx.jobs.read(job.id);
      const out = truncateMiddle(cleanTerminal(first.output), Math.min(ctx.outputChars, 4000)).text.trim();
      const running = !first.job?.done;
      const guide = job.persisted && running
        ? 'This daemon survives session reloads. Use job wait with until for readiness, or kill to stop it.'
        : ctx.wakes && running
        ? `When it ends, its exit code and last lines come to you as a message, and they wake you if your turn is over: finish any independent work, then end your turn now with one short status line (even if the user asked only for the final result) — do not poll it or its log with job, shell, read, or sleep while it runs (use job wait with until only once for a server readiness line, or kill to stop a server).`
        : `Check on it with the job output tool (id ${job.id}); stop it with the kill tool when done.`;
      return {
        content: `${onOld}Started background job ${job.id} (${first.status}). Output log: ${job.logPath}\n${out ? `First output:\n${out}\n` : ''}${guide}`,
        display: { kind: 'terminal', command: input.command, output: first.output.slice(-UI_LIMIT), exitCode: first.job?.done ? first.job.exitCode : null, durationMs: 1500, cwd: displayPath(ctx.cwd, cwd), background: job.id },
      };
    }
    const timeoutMs = foregroundTimeout(ctx, Math.min(Math.max(input.timeoutMs ?? ctx.config.bashTimeoutMs ?? 120_000, 1000), 600_000));
    const logFile = path.join(ctx.outputDir, `${ctx.callId}.log`);
    const wsSnap = !input.before ? snapshotWorkspaceForShell(ctx.cwd, cwd, command, ctx) : null;
    const run = await runShell(ctx.shell, command, { cwd, timeoutMs, signal: ctx.signal, env: agentEnv(ctx.childEnv), onData: ctx.progress, logFile, memoryGuard: ctx.config.memoryGuard !== false, steps: true });
    const clean = cleanTerminal(run.output).replace(/\s+$/, '');
    const folded = foldTerminalOutput(clean);
    const cut = truncateMiddle(folded, ctx.outputChars);
    if (!input.before && run.exitCode === 0 && !cut.truncated && folded === clean && ctx.files) {
      recordShellCatReads(command, cwd, (abs) => ctx.files.recordRead(abs));
    }
    const writeEffects =
      wsSnap && !run.stoppedFor && !run.timedOut && !run.aborted && (run.exitCode === 0 || run.exitCode === PIPE_CLOSED)
        ? await collectShellWriteEffects(wsSnap, ctx)
        : null;
    let logPath = run.logPath;
    if ((cut.truncated || folded !== clean) && !logPath) {
      fs.mkdirSync(ctx.outputDir, { recursive: true });
      fs.writeFileSync(logFile, run.output);
      logPath = logFile;
    }
    const notes: string[] = [];
    if (run.stoppedFor) notes.push(`Stopped by Favilla: ${run.stoppedFor}. Run a narrower command (one package or one test at a time), or limit what it loads.`);
    else if (run.timedOut) notes.push(`Timed out after ${Math.round(timeoutMs / 1000)}s${run.timeoutDetail ? ` (${run.timeoutDetail})` : ''} and was stopped. Run servers, watchers, and multi-minute commands in the background instead.`);
    else if (run.aborted) notes.push('Interrupted by the user.');
    else if (run.exitCode === PIPE_CLOSED) notes.push('A later command in the pipe stopped reading, so the commands before it were cut short.');
    else if (run.exitCode !== 0) notes.push(`Exit code ${run.exitCode}`);
    if (cut.truncated) notes.push(`Output truncated; full output (${clean.length} chars) saved to ${logPath}. Read or grep that file for the omitted part.`);
    else if (folded !== clean) notes.push(`Full output saved to ${logPath}.`);
    const body = cut.text || (run.exitCode === 0 ? '(no output)' : '');
    const failureSlices =
      !input.before && !run.stoppedFor && !run.timedOut && !run.aborted && run.exitCode !== 0 && run.exitCode !== null && run.exitCode !== PIPE_CLOSED && ctx.files
        ? unreadFailureSourceSlices(run.output, cwd, ctx)
        : '';
    let suffix = `${failureSlices ? `\n\n${failureSlices}` : ''}${writeEffects?.diagnosticsSuffix ?? ''}`;
    if (!input.before && !run.aborted && !run.stoppedFor && !run.timedOut) {
      if (run.exitCode === 0) clearCommandFailure(ctx.sessionId, cwd, command, 'shell');
      else if (run.exitCode !== null && run.exitCode !== PIPE_CLOSED) {
        suffix += recordCommandFailureDelta(ctx.sessionId, cwd, command, run.output, 'shell', ctx);
        const hint = diagnoseShellEnvHint(command, clean, cwd, ctx.cwd, run.exitCode);
        if (hint) suffix += `\n${hint}`;
      }
    }
    const content =
      input.format === 'codex'
        ? `Exit code: ${run.exitCode ?? 'none'}\nWall time: ${(run.durationMs / 1000).toFixed(1)} seconds\n${notes.filter((n) => !n.startsWith('Exit code')).map((n) => `${n}\n`).join('')}Output:\n${cut.text}${suffix}`
        : input.format === 'favilla'
          ? // The status closes the output, where a terminal shows it: exit code, time, then anything unusual.
            `${body || '(no output)'}\n[exit ${run.exitCode ?? 'none'} · ${(run.durationMs / 1000).toFixed(1)} s${notes
              .filter((n) => !n.startsWith('Exit code'))
              .map((n) => ` · ${n}`)
              .join('')}]${suffix}`
          : `${body}${notes.length ? `\n\n[${notes.join(' ')}]` : ''}${suffix}`;
    return {
      content: onOld + content,
      isError: !!run.stoppedFor || run.timedOut || run.aborted || (run.exitCode !== 0 && run.exitCode !== null && run.exitCode !== PIPE_CLOSED),
      display: {
        kind: 'terminal',
        command,
        ...(run.steps && { steps: run.steps }),
        output: run.output.length > UI_LIMIT ? run.output.slice(-UI_LIMIT) : run.output,
        exitCode: run.exitCode,
        durationMs: run.durationMs,
        cwd: displayPath(ctx.cwd, cwd),
        truncated: cut.truncated,
        logPath,
        timedOut: run.timedOut,
        stopped: run.aborted || undefined,
        stoppedFor: run.stoppedFor,
        ...(writeEffects?.writtenDisplay.length ? { written: writeEffects.writtenDisplay } : {}),
      },
    };
  },
};

export interface JobInput {
  id: string;
  action: 'output' | 'kill' | 'input' | 'wait';
  /** For wait: a regex the output must show (a server's "ready" line); without it, wait for the job to end. */
  until?: string;
  /** For wait: give up after this long (default 30 s, at most 5 minutes). */
  timeoutMs?: number;
  filter?: string;
  /** Text for the job's standard input, sent before reading its output. */
  input?: string;
}

export const jobTool: ToolDef<JobInput> = {
  kind: 'job',
  readOnly: false,
  title: (i) => `${i.action === 'kill' ? 'Stop' : i.input ? 'Answer' : 'Check'} ${i.id}`,
  async execute(input, ctx) {
    if (input.action === 'kill') return { content: ctx.jobs.kill(input.id) };
    let waited = '';
    let timedOut = false;
    let wakeBlocked = false;
    const liveBefore = ctx.jobs.get(input.id);
    if (input.input && liveBefore) {
      liveBefore.wakeWaitTurn = undefined;
      liveBefore.wakePolls = 0;
    }
    if (input.action === 'wait') {
      let re: RegExp | null = null;
      try {
        re = input.until ? new RegExp(input.until, 'm') : null;
      } catch (e) {
        return { content: `Invalid regex for until: ${(e as Error).message}`, isError: true };
      }
      if (ctx.wakes && !input.input && liveBefore && !liveBefore.done && ctx.turn && liveBefore.wakeWaitTurn === ctx.turn) {
        wakeBlocked = true;
        waited = 'still running; already waited in this turn — its exit code and last lines will come to you as a message and wake you once your turn ends. Stop polling and end your turn now after any independent work';
      } else {
        // With someone there, a long wait keeps them from talking to the agent, and the job's end comes as a message anyway.
        // Without an `until` readiness pattern in a waking session, check briefly in case a fast command just exited, then yield.
        const cap = ctx.wakes && !re ? 2_000 : ctx.interactive ? 60_000 : 300_000;
        const def = ctx.wakes && !re ? 2_000 : 30_000;
        const limit = Math.min(Math.max(input.timeoutMs ?? def, 1000), cap);
        const started = Date.now();
        for (;;) {
          const p = ctx.jobs.peek(input.id);
          if (!p) break;
          if (re && re.test(cleanTerminal(p.text))) {
            waited = `matched /${input.until}/ after ${((Date.now() - started) / 1000).toFixed(1)} s`;
            break;
          }
          if (p.done) {
            waited = 'the job ended';
            break;
          }
          if (Date.now() - started >= limit || ctx.signal.aborted) {
            timedOut = !ctx.signal.aborted;
            if (timedOut && ctx.wakes && ctx.turn) {
              if (liveBefore) liveBefore.wakeWaitTurn = ctx.turn;
              wakeBlocked = true;
            }
            const longLived = liveBefore ? isLongLivedCommand(liveBefore.command) : false;
            waited = re
              ? `no match after ${Math.round(limit / 1000)} s; it is still running${ctx.wakes ? '. Its end will come to you as a message and wake you if your turn is over: do not wait or poll again; finish independent work or end your turn now' : ''}`
              : `still running after ${Math.round(limit / 1000)} s${ctx.wakes ? (longLived ? '; pass until with a readiness pattern to wait for a server line, or check output/kill as needed' : '. Its end will come to you as a message and wake you if your turn is over: do not wait or poll again; finish independent work or end your turn now') : ''}`;
            break;
          }
          await sleep(250, ctx.signal).catch(() => {});
        }
      }
    }
    if (input.input) {
      const problem = ctx.jobs.write(input.id, input.input);
      if (problem) return { content: problem, isError: true };
      // Give the program a moment to react before reading what it printed.
      await new Promise((r) => setTimeout(r, 800));
    }
    const r = ctx.jobs.read(input.id, input.filter);
    const out = truncateMiddle(cleanTerminal(r.output), ctx.outputChars).text.trim();
    if (!r.job) return r.prior ? { content: `${input.id} ${r.status}.\n${out || 'No new output since the last check.'}` } : { content: r.status, isError: true };
    if (input.action === 'output' && !input.input && ctx.wakes && !r.job.done && ctx.turn) {
      if (r.job.wakePollTurn !== ctx.turn) {
        r.job.wakePollTurn = ctx.turn;
        r.job.wakePolls = 0;
      }
      if (isLongLivedCommand(r.job.command) && out.length > 0) {
        r.job.wakePolls = 0;
      } else {
        r.job.wakePolls = (r.job.wakePolls ?? 0) + 1;
        if ((r.job.wakePolls ?? 0) >= 2 || r.job.wakeWaitTurn === ctx.turn) {
          wakeBlocked = true;
          waited = 'still running; its end will come to you as a message and wake you if your turn is over — stop polling and end your turn after any independent work';
        }
      }
    }
    const progress = wakeBlocked ? false : out.length > 0 || (!r.job.done && timedOut);
    return {
      content: `${input.id} ${r.status}${waited ? ` (${waited})` : ''}.\n${out ? `New output:\n${out}` : 'No new output since the last check.'}`,
      progress,
      display: { kind: 'terminal', command: r.job.command, output: r.output.slice(-UI_LIMIT), exitCode: r.job.done ? r.job.exitCode : null, durationMs: Date.now() - r.job.started, cwd: displayPath(ctx.cwd, r.job.cwd), background: r.job.id },
    };
  },
};
