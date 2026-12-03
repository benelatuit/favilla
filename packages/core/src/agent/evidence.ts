import fs from 'node:fs';
import os from 'node:os';
import { workbench } from '../context/bench';
import path from 'node:path';
import type { FileVersion, Message, Part, TextPart, ToolCallPart, ReadEvidence, ToolEvidence, ToolResultPart } from '../types';
import { fileDigest, type FileTracker } from '../tools/filestate';
import { displayPath, normalizeForCompare, resolvePath } from '../util/paths';
import { cleanTerminal, compactShellCommand, oneLine } from '../util/text';
import { PIPE_CLOSED } from '../tools/shell';
import { isCheckCommand, isCode, printsFailure, ranNoTests, runsSomething } from './turn-checks';

type Outcome = Pick<ToolResultPart, 'content' | 'isError' | 'display'>;

export function snapshotVersions(files: string[]): FileVersion[] {
  return [...new Set(files)].slice(-32).map((p) => ({ path: p, digest: fileDigest(p) }));
}

/** Facts supplied by the tool, not an interpretation of the model's reasoning or of a defect's root cause. */
export function observeOutcome(kind: string, input: Record<string, unknown>, out: Outcome, cwd: string, inputs: FileVersion[]): ToolEvidence {
  const evidence: ToolEvidence = {};
  const d = out.display;
  const text = cleanTerminal(d?.kind === 'terminal' ? d.output : d?.kind === 'checks' ? [out.content, ...d.results.flatMap((r) => [r.summary ?? '', ...r.problems])].join('\n') : out.content);
  const diagnostic = oneLine(text.trim().split(/\r?\n/).find((l) => /error|fail|not found|no such|cannot|expected|stopped|interrupt/i.test(l)) ?? text.trim(), 280);
  const command = d?.kind === 'terminal' ? d.command : d?.kind === 'checks' ? d.results.map((r) => r.command).join('; ') : '';
  // `find | head` ends this way and nothing went wrong; a test run cut short the same way gave no verdict.
  const pipeClosed = d?.kind === 'terminal' && d.exitCode === PIPE_CLOSED;
  const stopped = d?.kind === 'terminal' && d.stopped;
  const interrupted = d?.kind === 'terminal' ? !!(stopped || d.timedOut || d.stoppedFor || (d.background && kind !== 'job') || d.exitCode === null || (pipeClosed && isCheckCommand(d.command))) :
    d?.kind === 'checks' ? !!d.incomplete || d.results.some((r) => r.timedOut || r.problems.some((p) => /^Stopped by \w+:/.test(p))) : !!out.isError && /Interrupted by the user/.test(text);
  const failed = !pipeClosed && (!!out.isError || (d?.kind === 'terminal' && d.exitCode !== null && (d.exitCode !== 0 || printsFailure(d.command, text))) || (d?.kind === 'checks' && d.results.some((r) => !r.ok)));
  const launchedBackground = d?.kind === 'terminal' && !!d.background && kind !== 'job' && !stopped && !d.timedOut && !d.stoppedFor && !failed;
  const intentionalKill = kind === 'job' && input.action === 'kill' && !out.isError;
  if ((failed || interrupted) && !launchedBackground && !intentionalKill) {
    const category = stopped ? 'interrupted' : /\bcommand not found\b|is not recognized as an internal|spawn \S+ ENOENT/.test(text) || (d?.kind === 'terminal' && d.exitCode === 127) ? 'environment' :
      interrupted ? 'interrupted' :
      (kind === 'read' || kind === 'edit' || kind === 'patch' || /Invalid arguments:|Missing required parameter|valid JSON arguments|Plan mode is on|did not allow this command/.test(text)) ? 'input' :
      /\[build failed\]|SyntaxError|error TS\d+|cannot find package|Cannot find module|ModuleNotFoundError|ImportError/.test(text) ? 'build' :
      /AssertionError|assertion.*failed|expected.*(?:got|received)|FAIL\s|--- FAIL:|[×✗✖]/i.test(text) ? 'assertion' : 'other';
    evidence.failure = {
      kind: category, scope: compactShellCommand(command, 220) || oneLine(String(input.path ?? JSON.stringify(input)), 220), diagnostic,
    };
  }
  if (d?.kind === 'checks' && d.results.length || d?.kind === 'terminal' && runsSomething(d.command) && (!launchedBackground || isCheckCommand(d.command))) {
    const empty = ranNoTests(text);
    const sensitivity = d?.kind === 'checks' ? [
      d.verdict ? `tests on before-code: ${d.verdict.kind} (${d.verdict.files.slice(0, 2).join(', ')})` : '',
      d.probe ? `partial-revert sample: ${d.probe.results.map((r) => `${r.path}:${r.line} ${r.outcome}`).join('; ')}${d.probe.skipped ? `; ${d.probe.skipped}` : ''}` : '',
    ].filter(Boolean).join('; ') : '';
    const checked = d?.kind === 'checks' || isCheckCommand(command);
    const runnerFamily = d?.kind === 'checks' ? 'checks' : (checkRunnerFamily(compactShellCommand(command, 2000)) ?? undefined);
    evidence.run = {
      command: compactShellCommand(command, 300), cwd: d?.kind === 'terminal' ? d.cwd : path.resolve(cwd, String(input.path ?? '.')),
      outcome: interrupted || evidence.failure?.kind === 'environment' ? 'unknown' : failed ? 'failed' : empty ? 'unknown' : 'passed',
      before: input.before === true || (d?.kind === 'checks' && d.before) || undefined,
      isCheck: checked || undefined,
      runnerFamily,
      diagnostic: oneLine([failed || interrupted ? diagnostic : '', empty ? 'ran no tests' : '', sensitivity].filter(Boolean).join('; '), 400) || undefined,
      logPath: d?.kind === 'terminal' ? d.logPath : d?.kind === 'checks' ? (d.results.find((r) => !r.ok) ?? d.results[0]).logPath : undefined,
      inputs,
    };
  }
  const shellWritten = d?.kind === 'terminal' && d.written?.length ? d.written.map((p) => path.resolve(cwd, p)) : [];
  if ((d?.kind === 'diff' && d.files.length && input.action !== 'diff') || shellWritten.length) {
    const allWritten = d?.kind === 'diff' ? d.files.map((f) => path.resolve(cwd, f.path)) : shellWritten;
    evidence.writes = allWritten.filter(isCode);
    evidence.writtenFiles = snapshotVersions(allWritten);
    if (evidence.run && shellWritten.length) {
      // Refresh inputs to post-command versions so a shell command's own file write does not mark its own run stale.
      const mergedPaths = [...new Set([...evidence.run.inputs.map((v) => v.path), ...allWritten])];
      evidence.run.inputs = snapshotVersions(mergedPaths);
    }
  }
  return evidence;
}

export function recoveryNote(previous: ToolEvidence[], current: ToolEvidence): string {
  const f = current.failure;
  if (!f || previous.slice(-8).filter((e) => e.failure?.kind === f.kind && e.failure.scope === f.scope && e.failure.diagnostic === f.diagnostic).length !== 1) return '';
  const next = {
    input: 'Read the exact file and verify arguments before retrying.',
    environment: 'Verify executable and working directory in project config; source edits will not prove the runner.',
    assertion: 'Trace the failing input from its caller against the contract; run a small distinguishing test before editing.',
    build: 'Check the diagnostic symbol, import, and build target before changing implementation.',
    interrupted: 'Run did not finish: narrow scope or fix resource limit; do not count as a test verdict.',
    other: 'Inspect the saved output for one distinguishing fact instead of repeating the same command.',
  }[f.kind];
  return `Repeated ${f.kind} failure (${f.diagnostic || f.scope}): ${next}`;
}

export function recordedEvidence(messages: Message[]): { callId: string; evidence: ToolEvidence }[] {
  return messages.filter((m) => !m.replay).flatMap((m) => m.parts.flatMap((p) => p.type === 'tool_result' && p.evidence ? [{ callId: p.callId, evidence: p.evidence }] : []));
}

const EPHEMERAL_TEMP_PATH = /[\\/]\.favilla(?:-[\w-]+)?[\\/]projects[\\/][^\\/]+[\\/]scratch(?:[\\/]|$)|[\\/](?:\.worktrees|wt-[^\\/]+)(?:[\\/]|$)|^\/tmp(?:\/|$)|[\\/](?:AppData[\\/]Local[\\/]Temp|var[\\/]folders[\\/][^\\/]+[\\/][^\\/]+[\\/]T)(?:[\\/]|$)/i;
const OS_TMP_NORM = normalizeForCompare(os.tmpdir());
const INLINE_HEREDOC_CMD = /(?:^|&&|;)\s*(?:['"]?(?:[^\s'"]*[\\/])?(?:python(?:\d+(?:\.\d+)?)?|py|node|tsx|ts-node|bun|deno|ruby|perl|bash|sh)(?:\.(?:exe|cmd|bat))?['"]?)(?=\s|$)(?:[^\n|;&]*<<-?\s*['"]?[A-Za-z_]\w*['"]?|(?:\s+-[-\w=]+)*\s+(?:-c|-e|--eval)\b)/i;
const INLINE_PROBE_CMD = new RegExp(`${INLINE_HEREDOC_CMD.source}|[\\\\/]\\.favilla(?:-[\\w-]+)?[\\\\/]projects[\\\\/][^\\\\/]+[\\\\/]scratch[\\\\/]|(?:^|\\s)["']?\\/tmp\\/`, 'i');

function checkRunnerFamily(command: string): string | null {
  if (/\b(?:npm|pnpm|yarn|bun)\s+(?:(?:--dir|--filter|-C|-F|--prefix)\s+(?:'[^']*'|"[^"]*"|\S+)\s+|run\s+|exec\s+)*test\b|\b(?:vitest|jest|mocha|ava)\b|\bnode\s+(?:--test\b|\S*test\S*\.m?c?[jt]s\b)/i.test(command)) return 'js-test';
  if (/\bpytest\b|\b(?:python(?:\d+(?:\.\d+)?)?|py)\s+-m\s+(?:pytest|unittest)\b/i.test(command)) return 'py-test';
  if (/\bcargo\s+(?:test|nextest)\b/i.test(command)) return 'cargo-test';
  if (/\bgo\s+test\b/i.test(command)) return 'go-test';
  if (/\bdotnet\s+test\b/i.test(command)) return 'dotnet-test';
  if (/\b(?:mvn|gradle|\.?\/gradlew)\s+test\b/i.test(command)) return 'jvm-test';
  return isCheckCommand(command) ? command.trim() : null;
}

function isEphemeralPath(absPath: string, cwd?: string): boolean {
  const norm = normalizeForCompare(absPath);
  if (OS_TMP_NORM && (norm === OS_TMP_NORM || norm.startsWith(`${OS_TMP_NORM}/`))) {
    if (!cwd) return true;
    const cwdNorm = normalizeForCompare(cwd);
    if (cwdNorm !== OS_TMP_NORM && !cwdNorm.startsWith(`${OS_TMP_NORM}/`)) return true;
  }
  if (!cwd) return EPHEMERAL_TEMP_PATH.test(absPath);
  const rel = path.relative(cwd, absPath).replace(/\\/g, '/');
  if (!rel || rel === '.') return false;
  if (rel.startsWith('..') || path.isAbsolute(rel)) return EPHEMERAL_TEMP_PATH.test(absPath);
  return EPHEMERAL_TEMP_PATH.test(`/${rel}`);
}

/** Only history before a fork point is passed here. The latest version of each file supersedes its older reads. */
export function restoreReads(
  files: FileTracker,
  messages: Message[],
  opts?: { activeStart?: number; cwd?: string },
): string[] {
  const activeStart = opts?.activeStart ?? 0;
  const compMsg = activeStart > 0 && messages[activeStart]?.origin === 'compaction' ? messages[activeStart] : undefined;
  const activeCompactionText = compMsg
    ? (compMsg.parts.find((p): p is TextPart => p.type === 'text')?.text ?? '')
    : '';
  const summaryMatch = activeCompactionText ? /<summary>\n?([\s\S]*?)\n?<\/summary>/.exec(activeCompactionText) : null;
  const activeSummaryBody = summaryMatch ? summaryMatch[1] : activeCompactionText;
  const benchPaths = new Set((compMsg?.compacted?.bench ?? []).map((b) => normalizeForCompare(b.path)));
  const compactionIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (!messages[i].replay && messages[i].origin === 'compaction') compactionIndices.push(i);
  }
  const recentEpochStart = compactionIndices.length >= 2 ? compactionIndices.at(-2)! : 0;
  const latestRead = new Map<string, ReadEvidence & { msgIdx: number }>();
  const latestWrite = new Map<string, FileVersion & { msgIdx: number }>();
  for (const [msgIdx, m] of messages.entries()) {
    if (m.replay) continue;
    for (const part of m.parts) {
      if (part.type !== 'tool_result' || !part.evidence) continue;
      const evidence = part.evidence;
      for (const r of evidence.reads ?? []) {
        const key = normalizeForCompare(r.path);
        const old = latestRead.get(key);
        latestRead.delete(key);
        latestWrite.delete(key);
        latestRead.set(key, { ...r, ranges: old?.digest === r.digest ? [...old.ranges, ...r.ranges] : r.ranges, msgIdx });
        if (latestRead.size > 100) latestRead.delete(latestRead.keys().next().value!);
      }
      const written: FileVersion[] = evidence.writtenFiles ?? (evidence.writes ?? []).map((p) => ({ path: p }));
      for (const w of written) {
        const key = normalizeForCompare(w.path);
        // Mirror live `FileTracker.recordWrite`: the agent's own edit supersedes its earlier pre-edit read rather than
        // flagging the file as externally modified on `-p -c` reload.
        latestRead.delete(key);
        latestWrite.delete(key);
        if (w.digest !== undefined) {
          latestWrite.set(key, { ...w, msgIdx });
          if (latestWrite.size > 100) latestWrite.delete(latestWrite.keys().next().value!);
        }
      }
    }
  }
  const shouldWarnStale = (absPath: string, msgIdx: number, currentDigest: string | null | undefined): boolean => {
    if (isEphemeralPath(absPath, opts?.cwd)) return false;
    if (activeStart > 0 && msgIdx < activeStart) {
      // Compaction already enumerates deleted pre-compaction files under "Files it read that are gone now".
      if (currentDigest === null) return false;
      if (benchPaths.has(normalizeForCompare(absPath))) return true;
      // Non-workbench files read two or more compactions ago are no longer in context; retire ghost stale warnings.
      if (compactionIndices.length >= 2 && msgIdx < recentEpochStart) return false;
      if (activeSummaryBody) {
        const shown = opts?.cwd ? displayPath(opts.cwd, absPath) : absPath;
        const base = absPath.split(/[\\/]/).pop() ?? absPath;
        return (shown !== '.' && activeSummaryBody.includes(shown)) || (shown === base && Boolean(base) && activeSummaryBody.includes(base));
      }
      return !compMsg?.compacted;
    }
    return true;
  };
  const preCompactionStale: string[] = [];
  const activeStale: string[] = [];
  const pushStale = (p: string, msgIdx: number) => {
    if (activeStart > 0 && msgIdx < activeStart) preCompactionStale.push(p);
    else activeStale.push(p);
  };
  for (const r of latestRead.values()) {
    if (!files.restore(r)) {
      const current = fileDigest(r.path);
      if (shouldWarnStale(r.path, r.msgIdx, current)) pushStale(r.path, r.msgIdx);
    }
  }
  for (const w of latestWrite.values()) {
    const current = fileDigest(w.path);
    if (w.digest === null ? current !== null : current !== w.digest) {
      if (shouldWarnStale(w.path, w.msgIdx, current)) pushStale(w.path, w.msgIdx);
    }
  }
  // Place active-window stale paths last so `.slice(-12)` always preserves files whose raw lines remain in context.
  return [...preCompactionStale, ...activeStale];
}

/** A bounded record survives compaction; unchanged tracked inputs never imply the whole workspace is verified. */
export function evidenceSummary(messages: Message[], cwd: string, staleOnly = false): string {
  const rows: string[] = [];
  const laterWrites = new Set<string>();
  const laterSourceWrites = new Set<string>();
  const laterReads = new Set<string>();
  const versions = new Map<string, string | null | undefined>();
  const latest = new Set<string>();
  const failures = new Set<string>();
  const freshFamilies = new Set<string>();
  const record = (callId: string, e: ToolEvidence) => {
    const r = e.run;
    if (r) {
      const key = `${r.cwd}\0${r.command}\0${!!r.before}`;
      if (latest.has(key)) return;
      latest.add(key);
      if (staleOnly && r.outcome === 'unknown') return;
      const tracked = new Set(r.inputs.map((v) => normalizeForCompare(v.path)));
      const inputChanged = r.inputs.some((v) => {
        if (!versions.has(v.path)) versions.set(v.path, fileDigest(v.path));
        return v.digest !== undefined && versions.get(v.path) !== v.digest;
      });
      const isCheck = Boolean(r.isCheck || isCheckCommand(r.command));
      const untrackedWriteStale =
        (isCheck || !INLINE_PROBE_CMD.test(r.command)) &&
        [...laterSourceWrites].some((p) => !tracked.has(p));
      const stale = inputChanged || untrackedWriteStale;
      const fam = r.runnerFamily ?? checkRunnerFamily(r.command);
      const famKey = fam ? `${normalizeForCompare(r.cwd)}\0${fam}` : null;
      if (!stale && r.outcome === 'passed' && !r.before && famKey) freshFamilies.add(famKey);
      if (stale && !r.before && !isCheck && INLINE_PROBE_CMD.test(r.command)) return;
      if (staleOnly) {
        if (!stale) return;
        if (!r.before && !isCheck && INLINE_PROBE_CMD.test(r.command)) return;
        if (!r.before && famKey && freshFamilies.has(famKey)) return;
      }
      const known = r.inputs.length > 0 && r.inputs.every((v) => v.digest !== undefined);
      const state = stale ? 'STALE after source changes' : known ? 'tracked inputs unchanged' : 'input coverage incomplete';
      rows.push(`- ${r.before ? 'before-code ' : ''}${r.outcome}: ${r.command} [${displayPath(cwd, r.cwd)}; ${state}; call ${callId}]${r.diagnostic ? ` — ${r.diagnostic}` : ''}${r.logPath ? ` (log ${displayPath(cwd, r.logPath)})` : ''}`);
    } else if (!staleOnly && e.failure) {
      const { kind, scope, diagnostic } = e.failure;
      const key = JSON.stringify([kind, scope, diagnostic]);
      if (failures.has(key)) return;
      if (kind === 'input') {
        const file = normalizeForCompare(resolvePath(cwd, scope));
        if (laterWrites.has(file) || (laterReads.has(file) && diagnostic.startsWith('File has not been read yet.'))) return;
      }
      failures.add(key);
      rows.push(`- Historical ${kind} failure: ${scope} — ${diagnostic} [call ${callId}]`);
    }
  };
  for (const { callId, evidence: e } of recordedEvidence(messages).reverse()) {
    record(callId, e);
    for (const p of e.writes ?? []) {
      const norm = normalizeForCompare(p);
      laterWrites.add(norm);
      if (!isEphemeralPath(p, cwd)) laterSourceWrites.add(norm);
    }
    for (const rd of e.reads ?? []) laterReads.add(normalizeForCompare(rd.path));
    if (rows.length >= 6) break;
  }
  return rows.length ? `Recorded observations (scoped runs and known inputs only; other files and environment are not tracked):\n${rows.reverse().join('\n')}` : '';
}

/**
 * Rehydrate `FileTracker` (`recent()`, `written()`, `coverage()`, and active-window `checkEditable` / `earlierRead`)
 * across `-p -c` / `Session.open` / `branch` reloads so step-start pre-compaction and subsequent edits behave identically
 * to an uninterrupted in-memory session while still guarding against external edits made after the session saved.
 */
export function restoreActiveFiles(files: FileTracker, messages: Message[], activeStart: number, cwd: string): void {
  if (!messages.length) return;
  const lastSessionTime = messages.reduce((mx, m) => Math.max(mx, m.time || 0), 0);
  const mutationNameRe = /^(write|Write|create|create_file|write_file|edit|Edit|MultiEdit|str_replace|str_replace_editor|replace|apply_patch|patch)$/;
  const callsById = new Map<string, ToolCallPart>();
  for (const [i, m] of messages.entries()) {
    if (m.replay && i < activeStart) continue;
    for (const p of m.parts) {
      if (p.type === 'tool_call') callsById.set(p.id, p);
    }
  }
  const writtenPathsOf = (p: Extract<Part, { type: 'tool_result' }>): string[] => {
    const out: string[] = [];
    for (const w of p.evidence?.writes ?? []) out.push(resolvePath(cwd, w));
    if (p.display?.kind === 'diff' && p.name !== 'checkpoint') {
      for (const f of p.display.files) out.push(resolvePath(cwd, f.path));
    }
    const call = callsById.get(p.callId);
    if (call && mutationNameRe.test(call.name)) {
      const inp = (call.input ?? {}) as Record<string, unknown>;
      if (/^(apply_patch|patch)$/.test(call.name)) {
        const patchText = String(inp.patch ?? inp.input ?? '');
        for (const m of patchText.matchAll(/^\*\*\* (?:Add|Update) File: (.+)$/gm)) {
          out.push(resolvePath(cwd, m[1].trim()));
        }
      } else {
        const rawTarget = [inp.path, inp.file_path, inp.file, inp.filename].find((v): v is string => typeof v === 'string');
        if (rawTarget) out.push(resolvePath(cwd, rawTarget.replace(/:\d+(?:-\d+)?$/, '')));
      }
    }
    const dedup: string[] = [];
    const seen = new Set<string>();
    for (const abs of out) {
      const norm = normalizeForCompare(abs);
      if (seen.has(norm)) continue;
      seen.add(norm);
      dedup.push(abs);
    }
    return dedup;
  };

  // 1. Pre-active history (`< activeStart`): preserve touch order (`recent()`) and clear stale pre-write read coverage,
  // without claiming pre-compaction file text is still visible in active context.
  const olderTouches = new Set<string>();
  const touch = (p: string) => { olderTouches.delete(p); olderTouches.add(p); };
  for (let i = 0; i < Math.min(activeStart, messages.length); i++) {
    const m = messages[i];
    if (m.replay) continue;
    for (const p of m.parts) {
      if (p.type !== 'tool_result') continue;
      for (const file of p.restore?.restored ?? []) files.afterRestore(resolvePath(cwd, file));
      for (const r of p.evidence?.reads ?? []) {
        touch(r.path);
      }
      if (!p.isError) {
        for (const abs of writtenPathsOf(p)) {
          files.clearCoverage(abs);
          touch(abs);
        }
      }
    }
  }

  for (const p of olderTouches) if (fs.existsSync(p)) files.recordRecent(p);

  // 2. Active context (`>= activeStart`): restore workbench files shown in `active[0]`, unpruned reads (`keepShown`),
  // and agent writes not modified externally since the session last saved.
  for (let i = activeStart; i < messages.length; i++) {
    const m = messages[i];
    if (i === activeStart && m.origin === 'compaction') {
      const compText = m.parts.find((pt): pt is TextPart => pt.type === 'text')?.text ?? '';
      const recentLine = /^Files touched recently whose text is not in the kept messages:\s*(.+)$/m.exec(compText)?.[1];
      if (recentLine) {
        for (const rel of recentLine.split(',').map((s) => s.trim()).filter(Boolean)) {
          const abs = resolvePath(cwd, rel);
          if (fs.existsSync(abs)) files.recordRecent(abs);
        }
      }
      if (m.compacted?.bench?.length) {
        for (const r of m.compacted.bench) {
          if (!files.keepShown(r, m.id) && fs.existsSync(r.path)) files.recordRecent(r.path);
        }
        continue;
      }
      const benchMarker = 'The files the work was on, as they are now, whole and numbered as a read shows them:\n\n';
      const benchIdx = compText.indexOf(benchMarker);
      if (benchIdx >= 0) {
        const afterMarker = compText.slice(benchIdx + benchMarker.length);
        const endMatch = /\n\n(?:Files touched recently whose text is not in the kept messages:|An edit works from the exact text|Recorded observations |Goal:|Current plan:|Continue the work from where it stopped)/.exec(afterMarker);
        const benchSection = endMatch ? afterMarker.slice(0, endMatch.index) : afterMarker;
        for (const block of benchSection.split(/\n\n(?=[^\t\n]+\n {0,5}1\t)/)) {
          const nl = block.indexOf('\n');
          if (nl <= 0) continue;
          const relPath = block.slice(0, nl).trim();
          const numbered = block.slice(nl + 1);
          const abs = resolvePath(cwd, relPath);
          const cur = workbench([abs], numbered.length + 64, 1)[0];
          if (cur && cur.text === numbered) {
            files.recordRead(abs);
            files.recordShown(abs, m.id, 1, cur.lines, cur.lines);
          } else if (fs.existsSync(abs)) {
            files.recordRecent(abs);
          }
        }
      }
      continue;
    }
    for (const p of m.parts) {
      if (p.type !== 'tool_result') continue;
      for (const file of p.restore?.restored ?? []) files.afterRestore(resolvePath(cwd, file));
      for (const r of p.evidence?.reads ?? []) {
        if (!p.pruned) {
          if (fileDigest(r.path) === r.digest) {
            files.recordRecent(r.path);
            for (const [start, end] of r.ranges) files.recordShown(r.path, p.callId, start, end, r.total);
            if (files.shownWhole(r.path)) files.recordRead(r.path);
          } else if (fs.existsSync(r.path)) {
            files.recordRecent(r.path);
          }
        } else if (fs.existsSync(r.path)) {
          files.recordRecent(r.path);
        }
      }
      if (!p.isError) {
        for (const abs of writtenPathsOf(p)) {
          files.clearCoverage(abs);
          try {
            const st = fs.statSync(abs);
            const wf = p.evidence?.writtenFiles?.find(
              (v) => normalizeForCompare(resolvePath(cwd, v.path)) === normalizeForCompare(abs),
            );
            const intact =
              wf?.digest !== undefined
                ? fileDigest(abs) === wf.digest
                : lastSessionTime === 0 || st.mtimeMs <= lastSessionTime + 5_000;
            if (intact) {
              files.recordWrite(abs);
            } else {
              files.recordRecent(abs);
              files.forget(abs);
            }
          } catch {
            /* deleted since */
          }
        }
      }
    }
  }
}
