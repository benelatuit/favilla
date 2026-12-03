import type { Message, Part } from '../types';
import { readSelector } from '../util/paths';
import { extractHardInvariants } from './invariants';
import { compactShellCommand, oneLine } from '../util/text';

type Call = Extract<Part, { type: 'tool_call' }>;
type Result = Extract<Part, { type: 'tool_result' }>;

interface WorkRecordOptions {
  clean?: (p: string) => string;
  omitRead?: Set<string>;
  text?: (r: Result) => string;
  display?: (r: Result) => Result['display'];
  exists?: (p: string) => boolean;
  log?: boolean;
  steps?: number;
  window?: number;
}

const WRITE = /^(write|Write|create|create_file|write_file)$/;
const EDIT = /^(edit|Edit|MultiEdit|str_replace|str_replace_editor|replace)$/;
const PATCH = /^(apply_patch|patch)$/;
const READ = /^(read|Read|read_file|view|cat)$/;
const SHELL = /^(shell|Bash|bash|exec_command|run|run_command|terminal)$/;
const WEB_FETCH = /^(web_fetch|WebFetch)$/;
const WEB_SEARCH = /^(web_search|WebSearch)$/;

/** How a command ended, from its result in any harness's words: Favilla's, Codex's, Claude Code's, OpenHands'. */
function exitOf(r: Result | undefined, text: string): string {
  if (!r) return 'no result';
  const m = /\[exit (\d+|none)|Exit code:? (\d+|none)|exit code (\d+)/i.exec(text);
  const code = m?.[1] ?? m?.[2] ?? m?.[3];
  return code !== undefined ? `exit ${code}` : r.isError ? 'failed' : 'exit 0';
}

/** The line of a command's output that says the most: a test count or an error near the end, else its last line. */
function lastWord(text: string): string {
  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !/^\[exit |^\[Command finished|^Exit code|^Wall time|^Output:$/i.test(l));
  const tail = lines.slice(-12);
  const telling = [...tail].reverse().find((l) => /\b(passed|failed|error|errors|exception|assert|traceback|ok\b|FAIL|PASS)/i.test(l));
  return oneLine(telling ?? tail.at(-1) ?? '', 140);
}

/**
 * The tests a run reports failing, by name, in the words of the common runners: node --test (TAP and its spec
 * reporter), vitest, jest, pytest, go and cargo. A test count near the end says how many; which ones failed is
 * further up, and after a compaction it is what the work had to remember (which test failed before the fix).
 */
export function failingTests(text: string): string[] {
  const found: string[] = [];
  for (const line of text.split('\n')) {
    const m =
      /^\s*not ok \d+ - (.+?)(?:\s+#\s.*)?$/.exec(line) ??
      /^\s*(?:✖|×|✕|✗)\s+(.+?)(?:\s+\(?\d+(?:\.\d+)?\s?m?s\)?)?$/.exec(line) ??
      /^\s*FAIL\s+\S+\s+>\s+(.+)$/.exec(line) ??
      /^FAILED\s+(\S+)/.exec(line) ??
      /^\s*--- FAIL: (\S+)/.exec(line) ??
      /^test (\S+) \.\.\. FAILED$/.exec(line);
    // TAP escapes a # and a backslash in a test's name (ticket \#5104): the name is the test's own.
    const name = m ? oneLine(m[1].trim().replace(/\\([#\\])/g, '$1'), 100) : '';
    if (name && !/^failing tests:?$/i.test(name) && !found.includes(name)) found.push(name);
  }
  return found;
}

/** A command that prints what a file holds or held (git show, cat, sed -n): its last line is code, not a verdict. */
const PRINTS_FILE = /^(?:\(in [^)]*\)\s+)?(?:cd\s+\S+\s*(?:&&|;)\s*)?(?:git\s+(?:show|diff|cat-file|log\s+(?:-p|--patch))|cat|type|head|tail|sed\s+-n|nl|less|more|Get-Content|gc)\b/i;

const pathsOf = (c: Call): string[] => {
  const i = (c.input ?? {}) as Record<string, unknown>;
  const one = i.path ?? i.file_path ?? i.file ?? i.filename;
  const many = Array.isArray(i.paths) ? i.paths : [];
  return [...(typeof one === 'string' ? [one.replace(/:\d+(?:-\d+)?$/, '')] : []), ...many.filter((p): p is string => typeof p === 'string').map(p => readSelector(p).path)];
};

const patchFiles = (c: Call): { added: string[]; changed: string[]; shrunk: string[] } => {
  const i = (c.input ?? {}) as Record<string, unknown>;
  const text = String(i.patch ?? i.input ?? '');
  const added = [...text.matchAll(/^\*\*\* Add File: (.+)$/gm)].map((m) => m[1].trim());
  const changed: string[] = [];
  const shrunk: string[] = [];
  const parts = text.split(/(?=^\*\*\* (?:Add|Update|Delete) File: )/m);
  for (const block of parts) {
    const del = /^\*\*\* Delete File: (.+)$/m.exec(block);
    if (del) {
      const f = del[1].trim();
      changed.push(f);
      shrunk.push(f);
      continue;
    }
    const upd = /^\*\*\* Update File: (.+)$/m.exec(block);
    if (!upd) continue;
    const f = upd[1].trim();
    changed.push(f);
    let minus = 0;
    let plus = 0;
    for (const line of block.split('\n')) {
      if (line.startsWith('-') && !line.startsWith('---')) minus++;
      else if (line.startsWith('+') && !line.startsWith('+++')) plus++;
    }
    if (minus > plus) shrunk.push(f);
  }
  return { added, changed, shrunk };
};

/**
 * What the work did, read from its calls and their results alone: the files it made and changed, the files it read,
 * each command with how it last ended, and one line a step. Beside a summary after compaction it is exact where a
 * summary forgets: compared with pi on 40 trajectories (2026-11-05), the next steps Favilla got wrong after compacting
 * were mostly a file made again or a command run again that the earlier work had already made or run. Asked after a
 * compaction how three earlier commands had ended, models knew 22% of them from the summary, 42% from pi's, and 97%
 * with this record. One line a step (log) is left out unless asked for: with it, DeepSeek checked the repository
 * (git status, git log) before going on, where it had gone straight on.
 */
export function workRecord(messages: Message[], o: WorkRecordOptions = {}): string {
  const clean = o.clean ?? ((p: string) => p);
  // A result's whole output: a session lets long outputs of compacted or pruned messages go from memory (text gets
  // them back from where they are kept), and the line that says how a test run ended is near the end of a long one.
  const full = (r: Result | undefined) => (r ? (o.text?.(r) ?? r.content) : '');
  const results = new Map<string, Result>();
  for (const m of messages) for (const p of m.parts) if (p.type === 'tool_result') results.set(p.callId, p);
  const made = new Set<string>();
  const edits = new Map<string, number>();
  const shrunk = new Set<string>();
  const reads = new Set<string>();
  // The reads that showed a file before its first change: its text as it was, which a later part of the work may need
  // (the rule a change removed) and recall brings back, where models went digging in git for it (2026-11-06).
  const before = new Map<string, string[]>();
  const commands = new Map<string, { runs: number; first: Result | undefined; last: Result | undefined }>();
  // What it looked up on the web, each with the call that holds the answer: a summary keeps what a page said in gist,
  // and without the list the work after a compaction searched and fetched the same things again.
  const pages = new Map<string, string>();
  const searches = new Map<string, string>();
  const rollbacks: string[] = [];
  const steps: string[] = [];
  const touch = <K, V>(m: Map<K, V>, k: K, v: V) => {
    m.delete(k);
    m.set(k, v);
  };
  const touchSet = <T>(s: Set<T>, v: T) => {
    s.delete(v);
    s.add(v);
  };
  const epochs = messages.flatMap((m, i) => m.origin === 'compaction' ? [i] : []);
  const multiCompacted = epochs.length >= 2;
  const recentEpochStart = epochs.at(-2) ?? 0;
  const touchedRecently = new Set<string>();
  const recentLookupIds = new Set<string>();
  for (const [i, m] of messages.entries()) {
    if (m.role !== 'assistant' || m.replay) continue;
    const recent = multiCompacted && i >= recentEpochStart;
    const touchedPath = (p: string) => {
      const f = clean(p);
      if (recent) touchedRecently.add(f);
      return f;
    };
    for (const c of m.parts) {
      if (c.type !== 'tool_call') continue;
      const r = results.get(c.id);
      const failed = r?.isError ? ' (failed)' : '';
      if (WRITE.test(c.name)) {
        for (const p of pathsOf(c)) if (!r?.isError) touchSet(made, touchedPath(p));
        steps.push(`wrote ${pathsOf(c).map(clean).join(', ')}${failed}`);
      } else if (EDIT.test(c.name)) {
        const ci = (c.input ?? {}) as Record<string, unknown>;
        const oldStr =
          typeof ci.oldString === 'string'
            ? ci.oldString
            : typeof ci.old_string === 'string'
              ? ci.old_string
              : typeof ci.oldText === 'string'
                ? ci.oldText
                : typeof ci.old === 'string'
                  ? ci.old
                  : '';
        const newStr =
          typeof ci.newString === 'string'
            ? ci.newString
            : typeof ci.new_string === 'string'
              ? ci.new_string
              : typeof ci.newText === 'string'
                ? ci.newText
                : typeof ci.new === 'string'
                  ? ci.new
                  : '';
        const removes = oldStr.length > newStr.length || oldStr.split('\n').length > newStr.split('\n').length;
        for (const p of pathsOf(c)) {
          if (!r?.isError) {
            const f = touchedPath(p);
            touch(edits, f, (edits.get(f) ?? 0) + 1);
            if (removes) shrunk.add(f);
          }
        }
        steps.push(`edited ${pathsOf(c).map(clean).join(', ')}${failed}`);
      } else if (PATCH.test(c.name)) {
        const f = patchFiles(c);
        if (!r?.isError) {
          for (const p of f.added) touchSet(made, touchedPath(p));
          for (const p of f.changed) {
            const path = touchedPath(p);
            touch(edits, path, (edits.get(path) ?? 0) + 1);
          }
          for (const p of f.shrunk) shrunk.add(clean(p));
        }
        steps.push(`patched ${[...f.added, ...f.changed].map(clean).join(', ')}${failed}`);
      } else if (READ.test(c.name)) {
        for (const p of pathsOf(c)) {
          if (/(?:^|[\\/])\.favilla[\\/]images[\\/]/i.test(p)) continue;
          const f = clean(p);
          touchSet(reads, f);
          if (recent && !r?.isError) touchedRecently.add(f);
          const ids = before.get(f) ?? [];
          if (!r?.isError && !edits.has(f) && !made.has(f) && !ids.includes(c.id)) {
            if (multiCompacted && ids.length === 3) before.set(f, [ids[0], ids[2], c.id]);
            else if (ids.length < 10) before.set(f, [...ids, c.id]);
          }
        }
        steps.push(`read ${pathsOf(c).map(clean).join(', ')}`);
      } else if (SHELL.test(c.name)) {
        const i = (c.input ?? {}) as Record<string, unknown>;
        const cmd = compactShellCommand(String(i.command ?? i.cmd ?? ''), 180);
        // The same command in another folder is another command.
        const dir = typeof i.workdir === 'string' ? i.workdir : typeof i.cwd === 'string' ? i.cwd : '';
        const key = `${dir ? `(in ${clean(dir)}) ` : ''}${cmd.replace(/\s+/g, ' ')}`;
        const seen = commands.get(key);
        commands.set(key, { runs: (seen?.runs ?? 0) + 1, first: seen ? seen.first : r, last: r });
        if (!r?.isError && /\bgit\s+(?:restore|checkout\s+--)\b/.test(cmd)) {
          rollbacks.push(`\`${oneLine(cmd, 80)}\` (recall call_id ${c.id})`);
        }
        steps.push(`ran \`${oneLine(cmd, 100)}\`: ${exitOf(r, full(r))}`);
      } else if (c.name === 'checkpoint') {
        const i = (c.input ?? {}) as Record<string, unknown>;
        if (i.action === 'restore' && !r?.isError) {
          const target = Array.isArray(i.paths) && i.paths.length ? (i.paths as unknown[]).map((x) => clean(String(x))).join(', ') : 'all files';
          rollbacks.push(`checkpoint ${String(i.point ?? 'point')} (${target})`);
        }
        steps.push(`checkpoint ${String(i.action ?? '')}${failed}`);
      } else if (WEB_FETCH.test(c.name)) {
        const i = (c.input ?? {}) as Record<string, unknown>;
        const url = oneLine(String(i.url ?? ''), 160);
        const what = `${url}${typeof i.prompt === 'string' && i.prompt.trim() ? ` on "${oneLine(i.prompt, 60)}"` : ''}${typeof i.start === 'number' && i.start > 0 ? ` from character ${i.start}` : ''}`;
        if (url && r && !r.isError) {
          pages.set(what, c.id);
          if (recent) recentLookupIds.add(c.id);
        }
        steps.push(`fetched ${what}${failed}`);
      } else if (WEB_SEARCH.test(c.name)) {
        const query = oneLine(String(((c.input ?? {}) as Record<string, unknown>).query ?? ''), 100);
        if (query && r && !r.isError) {
          searches.set(query, c.id);
          if (recent) recentLookupIds.add(c.id);
        }
        steps.push(`searched the web for "${query}"${failed}`);
      } else steps.push(`${c.name}${failed}`);
    }
  }
  if (!steps.length) return '';
  const tight = o.window !== undefined && o.window > 0 && o.window <= 48_000;
  const medium = o.window !== undefined && o.window > 48_000 && o.window <= 96_000;
  const changedCap = tight ? 20 : multiCompacted ? 28 : medium ? 36 : 60;
  const commandCap = tight ? 16 : multiCompacted ? 20 : medium ? 26 : 40;
  const fileCap = tight ? 16 : multiCompacted ? 20 : medium ? 22 : 30;
  const goneCap = multiCompacted ? 12 : 30;
  const EPHEMERAL_GONE_PATH =
    /(?:^|[\\/])(?:\.worktrees|wt-[\w-]+|eval-tmp-[\w-]+|vitest-[\w-]+)(?:[\\/]|$)|[\\/]scratch[\\/](?:wt-|tmp|temp|chk_|eval-tmp)/i;
  const isDeletedScratch = (p: string) => Boolean(o.exists && !o.exists(p) && /[\\/]scratch[\\/]|(?:^|[\\/])\.worktrees[\\/]/i.test(p));
  const changedOnly = [...edits].filter(([p]) => !made.has(p));
  const readOnly = [...reads].filter((p) => !made.has(p) && !edits.has(p));
  // When a list overflows, pin live workspace files where code was removed/shrunk (with pre-edit recall call_ids) first,
  // then other live files with pre-edit call_ids, and fill remaining slots with the newest edits.
  const pick = <T>(xs: T[], n: number, pinFirst: (x: T) => boolean, pinSecond?: (x: T) => boolean): T[] => {
    if (xs.length <= n) return xs;
    const held = new Set<T>(xs.filter(pinFirst).slice(-n));
    if (held.size < n && pinSecond) {
      for (const x of xs.filter((item) => !held.has(item) && pinSecond(item)).slice(-(n - held.size))) held.add(x);
    }
    if (held.size < n) {
      for (const x of xs.filter((item) => !held.has(item)).slice(-(n - held.size))) held.add(x);
    }
    return xs.filter((x) => held.has(x));
  };
  const list = (xs: string[], n = fileCap) => `${xs.slice(-n).join(', ')}${xs.length > n ? `, and ${xs.length - n} more` : ''}`;
  const lines = ['What the work before this point did, read from its own calls and their results (exact, not a summary; the files are as it left them):'];
  if (made.size) {
    const madeAll = [...made];
    const shownMade = multiCompacted ? pick(madeAll, fileCap, (p) => !isDeletedScratch(p)) : madeAll.slice(-fileCap);
    lines.push(`- Files it made: ${shownMade.join(', ')}${madeAll.length > shownMade.length ? `, and ${madeAll.length - shownMade.length} more` : ''}`);
  }
  const isLocalPath = (p: string) => !p.startsWith('..') && !/^[A-Za-z]:[\\/]/.test(p) && !p.startsWith('/');
  const asBefore = (p: string) => {
    const ids = before.get(p);
    if (!ids?.length) return '';
    const keptIds = multiCompacted && !touchedRecently.has(p) ? ids.slice(0, 1) : ids;
    return `, its text before the first: recall call_id ${keptIds.join(', ')}`;
  };
  const pickChanges = (entries: typeof changedOnly, cap: number, preferLocal = false) => pick(
    entries, cap,
    ([p]) => !isDeletedScratch(p) && (!preferLocal || isLocalPath(p)) && before.has(p) && shrunk.has(p),
    ([p]) => !isDeletedScratch(p) && (!preferLocal || isLocalPath(p)) && (preferLocal || before.has(p)),
  );
  const recentChanges = changedOnly.filter(([p]) => touchedRecently.has(p));
  const shownChanged = multiCompacted ? [
    ...pickChanges(recentChanges, changedCap),
    ...(recentChanges.length < changedCap ? pickChanges(changedOnly.filter(([p]) => !touchedRecently.has(p)), changedCap - recentChanges.length, true) : []),
  ] : pickChanges(changedOnly, changedCap);
  if (changedOnly.length)
    lines.push(`- Files it changed: ${shownChanged.map(([p, n]) => `${p} (${n} edit${n > 1 ? 's' : ''}${asBefore(p)})`).join(', ')}${changedOnly.length > changedCap ? `, and ${changedOnly.length - changedCap} more` : ''}`);
  // A file read and then removed (a fixture a run used up, a file a command deleted) is no longer on disk to read
  // again: the reads that showed it are (excluding throwaway scratch worktree directories cleaned up intentionally).
  const rawGone = o.exists ? readOnly.filter((p) => !o.exists!(p)) : [];
  const gone = rawGone.filter((p) => !EPHEMERAL_GONE_PATH.test(p) && !isDeletedScratch(p));
  const rawGoneSet = new Set(rawGone);
  const kept = readOnly.filter((p) => !rawGoneSet.has(p) && !o.omitRead?.has(p));
  if (kept.length) lines.push(`- Files it read and left as they were: ${list(kept)}`);
  const shownGone = pick(gone, goneCap, (p) => before.has(p));
  if (gone.length) lines.push(`- Files it read that are gone now: ${shownGone.map((p) => `${p}${before.has(p) ? ` (recall call_id ${before.get(p)!.join(', ')})` : ''}`).join(', ')}${gone.length > goneCap ? `, and ${gone.length - goneCap} more` : ''}`);
  // A summary keeps how removed code worked in gist only: on a long refactoring task a run that did not look back
  // rebuilt a retired format's rule wrong, and the two that recalled its old text got it right (2026-11-06).
  if (before.size && (shownChanged.some(([p]) => before.has(p)) || shownGone.some((p) => before.has(p)))) lines.push('- Before you write code that has to keep how removed or rewritten code worked, recall that code\'s text from before the change (the call ids above): the summary keeps its gist, not every rule.');
  // Search, listing, file-printing, and routine test/typecheck commands are repeatable probes, whereas non-ephemeral
  // commands whose stdout captured multi-line runtime diagnostics, audits, or historical git blobs hold one-time facts.
  const EPHEMERAL_SHELL =
    /^\s*(?:\(in [^)]*\)\s+)?(?:(?:cd|pushd)\s+[^;&]+(?:&&|;)\s*)?(?:grep|egrep|fgrep|rg|ripgrep|find|fd|ls|dir|pwd|wc|echo|printf|which|where|true|false|sleep|mkdir|rm|mv|cp|touch|chmod|cat|type|head|tail|sed\s+-n|nl|less|more|Get-Content|gc|git\s+(?:status|diff|branch|rev-parse|add)|(?:npm|pnpm|yarn|bun)\s+(?:(?:--dir|--filter|-C|-F|--prefix)\s+(?:'[^']*'|"[^"]*"|\S+)\s+|run\s+|exec\s+)*(?:test|lint|typecheck|check|build)\b|npx\s+(?:--prefix\s+(?:'[^']*'|"[^"]*"|\S+)\s+)?(?:vitest|jest|tsc|eslint|biome)\b|vitest\b|jest\b|pytest\b|cargo\s+(?:test|check|clippy)\b|go\s+(?:test|vet)\b|node\s+--test\b|tsc\b)/i;
  const bodyLinesOf = (text: string): string[] =>
    text
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !/^\[exit |^\[Command finished|^Exit code|^Wall time|^Output:$/i.test(l));
  // How one run ended: the tests it names failing, else its telling line; a failure or multi-line output truncated by
  // lastWord names its call, which takes recall straight to the whole output.
  const ended = (cmd: string, r: Result | undefined): string => {
    const text = full(r);
    const how = exitOf(r, text);
    const failing = failingTests(text);
    const bodyLines = bodyLinesOf(text);
    const word = failing.length ? `failing: ${failing.slice(0, 3).join(' · ')}${failing.length > 3 ? ` and ${failing.length - 3} more` : ''}` : PRINTS_FILE.test(cmd) ? `${text.split('\n').length} lines` : lastWord(text);
    const id = r && (how !== 'exit 0' || text.length > 240 || bodyLines.length > 4) ? ` (recall call_id ${r.callId})` : '';
    return `${how}${word ? `, ${word}` : ''}${id}`;
  };
  const VERIFICATION_SHELL =
    /(?:^|&&|;|\s)(?:(?:npm|pnpm|yarn|bun)\s+(?:(?:--dir|--filter|-C|-F|--prefix)\s+(?:'[^']*'|"[^"]*"|\S+)\s+|run\s+|exec\s+)*(?:test|lint|typecheck|check|build)\b|npx\s+(?:--prefix\s+(?:'[^']*'|"[^"]*"|\S+)\s+)?(?:vitest|jest|tsc|eslint|biome)\b|vitest\b|jest\b|pytest\b|cargo\s+(?:test|check|clippy|build)\b|go\s+(?:test|vet|build)\b|node\s+--test\b|tsc\b)/i;
  if (commands.size) {
    const allCmds = [...commands];
    // Cap pinned failures to the newest 65% of slots (and in multi-compaction sessions, only within the recent command window)
    // so ancient resolved scratch failures never crowd out current work forever.
    const failPool = multiCompacted ? allCmds.slice(-commandCap * 2) : allCmds;
    const failingKeys = new Set(
      failPool
        .filter(([, c]) => exitOf(c.last, full(c.last)) !== 'exit 0')
        .slice(-Math.max(1, Math.floor(commandCap * 0.65)))
        .map(([cmd]) => cmd),
    );
    const recentGreenVerify = new Set(
      allCmds
        .filter(([cmd, c]) => VERIFICATION_SHELL.test(cmd) && exitOf(c.last, full(c.last)) === 'exit 0')
        .slice(-6)
        .map(([cmd]) => cmd),
    );
    const shownCommands = pick(
      allCmds,
      commandCap,
      ([cmd]) => failingKeys.has(cmd),
      ([cmd, c]) => {
        if (recentGreenVerify.has(cmd)) return true;
        if (c.runs > 1 && c.first && exitOf(c.first, full(c.first)) !== exitOf(c.last, full(c.last))) return true;
        if (EPHEMERAL_SHELL.test(cmd)) return false;
        const text = full(c.last);
        const lines = bodyLinesOf(text);
        return text.length > 240 || lines.length > 1;
      },
    );
    lines.push(
      `- Commands, with how each last ended, and the first run when it ended otherwise${commands.size > shownCommands.length ? ` (${shownCommands.length} of ${commands.size} unique commands; earlier runs searchable via recall)` : ''}:`,
    );
    for (const [cmd, c] of shownCommands) {
      const last = ended(cmd, c.last);
      const first = c.runs > 1 && c.first ? ended(cmd, c.first) : '';
      lines.push(`  - \`${cmd}\`${c.runs > 1 ? ` (${c.runs} runs)` : ''}: ${last}${first && exitOf(c.first, full(c.first)) !== exitOf(c.last, full(c.last)) ? `. The first: ${first}` : ''}`);
    }
  }
  const webList = (items: Map<string, string>, cap: number, quote: boolean) => {
    const recent = [...items].filter(([, id]) => !multiCompacted || recentLookupIds.has(id));
    const earlier = items.size - recent.length;
    const shown = list(recent.map(([q, id]) => `${quote ? `"${q}"` : q} (call_id ${id})`), cap);
    return [shown, earlier ? `(and ${earlier} earlier web lookups searchable via recall)` : ''].filter(Boolean).join(' ');
  };
  if (searches.size) lines.push(`- Web searches it ran: ${webList(searches, multiCompacted ? 8 : 15, true)}`);
  if (pages.size) lines.push(`- Web pages it read, which recall brings back word for word: ${webList(pages, multiCompacted ? 10 : 20, false)}`);
  if (rollbacks.length) lines.push(`- Rolled back earlier attempts: ${rollbacks.slice(-6).join('; ')} (check why these failed before retrying them).`);
  lines.push(...extractHardInvariants(messages, full, o.display));
  if (!o.log) return lines.join('\n');
  const keep = o.steps ?? 60;
  lines.push(`- Its steps, one a line${steps.length > keep ? ` (the last ${keep} of ${steps.length})` : ''}:`);
  const shown = steps.slice(-keep);
  const first = steps.length - shown.length;
  shown.forEach((s, i) => lines.push(`  ${first + i + 1}. ${s}`));
  return lines.join('\n');
}
