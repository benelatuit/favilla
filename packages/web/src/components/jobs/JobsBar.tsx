import { fill, useT } from '../../lib/i18n';
import { jobCommand, jobState, stopJob, type JobLists } from '../../lib/jobs';
import { nameCommand } from '../../lib/steps';
import { toast } from '../../lib/store';
import type { ShellJobRun } from '../../lib/types';
import { CaretUp, Stop, X } from '../icons';
import { StateMark, When } from './JobsDrawer';

/**
 * The one line over the composer while jobs run in the background, always one line high however many there are: how
 * the first of them stands and what it is (what the model said it does, else its command by name), then the latest
 * line of its output when it is the only one, or how many there are; its clock; a Stop when one job runs alone; the
 * caret that opens the drawer; and, once none runs, the cross that clears the line. No tips: the drawer has it all.
 */
export function JobsBar({ lists, lead, said, cwd, lang, open, drawer, readOnly, sessionId, onToggle, onClear }: {
  lists: JobLists;
  /** The job the line names: the first of the line's. */
  lead: ShellJobRun | undefined;
  said: string;
  cwd: string;
  lang: string;
  open: boolean;
  drawer: string;
  readOnly: boolean;
  sessionId: string;
  onToggle: () => void;
  onClear: () => void;
}) {
  const t = useT();
  const many = lists.line.length > 1;
  const alone = lists.line.length === 1 ? lists.line[0] : undefined;
  const state = lead ? jobState(lead) : undefined;
  const name = lead ? said || nameCommand(jobCommand(lead), cwd).head : t('Background jobs');
  const running = lists.line.filter((j) => j.state === 'running').length;
  const count = !many ? '' : running === lists.line.length ? fill(t('{n} running'), running) : fill(t('{n} jobs'), lists.line.length);
  const stoppable = !readOnly && alone && state === 'running' ? alone : undefined;
  const stop = () => {
    if (stoppable) stopJob(sessionId, stoppable).catch((e: unknown) => toast(e instanceof Error ? e.message : String(e), 'error'));
  };
  const tone = lists.line.some((j) => jobState(j) === 'failed') ? 'is-failed' : lists.running ? 'is-running' : 'is-ended';
  return (
    <div className={`jobs-bar ${tone}`}>
      <button type="button" className="jobs-open" aria-expanded={open} aria-controls={open ? drawer : undefined} onClick={onToggle}>
        {state ? <StateMark state={state} /> : <span className="job-mark" />}
        <span className="jobs-name">{name}</span>
        {alone?.state === 'running' && alone.lastLine ? <span className="jobs-last mono">{alone.lastLine}</span> : <span className="jobs-gap" />}
        {count && <span className="jobs-count num">{count}</span>}
        {lead && <When job={lead} lang={lang} ago={!many} />}
      </button>
      {stoppable && (
        <button type="button" className="icon-btn is-small jobs-stop" aria-label={t('Stop')} onClick={stop}>
          <Stop size={12} />
        </button>
      )}
      <button type="button" className="icon-btn is-small jobs-caret" aria-hidden tabIndex={-1} onClick={onToggle}>
        <CaretUp size={12} />
      </button>
      {!lists.running && lists.line.length > 0 && !open && (
        <button type="button" className="icon-btn is-small jobs-clear" aria-label={t('Clear')} onClick={onClear}>
          <X size={12} />
        </button>
      )}
    </div>
  );
}
