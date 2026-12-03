import type { ReactNode } from 'react';
import { useT } from '../../lib/i18n';
import { stepOutcomeDetail } from '../../lib/steps';
import { Reveal } from '../ui/Reveal';
import { FullPaths } from './PathTarget';
import { presentedBody, presenterFor, type BodyContext, type StepContext } from './presenters';
import { ChildProgress } from './TaskTool';
import { Terminal } from './ShellTool';
import { useFull } from './useFull';

/**
 * What a step opens into, in the content column under its verb: the whole paths its line could not say, then its
 * output. The room opens as every fold does (Reveal), and holds nothing while closed.
 */
export function ToolPlate({ open, paths, children }: { open: boolean; paths: readonly string[]; children: () => ReactNode }) {
  return (
    <Reveal open={open}>
      {() => (
        <div className="step-body">
          {paths.length > 0 && <FullPaths paths={paths} />}
          {children()}
        </div>
      )}
    </Reveal>
  );
}

/**
 * Why a step gave nothing to show: it failed, was refused or was stopped. The words on no ground, a line down the
 * left in the colour of how it went, quieter than an alarm.
 */
export function Diagnosis({ tone, children }: { tone: 'error' | 'denied' | 'cancelled'; children: ReactNode }) {
  return tone === 'error' ? <pre className="plate plain is-error">{children}</pre> : <div className={`plate plain is-${tone}`}>{children}</div>;
}

/** A step at work, opened: a sub-agent's steps, the lines a tool reports, a command's output as it comes. */
export function RunningPlate({ c }: { c: StepContext }) {
  const running = c.running!;
  return (
    <>
      {c.kids?.length ? (
        <ChildProgress kids={c.kids} title={c.what} />
      ) : (
        running.sub.length > 0 && (
          <div className="step-sub">
            {running.sub.map((s, i) => (
              <div key={i}>{s}</div>
            ))}
          </div>
        )
      )}
      {c.kind === 'shell' || running.output ? <Terminal text={running.output} follow /> : null}
    </>
  );
}

/**
 * A settled step, opened. The whole output once asked for (a clipped one has its button; Find asks for all of it);
 * a step that went wrong says why, unless its own view shows its failure (a terminal, the checks, a page).
 */
export function ResultPlate({ c, whole, batch }: { c: StepContext & Pick<BodyContext, 'result'>; whole: boolean; batch: boolean }) {
  const t = useT();
  const { content, display: d, more } = useFull(c.result, whole);
  const own = !!presenterFor(d)?.ownsFailure;
  if ((c.outcome === 'cancelled' || c.outcome === 'denied') && !own) {
    return (
      <>
        <Diagnosis tone={c.outcome}>{stepOutcomeDetail({ content }, t)}</Diagnosis>
        {more}
      </>
    );
  }
  if (c.result.isError && !own) {
    return (
      <>
        <Diagnosis tone="error">{content}</Diagnosis>
        {more}
      </>
    );
  }
  return presentedBody(d, { ...c, content, more, whole, batch });
}
