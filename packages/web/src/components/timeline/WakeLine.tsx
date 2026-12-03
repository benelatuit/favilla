import { memo, useState } from 'react';
import { useT } from '../../lib/i18n';
import { actions, toast, useStore } from '../../lib/store';
import { wakeWords, type Wake } from '../../lib/wake';
import { ClockCountdown, GitBranch, TerminalWindow, TreeStructure } from '../icons';

/**
 * Branch the session right before a wake: the branch keeps everything up to the moment the background work came back
 * and none of what the agent did with it. Only a wake that is its own message (`id` is the message's id) can be cut
 * before: one carried by a tool's results shares that message with the step it answers.
 */
function WakeBranch({ id }: { id: string }) {
  const t = useT();
  // A branch on its way: a second press would make a second branch.
  const [branching, setBranching] = useState(false);
  // A session this window only reads cannot be branched here: the branch would be made from its file by this process.
  const readOnly = useStore((s) => !!s.session?.following);
  if (readOnly || id.startsWith('wake:')) return null;
  const label = t('Branch from before this wake');
  return (
    <button
      type="button"
      className="icon-btn is-small wake-branch"
      aria-label={label}
      data-tip={label}
      disabled={branching}
      aria-busy={branching || undefined}
      onClick={() => {
        if (branching) return;
        setBranching(true);
        actions
          .fork(id, 'before')
          .then(() => toast(t('A new branch starts here; the original conversation is unchanged.'), 'info'))
          .catch((e) => toast((e as Error).message, 'error'))
          .finally(() => setBranching(false));
      }}
    >
      <GitBranch size={14} />
    </button>
  );
}

/**
 * Where the session went on because work it left in the background came back: one quiet row in the steps' own
 * measure, its mark where the steps' marks stand, saying what came back (a shell command by its id and what it runs),
 * then a hairline to the right edge, where it says how long it ran, its exit code when it failed, and that the agent
 * went on from it: "carrying on now" while the turn it started runs, "carried on" once it is done. The working line at
 * the bottom is what moves; this row stays still. The answer above stays the last stretch's, and the steps below read
 * as the work this started.
 */
export const WakeLine = memo(function WakeLine({ id, wake, live = false }: { id: string; wake: Wake; live?: boolean }) {
  const t = useT();
  const words = wakeWords(wake, t);
  const kinds = new Set(wake.jobs.map((j) => j.kind));
  const Icon = kinds.size === 1 && kinds.has('command') ? TerminalWindow : kinds.size === 1 && kinds.has('agent') ? TreeStructure : ClockCountdown;
  const hasAbout = wake.jobs.length === 1 && !!wake.jobs[0].about;
  const showJob = !hasAbout ? words.job : undefined;
  const on = live ? t('Carrying on now') : undefined;
  const hasEnd = Boolean(words.took || words.fault || on);
  const label = [words.title, words.job, words.what, words.took, words.fault, on ?? t('Carried on automatically')].filter(Boolean).join(' · ');
  return (
    <div className={`turn-wake ${words.fault ? 'is-fault' : ''} ${live ? 'is-live' : ''}`} role="note" aria-label={label} data-find={id} data-tip={words.tip || undefined}>
      <span className="wake-head">
        <span className="wake-mark">
          <Icon size={14} />
        </span>
        <span className="wake-title">{words.title}</span>
        {showJob && <span className="wake-job mono">{showJob}</span>}
        {words.what && <span className="wake-what">{words.what}</span>}
        <span className="wake-rule" aria-hidden />
        {hasEnd && (
          <span className="wake-end num">
            {words.took && <span className="wake-took">{words.took}</span>}
            {words.fault && <span className="wake-fault">{words.fault}</span>}
            {on && <span className="wake-on">{on}</span>}
          </span>
        )}
        <WakeBranch id={id} />
      </span>
      {words.still && <span className="wake-still">{words.still}</span>}
    </div>
  );
});
