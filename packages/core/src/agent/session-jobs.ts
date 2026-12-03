import type { AgentEvent, AgentEventBody, BackgroundTask, Message, SessionMeta, ShellJobRun, ToolCallPart, ToolDisplay } from '../types';
import type { BackgroundWork, SubagentResult, ToolAgents, ToolOutput } from '../tools/types';
import type { SessionStore } from '../store/sessions';
import { JobManager, KEPT_SHELL_JOBS, isLongLivedCommand, shellLogTail, type Job as BackgroundJob } from '../tools/jobs';
import { cleanTerminal, oneLine } from '../util/text';
import type { SessionStep } from './session';

export interface ShellJobEntry {
  row: ShellJobRun;
  manager: WeakRef<JobManager>;
  log: string;
}

export interface BackgroundDoneItem {
  callId: string;
  description: string;
  text: string;
  stopped: boolean;
  wakes: boolean;
  job?: string;
  tool?: string;
}

export interface SessionJobChainNode {
  readonly id: string;
  readonly disposed: boolean;
  readonly parent?: SessionJobChainNode;
  readonly shellRows: Map<string, ShellJobEntry>;
  readonly childCalls: Map<any, { callId: string; cardCallId?: string }>;
  shellJobs(): ShellJobRun[];
  emitShellJobs(body: AgentEventBody): void;
}

export function updateSessionShellJob(owner: SessionJobChainNode, jobs: JobManager, job: BackgroundJob): void {
  const key = `${owner.id}:${job.id}`;
  const manager = new WeakRef(jobs);
  let parentCallId: string | null = null;
  for (let s: SessionJobChainNode | undefined = owner; s; s = s.parent) {
    const old = s.shellRows.get(key)?.row;
    const row: ShellJobRun = {
      ownerSessionId: owner.id,
      parentCallId: parentCallId ?? old?.parentCallId ?? null,
      callId: job.callId ?? null,
      jobId: job.id,
      command: job.originalCommand ?? job.command,
      started: job.started,
      state: job.done ? 'ended' : 'running',
      killed: !!job.killed,
      exitCode: job.panelExitCode ?? null,
      ended: job.endedAt ?? null,
      lastLine: job.lastLine ?? '',
    };
    if (!s.disposed) {
      if (job.done) s.shellRows.delete(key);
      s.shellRows.set(key, { row, manager, log: job.logPath });
      if (job.done) {
        const ended = [...s.shellRows].filter(([, x]) => x.row.state !== 'running');
        if (ended.length > KEPT_SHELL_JOBS) s.shellRows.delete(ended[0][0]);
      }
      s.emitShellJobs({ type: 'shell.jobs', jobs: s.shellJobs() });
    }
    const call = s.parent?.childCalls.get(s);
    parentCallId = call?.cardCallId ?? call?.callId ?? null;
  }
}

export async function restoreSessionShellJobs(
  owner: SessionJobChainNode,
  jobs: JobManager,
  messages: readonly Message[],
): Promise<void> {
  const prev = await jobs.previousJobs();
  if (!prev.length) return;
  const ids = prev.map((j) => j.id);
  const details = new Map<string, { callId: string; command: string }>();
  for (let i = messages.length - 1; i >= 0 && details.size < ids.length; i--) {
    for (const p of messages[i].parts) {
      if (p.type !== 'tool_result' || p.display?.kind !== 'terminal' || !['shell', 'Bash', 'shell_command'].includes(p.name)) continue;
      const id = p.display.background;
      if (id && ids.includes(id) && !details.has(id)) details.set(id, { callId: p.callId, command: p.display.command });
    }
  }
  const entries = await Promise.all(
    prev.reverse().map(async ({ id: jobId, killed }) => {
      const adopted = jobs.get(jobId);
      if (adopted) {
        updateSessionShellJob(owner, jobs, adopted);
        return null;
      }
      const log = jobs.priorLog(jobId);
      if (!log) return null;
      const data = await shellLogTail(log, 1, 960);
      const row: ShellJobRun = {
        ownerSessionId: owner.id,
        parentCallId: null,
        jobId,
        callId: null,
        command: null,
        ...details.get(jobId),
        state: 'previous',
        killed,
        ended: null,
        started: null,
        exitCode: null,
        lastLine: (data?.output ?? '').slice(-240).replace(/^[\uDC00-\uDFFF]/, ''),
      };
      return { row, log, manager: new WeakRef(jobs) };
    }),
  );
  for (const entry of entries) {
    if (entry) owner.shellRows.set(`${owner.id}:${entry.row.jobId}`, entry);
  }
}

export async function readSessionShellJobOutput(
  selfId: string,
  selfJobs: JobManager,
  shellRows: ReadonlyMap<string, ShellJobEntry>,
  owner: string,
  id: string,
  lines: number,
  bytes: number,
) {
  const entry = shellRows.get(`${owner}:${id}`);
  const manager = owner === selfId ? selfJobs : entry?.manager.deref();
  const tail = manager ? await manager.tail(id, lines, bytes) : entry ? await shellLogTail(entry.log, lines, bytes) : null;
  return tail && { ...tail, state: entry?.row.state ?? (manager?.get(id) ? 'ended' : 'previous') };
}

export function stopSessionShellJob(
  selfId: string,
  selfJobs: JobManager,
  shellRows: ReadonlyMap<string, ShellJobEntry>,
  owner: string,
  id: string,
): 'accepted' | 'ended' | 'missing' {
  const entry = shellRows.get(`${owner}:${id}`);
  const manager = owner === selfId ? selfJobs : entry?.manager.deref();
  const job = manager?.get(id);
  if (!manager || !job || job.done) return entry || job || manager?.priorLog(id) ? 'ended' : 'missing';
  if (!job.killed) manager.kill(id);
  return 'accepted';
}

export function collectSessionStepsSoFar(messages: readonly Message[]): SessionStep[] {
  const ends = new Map<string, { at: number; failed: boolean }>();
  for (const m of messages) {
    for (const p of m.parts) {
      if (p.type === 'tool_result') {
        ends.set(p.callId, { at: m.time, failed: !!p.isError || (p.display?.kind === 'terminal' && !!p.display.exitCode) });
      }
    }
  }
  const steps: SessionStep[] = [];
  for (const m of messages) {
    for (const p of m.parts) {
      if (p.type !== 'tool_call') continue;
      const end = ends.get(p.id);
      steps.push({ id: p.id, name: p.name, input: p.input ?? {}, started: m.time, ...(end ? { ended: end.at, failed: end.failed } : {}) });
    }
  }
  return steps.slice(-200);
}

export function takeSessionBackgroundReports(
  backgroundDone: BackgroundDoneItem[],
  stillRunningDescriptions: string[],
): string {
  const reports = backgroundDone.splice(0).map((d) =>
    d.job
      ? d.text
      : d.tool
        ? d.stopped
          ? `The ${d.tool} call "${d.description}" in the background was stopped by the user.\n${d.text}`
          : `The ${d.tool} call "${d.description}" in the background has finished. Its result:\n${d.text}`
        : d.stopped
          ? `The background sub-agent "${d.description}" was stopped by the user.\n${d.text}`
          : `The background sub-agent "${d.description}" has finished. Its report:\n${d.text}`,
  );
  return [...reports, ...(stillRunningDescriptions.length ? [`Still running in the background: ${stillRunningDescriptions.map((s) => `"${s}"`).join(', ')}.`] : [])].join('\n\n');
}

export function formatSubagentReportText(r: SubagentResult): string {
  return r.error ? `It failed: ${r.error}${r.text ? `\nWhat it reported before that:\n${r.text}` : ''}` : r.text || '(no report)';
}

export function formatJobEndWakeReport(job: BackgroundJob): string {
  const clean = cleanTerminal(job.buffer).trimEnd();
  let from = clean.length;
  for (let i = 0; i < 40 && from >= 0; i++) from = from ? clean.lastIndexOf('\n', from - 1) : -1;
  const tail = clean.length - from - 1 > 4000 ? `…${clean.slice(-4000)}` : clean.slice(from + 1);
  const truncated = from >= 0 || clean.length - from - 1 > 4000 || job.droppedOutput || job.logBytes > Buffer.byteLength(job.buffer);
  const logNote = truncated ? ` (full output log: ${job.logPath})` : '';
  return `The background command ${job.id} ended with exit code ${job.exitCode ?? 'none'} after ${Math.round((Date.now() - job.started) / 1000)} s: ${oneLine(job.command, 160)}${logNote}${tail ? `\nIts last output:\n${tail}` : ''}`;
}

export interface SessionTaskHost {
  meta: SessionMeta;
  readonly role: string;
  readonly disposed: boolean;
  readonly deps: { store: SessionStore };
  readonly tasks: Map<string, { tool: string; description: string; started: number; controller: AbortController; display?: ToolDisplay }>;
  readonly background: Map<string, { description: string; started: number; child: { id: string }; wakes?: boolean }>;
  backgroundDone: BackgroundDoneItem[];
  running: Promise<void> | null;
  readonly shadowRun?: { deferred?: unknown } | null;
  jobWaitUntil: number;
  jobEndSignal: (() => void) | null;
  readonly jobs: JobManager;
  readonly jobsAtStop: WeakSet<BackgroundJob>;
  emitBackground(): void;
  emit(body: AgentEventBody): void;
  wake(): Promise<void> | undefined;
  toolAgents(callId: string, signal: AbortSignal): ToolAgents;
}

export async function awaitSessionSettled(host: SessionTaskHost): Promise<void> {
  for (;;) {
    if (host.running || host.background.size || host.tasks.size || host.backgroundDone.some((d) => d.wakes) || host.shadowRun?.deferred) {
      await (host.running ?? new Promise((resolve) => setTimeout(resolve, 200)));
      continue;
    }
    const waited = host.jobWaitUntil > Date.now() && host.jobs.list().some((j) => !j.persisted && !host.jobsAtStop.has(j) && !isLongLivedCommand(j.command));
    if (!waited) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => host.jobEndSignal?.(), Math.min(host.jobWaitUntil - Date.now(), 60_000));
      host.jobEndSignal = () => {
        clearTimeout(timer);
        host.jobEndSignal = null;
        resolve();
      };
    });
  }
}

export function keepSessionBackgroundTask(host: SessionTaskHost, t: BackgroundTask): void {
  host.meta = { ...host.meta, tasks: [...(host.meta.tasks ?? []).filter((x) => x.callId !== t.callId), t].slice(-20) };
  host.deps.store.saveMeta(host.meta);
  host.emit({ type: 'meta', meta: host.meta });
}

export function startSessionBackgroundTask(
  host: SessionTaskHost,
  call: ToolCallPart,
  o: { description: string; resume?: string; work: (bg: BackgroundWork) => Promise<ToolOutput> },
): ToolOutput {
  const controller = new AbortController();
  const task = { tool: call.name, description: o.description, started: Date.now(), controller, display: undefined as ToolDisplay | undefined };
  host.tasks.set(call.id, task);
  keepSessionBackgroundTask(host, { callId: call.id, tool: call.name, description: o.description, started: task.started, state: 'running', ...(o.resume ? { resume: o.resume } : {}) });
  host.emitBackground();
  const show = (display: ToolDisplay) => {
    task.display = display;
    host.emitBackground();
  };
  const end = (r: ToolOutput) => {
    const cur = host.tasks.get(call.id);
    if (!cur) return;
    const stopped = controller.signal.aborted;
    host.tasks.delete(call.id);
    if (host.disposed) return;
    host.backgroundDone.push({ callId: call.id, description: cur.description, text: r.content, stopped, wakes: !stopped, tool: cur.tool });
    const was = host.meta.tasks?.find((t) => t.callId === call.id);
    keepSessionBackgroundTask(host, { callId: call.id, tool: cur.tool, description: cur.description, started: cur.started, ...(was?.resume ? { resume: was.resume } : {}), state: stopped ? 'stopped' : r.isError ? 'failed' : 'done', ...((r.display ?? cur.display) ? { display: r.display ?? cur.display } : {}) });
    host.emitBackground();
    if (!stopped) host.emit({ type: 'notice', level: 'info', text: `Done in the background: ${cur.description}`, key: 'Done in the background: {n}', arg: cur.description });
    void host.wake();
  };
  o.work({ signal: controller.signal, show, progress: () => {}, agents: host.role === 'main' ? host.toolAgents(call.id, controller.signal) : undefined }).then(end, (e) => end({ content: `It failed: ${(e as Error).message}`, isError: true }));
  return {
    content: `Running in the background as "${o.description}". Its result comes back as a message when it is done, and you are woken with it. Go on with work that does not need it; do not do its work yourself meanwhile. When nothing else is left for you, end your turn with a line to the user on what is still running.`,
    display: { kind: 'stages', stages: [], figures: [] },
  };
}

export function relaySubagentEvent(emit: (body: AgentEventBody) => void, callId: string): (e: AgentEvent) => void {
  return (e) => {
    if (e.type === 'shell.jobs') return;
    if (e.type === 'tool.progress') {
      if (e.display) emit({ type: 'subagent', callId, event: { ...e, chunk: '' } });
      return;
    }
    emit({ type: 'subagent', callId, event: e });
  };
}
