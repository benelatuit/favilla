import { fmtDuration, fmtTokens } from '../../../lib/format';
import { count } from '../../../lib/i18n';
import { shortModel } from '../icons';
import { childOf, ChildLinks, TaskResultView } from '../TaskTool';
import type { Presenters, StepContext } from './types';

const stepsOf = (c: StepContext) => c.kids?.reduce((n, k) => n + k.steps.length, 0) ?? 0;
const line = (parts: (string | undefined | false)[]) => <span className="step-meta num">{parts.filter(Boolean).join(' · ')}</span>;

/** A sub-agent at work: the model and effort it was given, the steps it has taken, how long it has been at it. */
export function runningAgentMeta(c: StepContext, started: number) {
  const asked = (c.input ?? {}) as { model?: unknown; effort?: unknown };
  const model = c.kids?.[0]?.model ?? (typeof asked.model === 'string' ? asked.model : '');
  const effort = c.kids?.[0]?.effort ?? (typeof asked.effort === 'string' ? asked.effort : '');
  const steps = stepsOf(c);
  return line([model && shortModel(model), effort, steps > 0 && count(c.t, steps, '{n} step', '{n} steps'), fmtDuration(Date.now() - started)]);
}

/** Sub-agents: what each was given and how it went, its report, the way into its own conversation. */
export const agentPresenters: Presenters = {
  task: {
    meta(d, c) {
      const steps = stepsOf(c);
      if (d.background) {
        const going = !!c.kids?.some((k) => k.activity !== 'done');
        const state = going ? 'in the background' : c.stoppedBefore || c.kids?.some((k) => k.stopped) ? 'background, stopped' : 'background, done';
        return line([c.t(state), d.model && shortModel(d.model), d.effort, steps > 0 && count(c.t, steps, '{n} step', '{n} steps')]);
      }
      return line([
        d.stopped && c.t('stopped by you'),
        d.model && shortModel(d.model),
        d.effort,
        count(c.t, d.steps, '{n} step', '{n} steps'),
        fmtTokens(d.tokens),
        !!d.durationMs && fmtDuration(d.durationMs),
      ]);
    },
    body: (d, c) => <TaskResultView content={c.content} d={d} kids={c.kids} title={c.what} more={c.more} />,
    trailer: (d, c) =>
      d.childSession ? (
        <div className="child-progress is-folded">
          <ChildLinks c={childOf(c.kids, d.childSession)} title={c.what} />
        </div>
      ) : null,
  },
};
