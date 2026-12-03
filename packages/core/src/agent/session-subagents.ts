import fs from 'node:fs';
import path from 'node:path';
import type {
  AgentEvent,
  AgentEventBody,
  DiffFile,
  Effort,
  Goal,
  Message,
  PermissionRequest,
  SessionMeta,
  TextPart,
  ToolDisplay,
  TurnEndReason,
  Usage,
} from '../types';
import { EFFORT_ORDER } from '../types';
import { fitEffort, type Catalog, type ModelInfo } from '../catalog/catalog';
import type { FavillaConfig } from '../config/config';
import { shadowTestsModel } from '../config/config';
import { adapterFor } from '../providers';
import { ProviderError } from '../providers/errors';
import type { ProviderCall, ToolSpec } from '../providers/types';
import { modelsByProvider } from '../tools/profiles';
import type { SubagentResult, ToolBinding, ToolContext, ToolOutput } from '../tools/types';
import { rotateDispatcher } from '../net/http';
import { LOOK_FIRST, AGENTS_PER_TURN, NOT_LOOKING, isStreamWord, watchStreamSilence } from './turn-policy';
import { changedInTree } from './session-compaction';
import { Claims } from './claims';
import {
  applyPatchAsync,
  copyChangesAsync,
  gitRootAsync,
  makeCopyAsync,
  patchFiles,
  removeCopyAsync,
  scoreCopy,
  type Copy,
  type Score,
} from './attempts';
import {
  checkShadow,
  removeShadow,
  shadowFiles,
  shadowKind,
  shadowNote,
  shadowPrompt,
  trustShadow,
  type ShadowTests,
} from './shadow-tests';
import { asksForAgents } from './turn-checks';
import { makeDiff, makeTextDiff } from '../tools/diffutil';
import { checkCatastrophe, type Catastrophe } from '../guard/catastrophe';
import { guardShell } from '../guard/guard';
import { fill, promptAsset } from '../prompt/system';
import type { SessionStore } from '../store/sessions';
import type { Checkpoints } from './checkpoints';
import type { FileTracker } from '../tools/filestate';
import { newId } from '../util/id';
import { sleep } from '../util/async';
import { displayPath, toForward } from '../util/paths';
import { oneLine } from '../util/text';
import {
  briefPrompt,
  drawLook,
  lookNote,
  looksPrompt,
  parseBrief,
  parseLooks,
  skillTexts,
  visualAsk,
  type Looks,
} from './brief';
import { BRIEF_TITLE } from '../tools/brief';
import { taskTool } from '../tools/agent-tools';
import { debug } from '../util/log';
import type { Session, StartOptions } from './session';
import type { SessionContext } from './session-context';

export interface ShadowRun {
  turn: string;
  result: Promise<ShadowTests | null>;
  placed: string[];
  stop: () => void;
  signal: AbortSignal;
  done: boolean;
  deferred: boolean;
}

export interface SubagentInput {
  description: string;
  prompt: string;
  agent: string;
  purpose?: 'review' | 'brief' | 'brief-review';
  files?: string[];
  model?: string;
  effort?: string;
  background?: boolean;
  cacheGroup?: string;
  prelude?: string;
  noShell?: boolean;
  maxSteps?: number;
}

export interface SessionSubagentHost {
  readonly id: string;
  readonly role: 'main' | 'explore' | 'general';
  meta: SessionMeta;
  readonly config: FavillaConfig;
  readonly deps: { catalog: Catalog; config: FavillaConfig; store: SessionStore };
  readonly model: ModelInfo;
  readonly specs: ToolSpec[];
  readonly bindings: ToolBinding[];
  readonly claims: Claims;
  readonly checkpoints: Checkpoints;
  readonly files: FileTracker;
  readonly dataDir: string;
  readonly shell: { kind: string };
  readonly cacheGroup?: string;
  readonly budget: { outputReserve: number };
  readonly children: Set<Session>;
  readonly childCalls: Map<Session, { callId: string; cardCallId?: string }>;
  readonly background: Map<string, { description: string; child: Session; started: number; wakes: boolean }>;
  readonly backgroundDone: { callId: string; description: string; text: string; stopped: boolean; wakes: boolean; job?: string; tool?: string }[];
  readonly stoppedCalls: Set<string>;
  readonly shadowWork: Set<Promise<void>>;
  turn: string;
  turnAgents: number;
  disposed: boolean;
  shadowRun: ShadowRun | null;
  brief: { request: string; text: string; reviews: number } | null;
  active(): Message[];
  turnStartIndex(): number;
  turnUserText(): string;
  binding(name: string): ToolBinding | undefined;
  toolName(kind: string): string;
  emit(body: AgentEventBody): void;
  setStatus(status: SessionContext['status'], detail?: string): void;
  setGoal(goal: Goal | null): void;
  relay(callId: string): (e: AgentEvent) => void;
  addUsage(child: Session): void;
  recordUsage(u: Usage, estimated: number, model?: ModelInfo): void;
  emitBackground(): void;
  reportBackground(callId: string, description: string, r: SubagentResult): void;
  wake(): Promise<void>;
  providerCall(messages: Message[], signal: AbortSignal, overrides?: Partial<ProviderCall>): ProviderCall;
  decideCatastrophe(risks: Catastrophe[], card: Pick<PermissionRequest, 'tool' | 'title' | 'detail'>): Promise<{ refusal?: string; asked: boolean }>;
  startChild(opts: StartOptions): Promise<Session>;
  lastEnd?: TurnEndReason;
  lastError?: string;
}

export function resolveSubagentModel(host: SessionSubagentHost, asked?: string): ModelInfo {
  const want = asked?.trim();
  if (!want) return host.deps.catalog.resolve(host.config.subagentModel || host.model.ref);
  const usable = host.deps.catalog.usableModels();
  const lower = want.toLowerCase();
  const hit =
    usable.find((m) => m.ref.toLowerCase() === lower) ??
    usable.find((m) => m.id.toLowerCase() === lower) ??
    usable.find((m) => m.name.toLowerCase() === lower);
  if (hit) return hit;
  if (want.includes('/')) {
    try {
      const m = host.deps.catalog.resolve(want);
      if (host.deps.catalog.isConfigured(host.deps.catalog.provider(m.provider))) return m;
    } catch {
      /* the message below */
    }
    const id = lower.slice(lower.lastIndexOf('/') + 1);
    const same = usable.filter((m) => m.id.toLowerCase() === id);
    if (same.length === 1) return same[0];
  }
  throw new Error(`no model "${want}" is available. Sub-agents can run on: ${modelsByProvider(usable.map((m) => m.ref), 12) || host.model.ref}.`);
}

export function subagentPolicyOf(config: FavillaConfig): 'explicit' | 'auto' | 'off' {
  const p = config.subagents;
  return p === 'auto' || p === 'off' ? p : 'explicit';
}

export function callToolSpecsForSession(host: SessionSubagentHost): ToolSpec[] {
  if (host.role !== 'main') return host.specs;
  const policy = subagentPolicyOf(host.config);
  if (policy === 'auto') return host.specs;
  if (policy === 'explicit' && asksForAgents(host.turnUserText())) return host.specs;
  const taskNames = new Set(host.bindings.filter((b) => b.def === taskTool).map((b) => b.spec.name));
  return taskNames.size ? host.specs.filter((s) => !taskNames.has(s.name)) : host.specs;
}

export function turnLooksCount(host: SessionSubagentHost): number {
  const turn = host.active().slice(host.turnStartIndex());
  const latest = turn.map((m) => m.role).lastIndexOf('assistant');
  let n = 0;
  turn.forEach((m, i) => {
    if (m.role !== 'assistant' || i === latest) return;
    for (const p of m.parts) if (p.type === 'tool_call' && !NOT_LOOKING.has(host.binding(p.name)?.def.kind ?? 'other')) n++;
  });
  return n;
}

export async function delegateSubagent(
  host: SessionSubagentHost,
  o: SubagentInput,
  callId: string,
  signal: AbortSignal,
): Promise<SubagentResult> {
  const refuse = (error: string): SubagentResult => ({ text: '', steps: 0, tokens: 0, sessionId: '', error });
  if (host.role === 'main') {
    const policy = subagentPolicyOf(host.config);
    if (policy === 'off') return refuse('Sub-agents are turned off in Settings > Models. Finish this task directly.');
    const asked = asksForAgents(host.turnUserText());
    if (policy === 'explicit' && !asked) {
      return refuse('Sub-agents only run when the user explicitly asks to delegate. Finish this task directly.');
    }
    if (policy === 'auto' && !asked) {
      if (turnLooksCount(host) < LOOK_FIRST) return refuse('Inspect the codebase yourself first before delegating.');
      if (host.turnAgents >= AGENTS_PER_TURN)
        return refuse(`Turn sub-agent limit (${AGENTS_PER_TURN}) reached; finish remaining steps directly.`);
    }
  }
  host.turnAgents++;
  return runSessionSubagent(host, o, callId, signal);
}

export async function runSessionSubagent(
  host: SessionSubagentHost,
  o: SubagentInput,
  callId: string,
  signal: AbortSignal,
  cardCallId?: string,
): Promise<SubagentResult> {
  if (signal.aborted) return { text: '', steps: 0, tokens: 0, sessionId: '', error: 'the user stopped the turn before this sub-agent started', stopped: true };
  const role = o.agent === 'general' ? 'general' : 'explore';
  if (role === 'general' && host.meta.mode === 'plan')
    return { text: '', steps: 0, tokens: 0, sessionId: '', error: 'Plan mode is on, so nothing may change files yet: use an explore sub-agent, or present the plan first.' };
  const background = !!o.background && host.role === 'main';
  if (background && role === 'general' && !o.files?.length)
    return { text: '', steps: 0, tokens: 0, sessionId: '', error: 'a general sub-agent in the background must name the files it may change (files), so you can go on with the others meanwhile' };
  if (background && host.background.size >= 4)
    return { text: '', steps: 0, tokens: 0, sessionId: '', error: 'four sub-agents are already running in the background: wait for a report first' };
  let childModel: ModelInfo;
  try {
    childModel = resolveSubagentModel(host, o.model);
  } catch (e) {
    return { text: '', steps: 0, tokens: 0, sessionId: '', error: (e as Error).message };
  }
  const asked = EFFORT_ORDER.includes(o.effort as Effort) ? (o.effort as Effort) : undefined;
  const effort = fitEffort(
    childModel,
    asked ?? (role === 'explore' && EFFORT_ORDER.indexOf(host.meta.effort) > EFFORT_ORDER.indexOf('medium') ? 'medium' : host.meta.effort),
  );
  const started = Date.now();
  const claim = role === 'general' ? (o.files?.length ? o.files : null) : undefined;
  if (claim !== undefined) {
    const wait = (holder: string) =>
      host.emit({ type: 'tool.progress', callId, chunk: `Waiting for the sub-agent "${holder}" to finish with files this one may change.\n` });
    await host.claims.acquire(callId, o.description, claim, wait, signal);
  }
  const earlierTurns = host.checkpoints.turns().filter((t) => t !== host.turn).length;
  const treeBefore = role === 'general' ? await changedInTree(host.meta.cwd) : null;
  const child = await host.startChild({
    cwd: host.meta.cwd,
    model: childModel.ref,
    effort,
    role,
    purpose: o.purpose,
    parent: host as unknown as Session,
    title: o.description,
    claim,
    cacheGroup: o.cacheGroup ?? `${host.cacheGroup ?? host.id}:${role}`,
    noShell: o.noShell,
    maxSteps: o.maxSteps,
  });
  if (o.prelude) (child as unknown as { push(m: Message): void }).push({ id: newId('m'), role: 'user', origin: 'user', parts: [{ type: 'text', text: o.prelude }], time: Date.now(), turn: newId('t') });
  host.children.add(child);
  host.childCalls.set(child, { callId, cardCallId });
  const off = child.on(host.relay(cardCallId ?? callId));
  child.waitForJobs(Date.now() + 20 * 60_000);
  const onAbort = () => {
    child.waitForJobs(0);
    child.abort();
  };
  signal.addEventListener('abort', onAbort, { once: true });
  const run = async (): Promise<SubagentResult> => {
    try {
      const contextLines: string[] = [];
      if (host.role === 'main' && !o.purpose) {
        if (host.meta.goal?.objective) contextLines.push(`Parent objective: ${host.meta.goal.objective}`);
        const touched = host.checkpoints.files(host.turn).slice(0, 8);
        if (touched.length) contextLines.push(`Already edited in workspace this turn (read current disk state, do not revert): ${touched.join(', ')}`);
      }
      const parentNote = contextLines.length ? `\n\n[Workspace context]\n${contextLines.join('\n')}` : '';
      const files = claim
        ? `\n\nFiles you may change: ${claim.join(', ')}. Your edit tools refuse other files, and your commands must leave them alone too; if the work needs one, say so in your report.`
        : '';
      if (!signal.aborted && !host.stoppedCalls.has(callId)) await child.send(`${o.prompt}${parentNote}${files}`);
      if (!signal.aborted && !host.stoppedCalls.has(callId)) await child.settled();
      const last = [...child.messages].reverse().find((m) => m.role === 'assistant' && m.parts.some((p) => p.type === 'text'));
      const text = last ? last.parts.filter((p) => p.type === 'text').map((p) => (p as TextPart).text).join('') : '';
      const facts = await collectSubagentFacts(host, child, earlierTurns, treeBefore, treeBefore && (await changedInTree(host.meta.cwd)));
      const stopped = host.stoppedCalls.delete(callId) && (child as unknown as { lastEnd?: string }).lastEnd !== 'done';
      const childErr = (child as unknown as { lastError?: string }).lastError;
      return {
        text: stopped
          ? `The user stopped this sub-agent after ${child.steps} step${child.steps === 1 ? '' : 's'}, before it finished.${text ? ` Its last message:\n${text}` : ''}${facts.note}\nDo not start it again unless the user asks; go on with the rest.`
          : `${text || `(The sub-agent stopped after ${child.steps} steps without a report.)`}${facts.note}`,
        steps: child.steps,
        tokens: child.usage.totalInput + child.usage.totalOutput,
        sessionId: child.id,
        changed: facts.changed,
        model: childModel.ref,
        effort,
        durationMs: Date.now() - started,
        ...(stopped ? { stopped: true } : {}),
        ...(!stopped && childErr ? { error: childErr } : {}),
      };
    } catch (e) {
      return {
        text: '',
        steps: child.steps,
        tokens: 0,
        sessionId: child.id,
        error: (e as Error).message,
        model: childModel.ref,
        effort,
        durationMs: Date.now() - started,
        ...(host.stoppedCalls.delete(callId) ? { stopped: true } : {}),
      };
    } finally {
      signal.removeEventListener('abort', onAbort);
      off();
      host.children.delete(child);
      host.childCalls.delete(child);
      host.addUsage(child);
      child.dispose();
      if (claim !== undefined) host.claims.release(callId);
    }
  };
  if (!background) return run();
  host.background.set(callId, { description: o.description, child, started, wakes: true });
  host.emitBackground();
  void run().then((r) => {
    if (r.stopped && !host.disposed) {
      host.meta = { ...host.meta, stopped: [...(host.meta.stopped ?? []), callId].slice(-50) };
      host.deps.store.saveMeta(host.meta);
    }
    host.reportBackground(callId, o.description, r);
  });
  return {
    text: `Background agent "${o.description}" (${childModel.ref}) started. Continue independent work${claim ? ` (leave ${claim.join(', ')})` : ''}; end turn with a status line when waiting on its report.`,
    steps: 0,
    tokens: 0,
    sessionId: child.id,
    model: childModel.ref,
    effort,
    background: true,
  };
}

export async function runSessionInCopy(
  host: SessionSubagentHost,
  o: { description: string; prompt: string; prelude?: string; effort?: string },
  cwd: string,
  callId: string,
  signal: AbortSignal,
): Promise<SubagentResult> {
  if (signal.aborted) return { text: '', steps: 0, tokens: 0, sessionId: '', error: 'the user stopped the turn before this sub-agent started', stopped: true };
  const model = resolveSubagentModel(host);
  const asked = EFFORT_ORDER.includes(o.effort as Effort) ? (o.effort as Effort) : undefined;
  const effort = fitEffort(model, asked ?? host.meta.effort);
  const started = Date.now();
  const child = await host.startChild({
    cwd,
    model: model.ref,
    effort,
    role: 'general',
    parent: host as unknown as Session,
    title: o.description,
    isolated: true,
    cacheGroup: `${host.cacheGroup ?? host.id}:general`,
  });
  host.children.add(child);
  host.childCalls.set(child, { callId });
  const off = child.on(host.relay(callId));
  const onAbort = () => child.abort();
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    if (o.prelude) (child as unknown as { push(m: Message): void }).push({ id: newId('m'), role: 'user', origin: 'user', parts: [{ type: 'text', text: o.prelude }], time: Date.now(), turn: newId('t') });
    if (!signal.aborted && !host.stoppedCalls.has(callId)) await child.send(o.prompt);
    const last = [...child.messages].reverse().find((m) => m.role === 'assistant' && m.parts.some((p) => p.type === 'text'));
    const text = last ? last.parts.filter((p) => p.type === 'text').map((p) => (p as TextPart).text).join('') : '';
    const stopped = host.stoppedCalls.delete(callId) && (child as unknown as { lastEnd?: string }).lastEnd !== 'done';
    const childErr = (child as unknown as { lastError?: string }).lastError;
    return {
      text,
      steps: child.steps,
      tokens: child.usage.totalInput + child.usage.totalOutput,
      sessionId: child.id,
      model: model.ref,
      effort,
      durationMs: Date.now() - started,
      ...(stopped ? { stopped: true } : {}),
      ...(!stopped && childErr ? { error: childErr } : {}),
    };
  } catch (e) {
    return { text: '', steps: child.steps, tokens: 0, sessionId: child.id, error: (e as Error).message, model: model.ref, effort, durationMs: Date.now() - started };
  } finally {
    signal.removeEventListener('abort', onAbort);
    off();
    host.children.delete(child);
    host.childCalls.delete(child);
    host.addUsage(child);
    child.dispose();
  }
}

export async function startSessionShadowTests(host: SessionSubagentHost, text: string, signal: AbortSignal): Promise<void> {
  const want = shadowTestsModel(host.config);
  if (!want || host.role !== 'main' || host.meta.mode !== 'build') return;
  const root = await gitRootAsync(host.meta.cwd);
  const kind = root ? shadowKind(root) : null;
  if (!root || !kind) return;
  let model: ModelInfo;
  try {
    model = host.deps.catalog.resolve(want.model);
  } catch {
    return;
  }
  if (model.family === host.model.family) return;
  const turn = host.turn;
  const stopper = new AbortController();
  let copy: Copy;
  try {
    copy = await makeCopyAsync(root, path.join(host.dataDir, 'shadow', turn));
  } catch (e) {
    debug('shadow', 'the shadow tests were not written', String(e));
    return;
  }
  if (signal.aborted || host.disposed) {
    await removeCopyAsync(root, copy);
    return;
  }
  const result = (async (): Promise<ShadowTests | null> => {
    let child: Session | null = null;
    try {
      child = await host.startChild({
        cwd: copy.dir,
        model: model.ref,
        effort: want.effort ?? 'low',
        role: 'general',
        parent: host as unknown as Session,
        purpose: 'shadow',
        title: 'Shadow tests',
        isolated: true,
        cacheGroup: `${host.cacheGroup ?? host.id}:shadow`,
      });
      const tester = child;
      stopper.signal.addEventListener('abort', () => tester.abort(), { once: true });
      if (!stopper.signal.aborted) await tester.send(shadowPrompt(kind, text));
      if (stopper.signal.aborted) return null;
      return await trustShadow(copy.dir, shadowFiles(copy.dir, (await copyChangesAsync(copy)).files.map((f) => f.path), kind), stopper.signal, kind);
    } finally {
      if (child) {
        host.addUsage(child);
        child.dispose();
      }
      await removeCopyAsync(root, copy);
    }
  })().catch((e) => {
    debug('shadow', 'the shadow tests were not written', String(e));
    return null;
  });
  const run: ShadowRun = { turn, result, placed: [], stop: () => stopper.abort(), signal: stopper.signal, done: false, deferred: false };
  host.shadowRun = run;
  const work = result.then(async () => {
    run.done = true;
    if (run.deferred && host.shadowRun === run) await shadowSessionLate(host, run);
  });
  host.shadowWork.add(work);
  const done = () => {
    host.shadowWork.delete(work);
  };
  void work.then(done, done);
  host.emit({
    type: 'notice',
    level: 'info',
    text: `${model.ref} writes shadow tests of this request from the request alone.`,
    key: '{n} writes shadow tests of this request from the request alone.',
    arg: model.ref,
  });
}

export async function checkSessionShadowTests(host: SessionSubagentHost, signal: AbortSignal): Promise<string | null> {
  const run = host.shadowRun;
  if (!run) return null;
  const set = await run.result;
  if (!set || signal.aborted) return null;
  host.setStatus('running', 'shadow-tests');
  const r = await checkShadow(host.meta.cwd, set, signal);
  run.placed = r.placed;
  if (!r.failing.length && !r.unbuilt) return null;
  return shadowNote(r, (abs) => displayPath(host.meta.cwd, abs));
}

export async function shadowSessionLate(host: SessionSubagentHost, run: ShadowRun): Promise<void> {
  try {
    const set = await run.result;
    if (!set || host.disposed || host.shadowRun !== run) return;
    const r = await checkShadow(host.meta.cwd, set, run.signal);
    if (host.shadowRun !== run) return removeShadow(r.placed);
    if (!r.failing.length && !r.unbuilt) return;
    run.placed = r.placed;
    host.backgroundDone.push({
      callId: `shadow-${run.turn}`,
      description: 'Shadow tests',
      text: shadowNote(r, (abs) => displayPath(host.meta.cwd, abs)),
      stopped: false,
      wakes: true,
    });
    host.emit({
      type: 'notice',
      level: 'info',
      text: 'The shadow tests failed on the change: the work goes on.',
      key: 'The shadow tests failed on the change: the work goes on.',
    });
  } catch (e) {
    debug('shadow', 'the shadow tests did not run', String(e));
  } finally {
    run.deferred = false;
    if (host.shadowRun === run && !run.placed.length) host.shadowRun = null;
    void host.wake();
  }
}

export async function runSessionAttempts(
  host: SessionSubagentHost,
  o: { task: string; count: number; check?: string },
  callId: string,
  signal: AbortSignal,
): Promise<{ content: string; isError?: boolean; display?: ToolDisplay }> {
  if (host.meta.mode === 'plan')
    return { content: 'Plan mode is on, so files cannot be changed yet. Finish the plan and present it for approval first.', isError: true };
  const root = await gitRootAsync(host.meta.cwd);
  if (!root) return { content: 'Parallel attempts need a git repository: each attempt works in a git worktree of it.', isError: true };
  const base = path.join(host.dataDir, 'attempts');
  const copies: Copy[] = [];
  try {
    for (let i = 1; i <= o.count; i++) copies.push(await makeCopyAsync(root, path.join(base, `${callId}-${i}`)));
  } catch (e) {
    for (const c of copies) await removeCopyAsync(root, c);
    return { content: `Could not make the copies: ${(e as Error).message}`, isError: true };
  }
  const brief = (i: number) =>
    `${o.task}\n\nYou are attempt ${i} of ${o.count}: each attempt works alone in its own copy of the repository, and the one that does the task best, judged by the project's checks${o.check ? ` (\`${o.check}\`)` : ''}, is kept. Make the change completely, run the checks or tests yourself until they pass, and finish with a short report of what you changed. Installed dependencies are shared with the original copy: do not install, remove or upgrade packages.`;
  const model = host.deps.catalog.resolve(host.config.subagentModel || host.model.ref);
  const runs = copies.map(async (copy, i) => {
    if (signal.aborted) return { childSession: '', report: '' };
    let child: Session;
    try {
      child = await host.startChild({
        cwd: copy.dir,
        model: model.ref,
        effort: host.meta.effort,
        role: 'general',
        parent: host as unknown as Session,
        purpose: 'attempts',
        title: `Attempt ${i + 1}`,
        isolated: true,
        cacheGroup: `${host.cacheGroup ?? host.id}:general`,
      });
    } catch (e) {
      debug('attempts', `attempt ${i + 1} did not start`, String(e));
      return { childSession: '', report: '' };
    }
    host.children.add(child);
    host.childCalls.set(child, { callId });
    const off = child.on(host.relay(callId));
    const onAbort = () => child.abort();
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      if (!signal.aborted) await child.send(brief(i + 1));
    } catch (e) {
      debug('attempts', `attempt ${i + 1} failed`, String(e));
    } finally {
      signal.removeEventListener('abort', onAbort);
      off();
      host.children.delete(child);
      host.childCalls.delete(child);
      host.addUsage(child);
      child.dispose();
    }
    const last = [...child.messages].reverse().find((m) => m.role === 'assistant' && m.parts.some((p) => p.type === 'text'));
    return {
      childSession: child.id,
      report: last ? last.parts.filter((p) => p.type === 'text').map((p) => (p as TextPart).text).join('') : '',
    };
  });
  const done = await Promise.all(runs);
  const scored: {
    n: number;
    copy: Copy;
    score: Score;
    patch: string;
    files: { path: string; added: number; removed: number }[];
    report: string;
    childSession: string;
  }[] = [];
  try {
    for (const [i, copy] of copies.entries()) {
      if (signal.aborted) break;
      const { patch, files } = await copyChangesAsync(copy);
      await fs.promises.writeFile(path.join(base, `${callId}-${i + 1}.patch`), patch);
      if (patch.trim() && o.check) {
        const { risks } = checkCatastrophe(o.check, { cwd: copy.dir, workspace: copy.dir, shell: guardShell(host.shell.kind as never) });
        if (risks.length) {
          const { refusal } = await host.decideCatastrophe(risks, { tool: 'attempts', title: o.check, detail: o.check });
          if (refusal) return { content: refusal, isError: true };
        }
      }
      const score = patch.trim() ? await scoreCopy(copy.dir, host.shell as never, o.check, signal, path.join(base, 'logs')) : { passed: 0, failed: 0, results: [] };
      scored.push({ n: i + 1, copy, score, patch, files, report: done[i].report, childSession: done[i].childSession });
    }
  } finally {
    for (const c of copies) await removeCopyAsync(root, c);
  }
  if (signal.aborted) return { content: 'Stopped before the attempts were compared.', isError: true };
  const size = (s: (typeof scored)[number]) => s.files.reduce((n, f) => n + f.added + f.removed, 0);
  const ranked = scored
    .filter((s) => s.patch.trim())
    .sort((a, b) => b.score.passed - a.score.passed || a.score.failed - b.score.failed || size(a) - size(b));
  let chosen = ranked[0];
  let reason = chosen
    ? ranked.length > 1 && (ranked[1].score.passed < chosen.score.passed || ranked[1].score.failed > chosen.score.failed)
      ? 'it passed the most checks'
      : 'the only attempt with a change'
    : '';
  const tied = chosen ? ranked.filter((s) => s.score.passed === chosen!.score.passed && s.score.failed === chosen!.score.failed) : [];
  if (tied.length > 1) {
    const verdict = await judgeSessionAttempts(host, o.task, tied, signal).catch(() => null);
    chosen = tied.find((t) => t.n === verdict?.n) ?? tied[0];
    reason = verdict?.why ?? 'its checks passed with the smallest change';
  }
  const lines = scored.map(
    (s) =>
      `#${s.n}: ${s.patch.trim() ? `${s.score.passed} of ${s.score.passed + s.score.failed} checks passed${s.score.failed ? ` (failing: ${s.score.results.filter((r) => !r.ok).map((r) => r.name).join(', ')})` : ''}, ${s.files.length} file${s.files.length === 1 ? '' : 's'} +${s.files.reduce((n, f) => n + f.added, 0)} -${s.files.reduce((n, f) => n + f.removed, 0)}` : 'no change'}${s === chosen ? '  ← kept' : ''}`,
  );
  const display: ToolDisplay = {
    kind: 'attempts',
    attempts: scored.map((s) => ({
      n: s.n,
      passed: s.score.passed,
      failed: s.score.failed,
      added: s.files.reduce((n, f) => n + f.added, 0),
      removed: s.files.reduce((n, f) => n + f.removed, 0),
      files: s.files.length,
      chosen: s === chosen,
      childSession: s.childSession,
      note: s.patch.trim() ? undefined : 'no change',
    })),
    reason: chosen ? reason : undefined,
  };
  if (!chosen) return { content: `None of the ${o.count} attempts changed anything.\n${lines.join('\n')}`, isError: true, display };
  for (const f of patchFiles(root, chosen.patch)) host.checkpoints.capture(host.turn, f);
  try {
    await applyPatchAsync(root, chosen.patch);
  } catch (e) {
    return {
      content: `Attempt #${chosen.n} was the best, but its change did not apply to the working tree: ${(e as Error).message}\nIts patch: ${path.join(base, `${callId}-${chosen.n}.patch`)}\n${lines.join('\n')}`,
      isError: true,
      display,
    };
  }
  for (const f of patchFiles(root, chosen.patch)) host.files.forget(f);
  const ok = chosen.score.failed === 0 && chosen.score.passed > 0;
  return {
    content: [
      `${o.count} attempts ran; #${chosen.n} was kept (${reason}) and its change is now in the working tree${ok ? '' : ', though not all of its checks passed'}:`,
      ...lines,
      `Files changed: ${chosen.files.map((f) => `${f.path} (+${f.added} -${f.removed})`).join(', ')}.`,
      chosen.report ? `Its report:\n${oneLine(chosen.report, 1500)}` : '',
      `Every attempt's patch is saved in ${base}. Read the changed files before building on them.`,
    ]
      .filter(Boolean)
      .join('\n'),
    display,
  };
}

export async function judgeSessionAttempts(
  host: SessionSubagentHost,
  task: string,
  tied: { n: number; patch: string; report: string }[],
  signal: AbortSignal,
): Promise<{ n: number; why: string } | null> {
  const provider = host.deps.catalog.provider(host.model.provider);
  const msg: Message = {
    id: newId('m'),
    role: 'user',
    parts: [
      {
        type: 'text',
        text: `The task:\n<task>\n${task.slice(0, 6000)}\n</task>\n\n${tied.map((t) => `<attempt n="${t.n}">\n<report>${t.report.slice(0, 1500)}</report>\n<patch>\n${t.patch.slice(0, 14000)}\n</patch>\n</attempt>`).join('\n\n')}\n\nThese attempts passed the same checks. Which one does the task best: complete, correct on edge cases, fitting the code around it, no needless changes? Answer with two lines: WINNER: <n>, and WHY: <one sentence>.`,
      },
    ],
    time: Date.now(),
  };
  const res = await adapterFor(provider.api).stream(
    {
      model: host.model,
      provider,
      system: 'You judge code changes made for the same task and pick the best one. Be concrete.',
      tools: [],
      messages: [msg],
      effort: fitEffort(host.model, 'medium'),
      maxOutputTokens: 2000,
      sessionId: `${host.id}-judge`,
      turnId: newId('x'),
      turnStart: 0,
      signal: AbortSignal.any([signal, AbortSignal.timeout(180_000)]),
    },
    () => {},
  );
  host.recordUsage(res.usage, 0);
  const text = res.parts.filter((p) => p.type === 'text').map((p) => (p as TextPart).text).join('');
  const n = Number(/WINNER:\s*#?(\d+)/i.exec(text)?.[1]);
  return Number.isFinite(n) ? { n, why: oneLine(/WHY:\s*(.+)/i.exec(text)?.[1] ?? 'the judge preferred it', 240) } : null;
}

export async function collectSubagentFacts(
  host: SessionSubagentHost,
  child: Session,
  earlierTurns: number,
  treeBefore: Map<string, number> | null,
  treeAfter: Map<string, number> | null,
): Promise<{ note: string; changed: Pick<DiffFile, 'path' | 'added' | 'removed' | 'binary'>[] }> {
  const written = new Set(child.files.written().map((p) => path.resolve(p).toLowerCase()));
  const reported: string[] = [];
  const changed: Pick<DiffFile, 'path' | 'added' | 'removed' | 'binary'>[] = [];
  for (const c of await host.checkpoints.changesAfter(earlierTurns)) {
    if (!written.has(path.resolve(c.path).toLowerCase())) continue;
    const d = makeDiff(displayPath(host.meta.cwd, c.path), c.before, c.after, c.before === null ? 'add' : c.after === null ? 'delete' : 'update');
    let counts = d;
    if (d.binary) {
      const { before, after } = await c.text();
      counts = makeTextDiff(d.path, before, after, d.op);
    }
    reported.push(`${d.path} (+${counts.added} -${counts.removed})`);
    changed.push({ path: d.path, added: d.added, removed: d.removed, ...(d.binary && { binary: d.binary }) });
  }
  const commands: string[] = [];
  for (const m of child.messages) {
    for (const p of m.parts) {
      if (p.type !== 'tool_result' || !p.display) continue;
      if (p.display.kind === 'terminal')
        commands.push(`\`${oneLine(p.display.command, 120)}\` exit ${p.display.exitCode ?? (p.display.timedOut ? 'timed out' : 'none')}`);
      if (p.display.kind === 'checks')
        for (const r of p.display.results) commands.push(`\`${oneLine(r.command, 120)}\` ${r.ok ? 'passed' : 'failed'}`);
    }
  }
  const known = new Set(changed.map((c) => toForward(c.path)));
  const others =
    treeBefore && treeAfter ? [...treeAfter].filter(([f, at]) => treeBefore.get(f) !== at && !known.has(f)).map(([f]) => f) : [];
  const lines: string[] = [];
  if (changed.length) lines.push(`Files it changed: ${reported.join(', ')}.`);
  if (others.length)
    lines.push(`Also changed while it ran, by its commands or other work: ${others.slice(0, 12).join(', ')}${others.length > 12 ? ` (and ${others.length - 12} more)` : ''}.`);
  if (!changed.length && !others.length && (child as unknown as SessionSubagentHost).role === 'general')
    lines.push(treeBefore && treeAfter ? 'It changed no files.' : 'Its edit tools changed no files; what its commands wrote is not recorded, since this is not a git repository.');
  if (commands.length)
    lines.push(`Commands it ran: ${commands.slice(-8).join('; ')}${commands.length > 8 ? ` (and ${commands.length - 8} earlier)` : ''}.`);
  return { note: lines.length ? `\n\n[Recorded by Favilla] ${lines.join(' ')}` : '', changed };
}

export async function makeSessionBrief(host: SessionSubagentHost, request: string, callId: string, signal: AbortSignal): Promise<ToolOutput> {
  let files: string[];
  try {
    files = fs.readdirSync(host.meta.cwd).filter((f) => !/^(?:\.git|node_modules)$/.test(f));
  } catch {
    files = [];
  }
  const listed = visualAsk(request) ? await briefSessionLooks(host, request, signal) : null;
  signal.throwIfAborted();
  const drawn = listed ? drawLook(`${host.id}:${request}`, listed.looks) : null;
  const look = listed && drawn ? lookNote(listed.fixed, drawn) : null;
  const prompt = briefPrompt(request, { cwd: host.meta.cwd, files, look, confine: host.config.confine });
  const r = await runSessionSubagent(host, { description: BRIEF_TITLE, prompt, agent: 'explore', purpose: 'brief' }, `brief-${callId}`, signal, callId).catch(
    (e): SubagentResult => ({ text: '', steps: 0, tokens: 0, sessionId: '', error: (e as Error).message }),
  );
  signal.throwIfAborted();
  const goalToolName = host.toolName('goal');
  const display: ToolDisplay | undefined = r.sessionId
    ? { kind: 'task', description: BRIEF_TITLE, agent: 'brief', steps: r.steps, tokens: r.tokens, childSession: r.sessionId }
    : undefined;
  if (r.error) return { content: `The brief failed: ${r.error}. Go on from the request itself and write your own criteria with ${goalToolName}.`, isError: true, display };
  const brief = parseBrief(r.text);
  if (!brief)
    return {
      content: `The agent's reply did not have a brief's form, so no criteria were set. What it wrote:\n${r.text}\n\nUse what holds, and write your own criteria with ${goalToolName}.`,
      display,
    };
  host.brief = { request, text: brief.text, reviews: 0 };
  host.setGoal({ objective: brief.objective, criteria: brief.criteria.map((c) => ({ ...c, done: false })), by: 'brief', updated: Date.now() });
  const skills = brief.skills.length ? skillTexts(host.meta.cwd, brief.skills, host.config.confine) : '';
  return { content: fill(promptAsset('brief-made'), { goal: goalToolName, brief: skills ? `${brief.text}\n\n${skills}` : brief.text }), display };
}

export async function briefSessionLooks(host: SessionSubagentHost, text: string, signal: AbortSignal): Promise<Looks | null> {
  const ask: Message = { id: newId('m'), role: 'user', parts: [{ type: 'text', text: looksPrompt(text) }], time: Date.now() };
  const call = host.providerCall([ask], signal, {
    system: 'You choose how things people look at should look.',
    tools: [],
    hostedSearch: false,
    toolChoice: 'none',
    maxOutputTokens: Math.min(host.budget.outputReserve, 16_000),
  });
  const deep = EFFORT_ORDER.indexOf(call.effort) >= EFFORT_ORDER.indexOf('high');
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    const local = new AbortController();
    const linked = AbortSignal.any([signal, local.signal]);
    const silence = watchStreamSilence(deep, () => local.abort());
    let delay: number;
    try {
      silence.arm();
      const res = await adapterFor(call.provider.api).stream({ ...call, signal: linked }, (e) => silence.touch(isStreamWord(e)));
      linked.throwIfAborted();
      host.recordUsage(res.usage, 0);
      const listed = parseLooks(res.parts.filter((p) => p.type === 'text').map((p) => (p as TextPart).text).join(''));
      return listed.looks.length ? listed : null;
    } catch (e) {
      if (signal.aborted) throw e;
      if (local.signal.aborted) {
        rotateDispatcher(call.provider.proxy);
        return null;
      }
      const err = e as ProviderError;
      if (!(err instanceof ProviderError) || !err.retryable || attempt >= 1) return null;
      if (err.kind === 'network' || err.kind === 'stream_stalled' || err.kind === 'server') rotateDispatcher(call.provider.proxy);
      delay = Math.min(err.retryAfterMs ?? 2000, 30_000);
    } finally {
      silence.close();
    }
    await sleep(delay, signal);
  }
}

export function buildSessionExtractor(host: SessionSubagentHost): ToolContext['extract'] {
  const provider = host.deps.catalog.provider(host.model.provider);
  const ref = host.config.smallModel;
  if (!ref && provider.serial) return undefined;
  return async (instruction, content) => {
    const msg: Message = {
      id: newId('m'),
      role: 'user',
      parts: [
        {
          type: 'text',
          text: `Page content:\n\n${content}\n\n---\n${instruction}\nAnswer from the page only; quote exact values, code and names. If the page does not contain it, say so.`,
        },
      ],
      time: Date.now(),
    };
    const extract = async (model: ModelInfo, sidecar: boolean) => {
      const p = host.deps.catalog.provider(model.provider);
      const res = await adapterFor(p.api).stream(
        {
          model,
          provider: p,
          system: 'You extract information from web pages for an agent. Be concise and exact.',
          tools: [],
          messages: [msg],
          effort: fitEffort(model, sidecar ? 'off' : 'low'),
          maxOutputTokens: sidecar ? Math.min(4000, model.maxOutput) : 4000,
          sessionId: `${host.id}-extract`,
          turnId: newId('x'),
          turnStart: 0,
          signal: AbortSignal.timeout(sidecar ? 30_000 : 120_000),
        },
        () => {},
      );
      host.recordUsage(res.usage, 0, model);
      return res.parts.filter((x) => x.type === 'text').map((x) => (x as TextPart).text).join('').trim();
    };
    const sidecar = !ref ? host.deps.catalog.localSidecarModel(host.model.provider) : undefined;
    if (sidecar) {
      try {
        const text = await extract(sidecar, true);
        if (text) return text;
      } catch {
        /* The discovered server may have gone offline. */
      }
    }
    return extract(ref ? host.deps.catalog.resolve(ref) : host.model, false);
  };
}
