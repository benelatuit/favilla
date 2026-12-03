import type { AgentEvent } from '@favilla/core';
import { toolLabel } from './format';
import { t } from './i18n';
import { type ChildView } from './views';

export function childProgress(prev: Map<string, ChildView>, call: { name: string; title: string; input: Record<string, unknown> } | undefined, e: Extract<AgentEvent, { type: 'subagent' }>) {
  const ev = e.event;
  const n = new Map(prev);
  const now = Date.now();
  const cur = n.get(ev.sessionId);
  const input = call?.input ?? {};
  const c: ChildView = cur
    ? { ...cur }
    : {
        callId: e.callId,
        sessionId: ev.sessionId,
        description: call?.name === 'brief' ? toolLabel(call.name) : String(input.description ?? call?.title ?? t('sub-agent')),
        activity: 'starting',
        started: now,
        steps: [],
        tokens: 0,
        background: input.background === true,
        model: typeof input.model === 'string' ? input.model : undefined,
        effort: typeof input.effort === 'string' ? input.effort : undefined,
      };
  switch (ev.type) {
    case 'stream.start':
      c.activity = 'thinking';
      c.model ??= ev.model;
      break;
    case 'stream.reasoning':
      c.activity = 'thinking';
      break;
    case 'stream.text':
      c.activity = 'writing';
      break;
    case 'tool.start':
      c.steps = [...c.steps, { id: ev.callId, name: ev.name, title: ev.title, started: now }].slice(-200);
      c.activity = 'tool';
      break;
    case 'tool.end': {
      const failed = !!ev.result.isError || (ev.result.display?.kind === 'terminal' && !!ev.result.display.exitCode);
      c.steps = c.steps.map((x) => (x.id === ev.callId ? { ...x, ended: now, failed } : x));
      if (!c.steps.some((x) => !x.ended)) c.activity = 'thinking';
      break;
    }
    case 'usage':
      c.tokens = ev.usage.totalInput + ev.usage.totalOutput;
      break;
    case 'meta':
      c.model = `${ev.meta.provider}/${ev.meta.model}`;
      c.effort = ev.meta.effort;
      break;
    case 'status':
      if (ev.status === 'waiting') c.activity = 'waiting';
      else if (ev.status === 'idle') c.activity = 'done';
      break;
    case 'subagent':
      c.activity = 'tool';
      break;
    default:
      return prev;
  }
  n.set(ev.sessionId, c);
  return n;
}
