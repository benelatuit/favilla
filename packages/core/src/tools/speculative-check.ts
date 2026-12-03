import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileDigest, type FileTracker } from './filestate';
import { isInside, normalizeForCompare } from '../util/paths';
import { agentEnv, runShell, type ShellInfo } from './shell';
import { detectChecks, quoteFor, relatedCommand } from './check';

export type ShellRunResult = Awaited<ReturnType<typeof runShell>>;

interface SpeculativeCheckEntry {
  cwd: string;
  command: string;
  logFile: string;
  ac: AbortController;
  startedAt: number;
  snapshot: Map<string, string | null>;
  promise: Promise<ShellRunResult | null>;
}

const caches = new WeakMap<object, SpeculativeCheckEntry>();
const SPECULATIVE_TIMEOUT_MS = 10_000;
const MAX_CACHE_AGE_MS = 60_000;
let seq = 0;

function cleanupTempLog(logFile: string): void {
  try {
    fs.unlinkSync(logFile);
  } catch {}
}

function countProjectTestFiles(root: string, limit = 9): number {
  let count = 0;
  const walk = (dir: string, depth: number) => {
    if (count >= limit || depth > 5) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (count >= limit) return;
      if (
        e.name.startsWith('.') ||
        e.name === 'node_modules' ||
        e.name === 'vendor' ||
        e.name === '__pycache__' ||
        e.name === 'venv' ||
        e.name === 'build' ||
        e.name === 'dist' ||
        e.name === 'target'
      ) {
        continue;
      }
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full, depth + 1);
      else if (/(?:^test_.*\.py$|_test\.py$|_test\.go$|\.(?:test|spec)\.[cm]?[jt]sx?$)/i.test(e.name)) {
        count++;
      }
    }
  };
  walk(root, 0);
  return count;
}

function nearestManifestRoot(workspaceCwd: string, changedFiles: string[]): string {
  const first = changedFiles[0];
  if (!first) return workspaceCwd;
  let dir = path.dirname(first);
  while (isInside(workspaceCwd, dir)) {
    try {
      const names = fs.readdirSync(dir);
      if (
        names.some((n) => /^(?:package\.json|pyproject\.toml|pytest\.ini|go\.mod|Cargo\.toml)$/.test(n)) &&
        changedFiles.every((f) => isInside(dir, f))
      ) {
        return dir;
      }
    } catch {
      break;
    }
    if (normalizeForCompare(dir) === normalizeForCompare(workspaceCwd)) break;
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return workspaceCwd;
}

function snapshotDigests(paths: Iterable<string>): Map<string, string | null> | null {
  const snap = new Map<string, string | null>();
  for (const p of paths) {
    if (!p) continue;
    const abs = path.resolve(p);
    if (snap.has(abs)) continue;
    const d = fileDigest(abs);
    if (d === undefined) return null;
    snap.set(abs, d);
  }
  return snap.size ? snap : null;
}

function snapshotMatches(snap: Map<string, string | null>): boolean {
  for (const [abs, expected] of snap) {
    if (fileDigest(abs) !== expected) return false;
  }
  return true;
}

export function abortSpeculativeCheck(files: object): Promise<unknown> | undefined {
  const cur = caches.get(files);
  if (!cur) return undefined;
  caches.delete(files);
  cur.ac.abort();
  cleanupTempLog(cur.logFile);
  return cur.promise;
}

/**
 * Starts a non-blocking background pre-run of fast affected tests right after workspace source writes settle,
 * overlapping test execution with the model's next thinking/streaming round-trip.
 */
export function warmSpeculativeCheck(opts: {
  files: FileTracker;
  cwd: string;
  changedFiles: string[];
  trackedFiles: Iterable<string>;
  shell: ShellInfo;
  childEnv?: NodeJS.ProcessEnv;
  memoryGuard?: boolean;
}): void {
  abortSpeculativeCheck(opts.files);
  if (process.env.FAVILLA_SPECULATIVE_CHECK === '0' || !opts.changedFiles.length) return;

  const targetRoot = nearestManifestRoot(opts.cwd, opts.changedFiles);
  const all = detectChecks(targetRoot);
  const testCheck = all.find((c) => c.name === 'test');
  if (!testCheck) return;

  const testCount = countProjectTestFiles(targetRoot, 9);
  const quote = quoteFor(opts.shell.kind);
  // In compact packages (<= 8 test files), warm the exact default `test` command so `check({})` hits in 0ms;
  // in larger repositories, warm only the fast narrowed `relatedCommand` so background CPU stays light.
  const command =
    testCount > 0 && testCount <= 8
      ? testCheck.command
      : relatedCommand(testCheck, targetRoot, opts.changedFiles, quote)?.command;
  if (!command) return;

  const snap = snapshotDigests([...opts.changedFiles, ...opts.trackedFiles, ...opts.files.recent(24)]);
  if (!snap) return;

  const ac = new AbortController();
  const logFile = path.join(os.tmpdir(), `favilla-spec-check-${process.pid}-${++seq}.log`);
  const baseEnv = agentEnv({ ...opts.childEnv, CI: '1', FORCE_COLOR: '0', NO_COLOR: '1' });
  const env =
    testCheck.runner === 'pytest'
      ? { ...baseEnv, PYTHONPATH: [targetRoot, baseEnv.PYTHONPATH].filter(Boolean).join(path.delimiter) }
      : baseEnv;

  const promise = runShell(opts.shell, command, {
    cwd: targetRoot,
    timeoutMs: SPECULATIVE_TIMEOUT_MS,
    signal: ac.signal,
    logFile,
    env,
    memoryGuard: opts.memoryGuard !== false,
  })
    .then((res) => {
      cleanupTempLog(logFile);
      return { ...res, logPath: undefined };
    })
    .catch(() => {
      cleanupTempLog(logFile);
      return null;
    });

  caches.set(opts.files, {
    cwd: normalizeForCompare(targetRoot),
    command,
    logFile,
    ac,
    startedAt: Date.now(),
    snapshot: snap,
    promise,
  });
}

/**
 * Consumes a pre-warmed check result in `0ms` if `(runRoot, command)` and every tracked workspace file digest
 * match the exact snapshot when the speculative run started and finished.
 */
export async function takeSpeculativeCheck(
  files: object,
  runRoot: string,
  command: string,
): Promise<ShellRunResult | null> {
  const entry = caches.get(files);
  if (!entry) return null;
  if (
    entry.ac.signal.aborted ||
    Date.now() - entry.startedAt > MAX_CACHE_AGE_MS ||
    entry.cwd !== normalizeForCompare(runRoot) ||
    entry.command !== command
  ) {
    return null;
  }
  if (!snapshotMatches(entry.snapshot)) {
    abortSpeculativeCheck(files);
    return null;
  }
  caches.delete(files);
  const res = await entry.promise;
  if (!res || entry.ac.signal.aborted || res.timedOut || res.stoppedFor) return null;
  if (!snapshotMatches(entry.snapshot)) return null;
  return res;
}
