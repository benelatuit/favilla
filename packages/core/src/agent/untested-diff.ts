import fs from 'node:fs';
import path from 'node:path';
import type { Message } from '../types';
import { isInside, normalizeForCompare } from '../util/paths';
import { isCheckCommand, simpleCommands } from './turn-checks';

const runnable = /\.(?:tsx?|jsx?|[mc]js|py|go|rs|java|cs|rb|kt)$/i;
const excluded = /(?:^|\/)(?:tests?|__tests__|scratch|dist|build|node_modules)\/|(?:^|\/)test_[^/]+$|\.(?:test|spec|config)\.[^/]+$|_test\.(?:go|py)$|\.d\.ts$/i;
const scopedFlag = /^(?:--filter|-k|-t|-p|-C|-w|--workspace|--project|--manifest-path|--testNamePattern)(?:=|$)/;
const genericDir = /^(?:src|lib|packages|services|apps|modules|test|tests)$/;

interface Run { seq: number; command: string; runCwd: string; wide: boolean; tokens: string[] }

function scopeNames(cwd: string, file: string) {
  const dirs = path.relative(cwd, path.dirname(file)).toLowerCase().split(path.sep);
  const stem = path.parse(file).name.toLowerCase();
  const module = /^(?:packages|services|apps|modules)$/.test(dirs[0]) ? dirs[1] : dirs[0];
  return [module, dirs.at(-1), stem].filter((n): n is string => !!n && !genericDir.test(n));
}

function coverage(run: Run, cwd: string, file: string): boolean {
  if (run.wide || run.runCwd !== cwd && isInside(run.runCwd, file)) return true;
  const names = scopeNames(cwd, file);
  return run.tokens.some(token => token.split(/[/@=:.]/).some(part => names.includes(part)));
}

export function findUntestedTurnModules(opts: { cwd: string; turn: string | number; turnFiles: string[]; messages: Message[]; scratchPath?: string }) {
  const cwd = normalizeForCompare(path.resolve(opts.cwd));
  const edits = new Map<string, number>(), files = new Map<string, string>();
  const key = (p: string) => normalizeForCompare(path.resolve(cwd, p));
  for (const f of opts.turnFiles) {
    const abs = path.resolve(opts.cwd, f);
    if (runnable.test(abs) && isInside(cwd, abs) && !excluded.test(path.relative(cwd, abs).replaceAll('\\', '/')) &&
        !(opts.scratchPath && isInside(key(opts.scratchPath), abs)) && fs.lstatSync(abs, { throwIfNoEntry: false })?.isFile()) files.set(key(abs), abs);
  }
  if (!files.size) return null;
  const calls = new Map<string, Record<string, unknown>>(), runs: Run[] = [];
  let seq = 0;
  for (const m of opts.messages) {
    if (m.turn !== opts.turn || m.replay) continue;
    for (const p of m.parts) {
      if (p.type === 'tool_call') { ++seq; calls.set(p.id, p.input as Record<string, unknown>); continue; }
      if (p.type !== 'tool_result') continue;
      ++seq;
      const args = calls.get(p.callId) ?? {}, d = p.display;
      if (args.before || p.evidence?.run?.before) continue;
      if (/^(?:write(?:_file)?|edit(?:_file)?|multiedit|(?:apply_)?patch)$/i.test(p.name)) {
        const target = args.path ?? args.file_path;
        const paths = d?.kind === 'diff' ? d.files.map(f => f.path) : !p.isError && typeof target === 'string' ? [target] : [];
        for (const f of paths) edits.set(key(f), seq);
      }
      const add = (command: string, dir: unknown, words: string[]) => {
        const runCwd = key(typeof dir === 'string' ? dir : '.');
        const tokens = words.map(w => w.toLowerCase().replaceAll('\\', '/'));
        const scoped = words.some(w => scopedFlag.test(w)) || tokens.some(t => t !== './...' && (/(?:^|\/)(?:packages|src|test|tests|apps|services)\//.test(t) || runnable.test(t) || /^\.\/.+/.test(t)));
        runs.push({ seq, command, runCwd, wide: runCwd === cwd && !scoped, tokens });
      };
      if (d?.kind === 'terminal' && /^(?:shell|shell_command|bash|check)$/i.test(p.name) && !d.background && !args.background && !args.run_in_background) {
        for (const f of d.written ?? []) edits.set(key(f), seq);
        if (p.isError || d.exitCode !== 0 || d.stopped || d.timedOut || d.stoppedFor || p.evidence?.run && p.evidence.run.outcome !== 'passed') continue;
        let dir = key(d.cwd ?? String(args.workdir ?? '.'));
        for (const { words } of simpleCommands(d.command)) {
          if (words[0] === 'cd' && words[1]) dir = path.resolve(dir, words[1]);
          else if ((p.name === 'check' || words[0] === 'typecheck' || isCheckCommand(words.map(w => JSON.stringify(w)).join(' '))) && !/^(?:git|cmp|diff)$/.test(words[0])) add(d.command, dir, words.slice(1));
        }
      } else if (d?.kind === 'checks' && !d.before && !d.incomplete && !p.isError && d.results.every(r => r.ok && !r.timedOut)) {
        for (const r of d.results) {
          const words = [...simpleCommands(r.command)].flatMap(c => c.words.slice(1));
          if (typeof args.filter === 'string') words.push('--filter', args.filter);
          add(r.command, args.path ?? p.evidence?.run?.cwd, words);
        }
      }
    }
  }
  const last = runs.at(-1);
  if (!last) return null;
  const missed = [...files].filter(([k]) => !runs.some(r => r.seq > (edits.get(k) ?? 0) && coverage(r, cwd, k)));
  const stale = missed.some(([k]) => (edits.get(k) ?? 0) > last.seq);
  if (!missed.length || !stale && (missed.length === files.size || new Set([...files.keys()].map(f => scopeNames(cwd, f).join('/'))).size < 2)) return null;
  return { untestedFiles: missed.map(([, abs]) => abs), reason: stale ? 'edited_after_verify' as const : 'scoped_verify_missed_module' as const, lastVerifyCmd: last.command };
}
