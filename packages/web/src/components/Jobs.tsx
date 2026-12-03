import { useEffect, useId, useRef, useState } from 'react';
import { useEvery } from '../lib/clock';
import { resolveLang } from '../lib/i18n';
import { dismissEnded, jobLists, jobSaid, letEndedGo, markSeen, useJobMarks } from '../lib/jobs';
import { getState, jobsShape, useStore } from '../lib/store';
import { JobsBar } from './jobs/JobsBar';
import { JobsDrawer } from './jobs/JobsDrawer';

/**
 * The shell jobs left running in the background, as the lip of the composer: one line over it, one line high however
 * many jobs there are, that opens a drawer of every job, flat on the same sheet: running ones and fresh failures, then
 * the ended ones folded into a history that can be cleared. Each one shows its recent output and its command, and
 * running ones can be stopped. A job that ended stays on the line until the user has had it in
 * front of them for a moment, then goes by itself, so one that ended while they were away is still there when they
 * come back.
 */
export function Jobs({ readOnly }: { readOnly: boolean }) {
  // Drawn again at once when a job starts, ends or is stopped. Running jobs' latest lines and the clocks move with the
  // tick, once a second while a job runs, so a job printing fast does not draw the line on each list the server sends,
  // and the store takes such a list in without telling anyone. Nothing else draws with it: the composer and the
  // conversation read none of this.
  useStore((s) => jobsShape(s.shellJobs));
  // What the model said each job does comes from the messages and sub-agents of the moment, read on the same tick.
  const { shellJobs: jobs, session, children } = getState();
  const sessionId = useStore((s) => s.session?.meta.id);
  const cwd = useStore((s) => s.session?.meta.cwd ?? s.folder);
  const home = useStore((s) => s.info?.home ?? '');
  const lang = useStore((s) => resolveLang(s.info?.config.language));
  useJobMarks();
  const lists = jobLists(jobs);
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const latest = useRef(jobs);
  latest.current = jobs;
  const drawer = useId();
  // A running job's clock moves each second; how long ago a job ended, each half minute.
  useEvery(lists.running ? 1000 : 30_000, lists.running > 0 || lists.line.length > 0 || open);

  // What the line names stays as it was while the drawer is open; closing it marks every ended job seen, those that
  // ended while it was open too.
  const close = () => {
    markSeen(latest.current);
    setOpen(false);
  };
  const closeRef = useRef(close);
  closeRef.current = close;
  useEffect(() => {
    if (!open) return;
    const down = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) closeRef.current();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      closeRef.current();
    };
    document.addEventListener('pointerdown', down, true);
    document.addEventListener('keydown', key, true);
    return () => {
      document.removeEventListener('pointerdown', down, true);
      document.removeEventListener('keydown', key, true);
    };
  }, [open]);
  useEffect(() => setOpen(false), [sessionId]);
  const empty = !lists.all.length;
  useEffect(() => {
    if (empty) setOpen(false);
  }, [empty]);
  // An ended job goes from the line by itself once the user has had its end in front of them (letEndedGo). The wait
  // starts again when another job ends, and none runs while the drawer is open: closing it lets every ended job go.
  useEffect(() => (sessionId && lists.ended && !open ? letEndedGo(latest.current) : undefined), [sessionId, lists.ended, open]);

  if (!sessionId || empty || (!lists.line.length && !open)) return null;
  const lead = lists.line[0];
  // The drawer comes after the line, so Tab goes from the line into it; it is laid over the conversation, joined to the
  // line's top edge, and moves nothing under it as it opens.
  return (
    <div className={`jobs ${open ? 'is-open' : ''}`} ref={box}>
      <JobsBar
        lists={lists}
        lead={lead}
        said={lead ? jobSaid(lead, session, children) : ''}
        cwd={cwd}
        lang={lang}
        open={open}
        drawer={drawer}
        readOnly={readOnly}
        sessionId={sessionId}
        onToggle={() => (open ? close() : setOpen(true))}
        onClear={() => markSeen(latest.current)}
      />
      {open && (
        <JobsDrawer
          id={drawer}
          active={lists.active}
          history={lists.history}
          state={{ session, children }}
          sessionId={sessionId}
          cwd={cwd}
          home={home}
          lang={lang}
          stops={!readOnly && lists.running > 0}
          onClearHistory={() => dismissEnded(latest.current)}
        />
      )}
    </div>
  );
}
