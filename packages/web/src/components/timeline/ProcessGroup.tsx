import { memo, useCallback } from 'react';
import { foldKey, hasUserOpenedStep, lookRows, stepRows, useFoldOpen, type FoldState, type ToolStep } from '../../lib/fold-state';
import { count, fill, useT } from '../../lib/i18n';
import { lineChanges, rhythm } from '../../lib/rhythm';
import { activeSteps, liveShellTail, runWords, stepSummary } from '../../lib/step-summary';
import type { Item, Step } from '../../lib/timeline';
import { Lightbulb, Stack } from '../icons';
import { PixelToolIcon, stepWhat, toolKind, VERB } from '../tools/icons';
import { useSessionScope } from '../tools/SessionScope';
import { ProcessTail } from '../tools/ShellTool';
import { LiveIcon } from '../tools/ToolMotion';
import { ToolRow } from '../tools/ToolRow';
import { Reveal } from '../ui/Reveal';
import { drawStepRow, FailedNote, LookGroup } from './LookGroup';
import { StepRhythm } from './StepRhythm';
import { ThoughtHeadline, ThoughtStream } from './ThoughtBlock';

export type ProcessItem = Extract<Item, { kind: 'process' }>;

// What a run did, in words, is worked out in lib/step-summary.ts; the name stays here for those that import it.
export { stepSummary };

/**
 * A run of steps as one line. While it works the line shows the active step (or parallel active steps), changing as
 * the steps go by, and their count; once done it says what the steps did, counted, and how many failed.
 */
export function ProcessLine({
  tools,
  steps,
  live,
  open,
  onToggle,
}: {
  tools: readonly ToolStep[];
  steps: readonly Step[];
  live: boolean;
  open: boolean;
  onToggle: () => void;
}) {
  const t = useT();
  const activeTools = activeSteps(tools);
  const working = activeTools[activeTools.length - 1];
  const parallelCount = activeTools.length;
  const lastStep = steps[steps.length - 1];
  const liveThought = live && !working && lastStep?.kind === 'reasoning' ? lastStep : undefined;
  const thinking = !!liveThought;
  const now = working ?? (live && !thinking ? tools[tools.length - 1] : undefined);
  const kind = now ? toolKind(now.name) : undefined;
  const words = live ? null : runWords(tools);
  // The line's still icon: the pixel tool of the step it shows, or of what the run did once it is done.
  const shownKind = kind ?? words?.kind;
  const stillIcon = thinking ? <Lightbulb size={16} /> : shownKind ? <PixelToolIcon kind={shownKind} size={16} /> : <Stack size={16} />;
  const stepIdentity = (s: ToolStep) => s.draftKey ?? s.key;
  const swapKey = thinking
    ? 'thinking'
    : parallelCount > 1
      ? `parallel:${activeTools.map(stepIdentity).join(',')}`
      : now
        ? stepIdentity(now)
        : 'done';
  const activeTargets =
    parallelCount > 1
      ? [...new Set(activeTools.map((s) => stepWhat(s.name, s.title, s.input)).filter(Boolean))].join(' · ')
      : now
        ? stepWhat(now.name, now.title, now.input)
        : '';
  const sameActiveVerb = parallelCount <= 1 || new Set(activeTools.map((s) => VERB[toolKind(s.name)])).size === 1;
  // Lines the run added and took away, once it is done: while it works the step at work is the news.
  const changed = live ? null : lineChanges(tools);

  const liveCountLabel =
    parallelCount > 1
      ? tools.length > parallelCount
        ? `${fill(t('Running {n} steps'), parallelCount)} · ${count(t, tools.length, '{n} step', '{n} steps')}`
        : fill(t('Running {n} steps'), parallelCount)
      : count(t, tools.length, '{n} step', '{n} steps');

  return (
    <div className={`step ${open ? 'is-open' : ''} ${live ? 'is-running' : ''}`}>
      <ToolRow
        className={`process-head ${live ? 'is-live' : ''}`}
        icon={
          // Folded, the line stands for its steps: the one it shows moves while it runs, and the claim stays the
          // line's from one step to the next, so the motion stays in this place (lib/stir.ts).
          <LiveIcon
            kind={kind ?? 'other'}
            live={!open && !!now?.live}
            since={now?.live?.started}
            end="settle"
            swap={swapKey}
            swapClass="process-swap"
            still={
              <span key={swapKey} className="process-swap">
                {stillIcon}
              </span>
            }
          />
        }
        target={
          live ? (
            <span key={swapKey} className="process-now process-swap">
              <span className="step-verb">{thinking ? t('Thinking') : sameActiveVerb ? t(VERB[kind ?? 'other']) : t('Working')}</span>
              {thinking && liveThought ? (
                <span className="step-target is-thought">
                  <ThoughtHeadline text={liveThought.text} live={!open} />
                </span>
              ) : (
                activeTargets && <span className="step-target">{activeTargets}</span>
              )}
            </span>
          ) : words ? (
            <span className="process-now">
              <span className="step-verb">{t(VERB[words.kind])}</span>
              <span className="step-target">{words.whats.join(' · ')}</span>
            </span>
          ) : (
            <span className="step-target process-summary">{stepSummary(tools, t).join(' · ')}</span>
          )
        }
        end={
          <span className="step-meta num process-meta">
            <StepRhythm ticks={rhythm(tools)} />
            {/* A counted line has already said how many steps did what: the total again would only repeat it. */}
            {(live || (words && tools.length > 1)) && <span>{liveCountLabel}</span>}
            {changed && (
              <span className="process-lines">
                <span className="add">+{changed.added}</span> <span className="del">−{changed.removed}</span>
              </span>
            )}
            <FailedNote tools={tools} />
          </span>
        }
        open={open}
        onToggle={onToggle}
      />
    </div>
  );
}

function sameProcess(
  a: { item: ProcessItem; live: boolean; fold?: boolean; head?: boolean },
  b: { item: ProcessItem; live: boolean; fold?: boolean; head?: boolean },
): boolean {
  if (a.live !== b.live || a.fold !== b.fold || a.head !== b.head || a.item.anchorKey !== b.item.anchorKey || a.item.steps.length !== b.item.steps.length) return false;
  return a.item.steps.every((s, i) => {
    const o = b.item.steps[i];
    if (s.key !== o.key || s.kind !== o.kind) return false;
    if (s.kind === 'reasoning') return o.kind === 'reasoning' && s.text === o.text && s.live === o.live;
    return (
      o.kind === 'tool' &&
      s.id === o.id &&
      s.draftKey === o.draftKey &&
      s.opaque === o.opaque &&
      s.title === o.title &&
      s.result === o.result &&
      s.live === o.live &&
      s.forming === o.forming &&
      s.input === o.input &&
      s.name === o.name
    );
  });
}

export const ProcessGroup = memo(function ProcessGroup({
  item,
  live,
  fold = true,
  head = true,
}: {
  item: ProcessItem;
  live: boolean;
  fold?: boolean;
  /** False inside a finished turn's fold whose head already says what these steps did. */
  head?: boolean;
}) {
  const { sessionId } = useSessionScope();
  const { steps } = item;
  const defaultOpen = useCallback((state: FoldState) => !fold || hasUserOpenedStep(state, steps), [fold, steps]);
  const [open, toggleOpen] = useFoldOpen(sessionId, foldKey.process(item), defaultOpen, item.key);
  const tools = steps.filter((s): s is ToolStep => s.kind === 'tool');
  const single = !fold || !head || !tools.length || steps.length < 2;
  const lastStep = steps[steps.length - 1];
  // Folded while it works, the line keeps what is happening in view: the last lines the command at work writes, or
  // the thought the model is in, each gone as soon as it ends.
  const folded = !single && !open && live;
  const tail = folded ? liveShellTail(tools) : [];
  const liveThought = folded && !activeSteps(tools).length && lastStep?.kind === 'reasoning' ? lastStep : undefined;

  const drawn = () => <div className="process process-steps">{lookRows(stepRows(steps)).map((r) => (r.kind === 'look' ? <LookGroup key={r.anchorKey} row={r} fold={fold} /> : drawStepRow(r)))}</div>;

  return (
    <div className={`process ${single ? '' : 'is-folded'} ${!single && open ? 'is-open' : ''}`}>
      {!single && <ProcessLine tools={tools} steps={steps} live={live} open={open} onToggle={toggleOpen} />}
      {tail.length > 0 ? <ProcessTail lines={tail} onOpen={toggleOpen} /> : liveThought && <ThoughtStream text={liveThought.text} onOpen={toggleOpen} />}
      {single ? drawn() : <Reveal open={open}>{drawn}</Reveal>}
    </div>
  );
}, sameProcess);
