import { count, fill } from '../../../lib/i18n';
import { AttemptsView, ChecksResultView } from '../ChecksTool';
import { GoalList, PlanView, QuestionView, TodoList } from '../GoalTodoTool';
import { MailView } from '../MailTool';
import type { Presenters } from './types';

/** How far a list has got: the items done of all of them. */
const done = (n: number, of: number) => (
  <span className="step-meta num">
    {n}/{of}
  </span>
);

/** The agent's own bookkeeping and what it asks or sends: plans, the goal, checks, attempts, questions, mail. */
export const workPresenters: Presenters = {
  todo: {
    meta: (d) => done(d.todos.filter((x) => x.status === 'completed').length, d.todos.length),
    body: (d) => <TodoList todos={d.todos} />,
  },
  goal: {
    meta: (d) => (d.goal.criteria.length ? done(d.goal.criteria.filter((c) => c.done).length, d.goal.criteria.length) : undefined),
    body: (d) => <GoalList goal={d.goal} />,
  },
  checks: {
    ownsFailure: true,
    failureLine: false,
    meta(d, { t }) {
      if (!d.results.length) return undefined;
      const bad = d.results.filter((r) => !r.ok).length;
      return <span className={`step-meta num ${bad ? 'is-fault' : 'add'}`}>{bad ? fill(t('{n} failed'), bad) : fill(t('{n} passed'), d.results.length)}</span>;
    },
    body: (d, c) => <ChecksResultView d={d} cwd={c.cwd} />,
  },
  attempts: {
    meta(d, { t }) {
      const kept = d.attempts.find((a) => a.chosen);
      return <span className={`step-meta num ${kept && !kept.failed ? 'add' : ''}`}>{kept ? fill(t('#{n} kept'), kept.n) : t('none kept')}</span>;
    },
    body: (d) => <AttemptsView d={d} />,
  },
  question: { body: (d) => <QuestionView d={d} /> },
  plan: { body: (d) => <PlanView d={d} /> },
  mail: {
    meta(d, { t }) {
      const note =
        d.action === 'search'
          ? fill(t('{n} found'), d.total ?? d.items?.length ?? 0)
          : d.action === 'read' && d.message?.files.length
            ? count(t, d.message.files.length, '{n} attachment', '{n} attachments')
            : d.action === 'send'
              ? t(d.declined ? 'not sent' : 'sent')
              : d.action === 'draft'
                ? t('in Drafts')
                : '';
      return note ? <span className={`step-meta num ${d.action === 'send' && !d.declined ? 'add' : ''}`}>{note}</span> : null;
    },
    body: (d, c) => <MailView d={d} cwd={c.cwd} />,
  },
};
