import { memo, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { foldKey, useFoldOpen, type ToolStep } from '../../lib/fold-state';
import { fmtDuration } from '../../lib/format';
import { useT } from '../../lib/i18n';
import { motion } from '../../lib/motion';
import { lineChanges, rhythm } from '../../lib/rhythm';
import { hasStepNotice, turnSummaryText } from '../../lib/step-summary';
import { failuresLeft } from '../../lib/steps';
import type { Item, Said } from '../../lib/timeline';
import type { Work } from '../../lib/turns';
import { CaretRight } from '../icons';
import { useSessionScope } from '../tools/SessionScope';
import { Reveal } from '../ui/Reveal';
import { FailedNote } from './LookGroup';
import { ProcessGroup } from './ProcessGroup';
import { StepRhythm } from './StepRhythm';
import { Answer, TurnFacts, TurnFigures } from './TurnLedger';
import { Compaction, SentCard, UserCard } from './UserCard';
import { WakeLine } from './WakeLine';

/** How long a turn's steps take to gather into its line, in ms; the CSS transition says the same (styles/timeline/rail.css). */
const GATHER_MS = 360;

/**
 * What the user sent while the agent worked, read at one step: each message its own card, as one sent between turns
 * shows, with its pictures and a chip for each paste and file. The timeline draws its items again for each piece of a
 * streamed answer, and a step's cards stay the same objects.
 */
const Steer = memo(function Steer({ id, said }: { id: string; said: Said[] }) {
  const t = useT();
  return (
    <div className="turn-user is-steer" data-find={id}>
      {/* A note in the margin, ruled off: the messages under it came in while a step ran, as the agent read them. */}
      <span className="steer-label" data-find-skip data-tip={t('Sent while it was working')}>
        {t('Steered')}
      </span>
      {said.map((s, i) => (
        <SentCard key={i} id={`${id}:${i}`} raw={s.text} images={s.images} />
      ))}
    </div>
  );
});

/** `liveWake`: the key of the wake that started the turn at work now, whose line says the agent is going on from it. */
export function renderTimelineItem(item: Item, expanded: boolean, busy: boolean, lastProcess: Item | undefined, t: (k: string) => string, gather?: string, liveWake?: string): ReactNode {
  switch (item.kind) {
    case 'user':
      return <UserCard key={item.key} m={item.m} />;
    case 'steer':
      return <Steer key={item.key} id={item.key} said={item.said} />;
    case 'wake':
      return <WakeLine key={item.key} id={item.key} wake={item.wake} live={item.key === liveWake} />;
    case 'compaction':
      return <Compaction key={item.key} m={item.m} />;
    case 'text':
      return <Answer key={item.key} b={item} />;
    case 'refusal':
      return (
        <div key={item.key} className="notice is-warn">
          {item.text.trim() ? `${t('The model declined')}: ${item.text}` : t('The model declined')}
        </div>
      );
    case 'process':
      return <ProcessGroup key={item.anchorKey ?? item.key} item={item} live={busy && item === lastProcess} fold={!expanded} />;
    case 'work':
      return <WorkFold key={item.key} work={item} expanded={expanded} gather={item.key === gather} />;
  }
}

/**
 * A finished turn's work as one line above its answer: how long the turn took and how many steps it ran, the files it
 * changed (they open its changes) and how its checks came out. Opened, the steps and the notes between them read as
 * they did, and the turn's facts close them. A turn that has just ended draws its steps as they stood and gathers them
 * into the line (`gather`); history and a reopened session draw the line at once.
 */
export const WorkFold = memo(function WorkFold({ work, expanded, gather = false }: { work: Work<Item>; expanded: boolean; gather?: boolean }) {
  const t = useT();
  const { sessionId } = useSessionScope();
  const [open, toggleOpen] = useFoldOpen(sessionId, foldKey.work(work.key), false);
  const { tools, hasNotice, faulted, ticks, changed } = useMemo(() => {
    const list = work.items.flatMap((x) => (x.kind === 'process' ? x.steps.filter((s): s is ToolStep => s.kind === 'tool') : []));
    return { tools: list, hasNotice: hasStepNotice(list), faulted: failuresLeft(list).length > 0, ticks: rhythm(list), changed: lineChanges(list) };
  }, [work]);
  const answer = work.answer?.kind === 'text' ? work.answer : undefined;
  const ledger = answer?.ledger;
  // How long the turn took and what it did, by sort: a long conversation of folded turns reads turn by turn.
  const summary = turnSummaryText(tools, t, ledger ? fmtDuration(ledger.ms) : undefined);

  const [gathering, setGathering] = useState(() => gather && !motion().still);
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = box.current;
    if (!gathering || !el) return;
    // Steps taller than the window gather where they cannot be seen, at the price of a layout a frame: they fold at once.
    if (el.offsetHeight > window.innerHeight) {
      setGathering(false);
      return;
    }
    // The box keeps the line's height at the least, so the line rides its bottom edge up as the steps close above it,
    // and the box ends exactly as tall as the line drawn on its own.
    const line = el.querySelector<HTMLElement>(':scope > .turn-line');
    el.style.minHeight = `${line?.offsetHeight ?? 30}px`;
    let second = 0;
    const first = requestAnimationFrame(() => {
      second = requestAnimationFrame(() => el.classList.add('is-closing'));
    });
    const done = window.setTimeout(() => setGathering(false), GATHER_MS + 40);
    return () => {
      cancelAnimationFrame(first);
      cancelAnimationFrame(second);
      window.clearTimeout(done);
      el.style.minHeight = '';
    };
  }, [gathering]);

  const line = (
    <div className={`turn-line ${faulted ? 'has-fault' : ''}`} data-find-skip>
      {/* The caret stands in the steps' mark column, on the rail they open onto; the words start where theirs do. */}
      <button type="button" className="turn-toggle" onClick={toggleOpen} aria-expanded={open}>
        <span className="turn-mark" aria-hidden>
          <CaretRight size={11} className="turn-caret" />
        </span>
        <span className="turn-sum num">{summary}</span>
        <StepRhythm ticks={ticks} />
        {hasNotice && <FailedNote tools={tools} />}
      </button>
      {ledger ? (
        <TurnFigures l={ledger} turn={answer?.turn} />
      ) : (
        changed && (
          <span className="turn-part num">
            <span className="add">+{changed.added}</span> <span className="del">−{changed.removed}</span>
          </span>
        )
      )}
    </div>
  );

  if (gathering) {
    return (
      <div ref={box} className="work-fold is-gathering">
        <div className="work-gather" aria-hidden>
          <div className="work-gather-inner">{work.items.map((it) => renderTimelineItem(it, expanded, false, undefined, t))}</div>
        </div>
        {line}
      </div>
    );
  }
  return (
    <div ref={box} className={`work-fold ${open ? 'is-open' : ''}`}>
      {line}
      <Reveal open={open}>
        {() => (
          <div className="work-body">
            {/* This line is the turn's one head: opened, every run of steps lies flat under it, the notes said between
                the runs in their places, and no run opens on a second head of its own (a turn with notes between its
                runs had shown a fold inside the fold). */}
            {work.items.map((it) =>
              it.kind === 'process' ? <ProcessGroup key={it.anchorKey ?? it.key} item={it} live={false} fold={!expanded} head={false} /> : renderTimelineItem(it, expanded, false, undefined, t),
            )}
            {ledger && answer && <TurnFacts l={ledger} answer={answer.text} />}
          </div>
        )}
      </Reveal>
    </div>
  );
});
