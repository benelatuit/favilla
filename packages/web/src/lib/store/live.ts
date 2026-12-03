/** What is under way in a session, open or not: its drafts, running tools, sub-agents and turn, as events change it. */

import type { ShellJobRun } from '@favilla/core/types';
import type { ServerEvent } from '../api';
import { errorText } from '../format';
import { stepFailed, toolTitle } from '../steps';
import type { ChildView, DraftPart, RunningTool, SessionView } from '../types';
import { mergeDraftParts, applyStreamPiece, removeDraft, replaceTails } from './drafts';
import type { Live, State, ViewRequest } from './types';

export const EMPTY_LIVE = (): Live => ({ drafts: new Map(), draftTails: new Map(), running: new Map(), children: new Map(), background: [], shellJobs: [], turnStarted: null, failed: null });

/** The events that change what is under way; they are kept for every session, open or not. */
export const LIVE_EVENTS = new Set(['stream.start', 'stream.text', 'stream.reasoning', 'stream.tool', 'stream.discard', 'message.added', 'tool.start', 'tool.progress', 'tool.end', 'subagent', 'background', 'shell.jobs', 'turn.start', 'turn.end']);

export const liveOf = (s: State): Live => ({ drafts: s.drafts, draftTails: s.draftTails, running: s.running, children: s.children, background: s.background, shellJobs: s.shellJobs, turnStarted: s.turnStarted, failed: s.failed });

/** The message a turn is getting ready: from its events, or from what the server said when the session was opened. */
export const preparingOf = (v?: SessionView | null): SessionView['preparing'] => (v?.preparing !== undefined ? v.preparing : (v?.live?.preparing ?? null));

/** What is under way in a session, open or not. */
export const liveIn = (s: State, id: string): Live => (id === s.activeId ? liveOf(s) : (s.lives.get(id) ?? EMPTY_LIVE()));

const shapes = new WeakMap<readonly ShellJobRun[], string>();

/**
 * What of a list of shell jobs is drawn at once: which jobs there are, how each stands, a stop the server marks on a
 * running one and, once it has stopped running, its last line. The server sends a whole list twice a second for each
 * job that prints, and one that differs only in running jobs' latest lines comes in without telling subscribers, since
 * telling them runs every selector in the app. The line above the composer draws those lines on its clock's tick, once
 * a second while a job runs.
 */
export function jobsShape(jobs: readonly ShellJobRun[]): string {
  let got = shapes.get(jobs);
  if (got === undefined) {
    got = jobs.map((j) => `${j.ownerSessionId}/${j.jobId}/${j.started ?? ''}/${j.state}/${j.killed ? 'killed' : ''}/${j.ended ?? ''}/${j.exitCode ?? ''}/${j.state === 'running' ? '' : j.lastLine}`).join('\n');
    shapes.set(jobs, got);
  }
  return got;
}


/** Keep the progress we saw for calls the server still has, and respect starts and ends since asking for the view. */
export function withServerLive(view: SessionView, s: Live, request?: ViewRequest): Partial<Live> {
  const live = view.live;
  if (!live && view.status !== 'idle') return { turnStarted: s.turnStarted ?? Date.now() };
  const running = request?.turnEnded ? s.running : new Map<string, RunningTool>();
  if (!request?.turnEnded) {
    for (const r of live?.running ?? []) running.set(r.callId, s.running.get(r.callId) ?? { ...r, output: '', sub: [] });
    for (const id of request?.tools.keys() ?? []) {
      const current = s.running.get(id);
      if (current) running.set(id, current);
      else running.delete(id);
    }
  }
  const children = new Map(s.children);
  for (const c of live?.children ?? []) {
    const list = children.get(c.callId) ?? [];
    // Coming back mid-run, the server says what it has done so far and what it runs on; events add the rest.
    const done = (c.steps ?? []).map((x) => ({ ...x, title: toolTitle(x.name, x.input) }));
    const known = list.find((x) => x.sessionId === c.sessionId);
    if (!known) children.set(c.callId, [...list, { sessionId: c.sessionId, steps: done, activity: 'tool', since: Date.now(), thought: '', tokens: 0, model: c.model, effort: c.effort }]);
    else
      children.set(
        c.callId,
        list.map((x) => (x === known ? { ...x, steps: done.length > x.steps.length ? done : x.steps, model: x.model ?? c.model, effort: x.effort ?? c.effort } : x)),
      );
  }
  return {
    running, children,
    background: request?.backgroundChanged ? s.background : (live?.background ?? []),
    shellJobs: request?.shellJobsChanged ? s.shellJobs : (live?.shellJobs ?? []),
    turnStarted: request?.turnChanged ? s.turnStarted : (live?.turnStarted ?? null),
  };
}

/** How one event changes what is under way in its session. */
export function applyLive(l: Live, e: ServerEvent): Live {
  switch (e.type) {
    case 'stream.start': {
      // The HTTP view can arrive before the event announcing the very same draft.
      if (l.drafts.has(e.messageId)) return l;
      const drafts = new Map(l.drafts);
      const fresh = { id: e.messageId, parts: new Map<number, DraftPart>() };
      const tails = l.draftTails.get(e.messageId);
      if (!tails) {
        drafts.set(e.messageId, fresh);
        return { ...l, drafts };
      }
      const { draft, held } = mergeDraftParts(fresh, [], tails);
      drafts.set(e.messageId, draft);
      return { ...l, drafts, draftTails: replaceTails(l.draftTails, e.messageId, held) };
    }
    case 'stream.text':
    case 'stream.reasoning':
    case 'stream.tool':
      return applyStreamPiece(l, e);
    case 'stream.discard':
      return removeDraft(l, e.messageId);
    case 'message.added':
      if (e.message.role !== 'assistant' || (!l.drafts.has(e.message.id) && !l.draftTails.has(e.message.id))) return l;
      return removeDraft(l, e.message.id);
    case 'tool.start': {
      const running = new Map(l.running);
      running.set(e.callId, { callId: e.callId, name: e.name, title: e.title, input: e.input, started: Date.now(), output: '', sub: [] });
      return { ...l, running };
    }
    case 'tool.progress': {
      const r = l.running.get(e.callId);
      if (!r) return l;
      const running = new Map(l.running);
      running.set(e.callId, { ...r, output: (r.output + e.chunk).slice(-60_000), display: e.display ?? r.display });
      return { ...l, running };
    }
    case 'tool.end': {
      if (!l.running.has(e.callId)) return l;
      const running = new Map(l.running);
      running.delete(e.callId);
      return { ...l, running };
    }
    case 'turn.start':
      return { ...l, turnStarted: Date.now(), failed: null };
    case 'turn.end':
      return { ...l, running: new Map(), drafts: new Map(), draftTails: new Map(), turnStarted: null, failed: e.reason === 'error' && e.error ? { text: errorText(e.error), kind: e.errorKind } : e.reason === 'aborted' ? { text: '', kind: 'aborted' } : null };
    case 'background':
      return { ...l, background: e.running };
    case 'shell.jobs':
      return { ...l, shellJobs: e.jobs };
    case 'subagent': {
      const ev = e.event;
      const now = Date.now();
      const list = [...(l.children.get(e.callId) ?? [])];
      let i = list.findIndex((c) => c.sessionId === ev.sessionId);
      if (i < 0) {
        list.push({ sessionId: ev.sessionId, steps: [], activity: 'starting', since: now, thought: '', tokens: 0 });
        i = list.length - 1;
      }
      const c = { ...list[i] };
      const become = (a: ChildView['activity']) => {
        if (c.activity !== a) {
          c.activity = a;
          c.since = now;
        }
      };
      switch (ev.type) {
        case 'stream.start':
          become('thinking');
          c.thought = '';
          // Its requests name the model alone; keep the provider when it is already known.
          if (!c.model?.endsWith(`/${ev.model}`)) c.model = ev.model;
          break;
        case 'stream.reasoning':
          become('thinking');
          c.thought = (c.thought + ev.delta).slice(-600);
          break;
        case 'stream.text':
          become('writing');
          break;
        case 'tool.start':
          c.steps = [...c.steps, { id: ev.callId, name: ev.name, title: ev.title, input: ev.input, started: now }].slice(-200);
          c.activity = 'tool';
          c.since = now;
          break;
        case 'tool.end': {
          const failed = stepFailed(ev.result);
          c.steps = c.steps.map((x) => (x.id === ev.callId ? { ...x, ended: now, failed } : x));
          if (!c.steps.some((x) => !x.ended)) become('thinking');
          break;
        }
        case 'usage':
          c.tokens = ev.usage.totalInput + ev.usage.totalOutput;
          break;
        case 'status':
          if (ev.status === 'waiting') become('waiting');
          else if (ev.status === 'idle') become('done');
          break;
        case 'turn.end':
          // Stopped by the user, from here or with the whole session.
          if (ev.reason === 'aborted') c.stopped = true;
          break;
        case 'subagent':
          // Its own sub-agents report through it: it is busy with a step meanwhile.
          become('tool');
          break;
        default:
          break;
      }
      list[i] = c;
      const children = new Map(l.children);
      children.set(e.callId, list);
      const r = l.running.get(e.callId);
      if (!r || ev.type !== 'tool.start') return { ...l, children };
      const running = new Map(l.running);
      running.set(e.callId, { ...r, sub: [...r.sub, ev.title].slice(-8) });
      return { ...l, children, running };
    }
    default:
      return l;
  }
}

export function indexResults(view: SessionView): Map<string, import('../types').ToolResultPart> {
  const m = new Map();
  for (const msg of view.messages) for (const p of msg.parts) if (p.type === 'tool_result') m.set(p.callId, p);
  return m;
}
