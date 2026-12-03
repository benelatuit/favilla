import { memo, useEffect, useState } from 'react';
import { useEverySecond } from '../../lib/clock';
import { useFind } from '../../lib/find';
import { foldKey, useFoldOpen } from '../../lib/fold-state';
import { useT } from '../../lib/i18n';
import { useJobStatus } from '../../lib/jobs';
import { stepOutcome } from '../../lib/steps';
import { useStore } from '../../lib/store';
import type { ToolResultPart } from '../../lib/types';
import { checkpointHead, pointRef, sessionMessages } from './CheckpointTool';
import { PixelToolIcon, toolKind } from './icons';
import { pictures, StepThumbs } from './MediaViewer';
import { resolveToolView, stepWords, type RunningState, type StepContext } from './presenters';
import { useSessionScope } from './SessionScope';
import { LiveIcon } from './ToolMotion';
import { ResultPlate, RunningPlate, ToolPlate } from './ToolPlate';
import { ToolRow } from './ToolRow';

export type { RunningState };

export interface ToolEntryProps {
  callId?: string;
  draftKey?: string;
  opaque?: boolean;
  name: string;
  title: string;
  /** The call's arguments: a command's description, a sub-agent's model. */
  input?: Record<string, unknown>;
  result?: ToolResultPart;
  running?: RunningState;
  /** Still being written by the model: the arguments streamed so far. */
  forming?: string;
}

/**
 * One step of the agent's work: a line on the process rail that opens into its output. This component holds what
 * a step keeps over time (its fold, the store's word on it, the clock while it runs); how it reads is worked out by
 * resolveToolView from the presenters, and drawn by ToolRow and ToolPlate.
 */
export const ToolEntry = memo(function ToolEntry({ callId, draftKey, opaque, name, title, input, result, running, forming }: ToolEntryProps) {
  const t = useT();
  const { sessionId, cwd, home, getResults } = useSessionScope();
  const kind = toolKind(name);
  const isTask = kind === 'task';
  const kids = useStore((s) => (isTask && callId ? s.children.get(callId) : undefined));
  // Two flags in one subscription, as a number, so a long run of steps keeps one listener each for them: a sub-agent the
  // user stopped earlier, and a step an approval card holds. That step has not started: it waits for the answer, and
  // a clock would count the wait.
  const flags = useStore(
    (s) =>
      (isTask && !!callId && !!s.session?.meta.stopped?.includes(callId) ? 1 : 0) |
      // A put-back asks under a title of its own, not its step's, so its tool alone says the card is about this row.
      (!!running && !!s.session?.pending.permissions.some((p) => p.tool === name && (p.title === title || kind === 'checkpoint')) ? 2 : 0),
  );
  const waiting = (flags & 2) !== 0;
  const live = useStore((s) => (callId && s.background.length ? s.background.find((b) => b.callId === callId && !!b.tool) : undefined));
  const task = useStore((s) => (callId && s.session?.meta.tasks?.length ? s.session.meta.tasks.find((x) => x.callId === callId) : undefined));
  const job = useJobStatus(sessionId, result?.display?.kind === 'terminal' ? result.display.background : undefined);

  const stepKey = callId ? foldKey.step({ id: callId, draftKey }) : undefined;
  const aliasKey = callId && draftKey && draftKey !== callId ? foldKey.stepById(callId) : undefined;
  const [storeOpen, toggleStoreOpen, setStoreOpen] = useFoldOpen(sessionId, stepKey, false, aliasKey);
  const [localOpen, setLocalOpen] = useState(false);
  const open = stepKey ? storeOpen : localOpen;
  const toggleOpen = () => (stepKey ? toggleStoreOpen() : setLocalOpen((o) => !o));

  // Find opens the step whose output holds the match it brings into view (and reads the whole output for it).
  const asked = useFind((_, r) => (r?.open && callId && r.block === callId ? r.nonce : 0));
  useEffect(() => {
    if (!asked) return;
    if (stepKey) setStoreOpen(true);
    else setLocalOpen(true);
  }, [asked, stepKey, setStoreOpen]);

  useEverySecond(!!running && !waiting);

  const outcome = stepOutcome({ id: callId, name, forming, running, result, opaque });
  // A checkpoint call reads by what it did and to which point, the point named from the conversation as the row draws.
  const head =
    kind === 'checkpoint' && forming === undefined
      ? checkpointHead(input, result, pointRef(sessionMessages(sessionId), result?.restore?.point ?? (typeof input?.point === 'string' ? input.point : undefined), result?.restore?.pointAt), t)
      : undefined;
  const scope = { t, cwd, home, kind, title, input, result, forming };
  const c: StepContext = { ...scope, sessionId, getResults, name, running, outcome, waiting, kids, stoppedBefore: (flags & 1) !== 0, job, task, live, what: stepWords(scope, head) };
  const view = resolveToolView(c, head);
  const shots = pictures(result, result?.display);

  const failed = outcome === 'failed';
  const stopped = outcome === 'cancelled' || outcome === 'denied';
  // A step at work moves its own icon while the page gives it the motion (one place moves at a time, lib/stir.ts).
  // Waiting for approval it holds the moment its tool is caught in its action, clamped at the corners, and goes on
  // from there once allowed. Being written, or waiting its turn, it is the still icon in the colour of work under way.
  const icon = (
    <LiveIcon
      kind={kind}
      live={!!running}
      waiting={!!waiting}
      since={running?.started}
      end={failed ? 'jolt' : stopped ? 'drop' : 'settle'}
      still={<PixelToolIcon kind={kind} size={16} state={failed ? 'failed' : stopped ? 'stopped' : outcome === 'pending' ? 'pending' : waiting ? 'waiting' : 'rest'} />}
    />
  );
  const state = [
    failed && 'is-error',
    outcome === 'cancelled' && 'is-cancelled',
    outcome === 'denied' && 'is-denied',
    outcome === 'pending' && 'is-pending',
    waiting ? 'is-waiting' : (running || forming !== undefined) && 'is-running',
    open && 'is-open',
  ];

  return (
    <div
      className={['step tool', `is-${kind}`, ...state].filter(Boolean).join(' ')}
      data-ctx="tool"
      data-copy={view.copy}
      data-copy-label={kind === 'shell' ? 'Copy command' : 'Copy'}
      {...(callId ? { 'data-find': callId } : {})}
    >
      <ToolRow
        icon={icon}
        verb={view.verb}
        target={view.target}
        end={
          <>
            {view.meta}
            <StepThumbs shots={shots} />
          </>
        }
        open={open}
        expandable={view.expandable}
        onToggle={toggleOpen}
      />
      <ToolPlate open={open} paths={running ? [] : view.paths}>
        {() => (running ? <RunningPlate c={c} /> : result && <ResultPlate c={{ ...c, result }} whole={asked > 0} batch={view.batch} />)}
      </ToolPlate>
      {!open && view.trailer}
    </div>
  );
});
