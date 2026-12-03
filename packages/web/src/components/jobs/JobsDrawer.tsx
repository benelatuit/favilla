import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { copyText } from '../../lib/clipboard';
import { fmtDuration, relativeTime } from '../../lib/format';
import { fill, useT } from '../../lib/i18n';
import { jobCommand, jobKey, jobSaid, jobState, readJobOutput, shortJobScript, stopJob, type JobOutput, type JobState } from '../../lib/jobs';
import { cleanPath } from '../../lib/paths';
import { nameCommand } from '../../lib/steps';
import { toast, type State } from '../../lib/store';
import type { ShellJobRun } from '../../lib/types';
import { CaretRight, Check, Copy, Stop, WarningCircle } from '../icons';
import { CommandLabel } from '../CommandLabel';

const ENDED: Partial<Record<JobState, string>> = { done: 'Finished', stopped: 'Stopped', ended: 'Ended' };

/**
 * How long a running job has run, or how a job ended and, once it is a minute or more ago, when. A job an earlier run
 * left says how it ended only when its stop was recorded, or when it has an exit code, and never reads as failed.
 */
export function When({ job, lang, ago }: { job: ShellJobRun; lang: string; ago?: boolean }) {
  const t = useT();
  const state = jobState(job);
  let text: string;
  if (state === 'running') text = job.started ? fmtDuration(Date.now() - job.started) : '';
  else if (state === 'stopping') text = t('Stopping');
  else if (job.state === 'previous') {
    const how = state === 'stopped' ? t('Stopped') : job.exitCode !== null ? `exit ${job.exitCode}` : '';
    text = how ? `${how} · ${t('Earlier run')}` : t('Earlier run');
  } else {
    const how = state === 'failed' ? `exit ${job.exitCode}` : t(ENDED[state]!);
    text = ago && job.ended && Date.now() - job.ended >= 60_000 ? `${how} · ${relativeTime(job.ended, lang)}` : how;
  }
  return <span className={`job-when num ${state === 'failed' ? 'del' : ''}`}>{text}</span>;
}

/**
 * How a job stands, in a 12 px box so the names after it start in one column. While it runs, a sub-dial: an indexed
 * ring and a hand that steps on like an escapement, a twelfth of a turn each half second, never fading (jobs.css). A
 * job an earlier run left is the empty ring: the mechanism is still, its hand gone.
 */
export function StateMark({ state }: { state: JobState }) {
  if (state === 'failed') return <WarningCircle size={12} className="job-mark" />;
  if (state === 'done') return <Check size={12} className="job-mark" />;
  if (state === 'stopped' || state === 'ended') return <Stop size={12} className="job-mark" />;
  if (state === 'previous') {
    return (
      <svg className="job-mark job-escapement is-previous" width={12} height={12} viewBox="0 0 12 12" aria-hidden="true">
        <circle className="job-stator" cx={6} cy={6} r={4.25} />
      </svg>
    );
  }
  return (
    <svg className="job-mark job-escapement is-live" width={12} height={12} viewBox="0 0 12 12" aria-hidden="true">
      {/* Four arcs, the index cut at 12, 3, 6 and 9: pathLength 48 makes each quarter 12, a 2 cut centred on its hour. */}
      <circle className="job-stator" cx={6} cy={6} r={4.5} pathLength={48} strokeDasharray="10 2" strokeDashoffset={-1} />
      <g className="job-hand">
        <line x1={6} y1={6} x2={6} y2={2} />
        <circle cx={6} cy={6} r={0.9} />
      </g>
    </svg>
  );
}

/**
 * A command as a person reads it: each whole path in it said as the interface says paths (cleanPath), the session's
 * folder left out. Only for showing it: Copy command copies the command as it ran.
 */
const PATH_IN_COMMAND = /(?<=^|[\s"'=(])(?:[A-Za-z]:[\\/]|\/)[^\s"'`;|&<>()]*[\\/][^\s"'`;|&<>()]*/g;
export function cleanCommand(command: string, cwd: string, home: string): string {
  return command.replace(PATH_IN_COMMAND, (p) => cleanPath(p, cwd, home, Infinity));
}

/**
 * Every job of the session, in the drawer the line over the composer opens, in two parts. First what needs the user:
 * running jobs, each with its Stop, then failures not seen yet; while one of them can stop, each of these rows keeps
 * the Stop's room so their times end in one column. Then the history, every other ended job, folded behind one strip
 * that counts them and clears them; it opens by itself when nothing else is there. Finished jobs had sat under the
 * running ones, each with its last line of raw output and the blank room of a Stop it could never have (2026-12-02).
 */
export function JobsDrawer({ id, active, history, state, sessionId, cwd, home, lang, stops, onClearHistory }: {
  id: string;
  active: readonly ShellJobRun[];
  history: readonly ShellJobRun[];
  state: Pick<State, 'session' | 'children'>;
  sessionId: string;
  cwd: string;
  home: string;
  lang: string;
  stops: boolean;
  onClearHistory: () => void;
}) {
  const t = useT();
  // Unset until the user folds or unfolds it: folded while something is active, open when the history is all there is.
  const [unfolded, setUnfolded] = useState<boolean | null>(null);
  const historyOpen = unfolded ?? active.length === 0;
  const room = stops && active.some((j) => j.state === 'running');
  const row = (j: ShellJobRun, compact: boolean) => (
    <JobRow key={`${jobKey(j)}/${j.started ?? ''}`} job={j} said={jobSaid(j, state.session, state.children)} sessionId={sessionId} cwd={cwd} home={home} lang={lang} stops={!compact && room} compact={compact} />
  );
  return (
    <div className="jobs-drawer" id={id} role="region" aria-label={t('Background jobs')}>
      {active.length > 0 && <div className="jobs-active">{active.map((j) => row(j, false))}</div>}
      {history.length > 0 && (
        <div className={`jobs-history ${historyOpen ? 'is-open' : ''} ${active.length ? 'has-active' : ''}`}>
          <div className="jobs-history-bar">
            <button type="button" className="jobs-history-toggle" aria-expanded={historyOpen} onClick={() => setUnfolded(!historyOpen)}>
              <CaretRight size={11} className="jobs-history-caret" />
              <span className="num">{fill(t('{n} ended'), history.length)}</span>
            </button>
            <button type="button" className="link jobs-history-clear" onClick={onClearHistory}>
              {t('Clear ended')}
            </button>
          </div>
          {historyOpen && <div className="jobs-history-list">{history.map((j) => row(j, true))}</div>}
        </div>
      )}
    </div>
  );
}

/**
 * A job in the drawer: what the model said it does, then its script by name, or its command by name when it said
 * nothing; while it runs, its latest line of output under it; opened, its output as it comes. `compact`: a row of the
 * history, one line.
 */
function JobRow({ job, said, sessionId, cwd, home, lang, stops, compact }: { job: ShellJobRun; said: string; sessionId: string; cwd: string; home: string; lang: string; stops: boolean; compact: boolean }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const state = jobState(job);
  const full = jobCommand(job);
  const tag = said ? shortJobScript(full, cwd) : '';
  const last = !compact && (state === 'running' || state === 'stopping') ? job.lastLine.trim() : '';
  const stop = () => {
    stopJob(sessionId, job).catch((e: unknown) => toast(e instanceof Error ? e.message : String(e), 'error'));
  };
  return (
    <div className={`job is-${state} ${open ? 'is-open' : ''} ${compact ? 'is-compact' : ''}`} data-ctx="tool" data-copy={full} data-copy-label={t('Copy command')}>
      <div className="job-head">
        <button type="button" className="job-toggle" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          <StateMark state={state} />
          {said ? (
            <span className="job-cmd">
              <span className="job-said">{said}</span>
              {tag && <span className="job-tag mono">{tag}</span>}
            </span>
          ) : (
            <CommandLabel className="job-cmd" command={full} said="" cwd={cwd} />
          )}
          {job.ownerSessionId !== sessionId && <span className="job-from">{t('Sub-agent')}</span>}
          <When job={job} lang={lang} ago />
          <CaretRight size={12} className="job-caret" />
        </button>
        {stops &&
          (state === 'running' ? (
            <button type="button" className="link job-stop" onClick={stop}>
              <Stop size={12} />
              {t('Stop')}
            </button>
          ) : (
            // The same words unseen, so the times on the active rows that cannot stop end where the others do.
            <span className="link job-stop is-room" aria-hidden="true">
              <Stop size={12} />
              {t('Stop')}
            </span>
          ))}
      </div>
      {open ? <JobBody job={job} sessionId={sessionId} full={full} shown={cleanCommand(full, cwd, home)} named={nameCommand(full, cwd).head} /> : last && <div className="job-last mono">{last}</div>}
    </div>
  );
}

/**
 * A job's recent output, read only while its row is open, when it opens and again as the job prints, at most once a
 * second: the server says a job's latest line changed at most twice a second, and that is what asks for a new read.
 * Above it the command in full with its paths cleaned, and a copy of it as it ran, unless the row's line (`named`)
 * showed it all.
 */
function JobBody({ job, sessionId, full, shown, named }: { job: ShellJobRun; sessionId: string; full: string; shown: string; named: string }) {
  const t = useT();
  const [got, setGot] = useState<JobOutput | null>(null);
  const [error, setError] = useState('');
  const pre = useRef<HTMLPreElement>(null);
  const atEnd = useRef(true);
  const last = useRef(0);
  const asked = useRef(0);
  const abort = useRef<AbortController | null>(null);
  const current = useRef(job);
  current.current = job;
  const changed = `${job.state}|${job.lastLine}|${job.ended ?? ''}`;

  useEffect(() => {
    const timer = setTimeout(
      () => {
        last.current = Date.now();
        const n = ++asked.current;
        abort.current ??= new AbortController();
        readJobOutput(sessionId, current.current, abort.current.signal).then(
          (r) => {
            if (n !== asked.current) return;
            setGot(r);
            setError('');
          },
          (e: unknown) => {
            if (n !== asked.current || abort.current?.signal.aborted) return;
            setError(e instanceof Error ? e.message : String(e));
          },
        );
      },
      Math.max(0, last.current + 1000 - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [changed, sessionId]);
  useEffect(() => () => abort.current?.abort(), []);

  // The end of the output stays in view as it grows, unless the user has scrolled up to read.
  useLayoutEffect(() => {
    const el = pre.current;
    if (el && atEnd.current) el.scrollTop = el.scrollHeight;
  }, [got]);

  const output = got?.output.replace(/\n+$/, '') ?? '';
  return (
    <div className="job-body">
      {full !== named && (
        <div className="job-full">
          <span className="job-full-text mono">{shown}</span>
          <button type="button" className="icon-btn is-small job-copy" aria-label={t('Copy command')} onClick={() => void copyText(full, t)}>
            <Copy size={12} />
          </button>
        </div>
      )}
      {error ? (
        <div className="term-note del">{error}</div>
      ) : (
        <pre
          ref={pre}
          className={`job-out mono ${got ? '' : 'is-loading'}`}
          onScroll={(e) => {
            const el = e.currentTarget;
            atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 8;
          }}
        >
          {got && (output || <span className="job-empty">{t('No output')}</span>)}
        </pre>
      )}
      {got?.truncated && <div className="term-note">{t('Showing the end of the output')}</div>}
    </div>
  );
}
