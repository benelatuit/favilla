import { memo, useMemo } from 'react';
import { useT } from '../lib/i18n';
import { useStore } from '../lib/store';
import type { SessionView } from '../lib/types';
import { FindBar } from './FindBar';
import { GoalCard } from './GoalCard';
import { PermissionPrompt, PlanPrompt, QuestionPrompt } from './Prompts';
import { Timeline } from './Timeline';

const EMPTY_MESSAGES: SessionView['messages'] = [];

const ConversationTimeline = memo(function ConversationTimeline() {
  const messages = useStore((s) => s.session?.messages ?? EMPTY_MESSAGES);
  const results = useStore((s) => s.results);
  const drafts = useStore((s) => s.drafts);
  const running = useStore((s) => s.running);
  const pending = useStore((s) => s.session?.pending);
  const footer = useMemo(
    () => (
      <>
        {pending?.permissions.map((p) => <PermissionPrompt key={p.id} req={p} />)}
        {pending?.questions.map((q) => <QuestionPrompt key={q.id} req={q} />)}
        {pending?.plans.map((p) => <PlanPrompt key={p.id} id={p.id} plan={p.plan} />)}
        <SessionLoading tail />
      </>
    ),
    [pending],
  );
  return <Timeline messages={messages} results={results} drafts={drafts} running={running} footer={footer} />;
});

/**
 * A session opened before its view is here: a few quiet rules where its conversation will stand, for the moment the
 * server takes, instead of the last session's conversation or an empty page. One drawn with the start it shares with a
 * branch (`tail`) has them after that start, where the rest of it will come.
 */
function SessionLoading({ tail = false }: { tail?: boolean }) {
  const t = useT();
  const loading = useStore((s) => !!s.session?.sessionLoading && (s.session.messages.length > 0) === tail);
  if (!loading) return null;
  return (
    <div className="session-loading" role="status" aria-label={t('Loading…')}>
      <span className="session-loading-line is-short" />
      <span className="session-loading-line" />
      <span className="session-loading-line is-mid" />
    </div>
  );
}

/** Active conversation stage, split from the welcome/remote-gate shell so first paint stays lean. */
export const SessionStage = memo(function SessionStage() {
  return (
    <>
      <FindBar />
      <div className="scroll">
        <GoalCard />
        <SessionLoading />
        <ConversationTimeline />
      </div>
    </>
  );
});
