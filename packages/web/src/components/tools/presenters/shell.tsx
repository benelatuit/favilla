import { fmtDuration } from '../../../lib/format';
import type { JobStatus } from '../../../lib/jobs';
import { faultLabel, termFault, termRows } from '../../../lib/term-steps';
import { FailTail, ShellResultView } from '../ShellTool';
import type { DisplayOf, Presenters, StepContext } from './types';

/** A background job's step: started, then how its job stands now that the server lists it. */
export function backgroundMeta(job: JobStatus | null, t: (key: string) => string): string {
  if (!job || job.state === 'previous') return t('started in the background');
  if (job.state === 'running' || job.state === 'stopping') return t('in the background');
  if (job.state === 'failed') return `${t('background, failed')} · exit ${job.exitCode}`;
  if (job.state === 'done') return job.ranMs ? `${t('background, done')} · ${fmtDuration(job.ranMs)}` : t('background, done');
  return t('background, stopped');
}

/** How a command ended, before its time: why it was stopped, which of several went wrong, or its exit code. */
function endWords(d: DisplayOf<'terminal'>, { t, outcome }: StepContext): string {
  if (d.stoppedFor) return `${t('Stopped: memory ran short')} · `;
  if (outcome === 'cancelled') return `${t('stopped by you')} · `;
  // A run of several commands says which one it went wrong at; a failure the run went on past says so too, quieter.
  const fault = termFault(termRows(d));
  if (fault) return `${faultLabel(fault, t)} · `;
  return d.exitCode ? `exit ${d.exitCode} · ` : '';
}

/** Commands: how each ended and how long it took, the command in full over its output, the last lines of a failure. */
export const shellPresenters: Presenters = {
  terminal: {
    ownsFailure: true,
    failureLine: false,
    meta(d, c) {
      if (d.exitCode === null && d.background && !d.stoppedFor && c.outcome !== 'cancelled') {
        return <span className={`step-meta num ${c.job?.state === 'failed' ? 'is-fault' : ''}`}>{backgroundMeta(c.job, c.t)}</span>;
      }
      return (
        <span className={`step-meta num ${c.outcome === 'failed' ? 'is-fault' : ''}`} data-tip={d.stoppedFor}>
          {endWords(d, c)}
          {d.exitCode === null && d.background ? c.t('started in the background') : fmtDuration(d.durationMs)}
        </span>
      );
    },
    body: (d, c) => <ShellResultView d={d} cwd={c.cwd} more={c.more} />,
    trailer: (d, c) => (c.outcome === 'failed' ? <FailTail d={d} /> : null),
  },
};
