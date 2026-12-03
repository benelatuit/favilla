import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isWindows } from './paths';
import { decodeOutput } from './text';
import { redactSecrets } from '../net/address';

const whichCache = new Map<string, string | null>();

/** Find an executable on PATH (honours PATHEXT on Windows). */
export function which(cmd: string): string | null {
  if (whichCache.has(cmd)) return whichCache.get(cmd)!;
  let found: string | null = null;
  if (path.isAbsolute(cmd)) {
    found = fs.existsSync(cmd) ? cmd : null;
  } else {
    const dirs = (process.env.PATH || process.env.Path || '').split(path.delimiter).filter(Boolean);
    const exts = isWindows ? (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').map((e) => e.toLowerCase()) : [''];
    outer: for (const dir of dirs) {
      for (const ext of isWindows && path.extname(cmd) ? [''] : exts) {
        const candidate = path.join(dir, cmd + ext);
        try {
          if (fs.statSync(candidate).isFile()) {
            found = candidate;
            break outer;
          }
        } catch {
          /* keep looking */
        }
      }
    }
  }
  whichCache.set(cmd, found);
  return found;
}

/**
 * Stop a child we started and everything it started. A child whose exit Node has already seen is
 * not targeted by id: on Windows its id may belong to an unrelated process by now. When `started`
 * (the spawn time) is given, processes the exited child left behind are still found.
 */
export function killChild(child: ChildProcess, started?: number): Promise<void> {
  if (!child.pid) return Promise.resolve();
  const alive = child.exitCode === null && child.signalCode === null;
  return alive || started !== undefined ? killTree(child.pid, alive ? undefined : started).catch(() => {}) : Promise.resolve();
}

/** Stop a program known to have no children, without looking up a process tree. */
export function killLeaf(child: ChildProcess): void {
  if (!child.pid || child.killed || child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.kill();
  } catch {
    /* already gone */
  }
}

/**
 * Children that must not outlive this process (background jobs). The tree kill above is asynchronous and asks Windows
 * for its process table first (0.6 s), and `favilla -p` exits 250 ms after its answer, so a dev server started in the
 * run kept running. At exit whatever is still alive is ended synchronously.
 */
const lasting = new Map<ChildProcess, (() => void) | undefined>();
let exitHooked = false;

export function endWithProcess(child: ChildProcess, onStop?: () => void): void {
  lasting.set(child, onStop);
  child.once('close', () => lasting.delete(child));
  if (exitHooked) return;
  exitHooked = true;
  process.once('exit', () => {
    for (const [c, onStop] of lasting) {
      if (!c.pid || c.exitCode !== null || c.signalCode !== null) continue;
      try {
        onStop?.();
        if (isWindows) spawnSync('taskkill', ['/pid', String(c.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        else process.kill(-c.pid, 'SIGTERM');
      } catch {
        /* already gone */
      }
    }
  });
}

interface ProcRow {
  pid: number;
  ppid: number;
  created: number;
}

function lines(command: string, args: string[], timeout?: number): Promise<string[] | null> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { windowsHide: true, timeout, stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.on('error', () => resolve(null));
    child.on('close', (code) => resolve(code === 0 ? out.split(/\r?\n/) : null));
  });
}

/** Windows process table with creation times (ms since epoch). */
async function windowsProcesses(): Promise<ProcRow[] | null> {
  const script =
    "Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate | ForEach-Object { '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }";
  const out = await lines('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]);
  const rows = (out ?? [])
    .map((l) => l.trim().split(' ').map(Number))
    .filter((r) => r.length === 3 && r.every(Number.isFinite))
    .map(([pid, ppid, created]) => ({ pid, ppid, created }));
  return rows.length ? rows : null;
}

let msysPs: string | null | undefined;

/**
 * Git Bash (MSYS2) emulates exec by starting the new program and ending the old process, so on the
 * Windows side a command run by bash points at a parent that no longer exists. MSYS keeps the real
 * tree; its `ps` lists every MSYS process with its Windows id.
 */
async function msysProcesses(timeout?: number): Promise<{ pid: number; ppid: number; winpid: number }[] | null> {
  if (msysPs === undefined) {
    const git = which('git');
    const roots = [
      git ? path.resolve(path.dirname(git), '..') : undefined,
      'C:\\Program Files\\Git',
      'C:\\Program Files (x86)\\Git',
      process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'Git') : undefined,
    ];
    msysPs = roots.map((r) => r && path.join(r, 'usr', 'bin', 'ps.exe')).find((p) => p && fs.existsSync(p)) ?? null;
  }
  if (!msysPs) return null;
  const out = await lines(msysPs, ['-e'], timeout);
  if (!out) return null;
  return out
    .map((l) => l.trim().split(/\s+/).slice(0, 4).map(Number))
    .filter((r) => r.length === 4 && r.every(Number.isFinite))
    .map(([pid, ppid, , winpid]) => ({ pid, ppid, winpid }));
}

/**
 * Kill a process and its descendants. On Windows `taskkill /T` matches descendants by parent id
 * alone, and ids are reused, so an unrelated process could be taken down with the tree; it also
 * misses programs started by Git Bash. The tree is walked here instead: Windows parent links,
 * checked against creation times (a child is never older than its parent), together with the MSYS
 * process tree. If the root has exited (`exitedRootStarted` is its spawn time), only what it started
 * while it ran is killed. A detached grandchild whose intermediate parent has already exited can escape this walk.
 */
export async function killTree(pid: number | undefined, exitedRootStarted?: number): Promise<void> {
  if (!pid) return;
  if (!isWindows) {
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        /* already gone */
      }
    }
    return;
  }
  const [table, msys] = await Promise.all([windowsProcesses(), msysProcesses()]);
  if (!table) {
    if (exitedRootStarted === undefined) spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    return;
  }
  const byPid = new Map(table.map((r) => [r.pid, r]));
  const winChildren = new Map<number, ProcRow[]>();
  for (const r of table) winChildren.set(r.ppid, [...(winChildren.get(r.ppid) ?? []), r]);
  const msysByWin = new Map((msys ?? []).map((r) => [r.winpid, r]));
  const msysChildren = new Map<number, number[]>();
  for (const r of msys ?? []) msysChildren.set(r.ppid, [...(msysChildren.get(r.ppid) ?? []), r.winpid]);

  const victims: ProcRow[] = [];
  const seen = new Set<number>([process.pid]);
  const add = (r: ProcRow | undefined) => {
    if (!r || seen.has(r.pid)) return;
    seen.add(r.pid);
    victims.push(r);
  };
  const current = byPid.get(pid);
  if (exitedRootStarted === undefined) {
    if (!current) return;
    add(current);
  } else {
    // The root is gone; its id may now belong to a newer process. Its orphans were created after it
    // started and before any newcomer took the id.
    const until = current && current.created > exitedRootStarted ? current.created : Infinity;
    for (const r of winChildren.get(pid) ?? []) if (r.created >= exitedRootStarted - 1000 && r.created < until) add(r);
  }
  for (let i = 0; i < victims.length; i++) {
    const p = victims[i];
    for (const c of winChildren.get(p.pid) ?? []) if (c.created >= p.created) add(c);
    const m = msysByWin.get(p.pid);
    if (m) for (const w of msysChildren.get(m.pid) ?? []) add(byPid.get(w));
  }
  for (const v of victims.reverse()) {
    try {
      process.kill(v.pid);
    } catch {
      /* already gone */
    }
  }
}


interface Sample extends ProcRow { name: string; args: string; cpu: number; state?: string }

async function hungSamples(rootStarted?: number): Promise<Sample[]> {
  if (!isWindows) {
    const rows = await lines('ps', ['-eo', 'pid=,ppid=,pcpu=,stat=,lstart=,comm=,args='], 850);
    return (rows ?? []).flatMap(line => {
      const m = /^\s*(\d+)\s+(\d+)\s+([\d.]+)\s+(\S+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d+)\s+(\S+)\s+(.*)$/.exec(line);
      return m ? [{ pid: +m[1], ppid: +m[2], cpu: Math.round(+m[3]), state: m[4], name: m[6], args: m[7], created: Date.parse(m[5]) || 0 }] : [];
    });
  }
  // Overlap the CIM lookup with the sample interval in the same PowerShell process.
  const script = `
$w=[PowerShell]::Create().AddScript('Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate,Name,CommandLine')
$task=$w.BeginInvoke()
$before=@{}; foreach ($p in Get-Process) { $before[$p.Id]=$p.TotalProcessorTime.TotalMilliseconds }
Start-Sleep -Milliseconds 160
$after=@{}; foreach ($p in Get-Process) { $after[$p.Id]=$p.TotalProcessorTime.TotalMilliseconds }
foreach ($p in $w.EndInvoke($task)) {
  $id=[int]$p.ProcessId; if ($id -eq $PID) { continue }
  $created=([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds()
  if ($created -lt ${Number.isFinite(rootStarted) ? Math.trunc(rootStarted!) - 1000 : 0}) { continue }
  $delta=if ($null -ne $before[$id] -and $null -ne $after[$id]) { $after[$id]-$before[$id] } else { -1 }
  [Console]::WriteLine(('{0} {1} {2} {3} {4}' -f $id,$p.ParentProcessId,$created,[int]$delta,$p.Name) + [char]9 + ($p.CommandLine -replace '[\\r\\n]',' '))
}`;
  const [rows, msys] = await Promise.all([
    lines('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], 890), msysProcesses(850),
  ]);
  const msysIds = new Map(msys?.map(p => [p.pid, p.winpid]));
  const parents = new Map(msys?.map(p => [p.winpid, msysIds.get(p.ppid)]));
  return (rows ?? []).flatMap(line => {
    const m = /^(\d+) (\d+) (\d+) (-?\d+) ([^\t]+)\t(.*)$/.exec(line);
    return m ? [{ pid: +m[1], ppid: parents.get(+m[1]) || +m[2], created: +m[3],
      cpu: +m[4] < 0 ? NaN : Math.round(+m[4] * 100 / 160), name: m[5], args: m[6] }] : [];
  });
}

/** Best effort only: no tree or no usable sample means no diagnosis. */
export async function inspectHungTree(pid: number | undefined, rootStarted?: number): Promise<string | undefined> {
  if (!pid || pid === process.pid) return;
  try {
    const rows = await hungSamples(rootStarted);
    const root = rows.find(p => p.pid === pid);
    if (!root || root.created && rootStarted && Math.abs(root.created - rootStarted) > 1000) return;
    const queue = [root], seen = new Set([pid]), leaves: Sample[] = [];
    for (const p of queue) {
      const children = rows.filter(c => c.ppid === p.pid && !seen.has(c.pid) && c.pid !== process.pid && c.created >= p.created);
      if (!children.length && Number.isFinite(p.cpu) && !p.state?.startsWith('Z')) leaves.push(p);
      for (const c of children) { seen.add(c.pid); queue.push(c); }
    }
    const nonShell = leaves.filter(p => !/^(?:bash|sh|zsh|cmd)(?:\.exe)?$/i.test(path.basename(p.name)));
    const leaf = (nonShell.length ? nonShell : leaves).reverse().sort((a, b) => b.cpu - a.cpu)[0];
    if (!leaf) return;
    const args = leaf.args.replace(/^\s*(?:"[^"]*"|\S+)\s*/, '');
    const command = `${path.basename(leaf.name)} ${args}`.trim();
    const secrets = [...command.matchAll(/(?:--(?:api-key|token)(?:=|\s+)|\b[\w]*(?:KEY|PASSWORD|TOKEN|SECRET)=)("[^"]*"|'[^']*'|[^\s]+)/gi)].map(m => m[1]);
    const label = redactSecrets(command, secrets)!.replace(/[\s\x00-\x1f`]+/g, ' ').trim().slice(0, 84);
    return `active child \`${label}\` (${leaf.cpu >= 15 ? `~${leaf.cpu}% CPU — likely tight loop, catastrophic regex, or heavy computation` :
      '0% CPU idle/blocked — likely waiting on stdin, lock, server, or network'})`;
  } catch { return undefined; }
}

export interface CaptureResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** Run a short command and capture its output (environment probes, git queries). */
export function capture(
  cmd: string,
  args: string[],
  opts: { cwd?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv; input?: string } = {},
): Promise<CaptureResult> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, {
        cwd: opts.cwd,
        env: opts.env ?? process.env,
        windowsHide: true,
        stdio: [opts.input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      });
    } catch {
      resolve({ code: null, stdout: '', stderr: '', timedOut: false });
      return;
    }
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killChild(child);
    }, opts.timeoutMs ?? 10_000);
    child.stdout?.on('data', (d: Buffer) => out.push(d));
    child.stderr?.on('data', (d: Buffer) => err.push(d));
    if (opts.input !== undefined) child.stdin?.end(opts.input);
    child.on('error', () => {
      clearTimeout(timer);
      resolve({ code: null, stdout: '', stderr: '', timedOut });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: decodeOutput(Buffer.concat(out)), stderr: decodeOutput(Buffer.concat(err)), timedOut });
    });
  });
}

/**
 * End the process with `code`. On Windows, Node 24 aborts ("Assertion failed ... async.c", exit 127) when
 * process.exit() runs right after fetch() calls, so the process ends by letting its event loop drain; a
 * timer that does not hold the loop forces the exit if something else would keep it running.
 */
const draining = new Set<Promise<void>>();
export function drainBeforeExit(work: Promise<void>): void {
  draining.add(work);
  void work.then(() => draining.delete(work), () => draining.delete(work));
}

export function exitProcess(code: number, graceMs = 250): void {
  process.exitCode = code;
  // A paused, unreferenced stdin no longer holds the loop (a terminal UI leaves it open).
  process.stdin.pause();
  (process.stdin as { unref?: () => void }).unref?.();
  setTimeout(() => {
    if (!draining.size) process.exit(code);
    setTimeout(() => process.exit(code), 2000).unref();
    void Promise.allSettled([...draining]).then(() => process.exit(code));
  }, graceMs).unref();
}
