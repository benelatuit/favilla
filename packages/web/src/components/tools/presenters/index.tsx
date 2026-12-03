import type { ReactNode } from 'react';
import { fmtDuration } from '../../../lib/format';
import { fill } from '../../../lib/i18n';
import { namesText, type PlacedPath } from '../../../lib/paths';
import { isStandIn } from '../../../lib/picture';
import { stepOutcomeDetail } from '../../../lib/steps';
import { actions } from '../../../lib/store';
import type { ToolDisplay } from '../../../lib/types';
import { CommandLabel } from '../../CommandLabel';
import { Stages, stagesOf } from '../../Stages';
import { RestoreMeta, RestoreResult, type CheckpointHead } from '../CheckpointTool';
import { commandText, mcpParts, toolTarget, VERB } from '../icons';
import { mailWhat } from '../MailTool';
import { pictureMenu, pictures } from '../MediaViewer';
import { pathTarget, searchTarget, stepPlaces, type StepPlaces } from '../PathTarget';
import { LiveTail } from '../ShellTool';
import { ChildProgress } from '../TaskTool';
import { agentPresenters, runningAgentMeta } from './agents';
import { filePresenters } from './files';
import { searchPresenters } from './search';
import { shellPresenters } from './shell';
import type { BodyContext, Presenter, Presenters, StepContext, ToolView } from './types';
import { workPresenters } from './work';

export type { BodyContext, Presenter, RunningState, StepContext, ToolView } from './types';

/** Every sort of result and how it reads, one module a domain. */
export const PRESENTERS: Presenters = { ...filePresenters, ...shellPresenters, ...searchPresenters, ...agentPresenters, ...workPresenters };

export const presenterFor = (d: ToolDisplay | undefined): Presenter<ToolDisplay> | undefined => (d ? (PRESENTERS[d.kind] as Presenter<ToolDisplay> | undefined) : undefined);

/** A step's line when its result has nothing of its own to say: how it ended, if not well. */
function outcomeMeta({ outcome, t }: StepContext): ReactNode {
  const words = outcome === 'cancelled' ? 'stopped by you' : outcome === 'denied' ? 'Not run' : outcome === 'pending' ? 'did not finish' : '';
  return words ? <span className="step-meta num">{t(words)}</span> : null;
}

/** Work left in the background, as the session records it. */
function recordMeta({ task, live, t }: StepContext): ReactNode {
  const state = !task
    ? ''
    : live || task.state === 'running'
      ? 'in the background'
      : task.state === 'done'
        ? 'background, done'
        : task.state === 'stopped'
          ? 'background, stopped'
          : task.state === 'failed'
            ? 'background, failed'
            : 'background, cut off when Favilla closed';
  return <span className="step-meta num">{t(state)}</span>;
}

/** The figures on the right of a step's line: how it stands first, then what its result has to say. */
function lineMeta(c: StepContext, head?: CheckpointHead): ReactNode {
  const { t, running, result, outcome } = c;
  if (c.waiting) return <span className="step-meta">{t('Waiting for you')}</span>;
  if (running) return c.kind === 'task' ? runningAgentMeta(c, running.started) : <span className="step-meta num">{fmtDuration(Date.now() - running.started)}</span>;
  if (c.task) return recordMeta(c);
  // Its own component, so the row says it was undone when that happens without drawing the row again.
  if (result?.restore && outcome === 'ok') return <RestoreMeta restore={result.restore} sessionId={c.sessionId} meta={head?.meta} t={t} />;
  if (head?.meta && outcome === 'ok') return <span className="step-meta num">{head.meta}</span>;
  const d = result?.display;
  const own = d && presenterFor(d)?.meta?.(d, c);
  return own !== undefined ? own : outcomeMeta(c);
}

/** A file the line names in full needs no whole path again: one in the project whose folders the line did not cut. */
const saidWhole = (at: PlacedPath) => at.inProject && !at.dir.includes('…');

/**
 * The whole paths at the top of what a step opens into: only where the line left a folder out (cut short, or
 * outside the project). A batch read's list and a patch's diff of several name each file whole themselves.
 */
function contextPaths(c: StepContext, at: StepPlaces | null, standIn: boolean): string[] {
  if (!at || standIn || !at.whole.length) return [];
  const d = c.result?.display;
  const refused = !!c.result?.isError || c.outcome === 'cancelled' || c.outcome === 'denied';
  const listsFiles = (at.files?.length ?? 0) > 1 && !refused && (d?.kind === 'list' || (d?.kind === 'diff' && d.files.length > 1));
  if (listsFiles) return [];
  const placed = at.files?.map((f) => f.at) ?? (at.where ? [at.where] : []);
  return placed.length && placed.every(saidWhole) ? [] : at.whole;
}

/** What shows under a folded step's line: its stages, the way back to work cut off, its progress, how it went wrong. */
function trailer(c: StepContext, what: string): ReactNode {
  const { t, running, result, outcome, task, live } = c;
  const d = result?.display;
  const staged = live?.display ? stagesOf(live.display) : task?.display ? stagesOf(task.display) : result ? stagesOf(d) : stagesOf(undefined, running?.display);
  const halted = !!task && !live && task.state !== 'done';
  const p = presenterFor(d);
  return (
    <>
      {staged && <Stages display={staged} halted={halted} />}
      {task?.state === 'interrupted' && !live && (
        <div className="stages-line">
          <button type="button" className="link" onClick={() => void actions.send(fill(t('Carry on with "{n}"'), task.description))}>
            {t('Carry on')}
          </button>
        </div>
      )}
      {running ? (
        <>
          {c.kids?.length ? (
            <ChildProgress kids={c.kids} last={3} title={what} />
          ) : (
            running.sub.length > 0 && (
              <div className="step-sub">
                {running.sub.slice(-3).map((s, i) => (
                  <div key={i}>{s}</div>
                ))}
              </div>
            )
          )}
          {c.kind === 'shell' && running.output && <LiveTail text={running.output} />}
        </>
      ) : (
        d && p?.trailer?.(d, c)
      )}
      {outcome === 'denied' && result && <div className="step-note is-denied">{stepOutcomeDetail(result, t)}</div>}
      {outcome === 'failed' && result && p?.failureLine !== false && <div className="step-error">{result.content.split('\n').slice(0, 2).join(' ')}</div>}
    </>
  );
}

/**
 * A step worked out for drawing, from its call and how it stands: the verb and target of its line, the figures on
 * the right, whether it opens, the paths at the top of what it opens into, what shows under it folded, what a copy
 * of it takes. `head` is a checkpoint call's own reading of its line.
 */
export function resolveToolView(c: StepContext, head?: CheckpointHead): ToolView {
  const { t, kind, name, title, input, result, forming, outcome } = c;
  const d = result?.display;
  const formed = forming === undefined;
  const at = formed ? stepPlaces(kind, input, title, c.cwd, c.home, d?.kind === 'file') : null;
  const files = at?.files;
  const look = at?.look;
  const shots = pictures(result, d);
  // A picture of the session read by the path that stands for it (.favilla/images/img-08.png) has no file on disk.
  const standIn = shots.length > 0 && isStandIn(d);
  const command = kind === 'shell' && formed ? commandText(input, title, d) : undefined;
  const said = kind === 'shell' && typeof input?.description === 'string' ? input.description.trim() : '';

  const verb = head ? head.verb : name === 'brief' ? t('Brief') : kind === 'other' ? name : kind === 'mcp' ? mcpParts(name).server : t(VERB[kind]);
  const what = c.what;
  const target =
    command !== undefined ? (
      <CommandLabel className="step-target step-cmd" command={command} said={said} cwd={c.cwd} />
    ) : standIn ? (
      <span className="step-target mono" data-ctx="picture" ref={pictureMenu(shots[0], c.getResults, (el) => el.closest('.step')?.querySelector('.step-thumbs img') ?? null)}>
        {what}
      </span>
    ) : files ? (
      pathTarget(files, at.more)
    ) : look ? (
      searchTarget(look, at.where, t)
    ) : (
      <span className={`step-target ${kind === 'shell' || kind === 'grep' || kind === 'glob' ? 'mono' : ''}`}>{what}</span>
    );

  const paths = contextPaths(c, at, standIn);
  const copy =
    d?.kind === 'terminal'
      ? d.command
      : kind === 'shell'
        ? title
        : head
          ? head.copy
          : files
            ? files.map((f) => f.at.full + f.range).join('\n')
            : look
              ? [look.pattern ? `"${look.pattern}"` : look.query, look.glob, at?.whole[0]].filter(Boolean).join(' ')
              : what;

  return {
    verb,
    target,
    meta: lineMeta(c, head),
    expandable: head && outcome === 'ok' ? head.body : !!result || !!(c.running && (c.running.output || c.running.sub.length)),
    paths,
    trailer: trailer(c, what),
    batch: kind === 'read' && (files?.length ?? 0) > 1,
    copy,
  };
}

/** What a step's line names, in words: the arguments still being written, the files, else the server's title. */
export function stepWords(c: Pick<StepContext, 't' | 'kind' | 'title' | 'input' | 'result' | 'forming' | 'cwd' | 'home'>, head?: CheckpointHead): string {
  if (c.forming !== undefined) return c.forming.replace(/\s+/g, ' ').slice(-140);
  if (head) return head.what;
  const d = c.result?.display;
  if (c.kind === 'mail') return mailWhat(c.title, c.input, d, c.t);
  const files = stepPlaces(c.kind, c.input, c.title, c.cwd, c.home, d?.kind === 'file').files;
  return files ? namesText(files) : toolTarget(c.kind, c.title);
}

/** What a settled step opens into, when it did what it was asked: a put-back's files, its sort's own view, or its text. */
export function presentedBody(d: ToolDisplay | undefined, c: BodyContext): ReactNode {
  // A put-back's files come from its own field, never from the text the model was given, with its undo under them.
  if (c.result.restore) return <RestoreResult restore={c.result.restore} cwd={c.cwd} sessionId={c.sessionId} t={c.t} />;
  const p = presenterFor(d);
  if (d && p?.body) return p.body(d, c);
  return (
    <>
      <pre className="plate plain mono">{c.content}</pre>
      {c.more}
    </>
  );
}
