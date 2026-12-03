import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { ChildProcess } from 'node:child_process';
import type { ShellInfo } from './shell';
import { createJobMark, daemonStillMarked, removeJobRecord, spawnJob } from './job-recovery';
import { endWithProcess, killChild, killTree } from '../util/proc';
import { writeFileAtomic } from '../auth/store';
import { debug } from '../util/log';
import { normalizeForCompare } from '../util/paths';
import { cleanTerminal, decodeOutput, OutputDecoder } from '../util/text';

/** Adopted processes have no local libuv handle, but callers can still observe their close. */
class AdoptedProcess extends EventEmitter {
  constructor(readonly pid: number) { super(); }
  readonly stdin = null;
  readonly signalCode = null;
  exitCode: number | null = null;
}

export interface Job {
  id: string;
  command: string;
  cwd: string;
  child: ChildProcess | AdoptedProcess;
  persisted?: boolean;
  started: number;
  exitCode: number | null;
  done: boolean;
  buffer: string;
  readOffset: number;
  logPath: string;
  unreadLog?: string;
  log?: fs.WriteStream;
  /** Bytes in the current log file; past LOG_LIMIT it starts over and the previous part is kept as .old.log. */
  logBytes: number;
  /** Stopped by the kill tool or with the session, not ended on its own. */
  killed?: boolean;
  /** Its output was read after it had ended: whoever started it has seen how it ended. */
  seenEnd?: boolean;
  /** The end has been told to the onEnd listener (a process can report both an error and a close). */
  endTold?: boolean;
  callId?: string;
  originalCommand?: string;
  endedAt?: number;
  panelExitCode?: number | null;
  lastLine?: string;
  previewTimer?: NodeJS.Timeout;
  droppedOutput?: boolean;
  /** Turn in which a wait on this running job already timed out while wakes was active. */
  wakeWaitTurn?: string;
  /** Turn and count of passive output checks on this running job while wakes was active. */
  wakePollTurn?: string;
  wakePolls?: number;
}

const KEEP = 1_000_000;
const FINISHED_KEEP = 4000;
/** A dev server can log for days: each job keeps at most two log files of this size. */
const LOG_LIMIT = 8 * 1024 * 1024;

const jobId = /^job_[1-9]\d*$/;
export const KEPT_SHELL_JOBS = 20;
const TAIL_BYTES = 64 * 1024;

function markStopped(job: Job): void {
  if (job.killed || (!job.persisted && (!job.child?.pid || job.child.exitCode !== null || job.child.signalCode !== null))) return;
  job.killed = true;
  // Record the decision before killing. The session may reopen before the child reports close.
  try { fs.writeFileSync(`${job.logPath}.stopped`, '', { flag: 'wx' }); }
  catch (e) { debug('jobs', 'job stop not recorded', String(e)); }
}

function plain(text: string) {
  return cleanTerminal(text.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|$)/g, '')).replace(/\t/g, ' ').replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, '');
}

function lastLine(text: string): string {
  const tail = plain(text.slice(-2048)).trimEnd();
  return tail.slice(Math.max(tail.lastIndexOf('\n') + 1, tail.length - 240)).replace(/^[\uDC00-\uDFFF]/, '');
}

/** Non-consuming tail. Read from the end of the current and rotated logs, never load the whole file. */
export async function shellLogTail(file: string, lines: number, bytes: number) {
  let remaining = Math.min(TAIL_BYTES, bytes) + 4;
  const parts: Buffer[] = [];
  let truncated = false;
  for (const p of [file, file.replace(/\.log$/, '.old.log')]) {
    if (!(await fsp.lstat(p).catch(e => { if (e.code !== 'ENOENT') throw e; }))?.isFile()) {
      if (p === file) return null;
      break;
    }
    const fd = await fsp.open(p, 'r');
    try {
      const size = (await fd.stat()).size;
      const take = Math.min(remaining, size);
      const buf = Buffer.alloc(take);
      const { bytesRead } = await fd.read(buf, 0, take, size - take);
      parts.unshift(buf.subarray(0, bytesRead));
      remaining -= bytesRead;
      if (size > take) { truncated = true; break; }
    } finally { await fd.close(); }
  }
  let raw = Buffer.concat(parts);
  if (truncated) {
    let i = 0;
    while (i < 3 && (raw[i] & 0xc0) === 0x80) i++;
    raw = raw.subarray(i);
  }
  return boundedTail(plain(decodeOutput(raw)), lines, bytes, truncated);
}

function boundedTail(text: string, lines: number, bytes: number, truncated: boolean) {
  const all = text.replace(/\n$/, '').split('\n');
  let output = all.slice(-lines).join('\n');
  truncated ||= all.length > lines;
  const buf = Buffer.from(output);
  if (buf.length > bytes) {
    let start = buf.length - bytes;
    while ((buf[start] & 0xc0) === 0x80) start++;
    output = buf.toString('utf8', start);
    truncated = true;
  }
  return { output, truncated };
}

function openLog(file: string, fd?: number): fs.WriteStream {
  const log = fs.createWriteStream(file, { fd, highWaterMark: 256 * 1024 });
  log.on('error', (e) => debug('jobs', 'log not written', String(e)));
  return log;
}

function rotate(job: Job & { log: fs.WriteStream }): void {
  job.log.end();
  try {
    fs.renameSync(job.logPath, job.logPath.replace(/\.log$/, '.old.log'));
  } catch {
    /* the old part stays where it is */
  }
  job.log = openLog(job.logPath);
  job.logBytes = 0;
}

/** Every running job of every session in this process: the desktop app's one engine serves all its sessions. */
const everyJob = new Set<{ job: Job; manager: JobManager }>();

/**
 * The last address on this computer a server printed (Vite's "Local: http://localhost:5173/", http.server's
 * "http://0.0.0.0:8000/"), 0.0.0.0 read as this computer: where its page is.
 */
export function servedUrl(output: string): string | null {
  const plain = output.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
  const found = [...plain.matchAll(/\bhttps?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\])(?::\d+)?(?:\/[^\s'"`<>)\]]*)?/gi)].at(-1)?.[0];
  return found ? found.replace('0.0.0.0', '127.0.0.1').replace(/\[::1?\]/, 'localhost') : null;
}

/**
 * The pages a folder serves: the running jobs of every session in this process started in it or below it that
 * printed an address on this computer, newest first.
 */
export function servedIn(cwd: string): { url: string; command: string; started: number }[] {
  const root = normalizeForCompare(cwd);
  const out: { url: string; command: string; started: number }[] = [];
  for (const { job } of everyJob) {
    const at = normalizeForCompare(job.cwd);
    if (job.done || (at !== root && !at.startsWith(root + path.sep))) continue;
    const url = servedUrl(job.buffer);
    if (url) out.push({ url, command: job.command, started: job.started });
  }
  return out.sort((a, b) => b.started - a.started);
}

/** A server, a preview or a watcher: what a second session in the same folder can use as it runs. */
const LONG_LIVED = /\b(dev|serve|server|start|preview|watch)\b|http\.server|--watch\b/i;

export function isLongLivedCommand(command: string): boolean {
  return LONG_LIVED.test(command);
}

export function isPersistentDaemonCommand(command: string): boolean {
  const words = /^\s*(?:exec\s+)?(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))(?:\s+([^\s;&|]+))?/.exec(command);
  if (!words || /[;&|\r\n]/.test(command)) return false;
  const exe = path.win32.basename(words[1] ?? words[2] ?? words[3]).replace(/\.exe$/i, '').toLowerCase();
  return /^(?:llama-server|text-generation-launcher|koboldcpp)$/.test(exe) || /^(?:ollama|vllm)$/.test(exe) && words[4] === 'serve';
}

interface DaemonMeta {
  id: string; pid: number; started: number; command: string; originalCommand: string;
  cwd: string; callId?: string; logPath: string; mark: string;
}
interface StartOptions { callId?: string; originalCommand?: string; persist?: boolean }

function isPidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}

/** Long-running commands (dev servers, watchers) that keep running between tool calls. */
export class JobManager {
  private jobs = new Map<string, Job>();
  private next?: bigint;
  private seenLogs = new Set<string>();
  private ended?: (job: Job) => void;
  private daemons = new Map<Job, { detach(): void; stop(): Promise<void> }>();

  constructor(
    private readonly shell: ShellInfo,
    private readonly logDir: string,
    private readonly changed?: (job: Job) => void,
  ) { this.adoptDaemons(); }

  private adoptDaemons(): void {
    if (!fs.existsSync(this.logDir)) return;
    for (const file of fs.readdirSync(this.logDir)) {
      if (!/^job_[1-9]\d*\.daemon\.json$/.test(file)) continue;
      try {
        const meta: DaemonMeta = JSON.parse(fs.readFileSync(path.join(this.logDir, file), 'utf8'));
        if (file !== `${meta.id}.daemon.json` || typeof meta.command !== 'string' || typeof meta.cwd !== 'string' ||
            !Number.isSafeInteger(meta.pid) || meta.pid <= 0 || !/^favilla-job-[a-f0-9]{32}$/.test(meta.mark) ||
            meta.logPath !== path.join(this.logDir, meta.id + '.log')) continue;
        if (isPidAlive(meta.pid)) this.trackDaemon(meta);
        else this.removeDaemon(meta);
      } catch (e) { debug('jobs', 'daemon record not read', String(e)); }
    }
  }

  private removeDaemon(meta: DaemonMeta): void {
    try { fs.rmSync(path.join(this.logDir, meta.id + '.daemon.json'), { force: true }); }
    catch (e) { debug('jobs', 'daemon record not removed', String(e)); }
    removeJobRecord(meta.mark);
  }

  private trackDaemon(meta: DaemonMeta, child?: ChildProcess): Job {
    const job: Job = { ...meta, child: child ?? new AdoptedProcess(meta.pid), persisted: true, exitCode: null, done: false, buffer: '', readOffset: 0, logBytes: 0 };
    const entry = { job, manager: this };
    everyJob.add(entry);
    this.jobs.set(job.id, job);
    const decoder = new OutputDecoder();
    // Read only the retained tail on adoption or after a burst; never load a daemon's entire log.
    const drain = () => {
      const size = fs.statSync(job.logPath, { throwIfNoEntry: false })?.size;
      if (size === undefined || size === job.logBytes) return;
      let offset = Math.max(Math.min(job.logBytes, size), size - KEEP * 2);
      if (offset !== job.logBytes) { job.droppedOutput = true; decoder.end(); }
      const fd = fs.openSync(job.logPath, 'r');
      try {
        const buf = Buffer.allocUnsafe(Math.min(size - offset, 65536));
        while (offset < size) {
          const n = fs.readSync(fd, buf, 0, Math.min(size - offset, buf.length), offset);
          if (!n) break;
          offset += n;
          job.buffer += decoder.push(buf.subarray(0, n));
        }
        job.logBytes = offset;
        if (job.buffer.length > KEEP * 2) {
          const drop = job.buffer.length - KEEP;
          job.buffer = job.buffer.slice(drop);
          job.readOffset = Math.max(0, job.readOffset - drop);
          job.droppedOutput = true;
        }
      } finally { fs.closeSync(fd); }
    };
    const read = () => {
      try { drain(); } catch (e) { debug('jobs', 'daemon tail unavailable', String(e)); }
    };
    const detach = () => {
      clearInterval(timer);
      child?.off('close', finish);
      everyJob.delete(entry);
      this.daemons.delete(job);
    };
    const finish = (code: number | null) => {
      if (!this.daemons.has(job)) return;
      detach();
      read();
      job.buffer += decoder.end();
      job.exitCode = job.panelExitCode = code;
      job.done = true;
      if (job.child instanceof AdoptedProcess) {
        job.child.exitCode = code;
        job.child.emit('close', code);
      }
      this.removeDaemon(meta);
      this.tellEnd(job);
    };
    const timer = setInterval(() => {
      read();
      if (!isPidAlive(meta.pid)) return finish(child?.exitCode ?? null);
      const latest = lastLine(job.buffer);
      if (latest !== job.lastLine) { job.lastLine = latest; this.changed?.(job); }
    }, 120).unref();
    this.daemons.set(job, { detach, stop: async () => {
      try {
        if (!isPidAlive(meta.pid) || !child && !await daemonStillMarked(meta.pid, meta.mark)) return finish(null);
        if (child) await killChild(child, meta.started);
        else await killTree(meta.pid);
        if (!isPidAlive(meta.pid)) finish(null);
      } catch (e) {
        if (!isPidAlive(meta.pid)) finish(null);
        else debug('jobs', 'daemon stop could not be confirmed', String(e));
      }
    } });
    child?.once('close', finish);
    read();
    return job;
  }

  /** Called once for each job when it ends, killed or not. */
  onEnd(listener: (job: Job) => void): void {
    this.ended = listener;
  }

  private tellEnd(job: Job): void {
    if (job.endTold) return;
    job.endTold = true;
    job.endedAt = Date.now();
    clearTimeout(job.previewTimer);
    job.previewTimer = undefined;
    if (this.changed) {
      job.lastLine = lastLine(job.buffer) || job.lastLine;
      this.changed(job);
    }
    this.ended?.(job);
  }

  /**
   * The same long-running command, run by another session of this process in the same folder. Two sessions in one
   * folder each started its dev server: the second failed on the port, or took another and served the folder twice.
   */
  twin(command: string, cwd: string): Job | undefined {
    if (!LONG_LIVED.test(command) && !isPersistentDaemonCommand(command)) return undefined;
    const same = (c: string) => c.replace(/\s+/g, ' ').trim();
    for (const e of everyJob) {
      if (e.manager !== this && !e.job.done && same(e.job.command) === same(command) && normalizeForCompare(e.job.cwd) === normalizeForCompare(cwd)) return e.job;
    }
    return undefined;
  }

  start(command: string, cwd: string, callId?: string, originalCommand?: string, childEnv?: Record<string, string>): Job & { child: ChildProcess };
  start(command: string, cwd: string, childEnv: Record<string, string> | undefined, opts: StartOptions): Job & { child: ChildProcess };
  start(command: string, cwd: string, envOrId?: string | Record<string, string>, options?: string | StartOptions, legacyEnv?: Record<string, string>): Job {
    const opts = typeof options === 'object' ? options : undefined;
    const callId = typeof envOrId === 'string' ? envOrId : opts?.callId;
    const originalCommand = typeof options === 'string' ? options : opts?.originalCommand ?? command;
    const childEnv = typeof envOrId === 'object' ? envOrId : legacyEnv;
    fs.mkdirSync(this.logDir, { recursive: true });
    if (this.next === undefined) {
      this.next = 1n;
      for (const name of fs.readdirSync(this.logDir)) {
        const n = /^job_(\d+)(?:(?:\.old)?\.log|\.daemon\.json)$/.exec(name)?.[1];
        if (n && BigInt(n) >= this.next) this.next = BigInt(n) + 1n;
      }
    }
    let id: string, logPath: string, fd: number;
    for (;;) {
      id = `job_${this.next++}`;
      logPath = path.join(this.logDir, `${id}.log`);
      try { fd = fs.openSync(logPath, 'wx'); break; }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
    }
    let child: ChildProcess;
    if (opts?.persist || isPersistentDaemonCommand(command)) {
      const mark = createJobMark(), started = Date.now();
      try { child = spawnJob(this.shell, command, cwd, childEnv, { persist: true, outFd: fd, mark }); }
      finally { fs.closeSync(fd); }
      child.on('error', e => debug('jobs', 'daemon spawn failed', String(e)));
      if (!child.pid) throw new Error(`Could not start background daemon: ${command}`);
      const meta = { id, pid: child.pid, started, command, originalCommand, cwd, callId, logPath, mark };
      try { writeFileAtomic(path.join(this.logDir, id + '.daemon.json'), JSON.stringify(meta)); }
      catch (e) { void killChild(child, started); throw e; }
      const job = this.trackDaemon(meta, child);
      this.changed?.(job);
      return job;
    }
    try { child = spawnJob(this.shell, command, cwd, childEnv); }
    catch (e) { fs.closeSync(fd); throw e; }
    // Writing to a command that has exited raises EPIPE on its input; that is reported by write(), not thrown.
    child.stdin?.on('error', () => {});
    const job: Job & { log: fs.WriteStream } = { id, command, callId, originalCommand, cwd, child, started: Date.now(), exitCode: null, done: false, buffer: '', readOffset: 0, logPath, log: openLog(logPath, fd), logBytes: 0 };
    endWithProcess(child, () => markStopped(job));
    // A character split between two chunks came out as two broken ones.
    const out = new OutputDecoder();
    const err = new OutputDecoder();
    const preview = () => {
      job.previewTimer = undefined;
      const line = lastLine(job.buffer);
      if (line !== job.lastLine) {
        job.lastLine = line;
        this.changed!(job);
      }
    };
    const append = (from: OutputDecoder, d: Buffer) => {
      job.logBytes += d.length;
      if (job.logBytes > LOG_LIMIT) rotate(job);
      const log = job.log;
      if (!log.destroyed && !log.write(d)) {
        // Both pipes share this writer. Don't keep draining them into memory while the disk is behind.
        child.stdout?.pause();
        child.stderr?.pause();
        const resume = () => {
          log.off('drain', resume);
          log.off('close', resume);
          child.stdout?.resume();
          child.stderr?.resume();
        };
        log.once('drain', resume).once('close', resume);
      }
      job.buffer += from.push(d);
      if (this.changed && !job.previewTimer && !job.done) job.previewTimer = setTimeout(preview, 500).unref();
      if (job.buffer.length > KEEP * 2) {
        const drop = job.buffer.length - KEEP;
        job.buffer = job.buffer.slice(drop);
        job.droppedOutput = true;
        job.readOffset = Math.max(0, job.readOffset - drop);
      }
    };
    // Some commands write one short line per system call. Decode and write adjacent bytes from the same pipe
    // together, flushing on a pipe switch so the combined log keeps its arrival order.
    let pieces: Buffer[] = [], size = 0, source = out, flushTimer: NodeJS.Timeout | undefined;
    const flush = () => {
      clearTimeout(flushTimer);
      flushTimer = undefined;
      if (size) append(source, pieces.length === 1 ? pieces[0] : Buffer.concat(pieces, size));
      pieces = [];
      size = 0;
    };
    const onData = (from: OutputDecoder) => (d: Buffer) => {
      if (size && source !== from) flush();
      if (!size && d.length >= 4096) return append(from, d);
      source = from;
      pieces.push(d);
      size += d.length;
      if (size >= 32768) flush();
      else flushTimer ??= setTimeout(flush, 4);
    };
    child.stdout?.on('data', onData(out));
    child.stderr?.on('data', onData(err));
    const entry = { job, manager: this };
    everyJob.add(entry);
    child.on('close', (code) => {
      flush();
      if (!job.endTold) job.panelExitCode = code;
      everyJob.delete(entry);
      job.buffer += out.end() + err.end();
      job.done = true;
      job.exitCode = code;
      job.log.end();
      this.tellEnd(job);
      void this.parkOutput(job);
    });
    child.on('error', (e) => {
      flush();
      everyJob.delete(entry);
      job.buffer += `\n${e.message}\n`;
      job.done = true;
      this.tellEnd(job);
    });
    this.jobs.set(id, job);
    this.changed?.(job);
    return job;
  }

  private async parkOutput(job: Job): Promise<void> {
    const unread = job.buffer.slice(job.readOffset);
    const tail = unread.slice(-FINISHED_KEEP);
    if (unread.length > tail.length) {
      const dir = path.join(this.logDir, '.unread');
      const file = path.join(dir, randomUUID() + '.log');
      try {
        await fsp.mkdir(dir, { recursive: true });
        // Raw logs mix the two pipes' bytes. Keep the exact decoded, unread text, including split UTF-16 pairs.
        await fsp.writeFile(file, unread.slice(0, -FINISHED_KEEP), 'utf16le');
        if (job.seenEnd) {
          await fsp.rm(file, { force: true });
          return;
        }
        job.unreadLog = file;
      } catch (e) {
        debug('jobs', 'unread output not parked', String(e));
        return;
      }
    }
    // Detach the small tail from the backing string of the whole output.
    job.buffer = Buffer.from(tail, 'utf16le').toString('utf16le');
    job.readOffset = 0;
  }

  private unreadOutput(job: Job): string {
    return job.unreadLog ? fs.readFileSync(job.unreadLog, 'utf16le') + job.buffer : job.buffer.slice(job.readOffset);
  }

  /** Output since the last read and whether the job has ended, without moving the read position. */
  peek(id: string): { text: string; done: boolean } | null {
    const job = this.jobs.get(id);
    return job ? { text: this.unreadOutput(job), done: job.done } : null;
  }

  priorLog(id: string) {
    if (!jobId.test(id)) return;
    const file = path.join(this.logDir, `${id}.log`);
    if (fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return file;
  }

  async previousIds(): Promise<string[]> {
    return (await this.previousJobs()).map(j => j.id);
  }

  async previousJobs(): Promise<{ id: string; killed: boolean }[]> {
    const entries = await fsp.readdir(this.logDir, { withFileTypes: true }).catch(e => {
      if (e.code !== 'ENOENT') throw e;
      return [];
    });
    const files = entries.filter(e => e.isFile()).map(e => e.name);
    const marks = new Set(files.filter(n => n.endsWith('.log.stopped')));
    return files.filter(n => /^job_[1-9]\d*\.log$/.test(n)).map(n => n.slice(0, -4))
      .sort((a, b) => b.length - a.length || b.localeCompare(a)).slice(0, KEPT_SHELL_JOBS)
      .map(id => ({ id, killed: marks.has(`${id}.log.stopped`) }));
  }

  async tail(id: string, lines: number, bytes: number) {
    const job = this.get(id);
    if (job && !job.done) {
      const text = job.buffer.slice(-TAIL_BYTES - 4);
      return boundedTail(plain(text), lines, bytes, job.buffer.length > text.length || !!job.droppedOutput);
    }
    const writer = job?.log;
    if (writer && !writer.closed && !writer.destroyed) await new Promise<void>(r => writer.once('close', r));
    const log = this.priorLog(id);
    return log ? shellLogTail(log, lines, bytes) : null;
  }

  /** Output produced since the last read, optionally filtered by a regex. */
  read(id: string, filter?: string): { output: string; status: string; job?: Job; prior?: boolean } {
    const job = this.jobs.get(id);
    const prior = !job && this.priorLog(id);
    if (!job && !prior) return { output: '', status: `No background job "${id}". Running: ${this.list().map((j) => j.id).join(', ') || 'none'}.` };
    let fresh = job ? this.unreadOutput(job) : prior && !this.seenLogs.has(id) ? decodeOutput(fs.readFileSync(prior)) : '';
    if (prior) this.seenLogs.add(id);
    if (job?.done) {
      job.seenEnd = true;
      if (job.unreadLog) void fsp.rm(job.unreadLog, { force: true }).catch(() => {});
      job.unreadLog = undefined;
      job.buffer = '';
    }
    if (job) job.readOffset = job.buffer.length;
    if (filter) {
      try {
        const re = new RegExp(filter);
        fresh = fresh
          .split('\n')
          .filter((l) => re.test(l))
          .join('\n');
      } catch {
        /* invalid regex: return unfiltered */
      }
    }
    const status = !job ? 'ended in an earlier run' : job.done ? `exited with code ${job.exitCode}` : `running for ${Math.round((Date.now() - job.started) / 1000)}s`;
    return { output: fresh, status, job, prior: !!prior };
  }

  /** Send text to a running job's standard input (an answer to a prompt, a line for a REPL). */
  write(id: string, text: string): string | null {
    const job = this.jobs.get(id);
    if (!job) return this.priorLog(id) ? `${id} ended in an earlier run.` : `No background job "${id}".`;
    if (job.persisted && !job.done) return `${id} is a persistent daemon with no standard input.`;
    if (job.done || !job.child?.stdin || job.child.stdin.destroyed) return `${id} has already exited; it cannot take input.`;
    job.child.stdin.write(text);
    return null;
  }

  kill(id: string): string {
    const job = this.jobs.get(id);
    if (!job) return this.priorLog(id) ? `${id} ended in an earlier run.` : `No background job "${id}".`;
    if (job.done) return `${id} had already exited with code ${job.exitCode}.`;
    void this.stop(job);
    return `Stopped ${id} (${job.command}).`;
  }

  private stop(job: Job): Promise<void> {
    const wasStopped = job.killed;
    markStopped(job);
    if (job.killed !== wasStopped) this.changed?.(job);
    const daemon = this.daemons.get(job);
    if (daemon) return daemon.stop();
    return job.child instanceof AdoptedProcess ? Promise.resolve() : killChild(job.child, job.started);
  }

  list(): Job[] {
    return [...this.jobs.values()].filter((j) => !j.done);
  }

  /** A job by id, running or ended. */
  get(id: string): Job | undefined {
    return this.jobs.get(id);
  }

  /** Stops every job and its tree; resolves once the kills have run. */
  disposeAll(opts?: { keepPersisted?: boolean }): Promise<void> {
    if (opts?.keepPersisted) for (const [job, daemon] of this.daemons) {
      daemon.detach();
      this.jobs.delete(job.id);
    }
    const running = [...this.jobs.values()].filter((j) => !j.done);
    return Promise.all(running.map(j => this.stop(j))).then(() => {});
  }
}
